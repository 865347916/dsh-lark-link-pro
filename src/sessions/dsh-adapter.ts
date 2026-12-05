import { normalizeAgentPreset, resolveAgentPresetId } from "../common/config";
import { basename } from "node:path";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { installModelSelection } from "@deepseek-ai/dsh-agent";
import { createInactiveCtxError, dshService, isInactiveCtxError } from "../common/inactive-ctx";
/**
* Resolve the DSH agent-preset id for a conversation: per-conversation
* override → bridge config → DSH desktop default → `ptc`.
*/
function resolveAgentPreset(key, deps, presetOverrides, service) {
	return resolveAgentPresetId(service, presetOverrides.get(key), deps.preset?.(key));
}
function textOf(blocks) {
	return (blocks ?? []).filter((b) => b.type === "text" && b.text !== void 0).map((b) => b.text).join("");
}
function toSessionEventOut(ev) {
	const raw = ev;
	switch (raw.type) {
		case "turn/start": return { type: "turn/start" };
		case "assistant/chunk": {
			const c = raw.data?.chunk;
			if (c?.type === "text-delta") return {
				type: "assistant/chunk",
				text: c.text
			};
			return;
		}
		case "assistant/message": return {
			type: "assistant/message",
			text: textOf(raw.data?.message?.content),
			messageId: typeof raw.data?.message?.id === "string" ? raw.data.message.id : void 0
		};
		case "turn/end": return {
			type: "turn/end",
			reason: raw.data?.reason?.kind ?? "done"
		};
		case "tool/call": return {
			type: "tool/call",
			name: raw.data?.name
		};
		case "tool/result": return {
			type: "tool/result",
			name: raw.data?.message?.content?.[0]?.type ?? "?",
			error: raw.data?.error
		};
		case "todo/write": {
			const d = raw.data;
			if (Array.isArray(d?.todos)) return {
				type: "todo/write",
				todos: d.todos
			};
			if (Array.isArray(raw.data)) return {
				type: "todo/write",
				todos: raw.data
			};
			return;
		}
		case "goal/change": {
			const d = raw.data;
			const target = d?.goal ?? d;
			if (target && typeof target.id === "string" && typeof target.objective === "string") return {
				type: "goal/change",
				goal: {
					id: target.id,
					revision: typeof target.revision === "number" ? target.revision : 1,
					objective: target.objective,
					phase: target.phase || "active",
					roundsStarted: typeof d.roundsStarted === "number" ? d.roundsStarted : typeof target.roundsStarted === "number" ? target.roundsStarted : 0,
					maxGoalRounds: typeof target.maxGoalRounds === "number" ? target.maxGoalRounds : 256,
					blockedReason: target.blockedReason,
					createdAt: typeof d.createdAt === "number" ? d.createdAt : typeof target.createdAt === "number" ? target.createdAt : Date.now(),
					updatedAt: typeof d.updatedAt === "number" ? d.updatedAt : typeof target.updatedAt === "number" ? target.updatedAt : Date.now()
				}
			};
			if (d?.operation === "clear" && d.cleared) return {
				type: "goal/change",
				goal: {
					id: d.cleared.id,
					revision: d.cleared.revision,
					objective: "(目标已清除)",
					phase: "complete",
					roundsStarted: 0,
					maxGoalRounds: 0,
					createdAt: Date.now(),
					updatedAt: Date.now()
				}
			};
			return;
		}
		default: return;
	}
}
function isImageUnsupportedError(errText, errCode) {
	if (errCode === "UNSUPPORTED_CONTENT" && /image|vision|multimodal|content/i.test(errText)) return true;
	return /does not support image/i.test(errText) || /does not support .*image/i.test(errText) || /adapter does not support image/i.test(errText) || /model .* does not support image/i.test(errText) || /model does not support/i.test(errText) && /image|vision/i.test(errText) || /image (?:input|content) is not supported/i.test(errText) || /not support (?:image|images|vision|multimodal)/i.test(errText) || /unsupported (?:image|content|content_type)/i.test(errText) || /cannot represent .*image/i.test(errText) || /image.*requires the durable attachment service/i.test(errText) || /UNSUPPORTED_CONTENT/i.test(errText);
}
function createDshAdapter(deps) {
	const c = deps.ctx;
	/** 1.0.17: 一律走不抛错查找（本 ctx → root），不再用 Proxy 属性访问——失联实例上那会抛 inactive context。 */
	const svc = (name) => dshService(c, name);
	const selFor = (key) => {
		const ms = deps.modelSelection;
		if (!ms) return void 0;
		if ("currentFor" in ms) return ms.currentFor(key);
		return ms.current;
	};
	const tracked = /* @__PURE__ */ new Map();
	const keyBySession = /* @__PURE__ */ new Map();
	const listeners = /* @__PURE__ */ new Map();
	const disposers = /* @__PURE__ */ new Map();
	const lastAssistantText = /* @__PURE__ */ new Map();
	const ensureInFlight = /* @__PURE__ */ new Map();
	let runNonce = deps.runNonce ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const generations = /* @__PURE__ */ new Map();
	const bridgeKey = (key) => `${deps.sessionPrefix}:${key}:${runNonce}:${generations.get(key) ?? 0}`;
	const pendingResume = /* @__PURE__ */ new Map();
	const presetOverrides = /* @__PURE__ */ new Map();
	const imageUnsupportedKeys = /* @__PURE__ */ new Set();
	const imageUnsupportedModels = /* @__PURE__ */ new Set();
	const imageRetryGrace = /* @__PURE__ */ new Set();
	const pendingImageRetry = /* @__PURE__ */ new Map();
	/**
	* Thoroughly retire/evict any live agent or session matching targetSessionId from memory.
	* DSH session persistence requires targetSessionId to be completely absent from ctx.sessions
	* before agents.resume / sessionPersistence.prepare can execute.
	*/
	const releaseLiveSession = async (targetSessionId) => {
		for (const [k, t] of Array.from(tracked.entries())) if (t.handle.sessionId === targetSessionId) {
			disposers.get(k)?.();
			disposers.delete(k);
			listeners.delete(k);
			tracked.delete(k);
			keyBySession.delete(targetSessionId);
			try {
				await t.handle.dispose();
			} catch (err) {
				deps.logger?.warn?.(`releaseLiveSession: error disposing tracked handle for ${targetSessionId}: ${String(err)}`);
			}
		}
		const ownerKey = keyBySession.get(targetSessionId);
		if (ownerKey) {
			keyBySession.delete(targetSessionId);
			const t = tracked.get(ownerKey);
			if (t) {
				disposers.get(ownerKey)?.();
				disposers.delete(ownerKey);
				listeners.delete(ownerKey);
				tracked.delete(ownerKey);
				try {
					await t.handle.dispose();
				} catch {}
			}
		}
		try {
			const agentsRegistry = svc("agents");
			if (agentsRegistry) {
				const liveAgent = agentsRegistry.get?.(targetSessionId);
				if (liveAgent?.ctx) try {
					await (liveAgent.ctx.scope?.dispose?.() ?? liveAgent.ctx.dispose?.());
				} catch {}
				const list = agentsRegistry.list?.() ?? [];
				for (const a of list) if (a.id === targetSessionId || a.session?.id === targetSessionId) try {
					await (a.ctx?.scope?.dispose?.() ?? a.ctx?.dispose?.());
				} catch {}
				const agentStore = agentsRegistry.store;
				if (agentStore && agentStore.has(targetSessionId)) {
					const entry = agentStore.get(targetSessionId);
					try {
						await (entry?.agent?.ctx?.scope?.dispose?.() ?? entry?.agent?.ctx?.dispose?.());
					} catch {}
					try {
						entry?.detach?.();
					} catch {}
					agentStore.delete(targetSessionId);
				}
				if (agentsRegistry.agents && agentsRegistry.agents.has(targetSessionId)) agentsRegistry.agents.delete(targetSessionId);
				if (typeof agentsRegistry.delete === "function") try {
					agentsRegistry.delete(targetSessionId);
				} catch {}
			}
		} catch {}
		try {
			const sessionsRegistry = svc("sessions");
			if (sessionsRegistry?.store && sessionsRegistry.store.has(targetSessionId)) {
				const entry = sessionsRegistry.store.get(targetSessionId);
				try {
					entry?.detach?.();
				} catch {}
				sessionsRegistry.store.delete(targetSessionId);
			}
		} catch {}
		try {
			const persistence = svc("sessionPersistence");
			if (typeof persistence?.waitForRetirement === "function") await persistence.waitForRetirement(targetSessionId);
		} catch {}
		await new Promise((resolve) => setTimeout(resolve, 0));
	};
	/**
	* Adopt a live agent that ANOTHER component owns (the desktop GUI, another
	* plugin). DSH persists sessions with a single writer: when the GUI opens a
	* bridge session it holds the write handle, so resume() rejects with
	* SessionAlreadyOwnedError / "already owned by an active write handle".
	* Evicting it is neither possible (AgentRegistry.get returns a bare Agent
	* with no disposer) nor desirable (it would tear down the user's open tab).
	* Instead share the exact live agent so the conversation continues in the
	* SAME session instead of silently minting a fresh one (GH #16).
	*
	* The returned handle's dispose() is a deliberate no-op: the agent is not
	* bridge-owned, so bridge teardown / rotation / idle eviction must never
	* dispose it.
	*/
	const adoptLive = (targetSessionId) => {
		try {
			const reg = svc("agents");
			if (!reg) return void 0;
			let live;
			if (typeof reg.get === "function") live = reg.get(targetSessionId);
			if (!live && typeof reg.list === "function") live = reg.list().find((a) => {
				return a.session?.id === targetSessionId || a.id === targetSessionId;
			});
			if (!live) return void 0;
			deps.logger?.info(`ADOPTED live agent ${live.id} for ${targetSessionId} (owned elsewhere; bridge will not dispose it)`);
			return {
				agent: live,
				dispose: async () => {}
			};
		} catch (err) {
			deps.logger?.warn(`adoptLive failed for ${targetSessionId}: ${err instanceof Error ? err.message : String(err)}`);
			return;
		}
	};
	const rotateKey = (key) => {
		pendingImageRetry.delete(key);
		lastAssistantText.delete(key);
		runNonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
		generations.delete(key);
		presetOverrides.delete(key);
		deps.setActiveSessionId?.(key, void 0);
		const t = tracked.get(key);
		if (t) {
			disposers.get(key)?.();
			disposers.delete(key);
			listeners.delete(key);
			tracked.delete(key);
			const oldId = t.handle.sessionId;
			if (oldId) keyBySession.delete(oldId);
			try {
				t.handle.dispose();
			} catch {}
		}
	};
	async function ensureAgent(key) {
		const existing = tracked.get(key);
		if (existing) {
			existing.lastUsedAt = Date.now();
			return existing.handle;
		}
		const inFlight = ensureInFlight.get(key);
		if (inFlight) return inFlight.then((h) => {
			const t = tracked.get(key);
			if (t) t.lastUsedAt = Date.now();
			return h;
		});
		const p = (async () => {
			// 1.0.17: agents 是切换/新建会话的唯一入口服务。失联实例上 Proxy 属性访问会抛
			// inactive context；这里改成不抛错查找（本 ctx → root），两级都拿不到就抛结构化错误，
			// 由上层给用户可操作的降级提示，不让异常冒到 conversation handling failed。
			const agentsErrors = [];
			const agents = dshService(c, "agents", agentsErrors);
			if (!agents) throw createInactiveCtxError("agents", c, agentsErrors[0], deps.logger);
			const pending = pendingResume.get(key);
			let sessionId = pending?.sessionId ?? bridgeKey(key);
			let owned;
			const sel = selFor(key);
			const defaultModel = sel?.provider && sel.model ? sel : void 0;
			const agentOptions = defaultModel ? {
				provider: defaultModel.provider,
				model: defaultModel.model
			} : void 0;
			if (!defaultModel) deps.logger?.warn(`no model selection — bridge agent for ${key} has no provider/model; turns will fail unless one is supplied`);
			const setup = async (agentCtx) => {
				// 1.0.12: installModelSelection 只负责「模型变化时插切换通知」，选中模型本身走 agent.model.select。
				installModelSelection(agentCtx);
				const presets = svc("agentPresets");
				const resolvedPreset = resolveAgentPreset(key, deps, presetOverrides, presets);
				if (presets?.mount) {
					if (presets.list) try {
						const rows = await presets.list();
						if (rows.length > 0 && !rows.some((r) => r.id === resolvedPreset)) deps.logger?.warn(`agent preset "${resolvedPreset}" is not in the DSH roster (available: ${rows.map((r) => r.id).join(", ")}) — create/mount may fail`);
					} catch {}
					await presets.mount(agentCtx, resolvedPreset);
				}
				if (deps.askUserQuestion) {
					const askTool = defineTool({
						name: "ask_user_question",
						description: "Ask the user a concise question when you need confirmation, a choice, or missing information before proceeding. Send one or more questions, each with a stable id that will be echoed in the answer.",
						parameters: { questions: {
							type: "array",
							required: true,
							description: "Questions to ask the user before continuing.",
							items: {
								type: "object",
								additionalProperties: true,
								properties: {
									id: {
										type: "string",
										required: true,
										description: "Stable id for this question; echoed in the answer."
									},
									question: {
										type: "string",
										required: true,
										description: "The specific question to ask the user."
									},
									header: {
										type: "string",
										description: "Optional short heading for the question."
									},
									options: {
										type: "array",
										description: "Optional choices to show the user.",
										items: {
											type: "object",
											additionalProperties: true,
											properties: {
												label: {
													type: "string",
													required: true,
													description: "Short user-facing option label."
												},
												description: {
													type: "string",
													description: "One sentence explaining the tradeoff or impact."
												}
											}
										}
									},
									multi_select: {
										type: "boolean",
										description: "Whether the user may select more than one option. Defaults to false."
									}
								}
							}
						} },
						output: {
							schema: {
								type: "object",
								additionalProperties: false,
								properties: { answers: {
									type: "array",
									required: true,
									items: {
										type: "object",
										additionalProperties: false,
										properties: {
											id: {
												type: "string",
												required: true
											},
											selected: {
												type: "array",
												required: true,
												items: { type: "string" }
											},
											custom: { type: "string" }
										}
									}
								} }
							},
							render: (_args, value) => [{
								type: "text",
								text: JSON.stringify(value)
							}]
						},
						async execute(args, exec) {
							if (!deps.askUserQuestion) return { answers: [] };
							const questions = (args.questions ?? []).map((q) => ({
								id: q.id,
								question: q.question,
								...q.header !== void 0 ? { header: q.header } : {},
								...q.options !== void 0 ? { options: q.options } : {},
								...q.multi_select !== void 0 ? { multiSelect: q.multi_select } : {}
							}));
							const agentId = exec.agent?.id ?? "";
							return deps.askUserQuestion(questions, agentId);
						}
					});
					agentCtx.tools?.register?.(askTool);
				}
			};
			if (pending) {
				const adoptedPending = adoptLive(pending.sessionId);
				if (adoptedPending) {
					owned = adoptedPending;
					sessionId = pending.sessionId;
					deps.setActiveSessionId?.(key, sessionId);
				} else {
					await releaseLiveSession(pending.sessionId);
					try {
						owned = await agents.resume({
							resumeSessionId: pending.sessionId,
							...agentOptions ? { agentOptions } : {},
							setup
						});
						sessionId = pending.sessionId;
						deps.setActiveSessionId?.(key, sessionId);
					} catch (err) {
						if (isInactiveCtxError(err)) throw err;
						const adopted = adoptLive(pending.sessionId);
						if (adopted) {
							owned = adopted;
							sessionId = pending.sessionId;
							deps.setActiveSessionId?.(key, sessionId);
						} else throw new Error(`failed to resume session "${pending.sessionId}" for ${key}: ${err instanceof Error ? err.message : String(err)}`);
					}
				}
			} else {
				const activeId = deps.activeSessionId?.(key);
				let resumedOwned;
				if (activeId) {
					const adoptedActive = adoptLive(activeId);
					if (adoptedActive) {
						resumedOwned = adoptedActive;
						sessionId = activeId;
					} else try {
						await releaseLiveSession(activeId);
						resumedOwned = await agents.resume({
							resumeSessionId: activeId,
							...agentOptions ? { agentOptions } : {},
							setup
						});
						sessionId = activeId;
					} catch (err) {
						const adopted = adoptLive(activeId);
						if (adopted) {
							resumedOwned = adopted;
							sessionId = activeId;
						} else deps.logger?.warn(`failed to resume active session "${activeId}" for ${key}: ${err instanceof Error ? err.message : String(err)} — falling back to create fresh session`);
					}
				}
				if (resumedOwned) owned = resumedOwned;
				else {
					sessionId = bridgeKey(key);
					try {
						owned = await agents.create({
							sessionId,
							meta: {
								cwd: deps.cwd?.(key) ?? process.cwd(),
								agentPreset: resolveAgentPreset(key, deps, presetOverrides, svc("agentPresets"))
							},
							...agentOptions ? { agentOptions } : {},
							setup
						});
						deps.setActiveSessionId?.(key, sessionId);
					} catch (err) {
						if (isInactiveCtxError(err)) throw err;
						if (err instanceof Error && /already exists|already has a persisted log/i.test(err.message)) try {
							await releaseLiveSession(sessionId);
							owned = await agents.resume({
								resumeSessionId: sessionId,
								...agentOptions ? { agentOptions } : {},
								setup
							});
							deps.setActiveSessionId?.(key, sessionId);
						} catch (resumeErr) {
							deps.logger?.warn(`session id collision for ${key} and resume failed — minting fresh session: ${String(resumeErr)}`);
							runNonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
							const freshId = bridgeKey(key);
							try {
								owned = await agents.create({
									sessionId: freshId,
									meta: {
										cwd: deps.cwd?.(key) ?? process.cwd(),
										agentPreset: resolveAgentPreset(key, deps, presetOverrides, svc("agentPresets"))
									},
									...agentOptions ? { agentOptions } : {},
									setup
								});
								sessionId = freshId;
								deps.setActiveSessionId?.(key, sessionId);
							} catch (err2) {
								if (isInactiveCtxError(err2)) throw err2;
								throw new Error(`failed to mint fresh session for ${key} (was "${sessionId}"): ${err2 instanceof Error ? err2.message : String(err2)}`);
							}
						}
						else throw new Error(`failed to create DSH agent for ${key}: ${err instanceof Error ? err.message : String(err)}`);
					}
				}
			}
			if (!owned?.agent) throw new Error(`DSH agents.create returned no agent for ${key}`);
			const wsCwd = deps.cwd?.(key) ?? process.cwd();
			try {
				const workspaces = svc("workspaceRegistry");
				if (workspaces?.create) {
					const entity = await workspaces.create(wsCwd, basename(wsCwd));
					deps.logger?.info(`workspace create: ${wsCwd} (${entity ? "entity" : "none"})`);
					if (entity?.attachSession) {
						await entity.attachSession(sessionId);
						deps.logger?.info(`workspace attach: ${sessionId} -> ${wsCwd}`);
					} else deps.logger?.warn(`workspace attach skipped: entity has no attachSession (${wsCwd})`);
				} else deps.logger?.warn(`workspaceRegistry unavailable — session ${sessionId} will show under 未分组`);
			} catch (err) {
				deps.logger?.warn(`workspace create/attach failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
			}
			const agent = owned.agent;
			// 1.0.12: 恢复/沿用（resume、adopt 存活会话）时框架优先用会话里已记录的 model selection，
			// agentOptions 只在会话没有记录时生效；拿到 agent 后按当前配置显式再选一次才真正改路由。
			const wanted = selFor(key);
			if (wanted?.provider && wanted.model && typeof agent.model?.select === "function") {
				try {
					let prev = "-";
					try {
						const cur = agent.model.current?.();
						if (cur?.provider && cur.model) prev = `${cur.provider}/${cur.model}`;
					} catch {}
					const ret = agent.model.select({
						provider: wanted.provider,
						model: wanted.model
					});
					if (ret && typeof ret.then === "function") await ret;
					deps.logger?.info(`model selected: key=${key} provider=${wanted.provider} model=${wanted.model} prev=${prev}`);
				} catch (err) {
					deps.logger?.warn(`model select failed for ${key} (${wanted.provider}/${wanted.model}): ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			try {
				const permission = svc("permissionPresets");
				const approval = svc("approval");
				const mode = deps.permissionMode?.();
				if (permission?.apply && agent.session && mode) {
					permission.apply(agent.session, mode, (policy) => {
						approval?.setPolicy?.(agent, policy);
					});
					deps.logger?.info(`permission for ${key} set to ${mode} (session-scoped)`);
				}
			} catch (err) {
				deps.logger?.warn(`permission apply failed for ${key}: ${err instanceof Error ? err.message : String(err)}`);
			}
			// 1.0.8: followup 与 steer 共用同一套 content 组装 + 图片降级重试登记。
			const prepareUserMessage = (text, attachments) => {
				const parts = [text];
				const content = [{ type: "text", text }];
				const currentModel = selFor(key);
				const modelTag = currentModel?.provider && currentModel?.model ? `${currentModel.provider}/${currentModel.model}` : void 0;
				const isUnsupported = imageUnsupportedKeys.has(key) || (modelTag ? imageUnsupportedModels.has(modelTag) : false);
				for (const a of attachments ?? []) if (a.kind === "image") {
					if (a.imageRef && !isUnsupported) content.push({ type: "image", attachment: a.imageRef });
					if (a.path && !a.path.startsWith("feishu://")) parts.push(`\n\n[用户发送了图片，已保存到本地: ${a.path}（需要查看时用 read_image 工具读取该路径）]`);
					else if (!a.imageRef) parts.push("\n\n[用户发送了图片，但未能保存（无附件服务）]");
				} else if (a.kind === "file" && a.textPreview) parts.push(`\n\n[附件 ${a.name ?? "文件"} 内容]\n${a.textPreview}`);
				else if (a.kind === "file") parts.push(`\n\n[附件 ${a.name ?? "文件"}（未能提取文本）]`);
				content[0] = { type: "text", text: parts.join("") };
				const message = createUserMessage({ content, source: { kind: "user" } });
				// 图片被模型拒绝时的纯文本重试登记照旧：steer 进来的图同样可能触发这条回退。
				if (content.length > 1) pendingImageRetry.set(key, createUserMessage({ content: [content[0]], source: { kind: "user" } }));
				else pendingImageRetry.delete(key);
				return message;
			};
			const handle = {
				agentId: agent.id,
				sessionId,
				async followup(text, attachments) {
					agent.followup(prepareUserMessage(text, attachments));
				},
				async steer(text, attachments) {
					if (typeof agent.steer !== "function") throw new Error("当前 DSH agent 不支持 steer");
					await agent.steer(prepareUserMessage(text, attachments));
				},
				rawAgent: agent,
				async cancel() {
					agent.cancel({ kind: "user" }, { keepInbox: true });
				},
				onEvent(fn) {
					const set = listeners.get(key) ?? /* @__PURE__ */ new Set();
					set.add(fn);
					listeners.set(key, set);
					return () => {
						set.delete(fn);
					};
				},
				isIdle: () => agent.status === "idle",
				async dispose() {
					disposers.get(key)?.();
					disposers.delete(key);
					await owned.dispose();
					tracked.delete(key);
					keyBySession.delete(sessionId);
					listeners.delete(key);
					pendingImageRetry.delete(key);
					lastAssistantText.delete(key);
				}
			};
			tracked.set(key, {
				handle,
				lastUsedAt: Date.now()
			});
			keyBySession.set(sessionId, key);
			const disp = (c.on ?? agent.ctx.on?.bind(agent.ctx))?.("session/event", (sess, ev) => {
				if (sess !== void 0 && sess !== agent.session && sess?.id !== sessionId) return;
				const out = toSessionEventOut(ev);
				if (!out) return;
				if (out.type === "turn/start") lastAssistantText.delete(key);
				if (out.type === "assistant/message" && out.text.trim() !== "") lastAssistantText.set(key, out.text);
				if (out.type === "turn/end" && out.finalText === void 0) {
					const final = lastAssistantText.get(key);
					if (final !== void 0) out.finalText = final;
					lastAssistantText.delete(key);
				}
				const set = listeners.get(key);
				if (set) for (const fn of set) fn(out);
			}) ?? (() => {});
			const errDisp = agent.ctx.on("agent/error", (payload) => {
				const errText = payload.error instanceof Error ? payload.error.message : String(payload.error);
				const errObj = payload.error;
				const errCode = errObj?.code ?? (errObj?.failure)?.code;
				deps.logger?.warn(`agent error for ${key}: ${errText}`);
				if (isImageUnsupportedError(errText, errCode)) {
					imageUnsupportedKeys.add(key);
					const currentModel = selFor(key);
					if (currentModel?.provider && currentModel?.model) imageUnsupportedModels.add(`${currentModel.provider}/${currentModel.model}`);
					const retry = pendingImageRetry.get(key);
					if (retry) {
						pendingImageRetry.delete(key);
						imageRetryGrace.add(key);
						(async () => {
							try {
								if (typeof agent.whenIdle === "function") await agent.whenIdle();
								agent.followup(retry);
								deps.logger?.info(`model rejects image input for ${key}; retried text-only (image stays on disk, read_image available)`);
							} catch (err) {
								deps.logger?.warn(`text-only retry failed for ${key}: ${err instanceof Error ? err.message : String(err)}`);
							}
						})();
					}
				} else {
					// 上游 0.6.3: 非图片类失败透传给桥，用户才看得出是额度/限流。
					deps.onAgentError?.(key, { text: errText, code: errCode });
				}
			});
			disposers.set(key, () => {
				try {
					disp();
				} catch {}
				try {
					errDisp();
				} catch {}
			});
			return handle;
		})();
		ensureInFlight.set(key, p);
		try {
			return await p;
		} finally {
			ensureInFlight.delete(key);
		}
	}
	return {
		consumeImageRetryGrace(key) {
			if (imageRetryGrace.has(key)) {
				imageRetryGrace.delete(key);
				return true;
			}
			return false;
		},
		clearImageUnsupported(key) {
			if (key) imageUnsupportedKeys.delete(key);
			else {
				imageUnsupportedKeys.clear();
				imageUnsupportedModels.clear();
			}
		},
		async ensureAgent(key) {
			return ensureAgent(key);
		},
		async resumeAgent(key, sessionId, opts) {
			const existingCurrent = tracked.get(key);
			if (existingCurrent && existingCurrent.handle.sessionId === sessionId && (!opts?.preset || opts.preset === deps.preset?.(key))) return existingCurrent.handle;
			if (!adoptLive(sessionId)) await releaseLiveSession(sessionId);
			rotateKey(key);
			if (opts?.preset) presetOverrides.set(key, normalizeAgentPreset(opts.preset));
			pendingResume.set(key, { sessionId });
			try {
				return await ensureAgent(key);
			} finally {
				pendingResume.delete(key);
			}
		},
		get: (key) => tracked.get(key)?.handle,
		keyForSessionId: (sessionId) => keyBySession.get(sessionId),
		async listPresets() {
			const presets = svc("agentPresets");
			if (!presets?.list) return [];
			try {
				return (await presets.list()).map((row) => ({
					id: row.id,
					label: row.name ?? row.id,
					...row.trust === void 0 ? {} : { trust: row.trust },
					...row.description === void 0 ? {} : { desc: row.description },
					...row.broken === void 0 ? {} : { broken: row.broken }
				}));
			} catch (err) {
				deps.logger?.warn(`agentPresets.list() failed — /mode falls back to shipped presets: ${String(err)}`);
				return [];
			}
		},
		disposeIdle(idleTtlMs, skipKey) {
			const toDispose = [];
			for (const [key, t] of tracked) if (!skipKey?.(key) && t.handle.isIdle() && Date.now() - t.lastUsedAt >= idleTtlMs) toDispose.push({
				key,
				handle: t.handle
			});
			for (const { key, handle } of toDispose) {
				tracked.delete(key);
				keyBySession.delete(handle.sessionId);
				generations.set(key, (generations.get(key) ?? 0) + 1);
				handle.dispose();
			}
			return toDispose.length;
		},
		size: () => tracked.size,
		rotate(key) {
			rotateKey(key);
		},
		async dispose(key) {
			const t = tracked.get(key);
			if (!t) return;
			await t.handle.dispose();
			tracked.delete(key);
		},
		async disposeAll() {
			for (const t of tracked.values()) await t.handle.dispose();
			tracked.clear();
			keyBySession.clear();
		}
	};
}
export { createDshAdapter, textOf };
