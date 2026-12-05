import { stripLeadingMentions } from "../application/command-router";
import { ownKeyForMsg } from "../common/session-routing";
import { STEER_NOTICE, deliverInbound } from "../presentation/cards";
function createConversationManager(deps) {
	const queues = /* @__PURE__ */ new Map();
	const hooks = /* @__PURE__ */ new Map();
	const hooksHandle = /* @__PURE__ */ new Map();
	/** 1.0.20: 单聊只有 rootId 命中登记的固定话题才进话题会话（deps.isThreadRoot 注入判定）。 */
	const keyFor = (msg) => ownKeyForMsg(msg, deps.p2pThreads?.() === true, deps.isThreadRoot);
	const enqueueSerial = (key, task) => {
		const next = (queues.get(key) ?? Promise.resolve()).then(task, task);
		queues.set(key, next.catch(() => void 0));
		return next;
	};
	const ensureUnderCap = async () => {
		if (deps.backend.size() < deps.maxSessions) return;
		deps.backend.disposeIdle(0);
		if (deps.backend.size() >= deps.maxSessions) {
			await new Promise((r) => setTimeout(r, 250));
			deps.backend.disposeIdle(0);
		}
	};
	return {
		keyFor,
		async handleMessage(msg, attachments) {
			const key = keyFor(msg);
			await ensureUnderCap();
			const agent = await deps.backend.ensureAgent(key);
			const prevAgent = hooksHandle.get(key);
			if (!hooks.has(key) || prevAgent !== agent) {
				hooks.get(key)?.();
				const detach = agent.onEvent((e) => deps.onEvent?.(key, e));
				hooks.set(key, detach);
				hooksHandle.set(key, agent);
			}
			const rawText = msg.text ?? msg.content ?? "";
			const text = stripLeadingMentions(rawText) || rawText;
			await enqueueSerial(key, async () => {
				// 1.0.8: 会话在跑就 steer 插话，空闲才 followup 排下一轮（见 deliverInbound）。
				await deliverInbound(agent, text, attachments, {
					sessionId: agent.sessionId ?? key,
					label: key,
					noteInbound: deps.noteInbound,
					notice: STEER_NOTICE,
					notify: (notice) => deps.notify?.(msg.chatId, notice, key),
					logger: deps.logger
				});
			});
		},
		async stop(key) {
			const agent = deps.backend.get(key);
			if (agent) await agent.cancel();
		},
		async dispose(key) {
			hooks.get(key)?.();
			hooks.delete(key);
			hooksHandle.delete(key);
			queues.delete(key);
			await deps.backend.dispose(key);
		},
		async rotate(key) {
			hooks.get(key)?.();
			hooks.delete(key);
			hooksHandle.delete(key);
			queues.delete(key);
			deps.backend.rotate(key);
		},
		sweep() {
			return deps.backend.disposeIdle(deps.idleTtlMs, deps.skipSweepKey);
		},
		size: () => deps.backend.size(),
		keys: () => [...queues.keys()],
		async disposeAll() {
			for (const detach of hooks.values()) detach();
			hooks.clear();
			hooksHandle.clear();
			await deps.backend.disposeAll();
			queues.clear();
		}
	};
}
export { createConversationManager };
