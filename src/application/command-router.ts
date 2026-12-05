const BRIDGE_COMMANDS = /* @__PURE__ */ new Set([
	"status",
	"workspace",
	"stop",
	"support",
	"doctor",
	"log",
	"fulltext",
	"sessions",
	"lark-config",
	"help",
	"feishu-config",
	"model",
	"mode",
	"permission",
	"new",
	"resume",
	"goal",
	"shot"
]);
function stripLeadingMentions(text) {
	let cur = text.trim();
	while (true) {
		const next = cur.replace(/^(?:<at[^>]*>.*?<\/at>|@\S+)\s*/i, "").trim();
		if (next === cur) break;
		cur = next;
	}
	return cur;
}
/**
* 1.0.10: 入站文本若是桥内命令，返回命令名（小写、去掉前导 `/`）；不是则返回空串。
* 与 route 共用同一套解析（去 @ / 取首词 / 小写），避免两处判断不一致。
*/
function bridgeCommandName(text) {
	const cleaned = stripLeadingMentions(String(text ?? "").trim());
	if (!/^\//.test(cleaned)) return "";
	const name = (cleaned.split(/\s+/)[0] ?? "").replace(/^\/+/, "").toLowerCase();
	if (BRIDGE_COMMANDS.has(name) || name === "lark") return name;
	return "";
}
function createCommandRouter(deps) {
	return {
		isCommand(text) {
			const cleaned = stripLeadingMentions(text);
			return /^\//.test(cleaned);
		},
		async route(msg) {
			const rawText = (msg.text ?? msg.content ?? "").trim();
			if (rawText === "") return "skipped";
			const text = stripLeadingMentions(rawText);
			if (text === "") return "skipped";
			if (!this.isCommand(rawText)) return "agent";
			const tokens = text.split(/\s+/);
			const cmdName = (tokens[0] ?? "").replace(/^\/+/, "").toLowerCase();
			const rawInput = tokens.slice(1).join(" ");
			const bridgeName = bridgeCommandName(rawText);
			if (bridgeName) {
				const handled = await deps.bridgeHandler(bridgeName, rawInput, msg);
				if (handled) {
					const cfg = deps.ctx.cfg();
					if (cfg.reactions.enabled) deps.ctx.sender?.addReaction(msg.messageId, cfg.reactions.done || "DONE").catch(() => void 0);
				}
				return handled ? "bridge" : "agent";
			}
			const key2 = deps.ctx.commandKeyFor?.(msg) ?? deps.ctx.conversationKeyFor(msg);
			let agent = deps.ctx.backend?.get(key2);
			if (!agent) try {
				agent = await deps.ctx.backend?.ensureAgent?.(key2);
			} catch {}
			const agentId = agent?.agentId ?? "";
			if (agentId && deps.commands.has(cmdName, agentId)) try {
				const result = await deps.commands.run(cmdName, rawInput, agentId);
				const key = deps.ctx.commandKeyFor?.(msg) ?? deps.ctx.conversationKeyFor(msg);
				// 1.0.15: 话题内发的命令回复落回话题；主窗口命令留在主窗口。
				const threadMessageId = msg.rootId || void 0;
				if (result.kind === "success" && result.text) await deps.ctx.outbox?.enqueue({
					dedupeKey: `${key}:cmd:${cmdName}:${msg.messageId}`,
					laneKey: key,
					route: {
						sessionKey: key,
						chatId: msg.chatId,
						chatType: msg.chatType,
						threadMessageId
					},
					kind: "command-reply",
					payload: {
						kind: "text",
						text: result.text
					}
				});
				else if (result.kind === "error" && result.text) await deps.ctx.outbox?.enqueue({
					dedupeKey: `${key}:cmd:${cmdName}:${msg.messageId}`,
					laneKey: key,
					route: {
						sessionKey: key,
						chatId: msg.chatId,
						chatType: msg.chatType,
						threadMessageId
					},
					kind: "command-reply",
					payload: {
						kind: "text",
						text: `⚠️ ${result.text}`
					}
				});
				return "dsh";
			} catch {
				return "agent";
			}
			return "agent";
		}
	};
}
export { bridgeCommandName, createCommandRouter, stripLeadingMentions };
