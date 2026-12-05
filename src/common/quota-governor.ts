import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
function createQuotaGovernor(historyFile, opts = {
	windowMinutes: 60,
	limit: 12
}) {
	const now = opts.now ?? Date.now;
	const windowMs = opts.windowMinutes * 6e4;
	let history = [];
	try {
		history = readFileSync(historyFile, "utf8").split("\n").filter(Boolean).map((l) => {
			try {
				return JSON.parse(l);
			} catch {
				return;
			}
		}).filter((r) => r !== void 0);
	} catch {
		history = [];
	}
	const persist = () => {
		try {
			mkdirSync(join(historyFile, ".."), { recursive: true });
			writeFileSync(historyFile, history.slice(-500).map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 384 });
		} catch {}
	};
	const prune = () => {
		const cutoff = now() - windowMs;
		history = history.filter((r) => r.at >= cutoff);
	};
	return {
		recordConnect() {
			prune();
			history.push({
				at: now(),
				ok: true
			});
			persist();
			return history.length;
		},
		recordFailure() {
			prune();
			history.push({
				at: now(),
				ok: false
			});
			persist();
		},
		tripped() {
			prune();
			return history.filter((r) => !r.ok).length >= opts.limit;
		},
		remaining() {
			prune();
			return Math.max(0, opts.limit - history.filter((r) => !r.ok).length);
		},
		resetAt() {
			prune();
			const oldest = history.filter((r) => !r.ok)[0];
			return oldest ? oldest.at + windowMs : void 0;
		},
		reset() {
			history = [];
			persist();
		}
	};
}
export { createQuotaGovernor };
