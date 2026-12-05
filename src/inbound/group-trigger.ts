function createGroupTrigger(deps) {
	return { shouldTrigger(msg) {
		if (msg.chatType !== "group") return true;
		const { policy, keywords, alsoOnReply } = deps.cfg();
		const botOpenId = deps.botOpenId?.();
		const isReplyToBot = msg.parentId !== void 0 || msg.rootId !== void 0;
		switch (policy) {
			case "open": return true;
			case "mention":
				if (botOpenId !== void 0 && msg.mentions.includes(botOpenId)) return true;
				if (msg.mentions.length > 0 || msg.chatMode === "group_at") return true;
				return alsoOnReply && isReplyToBot;
			case "keywords":
				if (keywords.some((k) => (msg.text ?? "").includes(k))) return true;
				return alsoOnReply && isReplyToBot;
			case "reply": return isReplyToBot;
			default: return false;
		}
	} };
}
export { createGroupTrigger };
