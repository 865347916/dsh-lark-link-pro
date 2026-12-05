/** Extract assistant text from a DSH session event's content blocks. */
function assistantTextOf(ev) {
	const e = ev;
	if (e?.type !== "assistant/message") return void 0;
	const blocks = e.data?.message?.content;
	if (!Array.isArray(blocks)) return void 0;
	return blocks.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("");
}
function createReplaySalvage(deps) {
	const salvaged = /* @__PURE__ */ new Set();
	return { async salvage(rec, sessionId) {
		if (!sessionId || salvaged.has(rec.messageId)) return false;
		let events;
		try {
			events = (await deps.loadSession(sessionId))?.events;
		} catch (err) {
			deps.logger?.warn(`replay-salvage: loadSession(${sessionId}) failed: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
		if (!events || events.length === 0) return false;
		for (let i = events.length - 1; i >= 0; i--) {
			const text = assistantTextOf(events[i]);
			if (text === void 0) continue;
			const time = events[i].time;
			if (typeof time !== "number" || time < rec.acceptedAt) return false;
			if (!text || text.trim() === "" || text === "No response.") return false;
			try {
				await deps.enqueue({
					dedupeKey: `wal-salvage:${rec.messageId}`,
					laneKey: rec.sessionKey,
					route: {
						sessionKey: rec.sessionKey,
						chatId: rec.chatId,
						chatType: rec.chatType,
						// 1.0.20: 会话键本身就是话题键时，补发的回复也要落进该话题
						threadMessageId: (() => {
							const m = /^dm:[^:]+:r:(.+)$/.exec(rec.sessionKey ?? "");
							return m ? m[1] : "";
						})(),
						...(rec.quoteMessageId ? { quoteMessageId: rec.quoteMessageId } : {})
					},
					kind: "assistant-output",
					payload: {
						kind: "text",
						text
					}
				});
			} catch (err) {
				deps.logger?.warn(`replay-salvage: enqueue failed for ${rec.messageId}: ${err instanceof Error ? err.message : String(err)}`);
				return false;
			}
			salvaged.add(rec.messageId);
			deps.wal.delivered(rec.messageId);
			deps.logger?.info(`replay-salvage: answered ${rec.messageId} from session ${sessionId} (no agent re-run)`);
			return true;
		}
		return false;
	} };
}
export { createReplaySalvage };
