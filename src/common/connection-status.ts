import { readFileSync, writeFileSync } from "node:fs";
function createStatusStore(file, now = Date.now) {
	let status = {
		connState: "idle",
		outboxPending: 0,
		outboxFailed: 0,
		inboundPending: 0,
		inboundFailed: 0,
		sessions: 0,
		wsReady: false
	};
	if (file) try {
		const raw = readFileSync(file, "utf8");
		status = {
			...status,
			...JSON.parse(raw)
		};
	} catch {}
	const persist = () => {
		if (!file) return;
		try {
			writeFileSync(file, JSON.stringify(status, null, 2), { mode: 384 });
		} catch {}
	};
	return {
		get: () => ({ ...status }),
		update(patch) {
			status = {
				...status,
				...patch
			};
			persist();
			return this.get();
		},
		setConn(state, extra) {
			const patch = {
				connState: state,
				...extra
			};
			if (state === "connected") patch.connectedAt = now();
			status = {
				...status,
				...patch
			};
			persist();
			return this.get();
		},
		refreshCounters(counters) {
			status = {
				...status,
				...counters
			};
			persist();
		}
	};
}
export { createStatusStore };
