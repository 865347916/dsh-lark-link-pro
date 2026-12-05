/**
* Keep only the fields worth persisting. The registration service omits
* fields it has no value for, and `user_info` itself is optional, so an
* all-empty payload normalizes to undefined instead of an empty object.
*/
function normalizeUserInfo(raw) {
	if (!raw) return void 0;
	const out = {};
	if (typeof raw.open_id === "string" && raw.open_id !== "") out.open_id = raw.open_id;
	if (raw.tenant_brand === "feishu" || raw.tenant_brand === "lark") out.tenant_brand = raw.tenant_brand;
	return out.open_id !== void 0 || out.tenant_brand !== void 0 ? out : void 0;
}
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
function isValidRef(ref) {
	return REF_PATTERN.test(ref);
}
/** Parse the stored JSON blob into credentials; undefined if absent/malformed. */
function parseCredentials(raw) {
	if (!raw) return void 0;
	try {
		const parsed = JSON.parse(raw);
		if (parsed.appId && parsed.appSecret) {
			const out = {
				appId: parsed.appId,
				appSecret: parsed.appSecret,
				domain: parsed.domain === "lark" ? "lark" : "feishu"
			};
			const userInfo = normalizeUserInfo(parsed.userInfo);
			if (userInfo) out.userInfo = userInfo;
			return out;
		}
	} catch {}
}
async function resolveCredentials(store, ref) {
	return parseCredentials((await store.resolve(ref))?.value);
}
async function persistCredentials(store, ref, creds) {
	if (!isValidRef(ref)) throw new TypeError(`credential ref "${ref}" must match ${String(REF_PATTERN)}`);
	await store.set(ref, JSON.stringify(creds));
}
async function clearCredentials(store, ref) {
	await store.unset(ref);
}
/** Default loader: dynamic import of the real SDK (kept out of test paths). */
const defaultSdkLoader = async () => await import("@larksuiteoapi/node-sdk");
/**
* Build a FeishuClientLike backed by the real SDK. Event handlers attach via
* `.on()` (forwarded to the EventDispatcher); `ws.start()` boots the WSClient
* with that dispatcher; send/probe/upload calls translate to SDK shapes.
*/
async function buildLarkClient(opts) {
	const sdk = await (opts.sdkLoader ?? defaultSdkLoader)();
	const domain = opts.domain === "lark" ? sdk.Domain.Lark : sdk.Domain.Feishu;
	const dh = sdk.defaultHttpInstance;
	if (dh?.defaults) dh.defaults.proxy = false;
	const clientOpts = {
		appId: opts.appId,
		appSecret: opts.appSecret,
		appType: sdk.AppType.SelfBuild,
		domain,
		loggerLevel: sdk.LoggerLevel.error
	};
	const sdkClient = new sdk.Client(clientOpts);
	const dispatcher = new sdk.EventDispatcher({ loggerLevel: sdk.LoggerLevel.error });
	const wsClient = new sdk.WSClient(clientOpts);
	/** 1.0.15: 回复某条消息（reply_in_thread 时落进该消息所在话题/以它为根新建话题）。 */
	const sendReply = async (params) => {
		const p = params;
		return sdkClient.im.message.reply({
			path: { message_id: p.message_id },
			data: {
				msg_type: p.msg_type,
				content: p.content,
				reply_in_thread: p.replyInThread === true
			}
		});
	};
	/** 1.0.16: SDK 1.76.0 的 WSClient 只有 close()，没有 stop() —— 旧实现是静默 no-op，连接永不关闭。 */
	const stopWsClient = async (force = true) => {
		try {
			const anyWs = wsClient as any;
			if (typeof anyWs.stop === "function") {
				await anyWs.stop();
				return;
			}
			if (typeof anyWs.close === "function") {
				anyWs.close({ force });
				return;
			}
			if (typeof anyWs.disconnect === "function") anyWs.disconnect();
		} catch (err) {
			opts.logger?.error(`wsClient stop failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	};
	return {
		on(event, handler) {
			dispatcher.register({ [event]: handler });
		},
		ws: {
			async start() {
				await stopWsClient(true);
				try {
					await wsClient.start({ eventDispatcher: dispatcher });
				} catch (err) {
					opts.logger?.error(`wsClient.start failed: ${err instanceof Error ? err.message : String(err)}`);
				}
			},
			async stop() {
				await stopWsClient(true);
			}
		},
		async getBotInfo() {
			const res = await sdkClient.request({
				url: "/open-apis/bot/v3/info",
				method: "GET"
			});
			const bot = res?.bot ?? (res?.data)?.bot;
			return {
				open_id: bot?.open_id ?? (res?.data)?.open_id,
				name: bot?.app_name
			};
		},
		async sendMessage(params) {
			const p = params;
			return sdkClient.im.message.create({
				params: { receive_id_type: p.receive_id_type },
				data: p.params
			});
		},
		async replyMessage(params) {
			return sendReply(params);
		},
		async addReaction(params) {
			const p = params;
			return sdkClient.im.messageReaction.create({
				path: { message_id: p.message_id },
				data: { reaction_type: { emoji_type: p.emoji_type } }
			});
		},
		async listMessages(params) {
			const p = params;
			const res = await sdkClient.im.message.list({ params: {
				...p,
				page_size: 50
			} });
			return { items: (res?.items ?? (res?.data)?.items ?? []).map((i) => ({
				message_id: i.message_id,
				create_time: i.create_time
			})) };
		},
		/** 1.0.26 双发：取消息所属话题 id（thread_id，形如 omt_xxx）；话题根消息取一次即可缓存到 route。 */
		async getMessageThreadId(messageId) {
			const res = await sdkClient.request({
				url: `/open-apis/im/v1/messages/${messageId}`,
				method: "GET"
			});
			const item = (res?.data?.items ?? res?.items ?? [])[0];
			return item?.thread_id ?? res?.data?.thread_id ?? res?.thread_id ?? "";
		},
		async uploadFile(params) {
			const p = params;
			const fileType = {
				pdf: "pdf",
				doc: "doc",
				docx: "doc",
				xls: "xls",
				xlsx: "xls",
				ppt: "ppt",
				pptx: "ppt",
				mp4: "mp4",
				opus: "opus"
			}[(p.file_name ?? "").split(".").pop()?.toLowerCase() ?? ""] ?? "stream";
			return sdkClient.im.file.create({ data: {
				file_type: fileType,
				file_name: p.file_name ?? "file",
				file: p.file
			} });
		},
		async uploadImage(params) {
			const p = params;
			return sdkClient.im.image.create({ data: {
				image_type: "message",
				image: p.image
			} });
		},
		async downloadResource(params) {
			const p = params;
			const mr = sdkClient.im?.messageResource;
			let stream;
			if (mr?.get) stream = (await mr.get({
				path: {
					message_id: p.messageId,
					file_key: p.fileKey
				},
				params: { type: p.type }
			}))?.getReadableStream?.();
			else {
				const res = await sdkClient.request({
					url: `/open-apis/im/v1/messages/${p.messageId}/resources/${p.fileKey}`,
					method: "GET",
					params: { type: p.type },
					responseType: "stream"
				});
				stream = res?.getReadableStream?.() ?? res?.data;
			}
			if (!stream) throw new Error(`downloadResource: no stream for ${p.fileKey}`);
			const chunks = [];
			for await (const chunk of stream) chunks.push(Buffer.from(chunk));
			return Buffer.concat(chunks);
		},
		async cardkitCreateCard(payload) {
			return await sdkClient.request({
				url: "/open-apis/cardkit/v1/cards",
				method: "POST",
				data: payload
			});
		},
		async cardkitDeliverCard(params) {
			const p = params;
			const content = JSON.stringify({
				type: "card",
				data: { card_id: p.cardId }
			});
			/** 1.0.15: 有话题根就 reply 进话题，否则保持原顶层 create。 */
			if (p.threadMessageId) return sendReply({
				message_id: p.threadMessageId,
				msg_type: "interactive",
				content,
				replyInThread: true
			});
			return sdkClient.im.message.create({
				params: { receive_id_type: p.chatId.startsWith("oc_") ? "chat_id" : "open_id" },
				data: {
					receive_id: p.chatId,
					msg_type: "interactive",
					content
				}
			});
		},
		async cardkitStreamText(cardId, elementId, body) {
			return sdkClient.request({
				url: `/open-apis/cardkit/v1/cards/${cardId}/elements/${elementId}/content`,
				method: "PUT",
				data: body
			});
		},
		async cardkitPatchSettings(cardId, body) {
			return sdkClient.request({
				url: `/open-apis/cardkit/v1/cards/${cardId}/settings`,
				method: "PATCH",
				data: body
			});
		},
		async cardkitUpdateCard(cardId, body) {
			return sdkClient.request({
				url: `/open-apis/cardkit/v1/cards/${cardId}`,
				method: "PUT",
				data: body
			});
		}
	};
}
export { buildLarkClient, clearCredentials, normalizeUserInfo, persistCredentials, resolveCredentials };
