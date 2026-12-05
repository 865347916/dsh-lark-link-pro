import { randomUUID } from "node:crypto";
function createEventForwarder(deps) {
	const state = /* @__PURE__ */ new Map();
	const emptyState = () => ({
		acc: "",
		lastFlushAt: Date.now(),
		hasOutput: false,
		rescueIssued: false,
		doneIssued: false,
		summaryIssued: false
	});
	const routeRefFor = (route) => ({
		sessionKey: route.sessionKey,
		chatId: route.chatId,
		chatType: route.chatType,
		threadMessageId: route.threadMessageId,
		// 1.0.20: 引用回复目标（未登记 root）也要跟着 route 走，outbox 重试时才不会丢落点。
		...(route.quoteMessageId ? { quoteMessageId: route.quoteMessageId } : {})
	});
	async function onSessionEvent(sessionKey, event) {
		const route = deps.routeFor(sessionKey);
		if (!route) return;
		const st = state.get(sessionKey) ?? emptyState();
		state.set(sessionKey, st);
		switch (event.type) {
			case "turn/start":
				st.hasOutput = false;
				st.rescueIssued = false;
				st.doneIssued = false;
				st.summaryIssued = false;
				st.acc = "";
				st.stream = void 0;
				break;
			case "assistant/chunk": {
				const { streamingEnabled } = deps.cfg();
				if (!streamingEnabled) return;
				st.acc += event.text;
				if (!st.stream || st.stream.disposed) {
					const stream = deps.streamFor(sessionKey)?.ensureStream();
					if (stream && !stream.disposed) st.stream = stream;
				}
				if (st.stream && !st.stream.disposed) await st.stream.patch(event.text);
				break;
			}
			case "assistant/message": {
				const text = st.acc.length > event.text.length ? st.acc : event.text;
				st.acc = "";
				if (!text || text.trim() === "" || text === "No response.") return;
				st.hasOutput = true;
				if (st.stream && !st.stream.disposed) try {
					if (!await st.stream.finalize(text)) throw new Error("CardKit finalize returned empty cardId");
					st.stream = void 0;
					deps.onDelivered?.(sessionKey);
					return;
				} catch {
					st.stream = void 0;
				}
				await deps.outbox.enqueue({
					dedupeKey: event.messageId ? `${sessionKey}:assistant:msg:${event.messageId}` : `${sessionKey}:assistant:${text.length}:${Date.now()}`,
					laneKey: sessionKey,
					route: routeRefFor(route),
					kind: "assistant-output",
					payload: {
						kind: "text",
						text
					}
				});
				deps.onDelivered?.(sessionKey);
				break;
			}
			case "turn/end": {
				st.acc = "";
				if (st.stream) {
					try {
						await st.stream.finalize("");
					} catch {}
					st.stream = void 0;
				}
				const rescue = (event.finalText ?? "").trim() !== "" ? event.finalText : "";
				if (!st.hasOutput && !st.rescueIssued && rescue && rescue !== "No response.") {
					st.rescueIssued = true;
					try {
						await deps.outbox.enqueue({
							dedupeKey: `${sessionKey}:rescue:${rescue.length}:${Date.now()}`,
							laneKey: sessionKey,
							route: routeRefFor(route),
							kind: "assistant-output",
							payload: {
								kind: "text",
								text: rescue
							}
						});
						st.hasOutput = true;
						deps.onDelivered?.(sessionKey);
					} catch {}
				}
				const target = deps.streamFor(sessionKey);
				if (target && st.hasOutput && !st.doneIssued) {
					st.doneIssued = true;
					await target.markDone();
				}
				// 1.0.26 双发：本轮有输出时，同时在根会话（dm:<chatId> 主窗口）发一张跳转话题的摘要卡。
				if (st.hasOutput && !st.summaryIssued) {
					st.summaryIssued = true;
					await deps.notifyRootSummary?.(sessionKey);
				}
				break;
			}
		}
	}
	async function finalizeSession(sessionKey) {
		const st = state.get(sessionKey);
		if (!st) return;
		if (st.acc.length > 0 && st.hasOutput === false) {
			const route = deps.routeFor(sessionKey);
			if (route) await deps.outbox.enqueue({
				dedupeKey: `${sessionKey}:finalize:${Date.now()}`,
				laneKey: sessionKey,
				route: routeRefFor(route),
				kind: "assistant-output",
				payload: {
					kind: "text",
					text: st.acc
				}
			});
		}
		if (st.stream) {
			try {
				await st.stream.finalize("");
			} catch {}
			st.stream = void 0;
		}
		state.delete(sessionKey);
	}
	return {
		onSessionEvent,
		finalizeSession
	};
}
/** element_id of the single markdown element (1–20 chars per API rules). */
const STREAM_ELEMENT_ID = "stream_md";
/** Safety valve: stop patching beyond this many API calls; finalize covers it. */
const MAX_STREAM_PATCHES = 400;
function createCardKitStream(opts) {
	let cardId;
	let seq = 0;
	let lastPatchAt = 0;
	let patchCount = 0;
	let disposed = false;
	let inFlight = false;
	let backoffUntil = 0;
	let acc = "";
	const now = opts.now ?? Date.now;
	const minInterval = opts.minPushIntervalMs ?? opts.printFrequencyMs ?? 800;
	const nextSeq = () => {
		seq += 1;
		return seq;
	};
	/** 1.0.20: 流式卡顶部标出所属会话（「会话名 · 短 id」），一眼看出这条回复属于哪个会话。 */
	const headerOf = (card) => opts.header ? { header: { title: { tag: "plain_text", content: card } } } : {};
	const cardJson = (text, streaming) => JSON.stringify({
		schema: "2.0",
		config: {
			update_multi: true,
			...streaming ? {
				streaming_mode: true,
				streaming_config: {
					print_frequency_ms: { default: opts.printFrequencyMs ?? 120 },
					print_step: { default: opts.printStep ?? 3 },
					print_strategy: "fast"
				}
			} : { streaming_mode: false }
		},
		...headerOf(opts.header),
		body: { elements: [{
			tag: "markdown",
			content: text || " ",
			element_id: STREAM_ELEMENT_ID
		}] }
	});
	const createPayload = (text, streaming) => ({
		type: "card_json",
		data: cardJson(text, streaming)
	});
	const extractCardId = (res) => res?.card_id ?? res?.data?.card_id;
	return {
		get cardId() {
			return cardId ?? "";
		},
		get disposed() {
			return disposed;
		},
		async patch(text) {
			if (disposed) return;
			acc += text;
			if (cardId === void 0) {
				if (inFlight) return;
				inFlight = true;
				try {
					const created = await opts.api.createCard(createPayload(acc || " ", true));
					cardId = extractCardId(created);
					if (!cardId) throw new Error("CardKit create returned no card_id");
					await opts.api.deliverCard(cardId);
					patchCount++;
					lastPatchAt = now();
				} catch (err) {
					opts.onError?.(err);
					disposed = true;
					return;
				} finally {
					inFlight = false;
				}
				return;
			}
			if (inFlight) return;
			if (patchCount >= MAX_STREAM_PATCHES) return;
			const currentTime = now();
			if (currentTime < backoffUntil) return;
			if (currentTime - lastPatchAt < minInterval) return;
			inFlight = true;
			lastPatchAt = currentTime;
			try {
				await opts.api.streamText(cardId, STREAM_ELEMENT_ID, {
					content: acc,
					sequence: nextSeq(),
					uuid: randomUUID()
				});
				patchCount++;
			} catch (err) {
				const errStr = String(err);
				if (errStr.includes("230020") || errStr.includes("rate limit") || errStr.includes("429")) backoffUntil = now() + 1500;
				opts.onError?.(err);
			} finally {
				inFlight = false;
			}
		},
		async finalize(fullText) {
			if (disposed) {
				if (!cardId) throw new Error("CardKit stream handle was disposed (creation failed)");
				return cardId;
			}
			let waitCount = 0;
			while (inFlight && waitCount < 20) {
				await new Promise((r) => setTimeout(r, 50));
				waitCount++;
			}
			const text = fullText || acc;
			if (!cardId) try {
				const created = await opts.api.createCard(createPayload(text || " ", false));
				cardId = extractCardId(created);
				if (!cardId) throw new Error("CardKit create returned no card_id");
				await opts.api.deliverCard(cardId);
				disposed = true;
				return cardId;
			} catch (err) {
				opts.onError?.(err);
				disposed = true;
				throw err;
			}
			const id = cardId;
			try {
				await opts.api.patchSettings(id, {
					settings: JSON.stringify({ config: { streaming_mode: false } }),
					sequence: nextSeq(),
					uuid: randomUUID()
				});
			} catch (err) {
				opts.onError?.(err);
			}
			try {
				await opts.api.updateCard(id, {
					card: {
						type: "card_json",
						data: cardJson(text || " ", false)
					},
					sequence: nextSeq(),
					uuid: randomUUID()
				});
			} catch (err) {
				const errStr = String(err);
				if (errStr.includes("230020") || errStr.includes("rate limit") || errStr.includes("429")) {
					await new Promise((r) => setTimeout(r, 600));
					try {
						await opts.api.updateCard(id, {
							card: {
								type: "card_json",
								data: cardJson(text || " ", false)
							},
							sequence: nextSeq(),
							uuid: randomUUID()
						});
						disposed = true;
						return id;
					} catch (retryErr) {
						opts.onError?.(retryErr);
						disposed = true;
						throw retryErr;
					}
				}
				opts.onError?.(err);
				disposed = true;
				throw err;
			}
			disposed = true;
			return id;
		}
	};
}
export { createCardKitStream, createEventForwarder };
