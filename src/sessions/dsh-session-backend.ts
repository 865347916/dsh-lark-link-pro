/** The shipped preset roster, mirrored here so the memory backend (used when
* DSH services are absent) still answers a /mode picker with the four
* official modes. Kept in sync with `AGENT_PRESETS` in presentation/cards. */
const SHIPPED_PRESETS = [
	{
		id: "standard",
		label: "标准模式",
		desc: "全能：文件/Shell/检索/Skills/目标/子代理/工作流",
		trust: "system"
	},
	{
		id: "ptc",
		label: "PTC 模式",
		desc: "标准能力 + Code Mode（多步操作一次执行，更快）",
		trust: "system"
	},
	{
		id: "minimal",
		label: "极简模式",
		desc: "仅 bash + 文件编辑，轻量省 token",
		trust: "system"
	},
	{
		id: "cordis",
		label: "创造模式",
		desc: "标准能力 + preset 创作工具（面向开发者）",
		trust: "system"
	}
];
function createMemoryDshBackend(opts = {}) {
	const agents = /* @__PURE__ */ new Map();
	const keyBySession = /* @__PURE__ */ new Map();
	let counter = 0;
	const makeAgent = (key, sessionId) => {
		const sid = sessionId ?? `session-${++counter}`;
		const agentId = sessionId ?? `agent-${counter}`;
		const listeners = /* @__PURE__ */ new Set();
		let busy = false;
		let disposed = false;
		const emit = (e) => {
			for (const fn of listeners) fn(e);
		};
		return {
			agentId,
			sessionId: sid,
			async followup(text, attachments) {
				if (disposed) throw new Error("agent disposed");
				busy = true;
				const reply = opts.autoReply?.(key, text);
				const stream = async () => {
					const content = reply ?? `echo: ${text}`;
					const mid = Math.floor(content.length / 2);
					emit({
						type: "assistant/chunk",
						text: content.slice(0, mid)
					});
					if (opts.latencyMs) await new Promise((r) => setTimeout(r, opts.latencyMs));
					emit({
						type: "assistant/chunk",
						text: content.slice(mid)
					});
					emit({
						type: "assistant/message",
						text: content
					});
					emit({
						type: "turn/end",
						reason: "complete",
						finalText: content
					});
					busy = false;
				};
				stream();
			},
			async cancel() {
				busy = false;
			},
			onEvent(fn) {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
			isIdle: () => !busy,
			async dispose() {
				disposed = true;
				listeners.clear();
				agents.delete(key);
				keyBySession.delete(sid);
			}
		};
	};
	return {
		agents,
		async ensureAgent(key) {
			let a = agents.get(key);
			if (!a) {
				a = makeAgent(key);
				agents.set(key, a);
				keyBySession.set(a.sessionId, key);
			}
			return a;
		},
		get: (key) => agents.get(key),
		async resumeAgent(key, sessionId) {
			const prev = agents.get(key);
			if (prev) {
				agents.delete(key);
				keyBySession.delete(prev.sessionId);
			}
			const a = makeAgent(key, sessionId);
			agents.set(key, a);
			keyBySession.set(a.sessionId, key);
			return a;
		},
		keyForSessionId: (sessionId) => keyBySession.get(sessionId),
		listPresets: async () => [...SHIPPED_PRESETS],
		disposeIdle(ttlMs) {
			let n = 0;
			for (const [key, a] of agents) if (a.isIdle()) {
				a.dispose();
				agents.delete(key);
				keyBySession.delete(a.sessionId);
				n++;
			}
			return n;
		},
		size: () => agents.size,
		rotate() {},
		clearImageUnsupported() {},
		async dispose(key) {
			const a = agents.get(key);
			if (a) await a.dispose();
			agents.delete(key);
		},
		async disposeAll() {
			for (const a of agents.values()) await a.dispose();
			agents.clear();
			keyBySession.clear();
		}
	};
}
export { createMemoryDshBackend };
