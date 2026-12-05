function msgTypeOf(type) {
	switch (type) {
		case "text": return "text";
		case "post": return "post";
		case "image": return "image";
		case "file": return "file";
		case "audio": return "audio";
		case "interactive": return "interactive";
		default: return "unknown";
	}
}
function pickText(contentRaw, msgType) {
	if (!contentRaw) return void 0;
	try {
		const parsed = JSON.parse(contentRaw);
		if (typeof parsed.text === "string") return parsed.text;
		if (msgType === "post") {
			const content = parsed.content;
			if (content?.paragraphs) return content.paragraphs.map((p) => (p.elements ?? []).map((e) => e.text_run?.content ?? "").join("")).join("\n");
			if (Array.isArray(parsed.content)) {
				const text = parsed.content.map((line) => (Array.isArray(line) ? line : [line]).map((e) => {
					const el = e;
					return el?.tag === "text" && typeof el.text === "string" ? el.text : "";
				}).join("")).filter((l) => l.trim().length > 0).join("\n");
				if (text.trim()) return text;
			}
		}
		if (typeof parsed.content === "string") return parsed.content;
	} catch {
		return contentRaw;
	}
}
function chatModeFor(opts) {
	if (opts.chatType === "p2p") return "p2p";
	if (opts.groupPolicy === "open") return "group_at";
	if (opts.groupPolicy === "mention") return opts.mentionedBot ? "group_at" : "group_all";
	return "group_at";
}
/**
* Normalize a raw Feishu event (any shape) into a FeishuInboundMessage.
* Returns undefined when the event is not a message we should process
* (e.g. non-message events, missing ids).
*/
function normalizeInbound(raw, opts = {}) {
	const msg = raw.message ?? raw;
	const messageId = msg.message_id ?? raw.message_id;
	const chatId = msg.chat_id ?? raw.chat_id;
	if (!messageId || !chatId) return void 0;
	const chatType = (msg.chat_type ?? raw.chat_type ?? "p2p") === "group" ? "group" : "p2p";
	const msgType = msgTypeOf(msg.message_type ?? raw.message_type);
	const senderOpenId = raw.sender?.sender_id?.open_id ?? raw.operator?.operator_id?.open_id ?? "unknown";
	const mentions = (msg.mentions ?? []).map((m) => m.id?.open_id ?? m.id?.user_id ?? m.name ?? "").filter(Boolean);
	return {
		messageId,
		chatId,
		chatType,
		chatMode: chatModeFor({
			chatType,
			mentionedBot: opts.mentionedBot ?? (opts.botOpenId !== void 0 ? mentions.includes(opts.botOpenId) : mentions.length > 0),
			groupPolicy: opts.groupPolicy ?? (chatType === "group" ? "mention" : "open")
		}),
		senderOpenId,
		msgType,
		content: msg.content ?? raw.content ?? "",
		text: msgType === "image" ? "[图片]" : msgType === "file" ? "[文件]" : pickText(msg.content ?? raw.content, msgType),
		rootId: msg.root_id ?? raw.root_id,
		parentId: msg.parent_id ?? raw.parent_id,
		threadId: msg.thread_id ?? raw.thread_id,
		mentions,
		timestamp: Number(msg.create_time ?? raw.create_time ?? Date.now())
	};
}
/** Event name constants. */
const EVENT_MESSAGE = "im.message.receive_v1";
const EVENT_CARD_ACTION = "card.action.trigger";
function createTransport(deps) {
	let started = false;
	let wsReadyFlag = false;
	let botOpenId;
	const normalize = deps.normalize ?? normalizeInbound;
	const client = () => deps.getClient();
	async function handleEvent(event, data) {
		deps.onEvent?.(event, data);
		if (event !== "im.message.receive_v1") return;
		const msg = normalize(data, { botOpenId });
		if (!msg) return;
		try {
			await deps.onMessage(msg);
		} catch (err) {
			deps.logger?.error(`onMessage failed: ${String(err)}`);
		}
	}
	return {
		async start() {
			if (started) return;
			started = true;
			const c = client();
			if (c.on) {
				c.on(EVENT_MESSAGE, (data) => void handleEvent(EVENT_MESSAGE, data));
				c.on(EVENT_CARD_ACTION, (data) => void handleEvent(EVENT_CARD_ACTION, data));
			}
			try {
				botOpenId = (await c.getBotInfo?.())?.open_id;
			} catch {}
			try {
				await c.ws?.start?.();
				wsReadyFlag = true;
			} catch (err) {
				deps.logger?.error(`ws start failed: ${String(err)}`);
				wsReadyFlag = false;
			}
		},
		async stop() {
			started = false;
			wsReadyFlag = false;
			try {
				await client().ws?.stop?.();
			} catch {}
		},
		isConnected: () => started && wsReadyFlag,
		wsReady: () => wsReadyFlag,
		async probe() {
			try {
				const bot = await client().getBotInfo?.();
				if (bot?.open_id) botOpenId = bot.open_id;
				return true;
			} catch {
				return false;
			}
		},
		botOpenId: () => botOpenId,
		async downloadResource(params) {
			const c = client();
			if (!c.downloadResource) throw new Error("lark client does not support downloadResource");
			return c.downloadResource(params);
		}
	};
}
/**
* Extract an upload key from a Feishu SDK upload response, tolerating BOTH
* the real top-level shape ({file_key}) and the legacy nested shape
* ({data:{file_key}}) — pi-feishu-link 2026-08-14 real-SDK fix.
*/
function extractUploadKey(res, key) {
	if (!res || typeof res !== "object") return void 0;
	const r = res;
	const direct = r[key];
	if (typeof direct === "string" && direct.length > 0) return direct;
	const nested = r.data?.[key];
	return typeof nested === "string" && nested.length > 0 ? nested : void 0;
}
export { createTransport, extractUploadKey };
