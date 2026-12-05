const sleep$1 = (ms) => new Promise((r) => {
	setTimeout(r, ms).unref?.();
});
function createConnectionSupervisor(deps) {
	const now = deps.now ?? Date.now;
	let state = "idle";
	let timer;
	let stopped = false;
	let probeFailStreak = 0;
	let reconnectAttempts = 0;
	const setState = (s, detail) => {
		state = s;
		deps.status.setConn(s, detail ? { lastError: detail } : {});
		deps.onStateChange?.(s, detail);
		if (detail) deps.logger?.warn(`conn -> ${s}: ${detail}`);
		else deps.logger?.info(`conn -> ${s}`);
	};
	async function ensureConnected() {
		if (stopped) return;
		if (deps.transport.isConnected()) {
			if (state !== "connected") setState("connected");
			return;
		}
		if (state === "quarantined") return;
		if (deps.quota.tripped()) {
			setState("quarantined", `quota breaker tripped (${deps.cfg.quotaLimit}/${deps.cfg.quotaWindowMinutes}min); retry after reset`);
			return;
		}
		if (reconnectAttempts >= deps.cfg.maxReconnectAttempts) {
			deps.quota.recordFailure();
			setState("quarantined", `reconnect attempts exhausted (${reconnectAttempts}); circuit breaker armed`);
			return;
		}
		setState("connecting");
		deps.quota.recordConnect();
		try {
			await deps.transport.start();
		} catch (err) {
			deps.logger?.error(`transport.start threw: ${String(err)}`);
		}
		if (deps.transport.isConnected()) {
			reconnectAttempts = 0;
			probeFailStreak = 0;
			setState("connected");
		} else {
			reconnectAttempts++;
			deps.quota.recordFailure();
			if (deps.quota.tripped()) {
				setState("quarantined", `quota breaker tripped after ${reconnectAttempts} failed connects`);
				return;
			}
			setState("reconnecting", `connect failed (attempt ${reconnectAttempts}/${deps.cfg.maxReconnectAttempts})`);
		}
	}
	async function tick() {
		if (stopped) return;
		if (state === "quarantined") {
			const liftAt = deps.quota.resetAt();
			if (liftAt === void 0 || now() >= liftAt) {
				deps.logger?.info("quota window reset — auto-recovering from quarantine");
				deps.quota.reset();
				reconnectAttempts = 0;
				if (state === "quarantined") state = "reconnecting";
				await ensureConnected();
			}
			return;
		}
		let ok = false;
		try {
			ok = await Promise.race([deps.transport.probe(), sleep$1(deps.cfg.probeTimeoutMs).then(() => false)]);
		} catch {
			ok = false;
		}
		deps.status.update({
			lastProbeAt: now(),
			lastProbeOk: ok,
			wsReady: deps.transport.wsReady()
		});
		if (ok) {
			probeFailStreak = 0;
			if (!deps.transport.isConnected()) {
				reconnectAttempts = 0;
				await ensureConnected();
			} else if (state !== "connected") setState("connected");
			return;
		}
		probeFailStreak++;
		if (probeFailStreak >= deps.cfg.probeFailThreshold) {
			if (deps.transport.isConnected()) setState("degraded", `probe failed ${probeFailStreak}x`);
			await ensureConnected();
		}
	}
	return {
		async start() {
			stopped = false;
			setState("connecting");
			await ensureConnected();
			timer = setInterval(() => void tick(), deps.cfg.probeIntervalMs);
			timer.unref?.();
		},
		async stop() {
			stopped = true;
			if (timer) clearInterval(timer);
			await deps.transport.stop();
			setState("stopped");
		},
		async tick() {
			await tick();
		},
		state: () => state,
		async reconnect() {
			reconnectAttempts = 0;
			deps.quota.reset();
			await deps.transport.stop();
			await ensureConnected();
		}
	};
}
export { createConnectionSupervisor };
