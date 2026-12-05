import { basename, join } from "node:path";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
function createInboundWal(deps) {
	const dir = deps.dir;
	const replayRetentionMs = deps.replayRetentionMs ?? 18e5;
	const maxReplayAttempts = deps.maxReplayAttempts ?? 2;
	const failedRetentionMs = deps.failedRetentionMs ?? 6048e5;
	const now = deps.now ?? Date.now;
	mkdirSync(dir, { recursive: true });
	/** messageId -> record (bounded set; pruned over time). */
	const records = /* @__PURE__ */ new Map();
	function load() {
		let segs = [];
		try {
			segs = readdirSync(dir).filter((f) => /^seg-.*\.jsonl$/.test(f)).sort();
		} catch {
			segs = [];
		}
		for (const seg of segs) try {
			const lines = readFileSync(join(dir, seg), "utf8").split("\n").filter(Boolean);
			for (const line of lines) try {
				const rec = JSON.parse(line);
				if (rec?.messageId) records.set(rec.messageId, rec);
			} catch {}
		} catch {}
	}
	function persistAll() {
		try {
			const segFile = join(dir, `seg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jsonl`);
			const tmp = `${segFile}.tmp`;
			const lines = [...records.values()].map((r) => JSON.stringify(r));
			writeFileSync(tmp, lines.join("\n") + "\n", { mode: 384 });
			let oldSegs = [];
			try {
				oldSegs = readdirSync(dir).filter((f) => /^seg-.*\.jsonl$/.test(f));
			} catch {
				oldSegs = [];
			}
			renameSync(tmp, segFile);
			for (const old of oldSegs) if (old !== basename(segFile)) try {
				rmSync(join(dir, old), { force: true });
			} catch {}
		} catch {}
	}
	load();
	return {
		accept(rec) {
			const full = {
				...rec,
				acceptedAt: now(),
				attempts: 0,
				state: "accepted"
			};
			records.set(rec.messageId, full);
			persistAll();
			return full;
		},
		delivered(messageId) {
			const rec = records.get(messageId);
			if (!rec || rec.state === "delivered") return;
			rec.state = "delivered";
			persistAll();
		},
		fail(messageId) {
			const rec = records.get(messageId);
			if (!rec || rec.state === "delivered" || rec.state === "failed") return;
			rec.state = "failed";
			rec.failedAt = now();
			persistAll();
		},
		markReplay(messageId) {
			const rec = records.get(messageId);
			if (!rec) return false;
			if (rec.state === "delivered") return false;
			if (rec.attempts >= maxReplayAttempts) {
				if (rec.state !== "failed") {
					rec.state = "failed";
					rec.failedAt = now();
					persistAll();
				}
				return false;
			}
			if (now() - rec.acceptedAt > replayRetentionMs) {
				if (rec.state !== "failed") {
					rec.state = "failed";
					rec.failedAt = now();
					persistAll();
				}
				return false;
			}
			rec.attempts += 1;
			rec.state = "replayed";
			persistAll();
			return true;
		},
		pendingReplays() {
			const cutoff = now() - replayRetentionMs;
			return [...records.values()].filter((r) => r.state !== "delivered" && r.state !== "failed" && r.attempts < maxReplayAttempts && r.acceptedAt >= cutoff).sort((a, b) => a.acceptedAt - b.acceptedAt);
		},
		prune() {
			const nowMs = now();
			const deliveredCutoff = nowMs - replayRetentionMs;
			const failedCutoff = nowMs - failedRetentionMs;
			let changed = false;
			for (const [id, r] of records) {
				if (r.state === "delivered") {
					if (r.acceptedAt < deliveredCutoff) {
						records.delete(id);
						changed = true;
					}
					continue;
				}
				if (r.state === "failed") {
					if ((r.failedAt ?? r.acceptedAt) < failedCutoff) {
						records.delete(id);
						changed = true;
					}
					continue;
				}
				if (!(r.attempts < maxReplayAttempts && r.acceptedAt >= deliveredCutoff)) {
					r.state = "failed";
					r.failedAt = nowMs;
					changed = true;
				}
			}
			if (changed) persistAll();
		},
		remove(messageId) {
			if (records.delete(messageId)) persistAll();
		},
		failedCount: () => [...records.values()].filter((r) => r.state === "failed").length,
		pendingCount: () => records.size,
		list: () => [...records.values()].sort((a, b) => a.acceptedAt - b.acceptedAt).map((r) => ({ ...r }))
	};
}
export { createInboundWal };
