/** 1.0.7: 最近活跃的飞书 route 的 chatId（提问 hook 与轮次卡回落共用同一规则）。 */
function pickLatestRouteChatId(routes) {
	let best = "";
	let bestAt = -Infinity;
	for (const r of Array.isArray(routes) ? routes : []) {
		if (!r?.chatId) continue;
		const at = Number(r?.updatedAt ?? 0);
		if (!(at > bestAt)) continue;
		best = r.chatId;
		bestAt = at;
	}
	return best;
}
/** 1.0.7: 子代理会话（session.header.origin === "subagent"）不推轮次卡。 */
function isSubagentSession(session) {
	return session?.header?.origin === "subagent";
}
/** 1.0.15: 单聊话题会话键，p2p 每个话题根消息一个会话。 */
function threadSessionKey(chatId, rootMessageId) {
	return `dm:${chatId}:r:${rootMessageId}`;
}
/** 1.0.15: 从会话键取话题根消息 id，非话题键返回 ""。 */
function threadRootOfKey(key) {
	const m = /^dm:([^:]+):r:(.+)$/.exec(String(key ?? ""));
	return m ? m[2] : "";
}
/** 1.0.15: 从会话键取 chatId（dm:<chatId>[:r:<root>] / group:<chatId>）。 */
function chatIdOfKey(key) {
	const m = /^(?:dm|group):([^:]+)/.exec(String(key ?? ""));
	return m ? m[1] : "";
}
/** 1.0.15: 是否单聊话题会话键。 */
function isThreadKey(key) {
	return /^dm:[^:]+:r:/.test(String(key ?? ""));
}
/**
* 1.0.20（方案③）: route 是否登记为某个固定话题根。
* 登记过（routes.json 里 dm:<chat>:r:<root> 的 threadMessageId 命中）才算固定话题；
* 1.0.15/1.0.16 的老记录可能没有 threadMessageId，按键名同样认得，好让老话题自动恢复。
*/
function routeIsThreadRoot(route, rootId) {
	if (!route || !rootId) return false;
	if (route.threadMessageId) return route.threadMessageId === rootId;
	return threadRootOfKey(route.sessionKey) === rootId;
}
/**
* 1.0.20（方案③）: 消息自身会话键。
* 群聊 → group 键；单聊只有「rootId 命中本地登记的固定话题」才进话题键；
* 主窗口普通消息（无 root）与用户手动引用回复（root 未登记）都留在 dm:<chatId>。
* p2pThreads（即 p2pThreadSessions=true）保留 1.0.15 兼容：未登记的 root 也当话题。
*/
function ownKeyForMsg(msg, p2pThreads, isThreadRoot) {
	const chatType = msg?.chatType === "p2p" ? "p2p" : "group";
	if (chatType === "group") return `group:${msg.chatId}`;
	if (!msg.rootId) return `dm:${msg.chatId}`;
	if (isThreadRoot?.(msg.chatId, msg.rootId)) return threadSessionKey(msg.chatId, msg.rootId);
	return p2pThreads ? threadSessionKey(msg.chatId, msg.rootId) : `dm:${msg.chatId}`;
}
/** 1.0.20: 删除 pickLatestThreadKey——方案③下主窗口命令落主窗口会话键，不再猜「最近活跃的话题」。 */
/** 1.0.18: 会话标识文本（/model、/permission 回执用）——不再露 dm:oc_xxx 这类内部键。
* 有 sessionId：「标题（短 id）」，没标题给「（无标题）（短 id）」；
* 没 sessionId：按会话键说明是单聊 / 群 / 话题，并注明「新会话」，让人看懂这是还没绑定的状态。 */
function sessionIdentityLabel(key, sessionId, title) {
	const sid = String(sessionId ?? "");
	const short = (sid.startsWith("session-") ? sid.slice(8) : sid).slice(0, 8);
	if (short) return `${String(title ?? "").trim() || "（无标题）"}（${short}）`;
	const k = String(key ?? "");
	if (!k) return "（未绑定会话）";
	if (isThreadKey(k)) return "当前话题（新会话）";
	if (k.startsWith("group:")) return "当前群（新会话）";
	if (k.startsWith("dm:")) return "当前单聊（新会话）";
	return k;
}
/** 1.0.17: /model 切换回执正文，明确模型切换落在哪个会话。 */
function modelSwitchReceipt(provider, model, label, failed) {
	return `模型已切换: ${provider}/${model}\n生效会话: ${label}\n${failed ? "⚠️ 当前会话切换失败，发 /new 后生效（其他会话不受影响）。" : "本会话下次回复生效（会话不中断，其他会话不受影响）。"}`;
}
export { chatIdOfKey, isSubagentSession, isThreadKey, modelSwitchReceipt, ownKeyForMsg, pickLatestRouteChatId, routeIsThreadRoot, sessionIdentityLabel, threadRootOfKey, threadSessionKey };
