import { readFileSync, writeFileSync } from "node:fs";
const MAX_RECORDS = 1e4;
function createDedupeStore(file, now = Date.now) {
	let records = [];
	try {
		const raw = readFileSync(file, "utf8");
		records = JSON.parse(raw).slice(-1e4);
	} catch {
		records = [];
	}
	const persist = () => {
		try {
			writeFileSync(file, JSON.stringify(records.slice(-1e4), null, 2), { mode: 384 });
		} catch {}
	};
	return {
		seen(messageId) {
			return records.some((r) => r.messageId === messageId);
		},
		add(messageId) {
			if (records.some((r) => r.messageId === messageId)) return false;
			records.push({
				messageId,
				at: now()
			});
			if (records.length > MAX_RECORDS) records = records.slice(-1e4);
			persist();
			return true;
		},
		prune(ttlMs) {
			const cutoff = now() - ttlMs;
			const before = records.length;
			records = records.filter((r) => r.at >= cutoff);
			if (records.length !== before) persist();
		}
	};
}
export { createDedupeStore };
