/**
* 1.0.10: 每个聊天里「最新一条消息」的序号。
*
* 轮次卡 / 提问卡建卡时记下当时的序号；之后这个聊天里只要又有新消息（入站用户消息、桥发出的文字或其它卡片），
* 序号就会变大；序号变大就意味着那张卡已经被顶到上面、用户在聊天底部看不到它了。
* 只存内存、有上限：重启后从 0 重算，最坏情况是当次不重建卡，不影响正确性。
*/
function createChatActivity() {
	const seqs = /* @__PURE__ */ new Map();
	const LIMIT = 200;
	return {
		bump(chatId) {
			const id = String(chatId ?? "");
			if (!id) return 0;
			const next = (seqs.get(id) ?? 0) + 1;
			seqs.set(id, next);
			if (seqs.size > LIMIT) for (const key of seqs.keys()) {
				if (seqs.size <= LIMIT) break;
				if (key !== id) seqs.delete(key);
			}
			return next;
		},
		seq(chatId) {
			return seqs.get(String(chatId ?? "")) ?? 0;
		}
	};
}
export { createChatActivity };
