import { basename, join } from "node:path";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
/** Unref'd sleep so an idle pump never keeps the process alive. */
function sleep$2(ms) {
	return new Promise((resolve) => {
		setTimeout(resolve, ms).unref?.();
	});
}
function createOutbox(deps) {
	const now = deps.now ?? Date.now;
	const dir = deps.dir;
	mkdirSync(join(dir, "blobs"), { recursive: true });
	/** id -> envelope (all statuses, bounded by prune). */
	const envelopes = /* @__PURE__ */ new Map();
	/** laneKey -> array of envelope ids in FIFO order (pending+failed+sending). */
	const lanes = /* @__PURE__ */ new Map();
	/** dedupeKey -> done/fatal envelope id (idempotency, 30d). */
	const sentKeys = /* @__PURE__ */ new Map();
	const isFatal = deps.isFatalError ?? ((e) => /400|403|invalid|not found/i.test(e));
	let draining = false;
	let stopped = false;
	let pruneTimer;
	const activeDeliveries = /* @__PURE__ */ new Set();
	const laneQueues = /* @__PURE__ */ new Map();
	/** Wake signal for the idle pump (set while it waits). */
	let idleWake;
	const emitStats = () => {
		try {
			let pending = 0;
			let failed = 0;
			for (const env of envelopes.values()) {
				if (env.status === "pending" || env.status === "failed") pending++;
				if (env.status === "failed") failed++;
			}
			deps.onStatsChange?.({
				pending,
				failed
			});
		} catch {}
	};
	const segmentPath = (n) => join(dir, `seg-${n}.jsonl`);
	function loadSegment(file) {
		try {
			const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
			for (const line of lines) try {
				const env = JSON.parse(line);
				envelopes.set(env.id, env);
				if (env.dedupeKey) sentKeys.set(env.dedupeKey, env.id);
				if (env.status === "pending" || env.status === "failed" || env.status === "sending") {
					const lane = lanes.get(env.laneKey) ?? [];
					lane.push(env.id);
					lanes.set(env.laneKey, lane);
				}
			} catch {}
		} catch {}
	}
	function rebuildFromDisk() {
		envelopes.clear();
		lanes.clear();
		sentKeys.clear();
		let segs = [];
		try {
			segs = readdirSync(dir).filter((f) => /^seg-\d+\.jsonl$/.test(f)).sort((a, b) => {
				return Number(basename(a).match(/\d+/)?.[0] ?? 0) - Number(basename(b).match(/\d+/)?.[0] ?? 0);
			});
		} catch {
			segs = [];
		}
		for (const seg of segs) loadSegment(join(dir, seg));
		let changed = false;
		for (const env of envelopes.values()) if (env.status === "sending") {
			env.status = "pending";
			env.updatedAt = now();
			changed = true;
		}
		if (changed) persistAll();
	}
	function persistAll() {
		try {
			const segFile = segmentPath(Math.floor(now() / 1e3));
			const lines = [...envelopes.values()].map((e) => JSON.stringify(e));
			const tmp = `${segFile}.tmp`;
			writeFileSync(tmp, lines.join("\n") + "\n", { mode: 384 });
			renameSync(tmp, segFile);
			const cutoff = now() - deps.cfg.retainDays * 864e5;
			for (const f of readdirSync(dir).filter((x) => /^seg-\d+\.jsonl$/.test(x))) if (Number(basename(f).match(/\d+/)?.[0] ?? 0) * 1e3 < cutoff) try {
				rmSync(join(dir, f));
			} catch {}
		} catch {}
	}
	function spill(payload) {
		if (JSON.stringify(payload).length <= deps.cfg.blobThreshold) return { payload };
		const ref = `${randomUUID()}.json`;
		try {
			writeFileSync(join(dir, "blobs", ref), JSON.stringify(payload), { mode: 384 });
			return { blobRef: ref };
		} catch {
			return { payload };
		}
	}
	function resolvePayload(env) {
		if (env.payload) return env.payload;
		if (env.blobRef) try {
			return JSON.parse(readFileSync(join(dir, "blobs", env.blobRef), "utf8"));
		} catch {
			return;
		}
	}
	function enqueue(input) {
		if (stopped) return void 0;
		if (!input.skipDedupe && sentKeys.has(input.dedupeKey)) return void 0;
		if (envelopes.size >= deps.cfg.pendingCap) return;
		const id = randomUUID();
		const spilled = spill(input.payload);
		const env = {
			id,
			dedupeKey: input.dedupeKey,
			laneKey: input.laneKey,
			route: input.route,
			kind: input.kind,
			status: "pending",
			attempts: 0,
			nextRetryAt: now(),
			createdAt: now(),
			updatedAt: now(),
			...spilled
		};
		envelopes.set(id, env);
		sentKeys.set(input.dedupeKey, id);
		const lane = lanes.get(input.laneKey) ?? [];
		lane.push(id);
		lanes.set(input.laneKey, lane);
		persistAll();
		idleWake?.();
		emitStats();
		return id;
	}
	async function deliverOne(id) {
		const env = envelopes.get(id);
		if (!env || env.status === "done" || env.status === "fatal") return;
		const payload = resolvePayload(env);
		if (!payload) {
			env.status = "fatal";
			env.error = "payload unresolved (blob missing)";
			env.updatedAt = now();
			return;
		}
		env.status = "sending";
		env.updatedAt = now();
		const resolved = {
			...env,
			payload
		};
		const result = await deps.sender.deliver(resolved, payload);
		if (result.ok) {
			env.status = "done";
			env.updatedAt = now();
			if (env.dedupeKey) sentKeys.set(env.dedupeKey, env.id);
		} else {
			env.attempts += 1;
			env.error = result.error;
			env.updatedAt = now();
			if (!result.retryable || isFatal(result.error)) env.status = "fatal";
			else if (env.attempts >= deps.cfg.maxAttempts) env.status = "fatal";
			else {
				env.status = "failed";
				const backoff = Math.min(deps.cfg.backoffMaxMs, 1e3 * 2 ** Math.min(env.attempts - 1, 10));
				env.nextRetryAt = now() + backoff;
			}
		}
		persistAll();
		emitStats();
	}
	/** Drain one lane FIFO. Failed messages fall out; retry sweep picks them up. */
	async function drainLane(laneKey) {
		const ids = lanes.get(laneKey);
		if (!ids || ids.length === 0) return;
		const head = ids.shift();
		lanes.set(laneKey, ids);
		if (head !== void 0) await deliverOne(head);
	}
	/** Retry sweep: re-drain 'failed' envelopes whose nextRetryAt has passed. */
	function retrySweep() {
		let woke = false;
		const due = [];
		for (const env of envelopes.values()) if (env.status === "failed" && env.nextRetryAt <= now()) due.push(env.id);
		for (const id of due) {
			const env = envelopes.get(id);
			if (env) {
				const lane = lanes.get(env.laneKey) ?? [];
				if (!lane.includes(id)) {
					lane.push(id);
					lanes.set(env.laneKey, lane);
					woke = true;
				}
			}
		}
		if (woke) idleWake?.();
	}
	async function pump() {
		if (draining) return;
		draining = true;
		try {
			while (!stopped) {
				retrySweep();
				let worked = false;
				for (const laneKey of lanes.keys()) {
					const ids = lanes.get(laneKey);
					if (ids && ids.length > 0) {
						worked = true;
						const next = (laneQueues.get(laneKey) ?? Promise.resolve()).then(() => drainLane(laneKey));
						laneQueues.set(laneKey, next.catch(() => void 0));
						activeDeliveries.add(next);
						next.finally(() => activeDeliveries.delete(next));
					}
				}
				if (!worked) {
					await new Promise((resolve) => {
						idleWake = resolve;
						setTimeout(() => {
							idleWake = void 0;
							resolve();
						}, 200).unref?.();
					});
					idleWake = void 0;
				} else await sleep$2(25);
			}
		} finally {
			draining = false;
		}
	}
	function doPrune() {
		const cutoff = now() - deps.cfg.retainDays * 864e5;
		let changed = false;
		for (const [id, env] of envelopes) if ((env.status === "done" || env.status === "fatal") && env.updatedAt < cutoff) {
			envelopes.delete(id);
			if (env.blobRef) try {
				rmSync(join(dir, "blobs", env.blobRef));
			} catch {}
			changed = true;
		}
		if (changed) persistAll();
		emitStats();
	}
	return {
		enqueue,
		start() {
			stopped = false;
			const cadence = deps.pruneIntervalMs ?? Math.max(36e5, Math.min(864e5, deps.cfg.retainDays * 36e5));
			doPrune();
			pruneTimer = setInterval(() => doPrune(), cadence);
			if (pruneTimer.unref) pruneTimer.unref();
			pump();
		},
		async stop() {
			stopped = true;
			if (pruneTimer) clearInterval(pruneTimer);
			pruneTimer = void 0;
			await Promise.allSettled([...activeDeliveries]);
		},
		pendingCount() {
			let n = 0;
			for (const env of envelopes.values()) if (env.status === "pending" || env.status === "failed") n++;
			return n;
		},
		failedCount() {
			let n = 0;
			for (const env of envelopes.values()) if (env.status === "failed") n++;
			return n;
		},
		prune: doPrune,
		rebuildFromDisk,
		lanes: () => [...lanes.keys()]
	};
}
export { createOutbox };
