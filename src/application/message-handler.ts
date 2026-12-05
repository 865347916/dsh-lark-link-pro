import { createReactionPicker } from "../common/reactions";
import { isInactiveCtxError } from "../common/inactive-ctx";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
/**
* Make a user-provided filename safe on EVERY platform we may run on
* (Linux/macOS/Windows — the bridge is cross-platform by design):
* - Windows forbids <>:"/\\|?* and trailing dots/spaces;
* - control characters confuse shells and terminals everywhere;
* - macOS screenshot names contain ":" (invalid on Windows) — a file written
*   with such a name on one OS becomes unreadable/unmovable when the state
*   dir lives on a share synced to another.
* CJK/unicode content itself is kept; only separators/reserved chars go.
*/
function sanitizeAttachmentName(name) {
	const trimmed = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]$/, "_").slice(0, 200);
	return trimmed.length > 0 ? trimmed : "feishu-attachment";
}
/** Sniff image media type from magic bytes (feishu im resources are raw). */
function sniffImageType(buf) {
	if (buf.length >= 8 && buf[0] === 137 && buf[1] === 80) return "image/png";
	if (buf.length >= 3 && buf[0] === 255 && buf[1] === 216) return "image/jpeg";
	if (buf.length >= 12 && buf.slice(0, 4).every((b, i) => b === [
		82,
		73,
		70,
		70
	][i]) && buf.slice(8, 12).every((b, i) => b === [
		87,
		69,
		66,
		80
	][i])) return "image/webp";
	if (buf.length >= 6 && buf[0] === 71 && buf[1] === 73) return "image/gif";
	return "image/png";
}
/** File extension (including dot) for an image media type. */
function imgExt(m) {
	switch (m) {
		case "image/png": return ".png";
		case "image/webp": return ".webp";
		case "image/gif": return ".gif";
		default: return ".jpg";
	}
}
/**
* Resolve inbound Feishu attachments (M6): image → download → attachment
* store (ImageBlock for the visual model); file → download → bounded text
* extraction. Post (rich text) messages carry images INLINE as
* `{tag:"img", image_key}` elements — every one is extracted and resolved.
* Failures degrade to text-only (never drop the message).
*/
async function resolveInboundAttachments(msg, ctx, inboundDir) {
	const out = [];
	if (!msg.messageId) return out;
	try {
		if (msg.msgType === "post") {
			const parsed = JSON.parse(msg.content ?? "{}");
			const keys = [];
			const pushImgKeys = (elements) => {
				if (!Array.isArray(elements)) return;
				for (const e of elements) {
					const el = e;
					if (el?.tag === "img" && typeof el.image_key === "string") keys.push(el.image_key);
				}
			};
			const content = parsed.content;
			const paragraphs = content?.paragraphs;
			if (Array.isArray(paragraphs)) for (const p of paragraphs) pushImgKeys(p?.elements);
			else if (Array.isArray(content)) for (const line of content) if (Array.isArray(line)) pushImgKeys(line);
			else pushImgKeys([line]);
			const unique = [...new Set(keys)];
			for (const key of unique) {
				const one = await resolveOneImage(msg, ctx, inboundDir, key);
				if (one) out.push(one);
			}
			return out;
		}
		if (msg.msgType === "image") {
			const parsed = JSON.parse(msg.content ?? "{}");
			if (parsed.image_key) {
				const one = await resolveOneImage(msg, ctx, inboundDir, parsed.image_key);
				if (one) out.push(one);
			}
		} else if (msg.msgType === "file") {
			const parsed = JSON.parse(msg.content ?? "{}");
			const key = parsed.file_key;
			const name = parsed.file_name ?? "附件";
			if (key && ctx.transport) {
				const buf = await ctx.transport.downloadResource({
					messageId: msg.messageId,
					fileKey: key,
					type: "file"
				});
				if (buf && buf.length > 0) {
					let localPath;
					if (inboundDir) try {
						mkdirSync(join(inboundDir, "media"), { recursive: true });
						const path = join(inboundDir, "media", `feishu-${sanitizeAttachmentName(msg.messageId)}-${Date.now()}-${sanitizeAttachmentName(name)}`);
						writeFileSync(path, buf);
						localPath = path;
					} catch (err) {
						ctx.logger.warn(`inbound file persist failed: ${err instanceof Error ? err.message : String(err)}`);
					}
					out.push({
						path: localPath ?? "feishu://file",
						kind: "file",
						name
					});
					if (buf.length <= 15e4) {
						const text = buf.toString("utf8");
						if (text && !text.includes("�")) out.push({
							path: "feishu://file-text",
							kind: "file",
							name: `${name} 内容提取`,
							textPreview: text
						});
					}
				}
			}
		}
	} catch (err) {
		ctx.logger.warn(`inbound attachment resolve failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	return out;
}
/**
* Shared per-image resolution (image message + post-embedded img elements):
* download → persist a real local file → save into the DSH attachment store
* (ImageBlock ref). Returns undefined on any failure (degrade, never drop).
*/
async function resolveOneImage(msg, ctx, inboundDir, imageKey) {
	if (!ctx.transport) return void 0;
	const buf = await ctx.transport.downloadResource({
		messageId: msg.messageId,
		fileKey: imageKey,
		type: "image"
	});
	if (!buf || buf.length === 0) return void 0;
	let localPath;
	if (inboundDir) try {
		const ext = imgExt(sniffImageType(buf));
		const name = `feishu-${sanitizeAttachmentName(msg.messageId)}-${sanitizeAttachmentName(imageKey.slice(-8))}${ext}`;
		mkdirSync(join(inboundDir, "media"), { recursive: true });
		const path = join(inboundDir, "media", name);
		writeFileSync(path, buf);
		localPath = path;
	} catch (err) {
		ctx.logger.warn(`inbound image persist failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	const attach = {
		path: localPath ?? "feishu://image",
		kind: "image",
		name: localPath ?? "feishu-image"
	};
	const store = ctx.attachments;
	if (store?.saveImage) try {
		attach.imageRef = await store.saveImage({
			data: buf,
			mediaType: sniffImageType(buf),
			name: attach.name
		});
	} catch (err) {
		ctx.logger.warn(`inbound image saveImage failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	return attach;
}
function createMessageHandler(deps) {
	const logger = deps.ctx.logger;
	// 1.0.18: 失联提示每个聊天只发一次；该聊天后来有一条消息正常处理就清掉，下次失联再提示。
	const inactiveNotified = new Set();
	async function handle(msg, compensated) {
		if (!compensated && !deps.dedupe.add(msg.messageId)) {
			logger.info(`drop: duplicate ${msg.messageId}`);
			return "dropped";
		}
		const allowlist = deps.allowlist();
		if (allowlist.length > 0 && !allowlist.includes(msg.senderOpenId)) {
			logger.info(`drop: sender ${msg.senderOpenId} not in allowlist`);
			return "dropped";
		}
		if (!deps.groupTrigger.shouldTrigger(msg)) {
			logger.info(`drop: group policy for ${msg.chatId}`);
			return "dropped";
		}
		const reactions = deps.ctx.cfg().reactions;
		if (reactions.enabled) {
			const pick = createReactionPicker(reactions.pool, reactions.done).pickRandom();
			if (pick) try {
				await deps.ctx.sender?.addReaction(msg.messageId, pick);
			} catch {
				logger.warn(`receipt reaction failed for ${msg.messageId}`);
			}
		}
		if (await deps.commands.route(msg) === "agent") {
			const cm = deps.ctx.conversations;
			if (!cm) {
				logger.error("message dropped: conversations not assembled (late wiring?)");
				return "dropped";
			}
			// 1.0.21: 点了「新会话」后，主窗口的第一条消息自己当话题根（懒建，避免先留一个空话题）。
			deps.autoThreadFor?.(msg);
			// 1.0.29 兜底：该单聊已经自动建过话题（autoThreadFor 不会再建），这条主窗口消息再往下走就会被
			// ensureAgent 建成一个用户在飞书里看不到对应关系的新会话。先在根会话回一张「发到哪个话题」的选择卡
			// 并把消息暂存在内存里（routePick 自己管超时/重放），没人选就作废。
			if (deps.routePick && await deps.routePick(msg, (m) => resolveInboundAttachments(m, deps.ctx, deps.inboundDir))) return "dropped";
			const sessionKey = cm.keyFor(msg);
			// 1.0.20（方案③）: rootId 命中本地登记的固定话题才把出站落进该话题；
			// 用户手动引用回复（root 未登记）只把答复落回被引用的那条消息，不建 :r: 键、不换会话。
			const threadMessageId = deps.ctx.threadRootFor?.(msg) || void 0;
			const quoteMessageId = threadMessageId ? void 0 : deps.ctx.quoteRootFor?.(msg) || void 0;
			// 1.0.20: 入站判据诊断（只打三个布尔与算出的会话键，不打印消息内容）。
			logger.info(`inbound route: root=${Boolean(msg.rootId)} thread=${Boolean(msg.threadId)} parent=${Boolean(msg.parentId)} sk=${sessionKey}`);
			deps.ctx.router?.upsert({
				sessionKey,
				chatId: msg.chatId,
				chatType: msg.chatType,
				lastMessageId: msg.messageId,
				threadMessageId,
				...(quoteMessageId ? { quoteMessageId } : {}),
				updatedAt: Date.now()
			});
			const attachments = await resolveInboundAttachments(msg, deps.ctx, deps.inboundDir);
			if ((msg.msgType === "text" || (msg.text ?? "").trim() !== "") && !compensated && deps.wal) try {
				deps.wal.accept({
					messageId: msg.messageId,
					sessionKey,
					chatId: msg.chatId,
					chatType: msg.chatType,
					senderOpenId: msg.senderOpenId,
					// 1.0.20: 补存 rootId / 引用目标，replay 才能还原话题归属与引用落点。
					rootId: msg.rootId || "",
					quoteMessageId: quoteMessageId || "",
					text: (msg.text ?? msg.content ?? "").slice(0, 8e3)
				});
			} catch (err) {
				logger.warn(`inbound-wal accept failed: ${err instanceof Error ? err.message : String(err)}`);
			}
			try {
				await cm.handleMessage(msg, attachments);
				inactiveNotified.delete(msg.chatId);
			} catch (err) {
				logger.error(`conversation handling failed: ${String(err)}`);
				// DSH 重启 / 插件实例切换的窗口期：旧实例的 ctx 已被 dispose，
				// 取 "agents" 等表服务会抛 "inactive context"。消息已进 WAL（上面 accept），
				// 这里明确告知用户，避免这条消息看起来凭空消失。
				// 1.0.17: 判定收敛到 isInactiveCtxError（结构化 code 优先，文本兜底），
				// 与 /sessions、/resume 的降级回执共用同一判据，不产生两套提示。
				// 1.0.18: 直接让用户完全重启 DSH（插件页热启停会被 HMR 嵌套缺陷拒掉），
				// 同一聊天只提示一次，避免每次丢消息都刷一条。
				if (isInactiveCtxError(err) && !inactiveNotified.has(msg.chatId)) {
					inactiveNotified.add(msg.chatId);
					try {
						await deps.ctx.sender?.sendText(msg.chatId, "桥接实例正在重启，这条消息没处理；已留在重发队列，重启后发 /lark replay 可补发。若一直这样，请完全退出并重启 DSH 桌面端。", {
							sessionKey: deps.ctx.conversationKeyFor(msg),
							threadMessageId: deps.ctx.threadRootFor?.(msg) ?? ""
						});
					} catch {}
				}
				return "dropped";
			}
		}
		if (compensated) deps.onReinjected?.(msg);
		return "processed";
	}
	return {
		async handleInbound(msg) {
			return handle(msg, false);
		},
		async handleCompensated(msg) {
			await handle(msg, true);
		}
	};
}
export { createMessageHandler };
