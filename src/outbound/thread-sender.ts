/**
* 1.0.15: 单聊话题会话的唯一发送出口。threadMessageId 有值时走 reply + reply_in_thread，
* 让出站落进该话题；reply 失败（根消息被撤回 230011/230019 等）回落顶层 create，绝不丢消息。
* 1.0.20: 新增 quoteMessageId —— 用户手动「引用回复」时把答复落回被引用的那条消息（顶层引用，不开话题）。
* 群聊、开关关闭或没有话题根/引用目标时 threadMessageId 与 quoteMessageId 均为空，行为与 1.0.14 一致。
*/
async function sendToChat(client, params) {
	const { chatId, msgType, content, threadMessageId, quoteMessageId, sessionKey = "", logger } = params;
	if (!client?.sendMessage) throw new Error("lark client not ready");
	/** 1.0.20: 引用回复目标（未登记的 root）——reply 但不 reply_in_thread，答复留在主窗口。 */
	const replyTarget = threadMessageId || quoteMessageId || "";
	// 1.0.20: 出站落点诊断——只打会话键/话题根/发送模式，不含消息正文。
	logger?.info?.(`outbound route: sk=${sessionKey || "-"} thread=${threadMessageId || "-"} mode=${replyTarget ? "reply" : "create"}`);
	if (replyTarget && client.replyMessage) try {
		return await client.replyMessage({
			message_id: replyTarget,
			msg_type: msgType,
			content,
			replyInThread: Boolean(threadMessageId),
			chatId
		});
	} catch (err) {
		logger?.warn?.(`reply to ${replyTarget} failed, fallback to top-level send: ${err instanceof Error ? err.message : String(err)}`);
	}
	return await client.sendMessage({
		receive_id_type: chatId.startsWith("oc_") ? "chat_id" : "open_id",
		params: {
			receive_id: chatId,
			msg_type: msgType,
			content
		}
	});
}
export { sendToChat };