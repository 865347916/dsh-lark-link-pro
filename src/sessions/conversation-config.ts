import { readFileSync, writeFileSync } from "node:fs";
function createConversationConfigStore(file) {
	let data = {};
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		if (parsed && typeof parsed === "object") data = parsed;
	} catch {}
	const persist = () => {
		try {
			writeFileSync(file, JSON.stringify(data, null, 2), { mode: 384 });
		} catch {}
	};
	const clean = (o) => {
		const out = {};
		if (o.workspaceRoot) out.workspaceRoot = o.workspaceRoot;
		if (o.provider) out.provider = o.provider;
		if (o.model) out.model = o.model;
		if (o.preset) out.preset = o.preset;
		if (o.activeSessionId) out.activeSessionId = o.activeSessionId;
		// 1.0.21: 「新会话」后待建话题标记（下一条主窗口消息进来时才建话题，见 index.ts autoThreadForPending）
		if (o.pendingThread) out.pendingThread = o.pendingThread;
		// 1.0.27: 该单聊键自动建过的话题根，避免主窗口后续消息重复自动建话题（见 index.ts autoThreadForPending）
		if (o.autoThreadRoot) out.autoThreadRoot = o.autoThreadRoot;
		return out;
	};
	return {
		get(key) {
			return data[key] ? { ...data[key] } : {};
		},
		set(key, partial) {
			const merged = clean({
				...data[key] ?? {},
				...partial
			});
			if (Object.keys(merged).length === 0) delete data[key];
			else data[key] = merged;
			persist();
		},
		clear(key) {
			delete data[key];
			persist();
		},
		keys() {
			return Object.keys(data);
		}
	};
}
export { createConversationConfigStore };
