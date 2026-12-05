/** Replay window: pull messages from the last N minutes of disconnection. */
const REPLAY_WINDOW_MS = 6e5;
function createMissedCompensation(deps) {
	const now = deps.now ?? Date.now;
	const delivered = /* @__PURE__ */ new Set();
	const maxTracked = 5e3;
	return {
		noteDelivered(messageId) {
			delivered.add(messageId);
			if (delivered.size > maxTracked) {
				const arr = [...delivered];
				delivered.clear();
				for (const id of arr.slice(-2500)) delivered.add(id);
			}
		},
		async onRecovered() {
			const until = now();
			const since = until - REPLAY_WINDOW_MS;
			let pulled = 0;
			for (const route of deps.routes.all()) try {
				const items = await deps.listMessages({
					chatId: route.chatId,
					startTimeMs: since,
					endTimeMs: until
				});
				for (const item of items) {
					if (delivered.has(item.messageId)) continue;
					deps.reinject({
						messageId: item.messageId,
						chatId: route.chatId,
						chatType: route.chatType,
						chatMode: route.chatType === "p2p" ? "p2p" : "group_at",
						senderOpenId: "unknown",
						msgType: "text",
						content: "",
						text: "",
						mentions: [],
						// 1.0.20: 补偿重投带上 root/thread（列表接口给了就用，否则沿用该 route 的话题根）
						rootId: item.rootId || (route.chatType === "p2p" ? route.threadMessageId ?? "" : ""),
						threadId: item.threadId || "",
						timestamp: item.timestampMs
					});
					delivered.add(item.messageId);
					pulled++;
				}
			} catch (err) {
				deps.logger?.warn(`compensation listMessages failed for ${route.chatId}: ${String(err)}`);
			}
			if (pulled > 0) deps.logger?.info(`compensation re-injected ${pulled} missed messages`);
		}
	};
}
export { createMissedCompensation };
