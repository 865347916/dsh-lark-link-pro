import { basename, dirname, isAbsolute, join, relative, resolve, win32 } from "node:path";
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { installModelSelection } from "@deepseek-ai/dsh-agent";
import { randomUUID } from "node:crypto";
import { access, readFile, readdir } from "node:fs/promises";
import { gzipSync, zstdDecompressSync } from "node:zlib";
import { homedir, tmpdir } from "node:os";
import * as qrcode from "qrcode-terminal";
import QRCode from "qrcode";
import { fileURLToPath } from "node:url";
//#region src/common/config.ts
/**
* 1.0.12 修复：读 JSON 时容忍 UTF-8 BOM（Windows 记事本「UTF-8 带 BOM」）。原来
* readFileSync(..., "utf8") + JSON.parse 遇 BOM 必抛，外层 catch {} 把整个覆盖文件
* 静默忽略。读不到文件照旧静默；读到了但解析失败 warn 一行（路径 + 错误，不含内容）。
*/
function readJsonFileLoose(file, logger) {
	let raw;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return;
	}
	const text = raw.charCodeAt(0) === 65279 ? raw.slice(1) : raw;
	try {
		return JSON.parse(text);
	} catch (err) {
		logger?.warn?.(`配置文件不是合法 JSON，已忽略：${file}（${String(err?.message ?? err)}）`);
		return;
	}
}
const DEFAULT_CONFIG = {
	credentialRef: "LARK_LINK_APP",
	groupPolicy: "open",
	groupKeywords: ["lark", "小斯"],
	alsoOnReply: true,
	fullText: false,
	streaming: {
		enabled: false,
		printFrequencyMs: 120,
		printStep: 3
	},
	reactions: {
		enabled: true,
		pool: [
			"THUMBSUP",
			"OK",
			"HEART",
			"LAUGH",
			"SMILE",
			"WOW",
			"CLAP",
			"Fire"
		],
		done: "DONE"
	},
	attachments: {
		dir: "",
		retentionHours: 168
	},
	outbox: {
		maxAttempts: 50,
		backoffMaxMs: 6e4,
		retainDays: 7,
		pendingCap: 1e4,
		blobThreshold: 24e3
	},
	supervisor: {
		probeIntervalMs: 3e4,
		probeTimeoutMs: 8e3,
		probeFailThreshold: 3,
		maxReconnectAttempts: 8,
		idleKeepaliveMs: 12e5
	},
	quota: {
		windowMinutes: 60,
		limit: 12
	},
	denyList: [],
	sessionIdleTtlMs: 18e5,
	maxSessions: 32,
	allowlist: [],
	p2pThreadSessions: false,
	workspaceRoot: "",
	agentPreset: "",
	permissionMode: "danger-full-access",
	replay: {
		auto: true,
		retentionMinutes: 30,
		maxAttempts: 2
	},
	updateRegistry: "https://registry.npmjs.org/",
	installRegistry: "https://registry.npmjs.org/"
};
/**
* Map a configured agent-preset id onto one DSH's agent-presets service
* accepts. DSH ships `standard | ptc | minimal | cordis` — there is no
* `code`. Older bridge configs/UI used `code` for what DSH calls `ptc`
* (GH #11) and `creator` for what DSH calls `cordis`; keep accepting both
* aliases so stored overrides still work. "" means "follow the DSH
* desktop default" and is preserved as-is.
*/
function normalizeAgentPreset(id) {
	if (id === "code") return "ptc";
	if (id === "creator") return "cordis";
	return id;
}
/**
* Read the desktop-selected default preset id from DSH's live
* `agentPresets` service. `defaultId` is a getter on the registry, but
* read it defensively: any failure means "unknown", never a crash.
*/
function dshDefaultAgentPreset(presets) {
	try {
		const raw = presets?.defaultId;
		const id = typeof raw === "function" ? raw.call(presets) : raw;
		return typeof id === "string" ? id : "";
	} catch {
		return "";
	}
}
/**
* Resolve the agent-preset id to mount for a new bridge session. Priority:
* per-conversation override → bridge config (non-empty) → DSH desktop
* default → `ptc`. "" means "follow the DSH default", so it is skipped
* instead of shadowing the desktop default.
*/
function resolveAgentPresetId(presets, override, configured) {
	for (const raw of [
		override,
		configured,
		dshDefaultAgentPreset(presets)
	]) {
		if (typeof raw !== "string") continue;
		const id = normalizeAgentPreset(raw.trim());
		if (id !== "") return id;
	}
	return "ptc";
}
/**
* GH #14: env override for the BOOT-TIME automatic replay. Set
* `DSH_LARK_AUTO_REPLAY=0|false|no|off` to disable boot replay regardless of
* config, any other non-empty value to force it on; unset defers to
* `replay.auto`. Manual `/lark replay` is never gated by either.
*/
function autoReplayEnabled(cfgAuto) {
	const raw = process.env.DSH_LARK_AUTO_REPLAY;
	if (raw === void 0 || raw.trim() === "") return cfgAuto;
	return !/^(?:0|false|no|off)$/i.test(raw.trim());
}
/** Keys that may be hot-reloaded via /lark-config (whitelist, never credentials). */
const HOT_RELOADABLE = [
	"groupPolicy",
	"groupKeywords",
	"alsoOnReply",
	"fullText",
	"workspaceRoot",
	"agentPreset",
	"permissionMode",
	"streaming",
	"reactions",
	"denyList",
	"allowlist",
	"p2pThreadSessions",
	"attachments",
	"replay",
	"updateRegistry",
	"installRegistry"
];
/**
* Parse a /lark-config key path into a hot-reload patch.
*
* Accepts BOTH top-level keys ("denyList") and dotted paths under
* object-valued whitelist keys ("streaming.enabled", "streaming.printStep") —
* the dotted form is what users naturally type for the streaming knobs and
* used to be rejected with 不可热改 because only the exact top-level names
* were matched. Unknown top-level segments and unknown/over-deep nested keys
* throw so typos never silently no-op.
*/
function buildHotReloadPatch(key, value) {
	const segments = key.split(".").filter((s) => s !== "");
	if (segments.length === 0) throw new Error(`config key "${key}" is not hot-reloadable`);
	const head = segments[0];
	const rest = segments.slice(1);
	if (!HOT_RELOADABLE.includes(head)) throw new Error(`config key "${head}" is not hot-reloadable`);
	if (rest.length === 0) return { [head]: value };
	if (rest.length > 1) throw new Error(`config key "${key}" is unknown (FeishuConfig nests one level deep)`);
	const nested = DEFAULT_CONFIG[head];
	const nestedKey = rest[0];
	if (typeof nested !== "object" || nested === null || Array.isArray(nested) || !(nestedKey in nested)) throw new Error(`config key "${key}" is unknown (not a configurable nested key)`);
	return { [head]: { [nestedKey]: value } };
}
function deepMerge(base, over) {
	const out = { ...base };
	for (const [k, v] of Object.entries(over ?? {})) {
		if (v === void 0) continue;
		const existing = out[k];
		if (existing !== null && v !== null && typeof existing === "object" && typeof v === "object" && !Array.isArray(existing) && !Array.isArray(v)) out[k] = deepMerge(existing, v);
		else out[k] = v;
	}
	return out;
}
function createConfigStore(stateDir, initialOverrides, logger) {
	const overridesPath = join(stateDir, "runtime-overrides.json");
	mkdirSync(dirname(overridesPath), { recursive: true });
	let overrides = { ...initialOverrides ?? {} };
	const parsed = readJsonFileLoose(overridesPath, logger);
	if (parsed !== void 0) overrides = deepMerge(overrides, parsed);
	const get = () => deepMerge(DEFAULT_CONFIG, overrides);
	const persist = (file, data) => {
		try {
			writeFileSync(file, JSON.stringify(data, null, 2), { mode: 384 });
		} catch {}
	};
	return {
		get,
		update(partial) {
			for (const key of Object.keys(partial)) if (!HOT_RELOADABLE.includes(key)) throw new Error(`config key "${key}" is not hot-reloadable`);
			overrides = deepMerge(overrides, partial);
			return get();
		},
		save() {
			persist(join(stateDir, "config.json"), get());
		},
		saveOverrides() {
			persist(overridesPath, overrides);
		},
		path: () => overridesPath
	};
}
//#endregion
//#region src/common/inactive-ctx.ts
/**
* 1.0.17: 桥接实例失联（inactive context）的一级自愈 + 结构化错误 + 现场记录。
*
* 场景：DSH 热切换 / 重启时旧插件 fiber 被 _unload，committed 里的服务实现被清空；
* 旧实例的飞书 WS、出站队列闭包还活着，再读 ctx 的 inject 服务（agents 等）会走
* cordis Proxy 抛 `cannot get required service "agents" in inactive context`，
* 异常冒到 conversation handling failed，切换会话 / 模型就卡死。
*
* 对策：把 Proxy 属性访问换成不抛错的 ctx.get(name) → ctx.root.get(name) 链式查找；
* 两级都拿不到时抛带 code=E_INACTIVE_CTX 的结构化错误，并记一条现场日志
* （只在失败发生时记，不挂轮询、不起定时器）。
*/
/**
* 不抛错取 DSH 服务：先本 ctx 的 get()，再 root ctx 的 get()；都没有返回 undefined。
* errors 可选：把被吞掉的异常收集进去，供失败现场记录还原错误链（不参与控制流）。
*/
function dshService(ctx, name, errors) {
	if (!ctx) return void 0;
	try {
		const direct = ctx.get?.(name);
		if (direct) return direct;
	} catch (err) {
		if (errors) errors.push(err);
	}
	try {
		const root = ctx.root;
		const viaRoot = root && root !== ctx ? root.get?.(name) : void 0;
		if (viaRoot) return viaRoot;
	} catch (err) {
		if (errors) errors.push(err);
	}
}
/** 现场记录用：fiber 状态。取不到就给 unknown，绝不抛。 */
function dshFiberState(ctx) {
	try {
		const state = ctx?.fiber?.state;
		return state === void 0 || state === null ? "unknown" : String(state);
	} catch {
		return "unreadable";
	}
}
/** 错误链文本：最多 4 层 cause，供现场日志一行写完。 */
function dshErrorChain(err) {
	const out = [];
	let cur = err;
	for (let i = 0; cur && i < 4; i++) {
		out.push(cur instanceof Error ? `${cur.name}: ${cur.message}` : String(cur));
		cur = cur?.cause;
	}
	return out.length > 0 ? out.join(" <- ") : "(no error)";
}
/**
* 记录「哪个服务取不到」的现场：时间、fiber.state、服务名、错误链。
* 只由失败路径调用（事件驱动）。
*/
function noteInactiveCtx(logger, service, ctx, cause) {
	const at = (/* @__PURE__ */ new Date()).toISOString();
	const fiberState = dshFiberState(ctx);
	const chain = dshErrorChain(cause);
	const detail = {
		at,
		service,
		fiberState,
		chain
	};
	try {
		logger?.warn?.(`inactive ctx: cannot resolve DSH service "${service}" — at=${at} fiber.state=${fiberState} cause=${chain}`);
	} catch {}
	return detail;
}
/**
* 结构化错误：code=E_INACTIVE_CTX，message 保留 cordis 原文（含 "inactive context"，
* 兼容既有文本兜底判断），detail 带现场快照，cause 保留原始错误。
*/
function createInactiveCtxError(service, ctx, cause, logger) {
	const detail = noteInactiveCtx(logger, service, ctx, cause);
	const err = new Error(cause instanceof Error && cause.message ? cause.message : `cannot get required service "${service}" in inactive context`);
	err.name = "InactiveContextError";
	err.code = "E_INACTIVE_CTX";
	err.service = service;
	err.fiberState = detail.fiberState;
	err.detail = detail;
	if (cause !== void 0) try {
		err.cause = cause;
	} catch {}
	return err;
}
/** 是否「插件实例与 DSH 服务失联」：结构化 code 优先，文本兜底（兼容旧路径与其它包装层）。 */
function isInactiveCtxError(err) {
	if (!err) return false;
	if (err.code === "E_INACTIVE_CTX") return true;
	return /inactive context/.test(String(err?.message ?? err));
}
/** 用户可操作的降级文案（纯文本，无颜色/背景）：直接请用户完全重启 DSH。
* 1.0.18: 去掉「插件管理页停用再启用」——DSH 的「HMR transactions cannot be nested」缺陷让这一步基本必失败。 */
function inactiveCtxNotice(action) {
	return [
		`❌ ${action || "会话切换"}暂不可用：桥接实例与 DSH 服务失联（inactive context）。`,
		"这是插件实例被热替换后旧实例仍在接消息导致的，会话记录和模型配置都没丢。",
		"请完全退出 DSH 桌面端再重新打开（不是关窗口，要退干净）。",
		"重启后重新发一次 /sessions（或再点一次切换）即可，之前的会话都还在。"
	].join("\n");
}
//#endregion
//#region src/sessions/dsh-adapter.ts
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
			const wanted = selFor(key);
			if (wanted?.provider && wanted.model && typeof agent.model?.select === "function") try {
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
			const prepareUserMessage = (text, attachments) => {
				const parts = [text];
				const content = [{
					type: "text",
					text
				}];
				const currentModel = selFor(key);
				const modelTag = currentModel?.provider && currentModel?.model ? `${currentModel.provider}/${currentModel.model}` : void 0;
				const isUnsupported = imageUnsupportedKeys.has(key) || (modelTag ? imageUnsupportedModels.has(modelTag) : false);
				for (const a of attachments ?? []) if (a.kind === "image") {
					if (a.imageRef && !isUnsupported) content.push({
						type: "image",
						attachment: a.imageRef
					});
					if (a.path && !a.path.startsWith("feishu://")) parts.push(`\n\n[用户发送了图片，已保存到本地: ${a.path}（需要查看时用 read_image 工具读取该路径）]`);
					else if (!a.imageRef) parts.push("\n\n[用户发送了图片，但未能保存（无附件服务）]");
				} else if (a.kind === "file" && a.textPreview) parts.push(`\n\n[附件 ${a.name ?? "文件"} 内容]\n${a.textPreview}`);
				else if (a.kind === "file") parts.push(`\n\n[附件 ${a.name ?? "文件"}（未能提取文本）]`);
				content[0] = {
					type: "text",
					text: parts.join("")
				};
				const message = createUserMessage({
					content,
					source: { kind: "user" }
				});
				if (content.length > 1) pendingImageRetry.set(key, createUserMessage({
					content: [content[0]],
					source: { kind: "user" }
				}));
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
				} else deps.onAgentError?.(key, {
					text: errText,
					code: errCode
				});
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
//#endregion
//#region src/sessions/dsh-session-backend.ts
/** The shipped preset roster, mirrored here so the memory backend (used when
* DSH services are absent) still answers a /mode picker with the four
* official modes. Kept in sync with `AGENT_PRESETS` in presentation/cards. */
const SHIPPED_PRESETS = [
	{
		id: "standard",
		label: "标准模式",
		desc: "全能：文件/Shell/检索/Skills/目标/子代理/工作流",
		trust: "system"
	},
	{
		id: "ptc",
		label: "PTC 模式",
		desc: "标准能力 + Code Mode（多步操作一次执行，更快）",
		trust: "system"
	},
	{
		id: "minimal",
		label: "极简模式",
		desc: "仅 bash + 文件编辑，轻量省 token",
		trust: "system"
	},
	{
		id: "cordis",
		label: "创造模式",
		desc: "标准能力 + preset 创作工具（面向开发者）",
		trust: "system"
	}
];
function createMemoryDshBackend(opts = {}) {
	const agents = /* @__PURE__ */ new Map();
	const keyBySession = /* @__PURE__ */ new Map();
	let counter = 0;
	const makeAgent = (key, sessionId) => {
		const sid = sessionId ?? `session-${++counter}`;
		const agentId = sessionId ?? `agent-${counter}`;
		const listeners = /* @__PURE__ */ new Set();
		let busy = false;
		let disposed = false;
		const emit = (e) => {
			for (const fn of listeners) fn(e);
		};
		return {
			agentId,
			sessionId: sid,
			async followup(text, attachments) {
				if (disposed) throw new Error("agent disposed");
				busy = true;
				const reply = opts.autoReply?.(key, text);
				const stream = async () => {
					const content = reply ?? `echo: ${text}`;
					const mid = Math.floor(content.length / 2);
					emit({
						type: "assistant/chunk",
						text: content.slice(0, mid)
					});
					if (opts.latencyMs) await new Promise((r) => setTimeout(r, opts.latencyMs));
					emit({
						type: "assistant/chunk",
						text: content.slice(mid)
					});
					emit({
						type: "assistant/message",
						text: content
					});
					emit({
						type: "turn/end",
						reason: "complete",
						finalText: content
					});
					busy = false;
				};
				stream();
			},
			async cancel() {
				busy = false;
			},
			onEvent(fn) {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
			isIdle: () => !busy,
			async dispose() {
				disposed = true;
				listeners.clear();
				agents.delete(key);
				keyBySession.delete(sid);
			}
		};
	};
	return {
		agents,
		async ensureAgent(key) {
			let a = agents.get(key);
			if (!a) {
				a = makeAgent(key);
				agents.set(key, a);
				keyBySession.set(a.sessionId, key);
			}
			return a;
		},
		get: (key) => agents.get(key),
		async resumeAgent(key, sessionId) {
			const prev = agents.get(key);
			if (prev) {
				agents.delete(key);
				keyBySession.delete(prev.sessionId);
			}
			const a = makeAgent(key, sessionId);
			agents.set(key, a);
			keyBySession.set(a.sessionId, key);
			return a;
		},
		keyForSessionId: (sessionId) => keyBySession.get(sessionId),
		listPresets: async () => [...SHIPPED_PRESETS],
		disposeIdle(ttlMs) {
			let n = 0;
			for (const [key, a] of agents) if (a.isIdle()) {
				a.dispose();
				agents.delete(key);
				keyBySession.delete(a.sessionId);
				n++;
			}
			return n;
		},
		size: () => agents.size,
		rotate() {},
		clearImageUnsupported() {},
		async dispose(key) {
			const a = agents.get(key);
			if (a) await a.dispose();
			agents.delete(key);
		},
		async disposeAll() {
			for (const a of agents.values()) await a.dispose();
			agents.clear();
			keyBySession.clear();
		}
	};
}
//#endregion
//#region src/application/command-router.ts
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
//#endregion
//#region src/common/session-routing.ts
/** 1.0.7: 最近活跃的飞书 route 的 chatId（提问 hook 与轮次卡回落共用同一规则）。 */
function pickLatestRouteChatId(routes) {
	let best = "";
	let bestAt = -Infinity;
	for (const r of Array.isArray(routes) ? routes : []) {
		if (!r?.chatId) continue;
		const at = Number(r?.updatedAt ?? 0);
		if (!(at > bestAt)) continue;
		best = r.chatId;
		bestAt = at;
	}
	return best;
}
/** 1.0.7: 子代理会话（session.header.origin === "subagent"）不推轮次卡。 */
function isSubagentSession(session) {
	return session?.header?.origin === "subagent";
}
/** 1.0.15: 单聊话题会话键，p2p 每个话题根消息一个会话。 */
function threadSessionKey(chatId, rootMessageId) {
	return `dm:${chatId}:r:${rootMessageId}`;
}
/** 1.0.15: 从会话键取话题根消息 id，非话题键返回 ""。 */
function threadRootOfKey(key) {
	const m = /^dm:([^:]+):r:(.+)$/.exec(String(key ?? ""));
	return m ? m[2] : "";
}
/** 1.0.15: 从会话键取 chatId（dm:<chatId>[:r:<root>] / group:<chatId>）。 */
function chatIdOfKey(key) {
	const m = /^(?:dm|group):([^:]+)/.exec(String(key ?? ""));
	return m ? m[1] : "";
}
/** 1.0.15: 是否单聊话题会话键。 */
function isThreadKey(key) {
	return /^dm:[^:]+:r:/.test(String(key ?? ""));
}
/**
* 1.0.20（方案③）: route 是否登记为某个固定话题根。
* 登记过（routes.json 里 dm:<chat>:r:<root> 的 threadMessageId 命中）才算固定话题；
* 1.0.15/1.0.16 的老记录可能没有 threadMessageId，按键名同样认得，好让老话题自动恢复。
*/
function routeIsThreadRoot(route, rootId) {
	if (!route || !rootId) return false;
	if (route.threadMessageId) return route.threadMessageId === rootId;
	return threadRootOfKey(route.sessionKey) === rootId;
}
/**
* 1.0.20（方案③）: 消息自身会话键。
* 群聊 → group 键；单聊只有「rootId 命中本地登记的固定话题」才进话题键；
* 主窗口普通消息（无 root）与用户手动引用回复（root 未登记）都留在 dm:<chatId>。
* p2pThreads（即 p2pThreadSessions=true）保留 1.0.15 兼容：未登记的 root 也当话题。
*/
function ownKeyForMsg(msg, p2pThreads, isThreadRoot) {
	if ((msg?.chatType === "p2p" ? "p2p" : "group") === "group") return `group:${msg.chatId}`;
	if (!msg.rootId) return `dm:${msg.chatId}`;
	if (isThreadRoot?.(msg.chatId, msg.rootId)) return threadSessionKey(msg.chatId, msg.rootId);
	return p2pThreads ? threadSessionKey(msg.chatId, msg.rootId) : `dm:${msg.chatId}`;
}
/** 1.0.20: 删除 pickLatestThreadKey——方案③下主窗口命令落主窗口会话键，不再猜「最近活跃的话题」。 */
/** 1.0.18: 会话标识文本（/model、/permission 回执用）——不再露 dm:oc_xxx 这类内部键。
* 有 sessionId：「标题（短 id）」，没标题给「（无标题）（短 id）」；
* 没 sessionId：按会话键说明是单聊 / 群 / 话题，并注明「新会话」，让人看懂这是还没绑定的状态。 */
function sessionIdentityLabel(key, sessionId, title) {
	const sid = String(sessionId ?? "");
	const short = (sid.startsWith("session-") ? sid.slice(8) : sid).slice(0, 8);
	if (short) return `${String(title ?? "").trim() || "（无标题）"}（${short}）`;
	const k = String(key ?? "");
	if (!k) return "（未绑定会话）";
	if (isThreadKey(k)) return "当前话题（新会话）";
	if (k.startsWith("group:")) return "当前群（新会话）";
	if (k.startsWith("dm:")) return "当前单聊（新会话）";
	return k;
}
/** 1.0.17: /model 切换回执正文，明确模型切换落在哪个会话。 */
function modelSwitchReceipt(provider, model, label, failed) {
	return `模型已切换: ${provider}/${model}\n生效会话: ${label}\n${failed ? "⚠️ 当前会话切换失败，发 /new 后生效（其他会话不受影响）。" : "本会话下次回复生效（会话不中断，其他会话不受影响）。"}`;
}
//#endregion
//#region src/presentation/cards.ts
/**
* 1.0.15: 给卡片里所有回调按钮的 value 补上会话键（sk），卡片回调据此还原所属会话，
* 不再靠 chatId 猜（单聊多话题共用一个 chatId 时猜必错）。
*/
function withSessionKey(card, sessionKey) {
	if (!sessionKey || !card || typeof card !== "object") return card;
	const walk = (node) => {
		if (Array.isArray(node)) {
			for (const item of node) walk(item);
			return;
		}
		if (!node || typeof node !== "object") return;
		for (const [key, value] of Object.entries(node)) if (key === "behaviors" && Array.isArray(value)) for (const beh of value) if (beh && typeof beh === "object" && beh.type === "callback" && beh.value && typeof beh.value === "object" && !Array.isArray(beh.value) && !beh.value.sk) beh.value.sk = sessionKey;
		else walk(beh);
		else walk(value);
	};
	walk(card);
	return card;
}
/**
* schema 2.0 按钮：直接作为组件放 elements（平铺、宽度完整不缩略）；
* 交互回传用 behaviors:[{type:"callback",value}]（card.action.trigger 回调返回 value）。
*/
function button(text, value, style) {
	const b = {
		tag: "button",
		width: "fill",
		text: {
			tag: "plain_text",
			content: text
		},
		behaviors: [{
			type: "callback",
			value
		}]
	};
	if (style === "primary") b.type = "primary";
	if (style === "danger") b.type = "danger";
	return b;
}
/**
* 还没绑话题的单聊卡片给一个「新建话题」入口，点了复用 sthread 回调（建话题 + 绑定 + 话题内发确认卡）。
* threadMessageId 非空 = 会话已绑话题、卡片会进话题，不再给入口；不传（undefined）= 调用方没有话题上下文，也不给入口；
* 只有显式传空串才表示「确认没有话题」，避免老调用点凭空多出按钮。群聊没有话题概念（sthread 会被拒），直接不渲染。
*/
function threadEntryButton(opts = {}) {
	const sid = String(opts.sid ?? "");
	if (!sid) return void 0;
	if (opts.chatType === "group") return void 0;
	if (typeof opts.threadMessageId !== "string" || opts.threadMessageId) return void 0;
	return button("新建话题", { op: `sthread:${encodeURIComponent(sid)}` });
}
/**
* Heuristic: does this reply carry markdown worth rendering as a card?
* Matches headings, lists, fenced code, blockquotes, bold, tables and
* paragraph breaks (pi-feishu-link rich-text mode selection).
*/
function looksLikeMarkdown(text) {
	const t = text.trim();
	if (!t) return false;
	if (/(^|\n)\s*(#{1,6}\s|[-*+]\s|\d+\.\s|```|>\s|\*\*|\|.*\|)/.test(t) || t.includes("\n\n")) return true;
	return false;
}
function markdownCard(markdown, opts = {}) {
	return {
		schema: "2.0",
		...opts.header ? { header: { title: {
			tag: "plain_text",
			content: opts.header
		} } } : {},
		body: { elements: [{
			tag: "markdown",
			content: markdown
		}] }
	};
}
/**
* Agent preset options (DSH agent-presets).
*
* `AGENT_PRESETS` is the FALLBACK roster — the four shipped presets — used
* when the live DSH agentPresets service is unreachable. When the service is
* up, the bridge renders the dynamic roster (shipped + user-authored) instead;
* see the DshSessionBackend.listPresets surface.
*/
const AGENT_PRESETS = [
	{
		id: "standard",
		label: "标准模式",
		desc: "全能：文件/Shell/检索/Skills/目标/子代理/工作流",
		trust: "system"
	},
	{
		id: "ptc",
		label: "PTC 模式",
		desc: "标准能力 + Code Mode（多步操作一次执行，更快）",
		trust: "system"
	},
	{
		id: "minimal",
		label: "极简模式",
		desc: "仅 bash + 文件编辑，轻量省 token",
		trust: "system"
	},
	{
		id: "cordis",
		label: "创造模式",
		desc: "标准能力 + preset 创作工具（面向开发者）",
		trust: "system"
	}
];
/** Permission preset options (dsh-permission-presets). */
const PERMISSION_PRESETS = [
	{
		id: "read-only",
		label: "只读",
		desc: "沙箱只读，危险操作需审批"
	},
	{
		id: "workspace-write",
		label: "工作区写",
		desc: "仅工作区可写，危险操作需审批"
	},
	{
		id: "danger-full-access",
		label: "Full access",
		desc: "全访问 + 审批 never（默认）"
	}
];
/** Append action buttons to a markdown card's body. */
function withButtons(card, buttons) {
	const c = card;
	return {
		...c,
		body: {
			...c.body ?? {},
			elements: [...c.body?.elements ?? [], ...buttons]
		}
	};
}
/**
* Intent-confirmation card (DSH ask_user_question → Feishu).
*
* Single-select (default): one button per option, answered immediately via op
* "uqa:<questionId>:<optionIndex>".
*
* Multi-select (multiSelect === true): a form_container with a
* multi_select_static dropdown; the user taps 提交 and the onSubmit callback
* returns action.formValue.answer (string[] of option indexes) via op
* "uqam:<questionId>".
*
* The footer always invites a plain-text reply as a custom answer.
*/
function questionCard(q) {
	const header = q.header ? { header: { title: {
		tag: "plain_text",
		content: q.header
	} } } : {};
	if (q.multiSelect) {
		const options = (q.options ?? []).map((o, i) => ({
			text: {
				tag: "plain_text",
				content: o.label
			},
			value: String(i)
		}));
		return {
			schema: "2.0",
			...header,
			body: { elements: [
				{
					tag: "markdown",
					content: q.question
				},
				...q.detail ? [{
					tag: "markdown",
					content: q.detail
				}] : [],
				{
					tag: "form",
					name: `qform_${q.id}`,
					elements: [
						{
							tag: "multi_select_static",
							name: `answer_${q.id}`,
							placeholder: {
								tag: "plain_text",
								content: "请选择（可多选）…"
							},
							options
						},
						{
							tag: "input",
							name: `custom_${q.id}`,
							width: "fill",
							placeholder: {
								tag: "plain_text",
								content: "不选选项？在这里写自定义答案…"
							},
							max_length: 1e3
						},
						{
							tag: "button",
							text: {
								tag: "plain_text",
								content: "提交"
							},
							type: "primary",
							form_action_type: "submit",
							name: `qsubmit_${q.id}`,
							behaviors: [{
								type: "callback",
								value: { op: `uqam:${q.id}` }
							}]
						}
					]
				},
				{
					tag: "markdown",
					content: "勾选后提交；也可以在输入框写自定义答案，或直接发消息"
				}
			] }
		};
	}
	const elements = [{
		tag: "markdown",
		content: q.question
	}, ...q.detail ? [{
		tag: "markdown",
		content: q.detail
	}] : []];
	(q.options ?? []).forEach((o, i) => {
		elements.push(button(o.label, { op: `uqa:${q.id}:${i}` }));
	});
	elements.push({
		tag: "form",
		name: `qform_${q.id}`,
		elements: [{
			tag: "input",
			name: `custom_${q.id}`,
			width: "fill",
			placeholder: {
				tag: "plain_text",
				content: "不选选项？在这里写自定义答案…"
			},
			max_length: 1e3
		}, {
			tag: "button",
			name: `qsubmit_${q.id}`,
			text: {
				tag: "plain_text",
				content: "提交自定义答案"
			},
			type: "primary",
			width: "fill",
			form_action_type: "submit",
			behaviors: [{
				type: "callback",
				value: { op: `uqac:${q.id}` }
			}]
		}]
	});
	elements.push({
		tag: "markdown",
		content: "点选项直接作答；也可以在输入框写自定义答案，或直接发消息"
	});
	return {
		schema: "2.0",
		...header,
		body: { elements }
	};
}
/**
* 1.0.5: 只取提问里的交互元素（选项按钮 / 表单），用于把提问直接嵌进轮次卡。
*/
function questionCardElements(q) {
	return questionCard(q).body.elements;
}
/**
* 1.0.5: 提问卡的收尾态 —— 去掉按钮与表单，只留问题、答复记录与提示。
*/
function questionAnsweredCard(q, note) {
	const header = q?.header ? { header: { title: {
		tag: "plain_text",
		content: q.header
	} } } : {};
	const elements = [];
	if (q?.question) elements.push({
		tag: "markdown",
		content: q.question
	});
	if (q?.detail) elements.push({
		tag: "markdown",
		content: q.detail
	});
	elements.push({
		tag: "markdown",
		content: note
	});
	elements.push({
		tag: "markdown",
		content: "这条提问已结束，可以直接发消息继续。"
	});
	return {
		schema: "2.0",
		...header,
		body: { elements }
	};
}
/**
* 1.0.6: 提问的纯文本要素（题目 + 说明），已答的题只展示内容、不再展示按钮与表单。
*/
function questionStaticElements(q) {
	const elements = [];
	if (q?.question) elements.push({
		tag: "markdown",
		content: String(q.question)
	});
	if (q?.detail) elements.push({
		tag: "markdown",
		content: String(q.detail)
	});
	return elements;
}
/**
* 1.0.6: 多题里找下一道未答题（从 from 之后开始，绕回开头）。
*/
function nextUnansweredIndex(items, from) {
	const list = Array.isArray(items) ? items : [];
	const n = list.length;
	for (let k = 1; k <= n; k++) {
		const i = (from + k) % n;
		if (!list[i]?.answer) return i;
	}
	return -1;
}
/**
* 1.0.6: 多题切换的翻页按钮（不设颜色，size=small）。
*/
function pagerButton(text, op) {
	return {
		tag: "button",
		size: "small",
		text: {
			tag: "plain_text",
			content: text
		},
		behaviors: [{
			type: "callback",
			value: { op }
		}]
	};
}
/**
* 1.0.6: 一次只渲染当前一题：上方「第 i/n 题」，中间是这一题自己的按钮/表单（已答则换成答复记录），
* 底部一行「‹ 上一题」「下一题 ›」。题与题不再平铺。
* items: [{ id, title, elements, staticElements, answer }]，answer 非空表示已答。
*/
function questionPagerElements(items, index, navOp) {
	const list = Array.isArray(items) ? items.filter(Boolean) : [];
	const total = list.length;
	if (!total) return [];
	const raw = Number(index);
	const idx = Math.min(Math.max(Number.isFinite(raw) ? Math.floor(raw) : 0, 0), total - 1);
	const cur = list[idx] ?? {};
	const elements = [];
	if (total > 1) elements.push({
		tag: "markdown",
		content: `**第 ${idx + 1}/${total} 题**`
	});
	const body = cur.answer ? cur.staticElements ?? [] : cur.elements ?? [];
	for (const el of body) elements.push(el);
	if (cur.answer) elements.push({
		tag: "markdown",
		content: String(cur.answer)
	});
	if (total > 1 && typeof navOp === "function") {
		const navs = [];
		if (idx > 0) navs.push(pagerButton("‹ 上一题", navOp(idx - 1)));
		if (idx < total - 1) navs.push(pagerButton("下一题 ›", navOp(idx + 1)));
		if (navs.length) elements.push({
			tag: "column_set",
			flex_mode: "flow",
			columns: navs.map((nav) => ({
				tag: "column",
				width: "auto",
				elements: [nav]
			}))
		});
	}
	return elements;
}
/**
* 1.0.6: 独立提问卡 —— 没有轮次卡可嵌时，同一次 ask_user_question 的多道题合成一张可切换的卡：
* 建卡一次，之后作答、切换都原地 updateCard，不再每题一张。
* deps: { api: { createCard(chatId, card) -> {cardId, sequence}, updateCard(cardId, body) }, logger, uuid }
*/
function createQuestionPager(deps = {}) {
	const groups = /* @__PURE__ */ new Map();
	let seq = 0;
	const render = (g) => {
		const allAnswered = g.items.length > 0 && g.items.every((it) => Boolean(it.answer));
		const elements = questionPagerElements(g.items, g.index, (i) => `uqnavc:${encodeURIComponent(g.token)}:${i}`);
		if (allAnswered) elements.push({
			tag: "markdown",
			content: "这条提问已结束，可以直接发消息继续。"
		});
		return {
			schema: "2.0",
			header: { title: {
				tag: "plain_text",
				content: g.header
			} },
			body: { elements }
		};
	};
	const seqOf = (chatId) => {
		try {
			return Number(deps.activity?.seq?.(chatId) ?? 0) || 0;
		} catch {
			return 0;
		}
	};
	const pushedUp = (g) => Boolean(g.cardId && g.anchorSeq !== void 0 && seqOf(g.chatId) > g.anchorSeq);
	const parkedCard = (g) => ({
		schema: "2.0",
		header: { title: {
			tag: "plain_text",
			content: g.header || "提问"
		} },
		body: { elements: [{
			tag: "markdown",
			content: "已移到下方 ↓"
		}] }
	});
	const put = async (g) => {
		if (!g.cardId) return false;
		g.sequence = (g.sequence ?? 0) + 1;
		try {
			await deps.api.updateCard(g.cardId, {
				card: {
					type: "card_json",
					data: JSON.stringify(render(g))
				},
				sequence: g.sequence,
				uuid: deps.uuid?.() ?? randomUUID()
			});
			return true;
		} catch (err) {
			deps.logger?.warn?.(`question pager update failed: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
	};
	/** 1.0.10: 提问卡被顶到上面后，在聊天底部重开一张，旧卡原地收成一行提示。 */
	const moveDown = async (g) => {
		const oldCardId = g.cardId;
		const oldSequence = g.sequence ?? 0;
		let card;
		try {
			const entry = await deps.api.createCard(g.chatId, render(g), g.thread);
			const cardId = entry?.cardId;
			if (!cardId) throw new Error("CardKit create returned no card_id");
			g.cardId = cardId;
			g.sequence = entry?.sequence ?? 0;
			g.anchorSeq = seqOf(g.chatId);
			card = parkedCard(g);
			deps.logger?.info?.(`question pager moved: token=${g.token} card=${cardId}`);
		} catch (err) {
			deps.logger?.warn?.(`question pager move failed: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
		if (oldCardId && oldCardId !== g.cardId) try {
			await deps.api.updateCard(oldCardId, {
				card: {
					type: "card_json",
					data: JSON.stringify(card)
				},
				sequence: oldSequence + 1,
				uuid: deps.uuid?.() ?? randomUUID()
			});
		} catch (err) {
			deps.logger?.warn?.(`question pager park failed: ${err instanceof Error ? err.message : String(err)}`);
		}
		return true;
	};
	return {
		async open(chatId, header, questions, thread) {
			const token = `qc${(seq = seq + 1).toString(36)}${Date.now().toString(36)}`;
			const g = {
				token,
				chatId,
				thread,
				header: String(header ?? ""),
				index: 0,
				cardId: void 0,
				sequence: 0,
				items: (Array.isArray(questions) ? questions : []).filter(Boolean).map((q) => ({
					id: String(q?.id ?? ""),
					title: String(q?.title ?? ""),
					elements: q?.elements ?? [],
					staticElements: q?.staticElements ?? [{
						tag: "markdown",
						content: String(q?.title ?? "")
					}],
					answer: ""
				}))
			};
			groups.set(token, g);
			while (groups.size > 20) {
				const oldest = groups.keys().next().value;
				if (oldest === void 0 || oldest === token) break;
				groups.delete(oldest);
			}
			const entry = await deps.api.createCard(chatId, render(g), g.thread);
			g.cardId = entry?.cardId;
			g.sequence = entry?.sequence ?? 0;
			g.anchorSeq = seqOf(chatId);
			return {
				token,
				cardId: g.cardId
			};
		},
		navigate(token, index) {
			const g = groups.get(String(token ?? ""));
			if (!g) return false;
			const idx = Number(index);
			if (!Number.isFinite(idx)) return false;
			g.index = Math.min(Math.max(Math.floor(idx), 0), Math.max(0, g.items.length - 1));
			put(g);
			return true;
		},
		answered(token, questionId, note) {
			const g = groups.get(String(token ?? ""));
			if (!g) return false;
			const i = g.items.findIndex((it) => it.id === String(questionId ?? ""));
			if (i >= 0) {
				g.items[i].answer = String(note ?? "");
				const openIdx = nextUnansweredIndex(g.items, i);
				g.index = openIdx < 0 ? i : openIdx;
			}
			const settle = async () => {
				let ok;
				if (pushedUp(g)) {
					ok = await moveDown(g);
					if (!ok) ok = await put(g);
				} else ok = await put(g);
				const answered = g.items.filter((it) => Boolean(it.answer)).length;
				deps.logger?.info?.(`question pager settled: token=${g.token} card=${g.cardId ?? ""} answered=${answered}/${g.items.length} ok=${ok}`);
			};
			settle();
			return true;
		},
		has: (token) => groups.has(String(token ?? "")),
		inspect: (token) => {
			const g = groups.get(String(token ?? ""));
			if (!g) return void 0;
			return {
				token: g.token,
				cardId: g.cardId,
				sequence: g.sequence,
				index: g.index,
				items: g.items.map((it) => ({
					id: it.id,
					answered: Boolean(it.answer)
				}))
			};
		}
	};
}
/**
* 1.0.6: 一张卡里可能并排挂多道题的独立表单，飞书回传的 formValue 既可能是扁平 map
* （key 是表单项 name），也可能按表单名分组。这里取出当前这一题自己的字段。
*/
function questionFormValues(raw, questionId) {
	const fv = raw?.action?.formValue ?? raw?.action?.form_value;
	const flat = fv && typeof fv === "object" ? fv : {};
	const grouped = questionId ? flat[`qform_${questionId}`] : void 0;
	const src = grouped && typeof grouped === "object" ? grouped : flat;
	const pick = (key) => {
		const v = src[key];
		if (v !== void 0) return v;
		return questionId ? src[`${key}_${questionId}`] : void 0;
	};
	return {
		answer: pick("answer"),
		custom: pick("custom")
	};
}
/**
* 1.0.5: 从网页侧返回的答案里取第 index 条的摘要（结构不明时返回空串）。
*/
function summarizeAnswers(value, index) {
	try {
		const list = value?.answers ?? value?.value?.answers ?? (Array.isArray(value) ? value : []);
		const a = (Array.isArray(list) ? list[index] : void 0) ?? {};
		const text = [Array.isArray(a.selected) ? a.selected.filter(Boolean).join("、") : a.selected ? String(a.selected) : "", a.custom ? `自定义：${String(a.custom).slice(0, 40)}` : ""].filter(Boolean).join("；");
		return text ? `：${text.slice(0, 80)}` : "";
	} catch {
		return "";
	}
}
/** Single-select mode picker card — tap a button to switch (no typing). */
function modeCard(current, presets) {
	return markdownCard([
		"**Agent 模式**（单选，点按钮即切换，下条消息生效）",
		"",
		...(presets && presets.length > 0 ? presets : AGENT_PRESETS).map((p) => `- ${p.label}${p.trust === "user" ? "（自定义）" : ""}${current === p.id ? " ← 当前" : ""}：${p.desc ?? p.id}${p.broken ? `（不可用：${p.broken}）` : ""}`)
	].join("\n"), {
		header: "切换模式",
		accent: true
	});
}
/** Model picker card grouped by provider: provider header + one button per model. */
function modelCard(current, groups) {
	const elements = [{
		tag: "markdown",
		content: `**当前模型**: ${current?.provider ?? "?"}/${current?.model ?? "未设置"}`
	}, {
		tag: "markdown",
		content: "**按供应商选择模型**（点按钮即切换，下条消息生效）"
	}];
	let first = true;
	for (const g of groups) {
		if (g.models.length === 0) continue;
		if (!first) elements.push({ tag: "hr" });
		first = false;
		elements.push({
			tag: "markdown",
			content: `**${g.label ?? g.provider}**`
		});
		for (const m of g.models) elements.push({
			tag: "button",
			width: "fill",
			text: {
				tag: "plain_text",
				content: m.name ?? m.id
			},
			behaviors: [{
				type: "callback",
				value: { op: `model:${g.provider}/${m.id}` }
			}]
		});
	}
	if (first) elements.push({
		tag: "markdown",
		content: "（无可用模型列表）"
	});
	return {
		schema: "2.0",
		header: { title: {
			tag: "plain_text",
			content: "切换模型"
		} },
		body: { elements }
	};
}
/** Single-select permission picker card. */
function permissionCard(current) {
	return markdownCard([
		"**权限模式**（单选，点按钮即切换）",
		"",
		...PERMISSION_PRESETS.map((p) => `- ${p.label}${current === p.id ? " ← 当前" : ""}：${p.desc}`)
	].join("\n"), {
		header: "切换权限",
		accent: true
	});
}
/**
* Workspace history picker card (/resume): one button per historical session
* of the CURRENT workspace (newest first).
*
* User-friendliness decisions:
* - Relative times (5 分钟前 / 3 天前) instead of raw timestamps.
* - Stored preset badge per row; the CURRENT session is listed too but its
*   button is disabled (users see where they are).
* - Button op carries the session id URI-ENCODED — the card-action dispatcher
*   splits op at the FIRST ":" and lark-link session ids are full of colons
*   (`lark-link:dm:oc_x:nonce:0`); an unencoded id would lose its prefix and
*   the click would resolve to 未找到会话.
*/
function resumeCard(sessions, currentSessionId, opts = {}) {
	const now = opts.now ?? Date.now;
	const rel = (ts) => {
		const d = Math.max(0, now() - ts);
		const m = Math.floor(d / 6e4);
		if (m < 1) return "刚刚";
		if (m < 60) return `${m} 分钟前`;
		const h = Math.floor(m / 60);
		if (h < 24) return `${h} 小时前`;
		const day = Math.floor(h / 24);
		if (day < 30) return `${day} 天前`;
		return new Date(ts).toLocaleDateString("zh-CN");
	};
	const elements = [{
		tag: "markdown",
		content: "**恢复历史会话**（点按钮即恢复；或直接回复 `/resume <序号>`）"
	}];
	let n = 0;
	sessions.forEach((s) => {
		const isCurrent = s.id === currentSessionId;
		const titlePart = s.title ? s.title.slice(0, 32) : "会话";
		const btn = button(isCurrent ? `当前会话: ${titlePart}（${rel(s.createdAt)}）` : `#${++n} ${titlePart}（${rel(s.createdAt)}）`, { op: `resume:${encodeURIComponent(s.id)}` });
		if (isCurrent) btn.disabled = true;
		elements.push(btn);
	});
	if (currentSessionId && !sessions.some((s) => s.id === currentSessionId)) elements.push({
		tag: "markdown",
		content: `- 当前会话：刚刚开始（发消息即在此会话继续）`
	});
	if (sessions.length === 0) elements.push({
		tag: "markdown",
		content: "（该工作区暂无历史会话日志）"
	});
	elements.push({
		tag: "markdown",
		content: [
			"———",
			"💡 恢复后**下一条消息接续历史上下文**；此前的会话仍然保留，随时可再 `/resume` 切回。",
			"新起会话用 `/new`；换工作区用 `/workspace <路径>`。"
		].join("\n")
	});
	return {
		schema: "2.0",
		header: { title: {
			tag: "plain_text",
			content: "恢复历史会话"
		} },
		body: { elements }
	};
}
function sessionStatusLabel(st, lastError) {
	if (lastError) return "🔴 上次出错";
	if (st?.pendingInput?.includes?.("approval")) return "⏳ 等审批";
	if (st?.pendingInput?.includes?.("question")) return "❓ 等回答";
	if (st?.running) return "🟢 在跑";
	if (st?.active) return "⚪ 空闲";
	return "💤 休眠";
}
function sessionMdWidth(text) {
	let w = 0;
	for (const ch of String(text ?? "")) {
		const cp = ch.codePointAt(0) ?? 0;
		w += cp >= 4352 && (cp <= 4447 || cp === 9001 || cp === 9002 || cp >= 11904 && cp <= 42191 || cp >= 44032 && cp <= 55203 || cp >= 63744 && cp <= 64255 || cp >= 65040 && cp <= 65049 || cp >= 65072 && cp <= 65135 || cp >= 65280 && cp <= 65376 || cp >= 65504 && cp <= 65510) ? 2 : 1;
	}
	return w;
}
function truncateSessionTitle(text, max = 36) {
	const s = String(text ?? "");
	if (sessionMdWidth(s) <= max) return s;
	const chars = Array.from(s);
	const budget = max - 2;
	let width = 0;
	let cut = 0;
	let lastBreak = 0;
	for (let i = 0; i < chars.length; i++) {
		const w = sessionMdWidth(chars[i]);
		if (width + w > budget) break;
		width += w;
		cut = i + 1;
		if (chars[i] === " " || chars[i] === "-" || chars[i] === "_") lastBreak = cut;
	}
	let end = cut;
	if (lastBreak > 0 && sessionMdWidth(chars.slice(0, lastBreak).join("")) >= Math.floor(budget * .6)) end = lastBreak;
	return `${chars.slice(0, end).join("").replace(/\s+$/, "")}…`;
}
function shortSid(id) {
	const s = String(id ?? "");
	return (s.startsWith("session-") ? s.slice(8) : s).slice(0, 8);
}
/**
* 1.0.5 轮次卡：一轮一张卡、原地更新。运行中 → 等你回答 → 运行中 → 已完成/出错/已中止。
* 不设置 header 模板与颜色，状态只用 emoji 与文本表达。
*/
function elapsedText(ms) {
	const total = Math.max(1, Math.round((typeof ms === "number" && ms >= 0 ? ms : 0) / 1e3));
	if (total < 60) return `${total} 秒`;
	const minutes = Math.floor(total / 60);
	const rest = total % 60;
	return rest ? `${minutes} 分 ${rest} 秒` : `${minutes} 分`;
}
function turnStateLine(state, opts = {}) {
	if (state === "running") return `⏳ 运行中（已跑 ${elapsedText(opts.elapsedMs)}）`;
	if (state === "waiting") return `❓ 等你回答（已跑 ${elapsedText(opts.elapsedMs)}）`;
	return `${state === "done" ? "✅" : state === "aborted" ? "⏹️" : "⚠️"} **${opts.label ?? (state === "done" ? "完成" : state === "aborted" ? "已中止" : "出错")}**${typeof opts.elapsedMs === "number" ? ` · 耗时 ${elapsedText(opts.elapsedMs)}` : ""}`;
}
/**
* 一轮一张卡的 schema 2.0 结构（同一张卡原地更新）。
*/
/**
* 1.0.10: 旧轮次卡被顶到聊天上面之后收成一张只剩标题和一行提示的卡，按钮、表单一律不再出现。
*/
function parkedTurnCard(sid, title) {
	return {
		schema: "2.0",
		config: { update_multi: true },
		body: { elements: [{
			tag: "markdown",
			content: `**${String(title ?? "").trim() || "会话"}** · \`${shortSid(sid)}\``
		}, {
			tag: "markdown",
			content: "已移到下方 ↓"
		}] }
	};
}
/**
* 1.0.12: /fulltext on 时完成卡正文的上限。飞书卡片/富文本请求体上限 30KB，中文 UTF-8 3 字节/字，
* 8000 字能到 24KB，所以再加一道「正文 UTF-8 ≤ 20000 字节」；两者取更严者截断，
* 给标题、结果行、表单、按钮和 JSON 转义留出余量。
*/
function fitCardText(raw) {
	const text = String(raw ?? "").trim();
	if (!text) return {
		text: "（这一轮没有文字回复）",
		truncated: false
	};
	const maxChars = 8e3;
	const maxBytes = 2e4;
	const note = "…（后面还有，点「看全文」）";
	const bytesOf = (ch) => {
		const cp = ch.codePointAt(0);
		return cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
	};
	let reserve = 6;
	for (const ch of note) reserve += bytesOf(ch);
	const budget = maxBytes - reserve;
	const chars = Array.from(text);
	let bytes = 0;
	let cut = 0;
	while (cut < chars.length && cut < maxChars) {
		const b = bytesOf(chars[cut]);
		if (bytes + b > budget) break;
		bytes += b;
		cut++;
	}
	if (cut >= chars.length) return {
		text,
		truncated: false
	};
	const kept = chars.slice(0, cut).join("");
	return {
		text: kept + ((kept.split("```").length - 1) % 2 === 1 ? "\n```\n" : "") + note,
		truncated: true
	};
}
function turnCardState(opts = {}) {
	const sid = String(opts.sessionId ?? "");
	const turn = opts.turn === void 0 || opts.turn === null ? "" : String(opts.turn);
	const title = String(opts.title ?? "").trim();
	const state = opts.state ?? "running";
	const elements = [{
		tag: "markdown",
		content: `**${title || "会话"}** · \`${shortSid(sid)}\``
	}, {
		tag: "markdown",
		content: turnStateLine(state, opts)
	}];
	let shownAnswer = "";
	let showFull = true;
	if (state === "waiting") {
		const list = Array.isArray(opts.questions) ? opts.questions.filter(Boolean) : [];
		const rawIndex = Number(opts.questionIndex);
		const at = list.length ? Math.min(Math.max(Number.isFinite(rawIndex) ? Math.floor(rawIndex) : 0, 0), list.length - 1) : -1;
		shownAnswer = at >= 0 ? String(list[at]?.answer ?? "") : "";
		elements.push({ tag: "hr" });
		for (const el of questionPagerElements(opts.questions, opts.questionIndex, (i) => `uqnav:${encodeURIComponent(sid)}:${i}`)) elements.push(el);
	} else if (state !== "running") {
		const raw = String(opts.text ?? "").trim();
		const fitted = opts.fullText ? fitCardText(raw) : {
			text: raw ? raw.length > 300 ? `${raw.slice(0, 300)}…` : raw : "（这一轮没有文字回复）",
			truncated: false
		};
		elements.push({
			tag: "markdown",
			content: fitted.text
		});
		showFull = !opts.fullText || fitted.truncated;
	}
	for (const note of opts.notes ?? []) if (note && note !== shownAnswer) elements.push({
		tag: "markdown",
		content: note
	});
	const topicEntry = threadEntryButton({
		chatId: opts.chatId,
		threadMessageId: opts.threadMessageId,
		chatType: opts.chatType,
		sid
	});
	if (state === "running" || state === "waiting") {
		elements.push(button("停止", { op: `tstop:${encodeURIComponent(sid)}` }, "danger"));
		if (topicEntry) elements.push(topicEntry);
	}
	if (state === "done" || state === "error" || state === "aborted") {
		const formName = `tform_${sid.replace(/[^a-zA-Z0-9]/g, "").slice(-10) || "s"}`;
		elements.push({
			tag: "form",
			name: formName,
			elements: [{
				tag: "input",
				name: "reply",
				width: "fill",
				placeholder: {
					tag: "plain_text",
					content: "继续这一轮，直接输入…"
				},
				max_length: 1e3
			}, {
				tag: "button",
				name: `${formName}_go`,
				text: {
					tag: "plain_text",
					content: "继续"
				},
				type: "primary",
				width: "fill",
				form_action_type: "submit",
				behaviors: [{
					type: "callback",
					value: { op: `sreply:${encodeURIComponent(sid)}` }
				}]
			}]
		});
		if (showFull) elements.push(button("看全文", { op: `turnfull:${encodeURIComponent(sid)}${turn ? `#${turn}` : ""}` }, "primary"));
		if (topicEntry) elements.push(topicEntry);
		elements.push(button("会话列表", { op: "sessions" }));
	}
	return {
		schema: "2.0",
		config: { update_multi: true },
		body: { elements }
	};
}
/**
* 1.0.8 插话回执：steer 成功后在飞书回一条短文字（不建卡、不改轮次卡）。
*/
const STEER_NOTICE = "已插入当前轮，模型做完手头这一步就会看到";
/**
* 1.0.8 会话忙闲 → DSH 投递模式：在跑就 steer（插进当前轮的下一个 step），空闲就 queue（排下一轮）。
*/
/**
* 1.0.8 会话是否正在跑（决定入站消息走 steer 还是 followup）：
* 后端句柄的 isIdle() 只是 `agent.status === "idle"`，而 DSH 的 agent.status 是 phase 对象
* （{ kind: "idle" | "running" | ... }），字符串比较可能永远为 false；因此这里同时看 kind。
* 任一信号说空闲就算空闲；没有任何信号时按不忙处理（走 followup，保住 inbound 计数）。
*/
function agentLooksBusy(agent) {
	if (!agent) return false;
	try {
		if (agent.isIdle?.() === true) return false;
	} catch {}
	const st = agent.rawAgent?.status ?? agent.status;
	const kind = typeof st === "string" ? st : st?.kind;
	if (kind) return kind !== "idle";
	return agent.isIdle?.() === false;
}
function promptModeFor(before) {
	return before?.running ? "steer" : "queue";
}
/**
* 1.0.8 飞书入站分流：
* - 忙：steer 复用同一套 content 组装，插进当前轮下一个 step（同一 turn，不产生 turn/start），成功后回一条短文字；
*   steer 失败（老 DSH 没有 steer / 会话刚结束）回落 followup。
* - 空闲：原 followup 路径（排下一轮），照旧 noteInbound。
* 忙判定：handle.isIdle() 取反（agent.status !== "idle"），与 1.0.7 空闲回收同一依据。
* steer 绝不能 noteInbound：它不产生 turn/start，计数没人消费，会把后续网页轮次误判成飞书入站。
*/
async function deliverInbound(agent, text, attachments, opts = {}) {
	const label = opts.label ?? "session";
	const busy = agentLooksBusy(agent);
	const steerable = typeof agent.steer === "function";
	let steered = false;
	if (busy && steerable) try {
		await agent.steer(text, attachments);
		steered = true;
	} catch (err) {
		opts.logger?.warn?.(`steer failed for ${label}, falling back to followup: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (steered) {
		let notice = "none";
		if (opts.notice && opts.notify) try {
			await opts.notify(opts.notice);
			notice = "sent";
		} catch (err) {
			notice = "failed";
			opts.logger?.warn?.(`steer notice failed for ${label}: ${err instanceof Error ? err.message : String(err)}`);
		}
		opts.logger?.info?.(`inbound delivered: mode=steer busy=true notice=${notice} label=${label}`);
		return "steer";
	}
	const undo = opts.noteInbound?.(opts.sessionId);
	try {
		await agent.followup(text, attachments);
		opts.logger?.info?.(`inbound delivered: mode=followup busy=${busy} steerable=${steerable} label=${label}`);
		return "followup";
	} catch (err) {
		undo?.();
		opts.logger?.warn?.(`followup failed for ${label}: ${String(err)}`);
		return "failed";
	}
}
/**
* 1.0.5 轮次卡状态机：按 sessionId 追踪一轮，建卡一次之后只做串行原地更新。
* deps: { api:{createCard,deliverCard,updateCard}, chatFor(sid), titleFor(sid), onFallback(opts), logger, thresholdMs, tickMs, now, uuid }
*/
function createTurnCardSync(deps = {}) {
	const now = deps.now ?? Date.now;
	const thresholdMs = deps.thresholdMs ?? 12e4;
	const tickMs = deps.tickMs ?? 6e4;
	const tracked = /* @__PURE__ */ new Map();
	const inboundAt = /* @__PURE__ */ new Map();
	const promptAt = /* @__PURE__ */ new Map();
	const chains = /* @__PURE__ */ new Map();
	const warned = /* @__PURE__ */ new Set();
	const warn = (what, err) => {
		const key = String(what);
		if (warned.has(key)) return;
		warned.add(key);
		deps.logger?.warn?.(`turn card ${key}: ${err instanceof Error ? err.message : String(err)}`);
	};
	const activitySeq = (chatId) => {
		try {
			return Number(deps.activity?.seq?.(chatId) ?? 0) || 0;
		} catch {
			return 0;
		}
	};
	/** 1.0.10: 建卡之后这个 chat 又冒出新消息 → 这张卡已被顶到上面，不能再在「原地」更新里等结果。 */
	const pushedUp = (st) => Boolean(st.cardId && st.anchorSeq !== void 0 && activitySeq(st.chatId) > st.anchorSeq);
	const reasonState = (reason) => {
		const kind = String(typeof reason === "string" ? reason : reason?.kind ?? "completed");
		if (kind === "error" || reason && typeof reason === "object" && reason.error) return {
			state: "error",
			label: "出错"
		};
		if (kind === "aborted" || kind === "interrupted") return {
			state: "aborted",
			label: "已中止"
		};
		if (kind === "blocked") return {
			state: "aborted",
			label: "已中止（阻塞）"
		};
		if (kind === "max-tokens") return {
			state: "done",
			label: "完成（达到 token 上限）"
		};
		return {
			state: "done",
			label: "完成"
		};
	};
	const clearThreshold = (st) => {
		if (st.thresholdTimer) {
			clearTimeout(st.thresholdTimer);
			st.thresholdTimer = void 0;
		}
	};
	const stopTick = (st) => {
		if (st.ticker) {
			clearInterval(st.ticker);
			st.ticker = void 0;
		}
	};
	const turnOf = (event) => {
		const t = event?.data?.turn ?? event?.turn;
		return t === void 0 || t === null ? "" : String(t);
	};
	const prune = () => {
		if (tracked.size <= 50) return;
		for (const [sid, st] of tracked) {
			if (tracked.size <= 40) break;
			if (st.endedAt) {
				tracked.delete(sid);
				chains.delete(sid);
			}
		}
	};
	const present = (st, state, extra = {}) => turnCardState({
		sessionId: st.sid,
		turn: st.turn,
		title: st.title ?? "",
		state,
		label: extra.label ?? st.label,
		elapsedMs: extra.elapsedMs ?? (state === "running" || state === "waiting" ? now() - st.startedAt : st.elapsedMs ?? now() - st.startedAt),
		text: extra.text ?? st.text,
		fullText: deps.fullText?.() === true,
		notes: extra.notes ?? st.notes,
		questions: state === "waiting" ? extra.questions ?? st.questionItems : void 0,
		questionIndex: extra.questionIndex ?? st.questionIndex,
		chatId: st.chatId || deps.chatFor?.(st.sid),
		threadMessageId: deps.threadRootFor ? deps.threadRootFor(st.sid) ?? "" : void 0,
		chatType: deps.chatTypeFor?.(st.sid)
	});
	const putCard = async (st, card, state) => {
		if (!st.cardId) return false;
		const body = () => ({
			card: {
				type: "card_json",
				data: JSON.stringify(card)
			},
			sequence: st.sequence = (st.sequence ?? 0) + 1,
			uuid: deps.uuid?.() ?? randomUUID()
		});
		const markUpdated = () => {
			const questions = state === "waiting" ? st.questionItems?.length ?? 0 : 0;
			if (st.logCard === st.cardId && st.logState === state && st.logQuestions === questions) return;
			st.logCard = st.cardId;
			st.logState = state;
			st.logQuestions = questions;
			deps.logger?.info?.(`turn card updated: sid=${st.sid} card=${st.cardId} state=${state} questions=${questions}`);
		};
		const markFailed = (err, phase) => {
			if (st.failCard === st.cardId && st.failState === state) return;
			st.failCard = st.cardId;
			st.failState = state;
			deps.logger?.warn?.(`turn card update failed: sid=${st.sid} card=${st.cardId} state=${state} phase=${phase} error=${err instanceof Error ? err.message : String(err)}`);
		};
		const markOk = () => {
			st.failCard = void 0;
			st.failState = void 0;
			markUpdated();
		};
		try {
			await deps.api.updateCard(st.cardId, body());
			markOk();
			return true;
		} catch (err) {
			const str = String(err);
			if (!(str.includes("230020") || str.includes("rate limit") || str.includes("429"))) {
				markFailed(err, "update");
				return false;
			}
			await new Promise((r) => setTimeout(r, 600));
			try {
				await deps.api.updateCard(st.cardId, body());
				markOk();
				return true;
			} catch (retryErr) {
				markFailed(retryErr, "update-retry");
				return false;
			}
		}
	};
	const startTick = (st) => {
		if (st.ticker) return;
		const t = setInterval(() => {
			if (st.endedAt || st.status !== "running") return;
			flush(st, "running");
		}, tickMs);
		t.unref?.();
		st.ticker = t;
	};
	const push = async (st, state, extra = {}, opts = {}) => {
		const chatId = extra.chatId || st.chatId || deps.chatFor?.(st.sid);
		if (!chatId) return false;
		st.chatId = chatId;
		if (!st.title) st.title = deps.titleFor?.(st.sid) ?? "";
		const card = present(st, state, extra);
		if (!st.cardId || opts.fresh) try {
			const created = await deps.api.createCard({
				type: "card_json",
				data: JSON.stringify(withSessionKey(card, deps.keyFor?.(st.sid)))
			});
			const cardId = created?.card_id ?? created?.data?.card_id;
			if (!cardId) throw new Error("CardKit create returned no card_id");
			await deps.api.deliverCard({
				chatId,
				cardId,
				threadMessageId: deps.threadRootFor?.(st.sid) ?? ""
			});
			deps.logger?.info?.(`turn card created: sid=${st.sid} chat=${chatId} card=${cardId}`);
			st.cardId = cardId;
			st.sequence = 0;
			st.anchorSeq = activitySeq(chatId);
			startTick(st);
			return true;
		} catch (err) {
			warn("create", err);
			return false;
		}
		return putCard(st, card, state);
	};
	const chain = (st, run) => {
		const p = (chains.get(st.sid) ?? Promise.resolve()).then(run, run);
		chains.set(st.sid, p.then(() => void 0, () => void 0));
		return p.then((ok) => Boolean(ok), () => false);
	};
	const flush = (st, state, extra = {}) => chain(st, () => push(st, state, extra));
	const parkOldCard = async (st, cardId, sequence) => {
		try {
			await deps.api.updateCard(cardId, {
				card: {
					type: "card_json",
					data: JSON.stringify(parkedTurnCard(st.sid, st.title))
				},
				sequence,
				uuid: deps.uuid?.() ?? randomUUID()
			});
			return true;
		} catch (err) {
			deps.logger?.warn?.(`turn card park failed: sid=${st.sid} card=${cardId} error=${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
	};
	/**
	* 1.0.10: 这张卡已被顶上去 —— 在聊天底部新建一张完整状态的卡（后续 updateCard 都指向新卡），
	* 旧卡原地收成一行「已移到下方 ↓」。新建失败就退回原地更新，不让用户看不到结果。
	*/
	const moveDown = (st, state, extra = {}) => {
		const oldCardId = st.cardId;
		const oldSequence = st.sequence ?? 0;
		const reason = state === "waiting" ? "question-raised" : "turn-end";
		return chain(st, async () => {
			if (!await push(st, state, extra, { fresh: true })) return false;
			if (oldCardId && oldCardId !== st.cardId) await parkOldCard(st, oldCardId, oldSequence + 1);
			deps.logger?.info?.(`turn card moved down: sid=${st.sid} old=${oldCardId || "-"} new=${st.cardId} reason=${reason}`);
			return true;
		});
	};
	return {
		noteInbound(sid) {
			if (!sid) return void 0;
			inboundAt.set(sid, (inboundAt.get(sid) ?? 0) + 1);
			return () => {
				const left = (inboundAt.get(sid) ?? 1) - 1;
				if (left > 0) inboundAt.set(sid, left);
				else inboundAt.delete(sid);
			};
		},
		notePrompt(sid, chatId) {
			if (!sid) return;
			promptAt.set(sid, { chatId });
		},
		isTurnActive: (sid) => {
			const st = tracked.get(sid);
			return Boolean(st && !st.endedAt);
		},
		hasCard: (sid) => Boolean(tracked.get(sid)?.cardId),
		owns: (sid) => {
			const st = tracked.get(sid);
			return Boolean(st && st.origin !== "inbound");
		},
		inspect: (sid) => {
			const st = tracked.get(sid);
			if (!st) return void 0;
			return {
				sid: st.sid,
				turn: st.turn,
				origin: st.origin,
				status: st.status,
				cardId: st.cardId,
				sequence: st.sequence,
				startedAt: st.startedAt,
				elapsedMs: st.elapsedMs,
				endedAt: st.endedAt,
				text: st.text,
				notes: [...st.notes],
				questionIndex: st.questionIndex,
				questions: (st.questionItems ?? []).map((it) => ({
					id: it.id,
					answered: Boolean(it.answer)
				}))
			};
		},
		onTurnStart(sid, event) {
			if (!sid) return;
			const pm = promptAt.get(sid);
			const inbound = (inboundAt.get(sid) ?? 0) > 0;
			const origin = pm ? "prompt" : inbound ? "inbound" : "web";
			const prev = tracked.get(sid);
			if (prev) {
				stopTick(prev);
				clearThreshold(prev);
			}
			const st = {
				sid,
				turn: turnOf(event),
				origin,
				startedAt: typeof event?.time === "number" ? event.time : now(),
				status: "running",
				title: "",
				chatId: pm?.chatId,
				text: "",
				notes: [],
				questionItems: [],
				questionIndex: 0,
				sequence: 0
			};
			if (pm) promptAt.delete(sid);
			else if (inbound) {
				const left = (inboundAt.get(sid) ?? 1) - 1;
				if (left > 0) inboundAt.set(sid, left);
				else inboundAt.delete(sid);
			}
			tracked.delete(sid);
			tracked.set(sid, st);
			prune();
			if (origin === "inbound") return;
			if (origin === "prompt") {
				flush(st, "running");
				return;
			}
			if (!deps.chatFor?.(sid)) return;
			const timer = setTimeout(() => {
				st.thresholdTimer = void 0;
				if (st.endedAt || st.status !== "running" || st.cardId) return;
				deps.logger?.info?.(`turn card threshold: building sid=${st.sid}`);
				flush(st, "running");
			}, thresholdMs);
			timer.unref?.();
			st.thresholdTimer = timer;
		},
		onAssistantMessage(sid, text, turn) {
			const st = tracked.get(sid);
			if (!st || st.endedAt) return;
			const t = String(text ?? "").trim();
			if (t) st.text = t;
			const tv = turn === void 0 || turn === null ? "" : String(turn);
			if (tv) st.turn = tv;
		},
		onTurnEnd(sid, event) {
			const st = tracked.get(sid);
			if (!st || st.endedAt) return;
			clearThreshold(st);
			stopTick(st);
			const st2 = reasonState(event?.data?.reason ?? event?.reason ?? {});
			st.endedAt = now();
			st.elapsedMs = st.endedAt - st.startedAt;
			st.status = st2.state;
			st.turn = turnOf(event) || st.turn;
			st.label = st2.label;
			st.questionItems = [];
			st.questionIndex = 0;
			if (st.origin === "inbound") return;
			if (!(Boolean(st.cardId) || st.origin === "prompt" || st2.state !== "done")) return;
			(pushedUp(st) ? moveDown(st, st2.state).then((ok) => ok || flush(st, st2.state)) : flush(st, st2.state)).then((ok) => {
				if (ok || st.cardId || !deps.onFallback) return;
				try {
					deps.onFallback({
						sid: st.sid,
						chatId: st.chatId,
						title: st.title,
						label: st2.label,
						durationMs: st.elapsedMs,
						text: st.text,
						turn: st.turn
					});
				} catch (err) {
					warn("fallback", err);
				}
			});
		},
		async questionRaised(sid, chatId, question) {
			const st = tracked.get(sid);
			if (!st || st.endedAt || st.origin === "inbound") return false;
			clearThreshold(st);
			const beforeCardId = st.cardId;
			const list = (Array.isArray(question) ? question : [question]).filter(Boolean);
			st.status = "waiting";
			const added = [];
			for (const q of list) {
				const id = String(q?.id ?? "");
				if (!id || st.questionItems.some((it) => it.id === id)) continue;
				const item = {
					id,
					title: String(q?.title ?? ""),
					elements: q?.elements ?? [],
					staticElements: q?.staticElements ?? [{
						tag: "markdown",
						content: String(q?.title ?? "")
					}],
					answer: ""
				};
				st.questionItems.push(item);
				added.push(item);
			}
			const firstOpen = st.questionItems.findIndex((it) => !it.answer);
			st.questionIndex = firstOpen >= 0 ? firstOpen : 0;
			const target = { chatId: st.chatId || chatId };
			let ok;
			if (pushedUp(st)) {
				ok = await moveDown(st, "waiting", target);
				if (!ok) ok = await flush(st, "waiting", target);
			} else ok = await flush(st, "waiting", target);
			if (!ok) {
				st.questionItems = st.questionItems.filter((it) => !added.includes(it));
				st.questionIndex = 0;
				if (!st.questionItems.length) st.status = "running";
			}
			if (!ok) return { ok: false };
			return {
				ok: true,
				cardId: st.cardId,
				target: beforeCardId && beforeCardId === st.cardId ? "update" : "new"
			};
		},
		async questionAnswered(sid, note, questionId) {
			const st = tracked.get(sid);
			if (!st) return;
			if (note && !st.notes.includes(note)) st.notes.push(note);
			const id = questionId == null ? "" : String(questionId);
			if (id) {
				const item = st.questionItems.find((it) => it.id === id);
				if (item) item.answer = String(note ?? "");
			} else for (const it of st.questionItems) if (!it.answer) it.answer = String(note ?? "");
			const from = st.questionItems.findIndex((it) => it.id === id);
			const openIdx = from >= 0 ? nextUnansweredIndex(st.questionItems, from) : st.questionItems.findIndex((it) => !it.answer);
			if (st.endedAt) {
				flush(st, st.status, { notes: st.notes });
				return;
			}
			if (openIdx >= 0) {
				st.status = "waiting";
				st.questionIndex = openIdx;
				await flush(st, "waiting", { notes: st.notes });
				return;
			}
			st.status = "running";
			st.questionItems = [];
			st.questionIndex = 0;
			await flush(st, "running", { notes: st.notes });
		},
		navigate(sid, index) {
			const st = tracked.get(sid);
			if (!st || st.endedAt || st.status !== "waiting" || !st.questionItems.length) return false;
			const idx = Number(index);
			if (!Number.isFinite(idx)) return false;
			st.questionIndex = Math.min(Math.max(Math.floor(idx), 0), st.questionItems.length - 1);
			flush(st, "waiting");
			return true;
		}
	};
}
function smallSessionButton(text, value) {
	return {
		tag: "button",
		text: {
			tag: "plain_text",
			content: text
		},
		behaviors: [{
			type: "callback",
			value
		}],
		size: "small"
	};
}
/**
* 1.0.18: /sessions 会话卡改版。
*
* 顶部单独一块「当前会话」（标题 / 状态 / 模型 / 工作区 / 权限 / 短 id，running 时给「停止」，
* 另给「新会话」）；模型与权限改成 select_static，选中即对当前会话生效（选项值就是命令的参数，
* 回调统一落到 bridgeHandler 的 model / permission 分支，切换逻辑只有一份）。
* 下方只列「其他会话」：标题 · 状态 · 相对时间 · 模型 · 短 id，行末「切换」（running 再加「停止」）。
* 原来的 sessions_form（选会话 + 发消息）已删；`sessions:send` 回调仍保留以兼容旧卡片。
* 1.0.20（方案③）：列表行加「在话题中打开」（点了才建固定话题并绑定）；
* 话题内（opts.inThread）不提供切换：当前块标题改「本话题固定连接：X」，列表与切换提示全部隐藏。
*/
function sessionsCard(items, currentSessionId, now = Date.now, all = false, opts = {}) {
	const rel = (ts) => {
		const d = Math.max(0, now() - (ts ?? now()));
		const m = Math.floor(d / 6e4);
		if (m < 1) return "刚刚";
		if (m < 60) return `${m} 分钟前`;
		const h = Math.floor(m / 60);
		if (h < 24) return `${h} 小时前`;
		const day = Math.floor(h / 24);
		if (day < 30) return `${day} 天前`;
		return new Date(ts).toLocaleDateString("zh-CN");
	};
	const ck = typeof opts.ck === "string" ? opts.ck : "";
	const withCk = (v) => ck ? {
		...v,
		ck
	} : v;
	const inThread = opts.inThread === true;
	const others = items.filter((it) => it.sessionId !== currentSessionId);
	const shown = all ? others : others.filter((it) => it.title);
	const hidden = others.length - shown.length;
	const curItem = items.find((it) => it.sessionId === currentSessionId);
	const curStatus = curItem ? curItem.status || "⚪ 空闲" : "未知";
	const curModel = String(curItem?.model || [opts.current?.provider, opts.current?.model].filter(Boolean).join("/") || "").trim();
	const curPerm = String(curItem?.permission || opts.permission || "").trim();
	const curCwd = String(curItem?.cwd || opts.current?.cwd || "").trim();
	const elements = [];
	if (opts.resultLine) elements.push({
		tag: "markdown",
		content: String(opts.resultLine)
	});
	elements.push({
		tag: "column_set",
		flex_mode: "flow",
		columns: [{
			tag: "column",
			width: "auto",
			elements: [smallSessionButton("刷新", withCk({ op: "sessions:refresh" }))]
		}, {
			tag: "column",
			width: "auto",
			elements: [smallSessionButton("截图", withCk({ op: "sshot" }))]
		}]
	});
	if (currentSessionId) {
		const lines = [`**${inThread ? "本话题固定连接" : "当前会话"}**：${curItem?.title ? truncateSessionTitle(curItem.title) : "（无标题）"} · ${curStatus} · \`${shortSid(currentSessionId)}\``];
		const meta = [];
		if (curModel) meta.push(`模型：${curModel}`);
		if (curPerm) meta.push(`权限：${curPerm}`);
		if (meta.length) lines.push(meta.join(" · "));
		if (curCwd) lines.push(`工作区：${curCwd}`);
		elements.push({
			tag: "markdown",
			content: lines.join("\n")
		});
		const curActions = [];
		if (curItem?.running) curActions.push(smallSessionButton("停止", withCk({ op: `sstop:${encodeURIComponent(currentSessionId)}` })));
		if (!inThread) curActions.push(smallSessionButton("新会话", withCk({ op: "new" })));
		if (curActions.length) elements.push({
			tag: "column_set",
			flex_mode: "flow",
			columns: curActions.map((b) => ({
				tag: "column",
				width: "auto",
				elements: [b]
			}))
		});
	} else elements.push({
		tag: "markdown",
		content: "当前没有绑定会话，发消息会新建一个。"
	});
	const pickers = [];
	const modelOptions = [];
	for (const g of Array.isArray(opts.modelGroups) ? opts.modelGroups : []) for (const m of g?.models ?? []) modelOptions.push({
		text: {
			tag: "plain_text",
			content: `${g.label ?? g.provider} · ${m.name ?? m.id}`
		},
		value: `model:${g.provider}/${m.id}`
	});
	if (modelOptions.length) {
		const initial = curModel && modelOptions.some((o) => o.value === `model:${curModel}`) ? `model:${curModel}` : void 0;
		pickers.push({
			tag: "select_static",
			name: "model_pick",
			placeholder: {
				tag: "plain_text",
				content: "选择模型（选中即生效）"
			},
			options: modelOptions,
			...initial ? { initial_option: initial } : {},
			behaviors: [{
				type: "callback",
				value: withCk({ op: "pick:model" })
			}]
		});
	}
	const permOptions = (opts.permissions ?? PERMISSION_PRESETS).map((p) => ({
		text: {
			tag: "plain_text",
			content: p.label
		},
		value: `permission:${p.id}`
	}));
	const permInitial = curPerm && permOptions.some((o) => o.value === `permission:${curPerm}`) ? `permission:${curPerm}` : void 0;
	pickers.push({
		tag: "select_static",
		name: "permission_pick",
		placeholder: {
			tag: "plain_text",
			content: "选择权限（选中即生效）"
		},
		options: permOptions,
		...permInitial ? { initial_option: permInitial } : {},
		behaviors: [{
			type: "callback",
			value: withCk({ op: "pick:permission" })
		}]
	});
	if (pickers.length) elements.push({
		tag: "column_set",
		flex_mode: "none",
		columns: pickers.map((el) => ({
			tag: "column",
			width: "weighted",
			weight: 1,
			elements: [el]
		}))
	});
	if (inThread) {
		elements.push({
			tag: "markdown",
			content: `本话题只连这一个会话；要换会话回主窗口点「在话题中打开」，或直接在主窗口发消息。`
		});
		return {
			schema: "2.0",
			config: {
				update_multi: true,
				streaming_mode: false
			},
			header: { title: {
				tag: "plain_text",
				content: `DSH 会话（本话题固定连接）`
			} },
			body: { elements }
		};
	}
	elements.push({ tag: "hr" });
	shown.forEach((it) => {
		const parts = [
			`**${it.title ? truncateSessionTitle(it.title) : "（无标题）"}**`,
			it.status || "⚪ 空闲",
			rel(it.updatedAt),
			it.model ? String(it.model).split("/").pop() : "未知",
			shortSid(it.sessionId)
		];
		if (it.cwd && it.cwd !== curCwd) parts.push(it.cwd);
		if (it.permission && it.permission !== curPerm) parts.push(it.permission);
		const columns = [{
			tag: "column",
			width: "weighted",
			weight: 1,
			vertical_align: "center",
			elements: [{
				tag: "markdown",
				content: parts.join(" · ")
			}]
		}];
		const rowActions = [smallSessionButton("切换", withCk({ op: `sessions:${encodeURIComponent(it.sessionId)}` }))];
		rowActions.push(smallSessionButton("在话题中打开", withCk({ op: `sthread:${encodeURIComponent(it.sessionId)}` })));
		if (it.running) rowActions.push(smallSessionButton("停止", withCk({ op: `sstop:${encodeURIComponent(it.sessionId)}` })));
		for (const btn of rowActions) columns.push({
			tag: "column",
			width: "auto",
			vertical_align: "center",
			elements: [btn]
		});
		elements.push({
			tag: "column_set",
			flex_mode: "none",
			columns
		});
	});
	if (!shown.length) elements.push({
		tag: "markdown",
		content: "（没有可切换的会话；发 `/sessions all` 看最近 10 个）"
	});
	elements.push({
		tag: "markdown",
		content: "切换 = 这个单聊之后的消息都进所选会话；在话题中打开 = 新建一个只连该会话的固定话题（不合并、不删除会话）"
	});
	const notes = [all ? "最近 10 个会话" : "最近活跃的 8 个会话 · 发 /sessions all 看最近 10 个"];
	if (!all && hidden > 0) notes.push(`另有 ${hidden} 个无标题会话未显示，发 /sessions all 查看`);
	elements.push({
		tag: "markdown",
		content: `${notes.join(" · ")}`
	});
	return {
		schema: "2.0",
		config: {
			update_multi: true,
			streaming_mode: false
		},
		header: { title: {
			tag: "plain_text",
			content: `DSH 会话（其他 ${shown.length} 个）`
		} },
		body: { elements }
	};
}
/**
* 飞书 schema 2.0 下拉回调里取选中值：普通回调在 action.option，多选在 action.options[0]，
* 旧格式偶尔把值放进 action.value.option。值为字符串时直接用，为对象时取 .value。
*/
function selectStaticValue(raw) {
	const a = raw?.action ?? raw ?? {};
	const pick = (v) => typeof v === "string" ? v : v && typeof v === "object" ? v.value : void 0;
	const v = pick(a.option ?? (Array.isArray(a.options) ? a.options[0] : a.options) ?? a.value?.option);
	return typeof v === "string" ? v : "";
}
function statusCard(bridgeText, cur) {
	const sid = cur?.sessionId;
	const elements = [{
		tag: "markdown",
		content: bridgeText
	}];
	const stamp = /* @__PURE__ */ new Date();
	const hhmm = `${String(stamp.getHours()).padStart(2, "0")}:${String(stamp.getMinutes()).padStart(2, "0")}`;
	elements.push({
		tag: "markdown",
		content: `本卡生成于 ${hhmm}；之后桥接状态变化不会自动更新这张卡，以点「刷新」的结果为准。`
	});
	if (sid) {
		const lines = [`**当前会话**: ${cur.title || "（无标题）"} · \`${shortSid(sid)}\``, `**状态**: ${cur.status ?? "未知"}`];
		if (cur.cwd) lines.push(`**工作区**: \`${cur.cwd}\``);
		elements.push({
			tag: "markdown",
			content: lines.join("\n")
		});
	} else elements.push({
		tag: "markdown",
		content: "当前没有绑定会话，发消息会新建一个。"
	});
	elements.push(button("刷新", { op: "status" }), button("停止", { op: "stop" }, "danger"), button("切换会话", { op: "sessions" }), button("截图", { op: "shot" }), button("切换模型", { op: "model" }), button("切换权限", { op: "permission" }));
	return {
		schema: "2.0",
		config: { update_multi: true },
		header: { title: {
			tag: "plain_text",
			content: "📡 状态"
		} },
		body: { elements }
	};
}
function helpCard() {
	const card = markdownCard([
		"**可用命令**（点按钮或直接输入）",
		"",
		"- `/status` 桥接状态",
		"- `/sessions` 会话列表：看当前会话、切换会话、改模型和权限",
		"- `/mode` 切换 Agent 模式（标准/PTC/极简/创造）",
		"- `/permission` 切换权限（只读/工作区写/Full access）",
		"- `/new` 当前工作区新起会话",
		"- `/resume` 恢复当前工作区的历史会话",
		"- `/workspace <路径>` 切换工作区（`~` 可用）",
		"- `/stop` 停止当前会话任务",
		"- `/shot` 截 DSH 窗口发回",
		"- `/doctor` 生成诊断包（含 session log）",
		"- `/log [天数]` 发回插件日志（默认今天，最多 14 天）",
		"- `/fulltext on|off` 完成卡片是否默认显示全文",
		"- `/model` 查看/切换模型",
		"- `/lark-config k=v` 热改配置（嵌套键如 `streaming.enabled=true`）",
		"- `/lark setup|start|stop|status` 桥接管理",
		"- `/goal` 等 DSH 命令原样执行",
		"- skill 无需前缀：直接说任务（如「用 X skill 做 Y」）"
	].join("\n"), {
		header: "Lark Link 帮助",
		accent: true
	});
	card.body.elements.unshift(button("会话列表", { op: "sessions" }), button("当前状态", { op: "status" }, "primary"), button("停止", { op: "stop" }, "danger"), button("截图", { op: "shot" }), button("新会话", { op: "new" }), button("恢复历史", { op: "resume" }), button("切换模型", { op: "model" }), button("切换权限", { op: "permission" }));
	return card;
}
//#endregion
//#region src/sessions/conversation-manager.ts
function createConversationManager(deps) {
	const queues = /* @__PURE__ */ new Map();
	const hooks = /* @__PURE__ */ new Map();
	const hooksHandle = /* @__PURE__ */ new Map();
	/** 1.0.20: 单聊只有 rootId 命中登记的固定话题才进话题会话（deps.isThreadRoot 注入判定）。 */
	const keyFor = (msg) => ownKeyForMsg(msg, deps.p2pThreads?.() === true, deps.isThreadRoot);
	const enqueueSerial = (key, task) => {
		const next = (queues.get(key) ?? Promise.resolve()).then(task, task);
		queues.set(key, next.catch(() => void 0));
		return next;
	};
	const ensureUnderCap = async () => {
		if (deps.backend.size() < deps.maxSessions) return;
		deps.backend.disposeIdle(0);
		if (deps.backend.size() >= deps.maxSessions) {
			await new Promise((r) => setTimeout(r, 250));
			deps.backend.disposeIdle(0);
		}
	};
	return {
		keyFor,
		async handleMessage(msg, attachments) {
			const key = keyFor(msg);
			await ensureUnderCap();
			const agent = await deps.backend.ensureAgent(key);
			const prevAgent = hooksHandle.get(key);
			if (!hooks.has(key) || prevAgent !== agent) {
				hooks.get(key)?.();
				const detach = agent.onEvent((e) => deps.onEvent?.(key, e));
				hooks.set(key, detach);
				hooksHandle.set(key, agent);
			}
			const rawText = msg.text ?? msg.content ?? "";
			const text = stripLeadingMentions(rawText) || rawText;
			await enqueueSerial(key, async () => {
				await deliverInbound(agent, text, attachments, {
					sessionId: agent.sessionId ?? key,
					label: key,
					noteInbound: deps.noteInbound,
					notice: STEER_NOTICE,
					notify: (notice) => deps.notify?.(msg.chatId, notice, key),
					logger: deps.logger
				});
			});
		},
		async stop(key) {
			const agent = deps.backend.get(key);
			if (agent) await agent.cancel();
		},
		async dispose(key) {
			hooks.get(key)?.();
			hooks.delete(key);
			hooksHandle.delete(key);
			queues.delete(key);
			await deps.backend.dispose(key);
		},
		async rotate(key) {
			hooks.get(key)?.();
			hooks.delete(key);
			hooksHandle.delete(key);
			queues.delete(key);
			deps.backend.rotate(key);
		},
		sweep() {
			return deps.backend.disposeIdle(deps.idleTtlMs, deps.skipSweepKey);
		},
		size: () => deps.backend.size(),
		keys: () => [...queues.keys()],
		async disposeAll() {
			for (const detach of hooks.values()) detach();
			hooks.clear();
			hooksHandle.clear();
			await deps.backend.disposeAll();
			queues.clear();
		}
	};
}
//#endregion
//#region src/sessions/conversation-config.ts
function createConversationConfigStore(file) {
	let data = {};
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		if (parsed && typeof parsed === "object") data = parsed;
	} catch {}
	const persist = () => {
		try {
			writeFileSync(file, JSON.stringify(data, null, 2), { mode: 384 });
		} catch {}
	};
	const clean = (o) => {
		const out = {};
		if (o.workspaceRoot) out.workspaceRoot = o.workspaceRoot;
		if (o.provider) out.provider = o.provider;
		if (o.model) out.model = o.model;
		if (o.preset) out.preset = o.preset;
		if (o.activeSessionId) out.activeSessionId = o.activeSessionId;
		if (o.pendingThread) out.pendingThread = o.pendingThread;
		if (o.autoThreadRoot) out.autoThreadRoot = o.autoThreadRoot;
		return out;
	};
	return {
		get(key) {
			return data[key] ? { ...data[key] } : {};
		},
		set(key, partial) {
			const merged = clean({
				...data[key] ?? {},
				...partial
			});
			if (Object.keys(merged).length === 0) delete data[key];
			else data[key] = merged;
			persist();
		},
		clear(key) {
			delete data[key];
			persist();
		},
		keys() {
			return Object.keys(data);
		}
	};
}
//#endregion
//#region src/sessions/workspace-sessions.ts
/**
* Extract a human-readable title from a session's events:
* 1. session/title event (highest precedence)
* 2. first user message text (deterministic fallback)
*/
function extractTitleFromEvents(events) {
	if (!Array.isArray(events) || events.length === 0) return void 0;
	for (let i = events.length - 1; i >= 0; i--) {
		const ev = events[i];
		if (ev?.type === "session/title" && ev.data?.title) {
			const t = ev.data.title.trim();
			if (t) return t.slice(0, 36);
		}
	}
	for (let i = 0; i < events.length; i++) {
		const ev = events[i];
		if (ev?.type === "user/message") {
			const text = (ev.data?.content ?? []).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text?.trim()).filter(Boolean).join(" ");
			if (text) {
				const oneLine = (text.replace(/^\/[a-zA-Z0-9_-]+\s*/, "").trim() || text).replace(/[\r\n\t]+/g, " ").trim();
				if (oneLine) return oneLine.slice(0, 36);
			}
		}
	}
}
/**
* Port of dsh-session-persistence-jsonl's projectKey: `/`, `\` and `:` become
* `-` (consecutive runs collapse), safe `[A-Za-z0-9._-]` passes, everything
* else escapes as `~XXXX` (uppercase hex code unit); wrapped `--…--` with the
* readable part bounded to 251 chars and `root` when empty.
*/
function projectKeyOf(cwd) {
	if (cwd.length === 0) throw new Error("cannot encode an empty project path");
	let readable = "";
	let separatorRun = false;
	for (let i = 0; i < cwd.length; i++) {
		const ch = cwd[i];
		if (ch === "/" || ch === "\\" || ch === ":") {
			if (!separatorRun) readable += "-";
			separatorRun = true;
		} else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
			readable += ch;
			separatorRun = false;
		} else {
			readable += `~${cwd.charCodeAt(i).toString(16).toUpperCase().padStart(4, "0")}`;
			separatorRun = false;
		}
	}
	return `--${(readable.replace(/^-+/, "") || "root").slice(0, 251)}--`;
}
/** Decode an encoded session dir name (`~003A` → `:` etc.). */
function decodeSessionDirName(name) {
	return name.replace(/~([0-9A-Fa-f]{4})/g, (_m, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}
/** List historical sessions of one workspace, newest first, capped. */
async function listWorkspaceSessions(deps) {
	const limit = deps.limit ?? 10;
	const exclude = new Set(deps.exclude ?? []);
	let rows = [];
	if (deps.persistence?.list) try {
		rows = (await deps.persistence.list()).filter((h) => h.cwd === deps.cwd && h.origin !== "subagent" && !exclude.has(h.id)).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit).map((h) => {
			const title = deps.titleFor?.(h.id) ?? h.title;
			return {
				id: h.id,
				createdAt: h.createdAt,
				...h.agentPreset ? { preset: h.agentPreset } : {},
				...title ? { title } : {},
				source: "service"
			};
		});
	} catch {}
	if (rows.length === 0) {
		const dir = join(deps.sessionsRoot, projectKeyOf(deps.cwd));
		if (existsSync(dir)) {
			for (const name of readdirSync(dir)) {
				const log = join(dir, name, "session.jsonl.zstd");
				let mtime;
				try {
					mtime = statSync(log).mtimeMs;
				} catch {
					continue;
				}
				const id = decodeSessionDirName(name);
				if (exclude.has(id)) continue;
				const title = deps.titleFor?.(id);
				rows.push({
					id,
					createdAt: mtime,
					...title ? { title } : {},
					source: "scan"
				});
			}
			rows.sort((a, b) => b.createdAt - a.createdAt);
			rows = rows.slice(0, limit);
		}
	}
	if (deps.persistence && rows.length > 0) await Promise.allSettled(rows.map(async (row) => {
		if (row.title) return;
		if (deps.titleFor) {
			const t = deps.titleFor(row.id);
			if (t) {
				row.title = t;
				return;
			}
		}
		try {
			let events;
			if (deps.persistence?.inspect) events = (await deps.persistence.inspect(row.id))?.events;
			else if (deps.persistence?.load) events = (await deps.persistence.load(row.id))?.events;
			else if (deps.persistence?.readFrom) events = (await deps.persistence.readFrom(row.id, 0))?.events;
			if (events) {
				const extracted = extractTitleFromEvents(events);
				if (extracted) row.title = extracted;
			}
		} catch {}
	}));
	return rows;
}
//#endregion
//#region src/sessions/session-first-prompt.ts
/**
* 1.0.32 选择卡标题：从会话事件里取「用户说的第一句话」。
* 优先首个真实用户消息（source.kind === "user"，或老数据没有 source），跳过 DSH 注入的
* user-approval / time-context / system-reminder 等合成消息；没有用户消息才退回最后一个 session/title。
* 清洗规则沿用 workspace-sessions.ts:22（去 `/命令` 前缀、压成一行、截 36 字）。
*/
function extractFirstPromptFromEvents(events) {
	if (!Array.isArray(events) || events.length === 0) return void 0;
	for (const ev of events) {
		if (ev?.type !== "user/message") continue;
		const kind = ev?.data?.source?.kind;
		if (kind !== void 0 && kind !== "user") continue;
		const text = (ev.data?.content ?? []).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text.trim()).filter(Boolean).join(" ");
		if (!text) continue;
		if (text.startsWith("<system-reminder>")) continue;
		const oneLine = (text.replace(/^\/[a-zA-Z0-9_-]+\s*/, "").trim() || text).replace(/\s+/g, " ").trim();
		if (oneLine) return {
			text: oneLine.slice(0, 36),
			source: "prompt"
		};
	}
	for (let i = events.length - 1; i >= 0; i--) {
		const ev = events[i];
		if (ev?.type === "session/title" && ev?.data?.title) {
			const t = String(ev.data.title).trim();
			if (t) return {
				text: t.slice(0, 36),
				source: "title"
			};
		}
	}
}
/**
* 1.0.32 磁盘兜底：sessionQuery / sessionPersistence 都取不到时，冷读
* <DSH_HOME>/sessions/<projectKey>/<escaped sid>/session.v4.jsonl.zstd。
* 该文件由多个 zstd 帧拼接（实测 6~7 帧），node:zlib 只解第一帧，这里按帧魔数切段逐帧解压。
* sid → 文件路径的扫描结果（含未命中）进程内缓存，避免每次开选择卡都扫 1000+ 工作区目录。
*/
async function readFirstPromptFromDisk(deps) {
	const sessionsRoot = String(deps?.sessionsRoot ?? "");
	const sessionId = String(deps?.sessionId ?? "");
	const logger = deps?.logger;
	if (!sessionsRoot || !sessionId) return void 0;
	const cache = readFirstPromptFromDisk.cache ??= /* @__PURE__ */ new Map();
	const cacheKey = `${sessionsRoot}\0${sessionId}`;
	let logPath = cache.get(cacheKey);
	if (logPath === void 0) {
		let encoded = "";
		for (let i = 0; i < sessionId.length; i++) {
			const ch = sessionId[i];
			encoded += /^[A-Za-z0-9._-]$/.test(ch) ? ch : `~${sessionId.charCodeAt(i).toString(16).toUpperCase().padStart(4, "0")}`;
		}
		let projects = [];
		try {
			projects = await readdir(sessionsRoot);
		} catch (err) {
			logger?.warn?.(`first prompt scan failed: root=${sessionsRoot} sid=${sessionId} ${err instanceof Error ? err.message : String(err)}`);
		}
		const batchSize = 32;
		for (let i = 0; i < projects.length && !logPath; i += batchSize) logPath = (await Promise.all(projects.slice(i, i + batchSize).map(async (project) => {
			const candidate = join(sessionsRoot, project, encoded, "session.v4.jsonl.zstd");
			try {
				await access(candidate);
				return candidate;
			} catch {
				return "";
			}
		}))).find(Boolean) ?? void 0;
		if (logPath === void 0) {
			logger?.info?.(`first prompt not found on disk: root=${sessionsRoot} sid=${sessionId} projects=${projects.length}`);
			logPath = null;
		}
		cache.set(cacheKey, logPath);
	}
	if (!logPath) return void 0;
	try {
		const buf = await readFile(logPath);
		const offsets = [];
		for (let i = 0; i <= buf.length - 4; i++) if (buf[i] === 40 && buf[i + 1] === 181 && buf[i + 2] === 47 && buf[i + 3] === 253) offsets.push(i);
		const chunks = [];
		let frameErr = "";
		let failed = 0;
		for (let k = 0; k < offsets.length; k++) try {
			chunks.push(zstdDecompressSync(buf.subarray(offsets[k], offsets[k + 1] ?? buf.length)));
		} catch (err) {
			failed++;
			if (!frameErr) frameErr = err instanceof Error ? err.message : String(err);
		}
		if (!offsets.length) logger?.info?.(`first prompt disk: no zstd frame in ${logPath}`);
		else if (failed) logger?.warn?.(`first prompt zstd decode failed: file=${logPath} sid=${sessionId} frames=${offsets.length} failed=${failed} ${frameErr}`);
		const events = [];
		for (const line of Buffer.concat(chunks).toString("utf8").split("\n")) {
			if (!line.trim()) continue;
			try {
				events.push(JSON.parse(line));
			} catch {}
		}
		return extractFirstPromptFromEvents(events);
	} catch (err) {
		logger?.warn?.(`first prompt read failed: sid=${sessionId} ${err instanceof Error ? err.message : String(err)}`);
		return;
	}
}
//#endregion
//#region src/outbound/outbox.ts
/** Unref'd sleep so an idle pump never keeps the process alive. */
function sleep$2(ms) {
	return new Promise((resolve) => {
		setTimeout(resolve, ms).unref?.();
	});
}
function createOutbox(deps) {
	const now = deps.now ?? Date.now;
	const dir = deps.dir;
	mkdirSync(join(dir, "blobs"), { recursive: true });
	/** id -> envelope (all statuses, bounded by prune). */
	const envelopes = /* @__PURE__ */ new Map();
	/** laneKey -> array of envelope ids in FIFO order (pending+failed+sending). */
	const lanes = /* @__PURE__ */ new Map();
	/** dedupeKey -> done/fatal envelope id (idempotency, 30d). */
	const sentKeys = /* @__PURE__ */ new Map();
	const isFatal = deps.isFatalError ?? ((e) => /400|403|invalid|not found/i.test(e));
	let draining = false;
	let stopped = false;
	let pruneTimer;
	const activeDeliveries = /* @__PURE__ */ new Set();
	const laneQueues = /* @__PURE__ */ new Map();
	/** Wake signal for the idle pump (set while it waits). */
	let idleWake;
	const emitStats = () => {
		try {
			let pending = 0;
			let failed = 0;
			for (const env of envelopes.values()) {
				if (env.status === "pending" || env.status === "failed") pending++;
				if (env.status === "failed") failed++;
			}
			deps.onStatsChange?.({
				pending,
				failed
			});
		} catch {}
	};
	const segmentPath = (n) => join(dir, `seg-${n}.jsonl`);
	function loadSegment(file) {
		try {
			const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
			for (const line of lines) try {
				const env = JSON.parse(line);
				envelopes.set(env.id, env);
				if (env.dedupeKey) sentKeys.set(env.dedupeKey, env.id);
				if (env.status === "pending" || env.status === "failed" || env.status === "sending") {
					const lane = lanes.get(env.laneKey) ?? [];
					lane.push(env.id);
					lanes.set(env.laneKey, lane);
				}
			} catch {}
		} catch {}
	}
	function rebuildFromDisk() {
		envelopes.clear();
		lanes.clear();
		sentKeys.clear();
		let segs = [];
		try {
			segs = readdirSync(dir).filter((f) => /^seg-\d+\.jsonl$/.test(f)).sort((a, b) => {
				return Number(basename(a).match(/\d+/)?.[0] ?? 0) - Number(basename(b).match(/\d+/)?.[0] ?? 0);
			});
		} catch {
			segs = [];
		}
		for (const seg of segs) loadSegment(join(dir, seg));
		let changed = false;
		for (const env of envelopes.values()) if (env.status === "sending") {
			env.status = "pending";
			env.updatedAt = now();
			changed = true;
		}
		if (changed) persistAll();
	}
	function persistAll() {
		try {
			const segFile = segmentPath(Math.floor(now() / 1e3));
			const lines = [...envelopes.values()].map((e) => JSON.stringify(e));
			const tmp = `${segFile}.tmp`;
			writeFileSync(tmp, lines.join("\n") + "\n", { mode: 384 });
			renameSync(tmp, segFile);
			const cutoff = now() - deps.cfg.retainDays * 864e5;
			for (const f of readdirSync(dir).filter((x) => /^seg-\d+\.jsonl$/.test(x))) if (Number(basename(f).match(/\d+/)?.[0] ?? 0) * 1e3 < cutoff) try {
				rmSync(join(dir, f));
			} catch {}
		} catch {}
	}
	function spill(payload) {
		if (JSON.stringify(payload).length <= deps.cfg.blobThreshold) return { payload };
		const ref = `${randomUUID()}.json`;
		try {
			writeFileSync(join(dir, "blobs", ref), JSON.stringify(payload), { mode: 384 });
			return { blobRef: ref };
		} catch {
			return { payload };
		}
	}
	function resolvePayload(env) {
		if (env.payload) return env.payload;
		if (env.blobRef) try {
			return JSON.parse(readFileSync(join(dir, "blobs", env.blobRef), "utf8"));
		} catch {
			return;
		}
	}
	function enqueue(input) {
		if (stopped) return void 0;
		if (!input.skipDedupe && sentKeys.has(input.dedupeKey)) return void 0;
		if (envelopes.size >= deps.cfg.pendingCap) return;
		const id = randomUUID();
		const spilled = spill(input.payload);
		const env = {
			id,
			dedupeKey: input.dedupeKey,
			laneKey: input.laneKey,
			route: input.route,
			kind: input.kind,
			status: "pending",
			attempts: 0,
			nextRetryAt: now(),
			createdAt: now(),
			updatedAt: now(),
			...spilled
		};
		envelopes.set(id, env);
		sentKeys.set(input.dedupeKey, id);
		const lane = lanes.get(input.laneKey) ?? [];
		lane.push(id);
		lanes.set(input.laneKey, lane);
		persistAll();
		idleWake?.();
		emitStats();
		return id;
	}
	async function deliverOne(id) {
		const env = envelopes.get(id);
		if (!env || env.status === "done" || env.status === "fatal") return;
		const payload = resolvePayload(env);
		if (!payload) {
			env.status = "fatal";
			env.error = "payload unresolved (blob missing)";
			env.updatedAt = now();
			return;
		}
		env.status = "sending";
		env.updatedAt = now();
		const resolved = {
			...env,
			payload
		};
		const result = await deps.sender.deliver(resolved, payload);
		if (result.ok) {
			env.status = "done";
			env.updatedAt = now();
			if (env.dedupeKey) sentKeys.set(env.dedupeKey, env.id);
		} else {
			env.attempts += 1;
			env.error = result.error;
			env.updatedAt = now();
			if (!result.retryable || isFatal(result.error)) env.status = "fatal";
			else if (env.attempts >= deps.cfg.maxAttempts) env.status = "fatal";
			else {
				env.status = "failed";
				const backoff = Math.min(deps.cfg.backoffMaxMs, 1e3 * 2 ** Math.min(env.attempts - 1, 10));
				env.nextRetryAt = now() + backoff;
			}
		}
		persistAll();
		emitStats();
	}
	/** Drain one lane FIFO. Failed messages fall out; retry sweep picks them up. */
	async function drainLane(laneKey) {
		const ids = lanes.get(laneKey);
		if (!ids || ids.length === 0) return;
		const head = ids.shift();
		lanes.set(laneKey, ids);
		if (head !== void 0) await deliverOne(head);
	}
	/** Retry sweep: re-drain 'failed' envelopes whose nextRetryAt has passed. */
	function retrySweep() {
		let woke = false;
		const due = [];
		for (const env of envelopes.values()) if (env.status === "failed" && env.nextRetryAt <= now()) due.push(env.id);
		for (const id of due) {
			const env = envelopes.get(id);
			if (env) {
				const lane = lanes.get(env.laneKey) ?? [];
				if (!lane.includes(id)) {
					lane.push(id);
					lanes.set(env.laneKey, lane);
					woke = true;
				}
			}
		}
		if (woke) idleWake?.();
	}
	async function pump() {
		if (draining) return;
		draining = true;
		try {
			while (!stopped) {
				retrySweep();
				let worked = false;
				for (const laneKey of lanes.keys()) {
					const ids = lanes.get(laneKey);
					if (ids && ids.length > 0) {
						worked = true;
						const next = (laneQueues.get(laneKey) ?? Promise.resolve()).then(() => drainLane(laneKey));
						laneQueues.set(laneKey, next.catch(() => void 0));
						activeDeliveries.add(next);
						next.finally(() => activeDeliveries.delete(next));
					}
				}
				if (!worked) {
					await new Promise((resolve) => {
						idleWake = resolve;
						setTimeout(() => {
							idleWake = void 0;
							resolve();
						}, 200).unref?.();
					});
					idleWake = void 0;
				} else await sleep$2(25);
			}
		} finally {
			draining = false;
		}
	}
	function doPrune() {
		const cutoff = now() - deps.cfg.retainDays * 864e5;
		let changed = false;
		for (const [id, env] of envelopes) if ((env.status === "done" || env.status === "fatal") && env.updatedAt < cutoff) {
			envelopes.delete(id);
			if (env.blobRef) try {
				rmSync(join(dir, "blobs", env.blobRef));
			} catch {}
			changed = true;
		}
		if (changed) persistAll();
		emitStats();
	}
	return {
		enqueue,
		start() {
			stopped = false;
			const cadence = deps.pruneIntervalMs ?? Math.max(36e5, Math.min(864e5, deps.cfg.retainDays * 36e5));
			doPrune();
			pruneTimer = setInterval(() => doPrune(), cadence);
			if (pruneTimer.unref) pruneTimer.unref();
			pump();
		},
		async stop() {
			stopped = true;
			if (pruneTimer) clearInterval(pruneTimer);
			pruneTimer = void 0;
			await Promise.allSettled([...activeDeliveries]);
		},
		pendingCount() {
			let n = 0;
			for (const env of envelopes.values()) if (env.status === "pending" || env.status === "failed") n++;
			return n;
		},
		failedCount() {
			let n = 0;
			for (const env of envelopes.values()) if (env.status === "failed") n++;
			return n;
		},
		prune: doPrune,
		rebuildFromDisk,
		lanes: () => [...lanes.keys()]
	};
}
//#endregion
//#region src/outbound/event-forwarder.ts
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
		...route.quoteMessageId ? { quoteMessageId: route.quoteMessageId } : {}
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
	const headerOf = (card) => opts.header ? { header: { title: {
		tag: "plain_text",
		content: card
	} } } : {};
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
					cardId = extractCardId(await opts.api.createCard(createPayload(acc || " ", true)));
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
				cardId = extractCardId(await opts.api.createCard(createPayload(text || " ", false)));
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
//#endregion
//#region src/outbound/outbound-router.ts
function createRouteStore(file, now = Date.now) {
	let routes = /* @__PURE__ */ new Map();
	try {
		const raw = readFileSync(file, "utf8");
		const parsed = JSON.parse(raw);
		routes = new Map(parsed.map((r) => [r.sessionKey, r]));
	} catch {
		routes = /* @__PURE__ */ new Map();
	}
	const pendingTimers = /* @__PURE__ */ new Map();
	const persist = () => {
		for (const t of pendingTimers.values()) clearTimeout(t);
		pendingTimers.clear();
		try {
			writeFileSync(file, JSON.stringify([...routes.values()], null, 2), { mode: 384 });
		} catch {}
	};
	const schedulePersist = (key) => {
		if (pendingTimers.has(key)) return;
		const timer = setTimeout(() => {
			pendingTimers.delete(key);
			persist();
		}, 3e3);
		timer.unref?.();
		pendingTimers.set(key, timer);
	};
	return {
		get(key) {
			return routes.get(key);
		},
		all() {
			return [...routes.values()];
		},
		upsert(route) {
			routes.set(route.sessionKey, route);
			persist();
		},
		touch(key, lastMessageId) {
			const r = routes.get(key);
			if (!r) return;
			r.updatedAt = now();
			if (lastMessageId !== void 0) r.lastMessageId = lastMessageId;
			schedulePersist(key);
		},
		setThreadId(key, threadId) {
			const r = routes.get(key);
			if (!r || !threadId || r.threadId === threadId) return;
			r.threadId = threadId;
			persist();
		},
		remove(key) {
			routes.delete(key);
			persist();
		},
		prune(maxAgeMs) {
			const cutoff = now() - maxAgeMs;
			let changed = false;
			for (const [k, r] of routes) if (r.updatedAt < cutoff) {
				routes.delete(k);
				changed = true;
			}
			if (changed) persist();
		},
		persist
	};
}
//#endregion
//#region src/inbound/transport.ts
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
//#endregion
//#region src/inbound/connection-supervisor.ts
const sleep$1 = (ms) => new Promise((r) => {
	setTimeout(r, ms).unref?.();
});
function createConnectionSupervisor(deps) {
	const now = deps.now ?? Date.now;
	let state = "idle";
	let timer;
	let stopped = false;
	let probeFailStreak = 0;
	let reconnectAttempts = 0;
	const setState = (s, detail) => {
		state = s;
		deps.status.setConn(s, detail ? { lastError: detail } : {});
		deps.onStateChange?.(s, detail);
		if (detail) deps.logger?.warn(`conn -> ${s}: ${detail}`);
		else deps.logger?.info(`conn -> ${s}`);
	};
	async function ensureConnected() {
		if (stopped) return;
		if (deps.transport.isConnected()) {
			if (state !== "connected") setState("connected");
			return;
		}
		if (state === "quarantined") return;
		if (deps.quota.tripped()) {
			setState("quarantined", `quota breaker tripped (${deps.cfg.quotaLimit}/${deps.cfg.quotaWindowMinutes}min); retry after reset`);
			return;
		}
		if (reconnectAttempts >= deps.cfg.maxReconnectAttempts) {
			deps.quota.recordFailure();
			setState("quarantined", `reconnect attempts exhausted (${reconnectAttempts}); circuit breaker armed`);
			return;
		}
		setState("connecting");
		deps.quota.recordConnect();
		try {
			await deps.transport.start();
		} catch (err) {
			deps.logger?.error(`transport.start threw: ${String(err)}`);
		}
		if (deps.transport.isConnected()) {
			reconnectAttempts = 0;
			probeFailStreak = 0;
			setState("connected");
		} else {
			reconnectAttempts++;
			deps.quota.recordFailure();
			if (deps.quota.tripped()) {
				setState("quarantined", `quota breaker tripped after ${reconnectAttempts} failed connects`);
				return;
			}
			setState("reconnecting", `connect failed (attempt ${reconnectAttempts}/${deps.cfg.maxReconnectAttempts})`);
		}
	}
	async function tick() {
		if (stopped) return;
		if (state === "quarantined") {
			const liftAt = deps.quota.resetAt();
			if (liftAt === void 0 || now() >= liftAt) {
				deps.logger?.info("quota window reset — auto-recovering from quarantine");
				deps.quota.reset();
				reconnectAttempts = 0;
				if (state === "quarantined") state = "reconnecting";
				await ensureConnected();
			}
			return;
		}
		let ok = false;
		try {
			ok = await Promise.race([deps.transport.probe(), sleep$1(deps.cfg.probeTimeoutMs).then(() => false)]);
		} catch {
			ok = false;
		}
		deps.status.update({
			lastProbeAt: now(),
			lastProbeOk: ok,
			wsReady: deps.transport.wsReady()
		});
		if (ok) {
			probeFailStreak = 0;
			if (!deps.transport.isConnected()) {
				reconnectAttempts = 0;
				await ensureConnected();
			} else if (state !== "connected") setState("connected");
			return;
		}
		probeFailStreak++;
		if (probeFailStreak >= deps.cfg.probeFailThreshold) {
			if (deps.transport.isConnected()) setState("degraded", `probe failed ${probeFailStreak}x`);
			await ensureConnected();
		}
	}
	return {
		async start() {
			stopped = false;
			setState("connecting");
			await ensureConnected();
			timer = setInterval(() => void tick(), deps.cfg.probeIntervalMs);
			timer.unref?.();
		},
		async stop() {
			stopped = true;
			if (timer) clearInterval(timer);
			await deps.transport.stop();
			setState("stopped");
		},
		async tick() {
			await tick();
		},
		state: () => state,
		async reconnect() {
			reconnectAttempts = 0;
			deps.quota.reset();
			await deps.transport.stop();
			await ensureConnected();
		}
	};
}
//#endregion
//#region src/inbound/missed-compensation.ts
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
//#endregion
//#region src/inbound/group-trigger.ts
function createGroupTrigger(deps) {
	return { shouldTrigger(msg) {
		if (msg.chatType !== "group") return true;
		const { policy, keywords, alsoOnReply } = deps.cfg();
		const botOpenId = deps.botOpenId?.();
		const isReplyToBot = msg.parentId !== void 0 || msg.rootId !== void 0;
		switch (policy) {
			case "open": return true;
			case "mention":
				if (botOpenId !== void 0 && msg.mentions.includes(botOpenId)) return true;
				if (msg.mentions.length > 0 || msg.chatMode === "group_at") return true;
				return alsoOnReply && isReplyToBot;
			case "keywords":
				if (keywords.some((k) => (msg.text ?? "").includes(k))) return true;
				return alsoOnReply && isReplyToBot;
			case "reply": return isReplyToBot;
			default: return false;
		}
	} };
}
//#endregion
//#region src/application/bridge-context.ts
function createBridgeContext(deps) {
	/**
	* 1.0.20（方案③）: p2pThreadSessions 不再当总开关，只保留 1.0.15 兼容语义：
	* 置 true 时未登记的 root 也当话题；默认 false 就是「只有登记过的固定话题才分会话」。
	*/
	const legacyTopicsOn = () => deps.cfg?.().p2pThreadSessions === true;
	/** 1.0.20: rootId 是不是本地登记的固定话题根（routes.json 命中才认，老话题记录也算）。 */
	const isThreadRoot = (chatId, rootId) => {
		if (!chatId || !rootId) return false;
		return routeIsThreadRoot(deps.router?.get?.(threadSessionKey(chatId, rootId)), rootId);
	};
	const ownKey = (msg) => ownKeyForMsg(msg, legacyTopicsOn(), isThreadRoot);
	let _conversations;
	let _transport;
	let _outbox;
	let _forwarder;
	let _compensation;
	let _botOpenId;
	let _started = false;
	return {
		get conversations() {
			return _conversations;
		},
		setConversations(v) {
			_conversations = v;
		},
		get backend() {
			return deps.backend;
		},
		get transport() {
			return _transport;
		},
		setTransport(v) {
			_transport = v;
		},
		get outbox() {
			return _outbox;
		},
		setOutbox(v) {
			_outbox = v;
		},
		get router() {
			return deps.router;
		},
		get forwarder() {
			return _forwarder;
		},
		setForwarder(v) {
			_forwarder = v;
		},
		get compensation() {
			return _compensation;
		},
		setCompensation(v) {
			_compensation = v;
		},
		get sender() {
			return deps.sender;
		},
		get attachments() {
			return deps.attachmentsRef?.();
		},
		get logger() {
			return deps.logger;
		},
		get cfg() {
			return deps.cfg;
		},
		get configStore() {
			return deps.configStore;
		},
		get status() {
			return deps.status;
		},
		botOpenId: () => _botOpenId,
		setBotOpenId(v) {
			_botOpenId = v;
		},
		started: () => _started,
		setStarted(v) {
			_started = v;
		},
		conversationKeyFor: (msg) => ownKey(msg),
		isThreadRoot,
		threadRootFor(msg) {
			if (!isThreadRoot(msg?.chatId, msg?.rootId)) return "";
			return msg.rootId;
		},
		quoteRootFor(msg) {
			if (msg?.chatType !== "p2p") return "";
			if (!msg.rootId || isThreadRoot(msg.chatId, msg.rootId)) return "";
			return msg.rootId;
		},
		commandKeyFor(msg) {
			if (typeof msg?.sessionKey === "string" && msg.sessionKey) return msg.sessionKey;
			return ownKey(msg);
		},
		routeFor(key) {
			return deps.router?.get(key);
		},
		async markDone(key, triggerMessageId) {
			if (!triggerMessageId || !deps.sender) return;
			const doneEmoji = deps.cfg().reactions.done || "DONE";
			deps.logger.info(`markDone: ${key} -> ${triggerMessageId} (${doneEmoji})`);
			try {
				await deps.sender.addReaction(triggerMessageId, doneEmoji);
			} catch (err) {
				deps.logger.warn(`markDone reaction failed for ${key}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
	};
}
//#endregion
//#region src/common/reactions.ts
/** All Feishu-valid emoji_type values (open.feishu.cn …/emojis-introduce). */
const VALID_EMOJI_TYPES = /* @__PURE__ */ new Set([
	"OK",
	"THUMBSUP",
	"THANKS",
	"MUSCLE",
	"FINGERHEART",
	"APPLAUSE",
	"FISTBUMP",
	"JIAYI",
	"DONE",
	"SMILE",
	"BLUSH",
	"LAUGH",
	"SMIRK",
	"LOL",
	"FACEPALM",
	"LOVE",
	"WINK",
	"PROUD",
	"WITTY",
	"SMART",
	"SCOWL",
	"THINKING",
	"SOB",
	"CRY",
	"ERROR",
	"NOSEPICK",
	"HAUGHTY",
	"SLAP",
	"SPITBLOOD",
	"TOASTED",
	"GLANCE",
	"DULL",
	"INNOCENTSMILE",
	"JOYFUL",
	"WOW",
	"TRICK",
	"YEAH",
	"ENOUGH",
	"TEARS",
	"EMBARRASSED",
	"KISS",
	"SMOOCH",
	"DROOL",
	"OBSESSED",
	"MONEY",
	"TEASE",
	"SHOWOFF",
	"COMFORT",
	"CLAP",
	"PRAISE",
	"STRIVE",
	"XBLUSH",
	"SILENT",
	"WAVE",
	"WHAT",
	"FROWN",
	"SHY",
	"DIZZY",
	"LOOKDOWN",
	"CHUCKLE",
	"WAIL",
	"CRAZY",
	"WHIMPER",
	"HUG",
	"BLUBBER",
	"WRONGED",
	"HUSKY",
	"SHHH",
	"SMUG",
	"ANGRY",
	"HAMMER",
	"SHOCKED",
	"TERROR",
	"PETRIFIED",
	"SKULL",
	"SWEAT",
	"SPEECHLESS",
	"SLEEP",
	"DROWSY",
	"YAWN",
	"SICK",
	"PUKE",
	"BETRAYED",
	"HEADSET",
	"EatingFood",
	"MeMeMe",
	"Sigh",
	"Typing",
	"Lemon",
	"Get",
	"LGTM",
	"OnIt",
	"OneSecond",
	"VRHeadset",
	"YouAreTheBest",
	"SALUTE",
	"SHAKE",
	"HIGHFIVE",
	"UPPERLEFT",
	"ThumbsDown",
	"SLIGHT",
	"TONGUE",
	"EYESCLOSED",
	"RoarForYou",
	"CALF",
	"BEAR",
	"BULL",
	"RAINBOWPUKE",
	"ROSE",
	"HEART",
	"PARTY",
	"LIPS",
	"BEER",
	"CAKE",
	"GIFT",
	"CUCUMBER",
	"Drumstick",
	"Pepper",
	"CANDIEDHAWS",
	"BubbleTea",
	"Coffee",
	"Yes",
	"No",
	"OKR",
	"CheckMark",
	"CrossMark",
	"MinusOne",
	"Hundred",
	"AWESOMEN",
	"Pin",
	"Alarm",
	"Loudspeaker",
	"Trophy",
	"Fire",
	"BOMB",
	"Music",
	"XmasTree",
	"Snowman",
	"XmasHat",
	"FIREWORKS",
	"REDPACKET",
	"FORTUNE",
	"LUCK",
	"FIRECRACKER",
	"StickyRiceBalls",
	"HEARTBROKEN",
	"POOP",
	"StatusFlashOfInspiration",
	"CLEAVER",
	"Soccer",
	"Basketball",
	"GeneralDoNotDisturb",
	"Status_PrivateMessage",
	"GeneralInMeetingBusy",
	"StatusReading",
	"StatusInFlight",
	"GeneralBusinessTrip",
	"GeneralWorkFromHome",
	"StatusEnjoyLife",
	"GeneralTravellingCar",
	"StatusBus",
	"GeneralSun",
	"GeneralMoonRest",
	"MoonRabbit",
	"Mooncake",
	"JubilantRabbit",
	"TV",
	"Movie",
	"Pumpkin",
	"BeamingFace",
	"Delighted",
	"ColdSweat",
	"FullMoonFace",
	"Partying",
	"GoGoGo",
	"ThanksFace",
	"SaluteFace",
	"Shrug",
	"ClownFace",
	"HappyDragon"
]);
/** Completion marker — never part of the random pool. */
const DONE_EMOJI = "DONE";
/**
* Default random receipt pool (all Feishu-valid). 2026-08-08 pi fix:
* FIRE → Fire (case-sensitive); ROCKET/SUN/WHITE_CHECK_MARK are NOT valid
* Feishu emoji_type values and cause addReaction 231001.
*/
const DEFAULT_RANDOM_POOL = [
	"THUMBSUP",
	"OK",
	"HEART",
	"LAUGH",
	"SMILE",
	"WOW",
	"CLAP",
	"Fire"
];
/**
* Build a reaction picker from a configured pool. Filters out any type not in
* VALID_EMOJI_TYPES (fail-safe: a stale config cannot 400 the bridge) AND the
* DONE marker (completion marker never participates in the random pool);
* falls back to the default pool when nothing valid remains.
*/
function createReactionPicker(pool, done) {
	const validPool = pool.filter((t) => VALID_EMOJI_TYPES.has(t) && t !== done);
	const effectivePool = validPool.length > 0 ? validPool : DEFAULT_RANDOM_POOL.filter((t) => t !== done);
	const effectiveDone = VALID_EMOJI_TYPES.has(done) ? done : DONE_EMOJI;
	return {
		pickRandom() {
			if (effectivePool.length === 0) return void 0;
			return effectivePool[Math.floor(Math.random() * effectivePool.length)];
		},
		done: () => effectiveDone
	};
}
//#endregion
//#region src/application/message-handler.ts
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
	const inactiveNotified = /* @__PURE__ */ new Set();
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
			deps.autoThreadFor?.(msg);
			if (deps.routePick && await deps.routePick(msg, (m) => resolveInboundAttachments(m, deps.ctx, deps.inboundDir))) return "dropped";
			const sessionKey = cm.keyFor(msg);
			const threadMessageId = deps.ctx.threadRootFor?.(msg) || void 0;
			const quoteMessageId = threadMessageId ? void 0 : deps.ctx.quoteRootFor?.(msg) || void 0;
			logger.info(`inbound route: root=${Boolean(msg.rootId)} thread=${Boolean(msg.threadId)} parent=${Boolean(msg.parentId)} sk=${sessionKey}`);
			deps.ctx.router?.upsert({
				sessionKey,
				chatId: msg.chatId,
				chatType: msg.chatType,
				lastMessageId: msg.messageId,
				threadMessageId,
				...quoteMessageId ? { quoteMessageId } : {},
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
//#endregion
//#region src/application/media-retention.ts
/**
* Delete files under `mediaDir` whose mtime is older than
* `retentionHours`. Missing directory / unreadable entries are no-ops so
* the sweeper can never take the bridge down.
*/
function sweepMediaDir(mediaDir, retentionHours, now = Date.now()) {
	if (!(retentionHours > 0)) return {
		deleted: 0,
		errors: 0
	};
	let entries;
	try {
		entries = readdirSync(mediaDir);
	} catch {
		return {
			deleted: 0,
			errors: 0
		};
	}
	const cutoff = now - retentionHours * 36e5;
	let deleted = 0;
	let errors = 0;
	for (const name of entries) {
		const p = join(mediaDir, name);
		try {
			const st = statSync(p);
			if (st.isFile() && st.mtimeMs < cutoff) {
				rmSync(p, {
					force: true,
					maxRetries: 3,
					retryDelay: 100
				});
				deleted++;
			}
		} catch {
			errors++;
		}
	}
	return {
		deleted,
		errors
	};
}
/**
* Start the media retention sweeper: one sweep IMMEDIATELY (clears stale
* files from previous runs — the temp dir survives restarts) and then every
* `intervalMs` (default: hourly). `retentionHours` is a live getter so
* `/lark-config attachments.retentionHours=<n>` applies without a reload.
* Returns a stop function (wired into the Cordis ctx.effect disposer).
*/
function startMediaSweeper(opts) {
	const run = () => {
		try {
			const r = sweepMediaDir(opts.mediaDir, opts.retentionHours());
			if (r.deleted > 0) opts.logger?.info?.(`media sweep: removed ${r.deleted} expired file(s) under ${opts.mediaDir}`);
			if (r.errors > 0) opts.logger?.warn?.(`media sweep: ${r.errors} entr(y/ies) failed under ${opts.mediaDir}`);
		} catch (err) {
			opts.logger?.warn?.(`media sweep failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	};
	run();
	const timer = setInterval(run, opts.intervalMs ?? 36e5);
	timer.unref?.();
	return () => clearInterval(timer);
}
//#endregion
//#region src/application/status-formatter.ts
function formatStatusLine(s) {
	const parts = [
		`连接: ${s.connState.toUpperCase()}${s.wsReady ? " (WS)" : ""}`,
		`outbox: ${s.outboxPending} 待发 / ${s.outboxFailed} 失败`,
		`会话: ${s.sessions}`
	];
	if (s.inboundPending > 0) parts.push(`补发: ${s.inboundPending} 条未完成`);
	if (s.inboundFailed > 0) parts.push(`补发失败: ${s.inboundFailed} 条`);
	if (s.quarantinedUntil) {
		const mins = Math.ceil((s.quarantinedUntil - Date.now()) / 6e4);
		parts.push(`熔断: ${Math.max(0, mins)}min 后重试`);
	}
	if (s.lastError) parts.push(`最近错误: ${s.lastError}`);
	return parts.join(" · ");
}
function statusDetailLines(s) {
	const lines = [
		`状态: ${s.connState}`,
		`WS 就绪: ${s.wsReady}`,
		`上次探活: ${s.lastProbeAt ? new Date(s.lastProbeAt).toISOString() : "—"} (${s.lastProbeOk === void 0 ? "?" : s.lastProbeOk ? "正常" : "失败"})`,
		`outbox 待发: ${s.outboxPending}`,
		`outbox 失败: ${s.outboxFailed}`,
		`入站补发待处理: ${s.inboundPending}`,
		`入站补发失败: ${s.inboundFailed}`,
		`活跃会话: ${s.sessions}`
	];
	if (s.connectedAt) lines.push(`连接时间: ${new Date(s.connectedAt).toISOString()}`);
	if (s.quarantinedUntil) lines.push(`熔断至: ${new Date(s.quarantinedUntil).toISOString()} (${s.quarantinedReason ?? ""})`);
	if (s.owner) lines.push(`持有者: pid ${s.owner.pid} @ ${s.owner.host} (${new Date(s.owner.startedAt).toISOString()})`);
	return lines;
}
/** Mask secrets in a diagnostics dump (config/credentials redaction). */
function redactSecrets(input, secrets = []) {
	let out = input;
	for (const secret of secrets) {
		if (!secret || secret.length < 3) continue;
		out = out.split(secret).join("***");
	}
	out = out.replace(/(Bearer\s+)[A-Za-z0-9_\-\.]{12,}/gi, "$1***");
	out = out.replace(/(["']?(?:app_?secret|encrypt_?key|verification_?token|access_?token|api_?key|secret|token|password)["']?\s*[:=]\s*["']?)[^\s"',;}{]{8,}(["']?)/gi, "$1***$2");
	out = out.replace(/\bsk-[A-Za-z0-9_\-]{16,}\b/g, "sk-***");
	out = out.replace(/\b(?:t|u)-[A-Za-z0-9_\-]{20,}\b/g, "***");
	out = out.replace(/\b[0-9A-Za-z_\-]{32,}\b/g, "***");
	return out;
}
//#endregion
//#region src/application/diagnostics-service.ts
function createDiagnosticsService(deps) {
	return { async build() {
		const s = deps.ctx.status.get();
		const cfg = deps.ctx.cfg();
		const lines = [
			"# dsh-lark-link-pro 诊断包",
			"",
			`生成时间: ${(/* @__PURE__ */ new Date()).toISOString()}`,
			`桥状态: ${deps.ctx.started() ? "运行中" : "未启动"}`,
			`日志目录: ${deps.logDir ?? "(未启用)"}`,
			...statusDetailLines(s),
			"",
			"## 配置（脱敏）",
			"```json",
			redactSecrets(JSON.stringify(cfg, null, 2), deps.secrets),
			"```"
		];
		if (deps.extra) lines.push("", "## 附加信息", "```json", JSON.stringify(deps.extra, null, 2), "```");
		const issueMd = [
			"## 问题描述",
			"",
			"（请填写：现象 / 复现步骤 / 期望结果）",
			"",
			"## 诊断信息",
			"```",
			...lines,
			"```",
			"",
			"## 环境",
			`- dsh-lark-link-pro: 1.0.0`,
			"- Node: " + process.version
		].join("\n");
		return {
			text: lines.join("\n"),
			issueMd
		};
	} };
}
//#endregion
//#region src/common/connection-status.ts
function createStatusStore(file, now = Date.now) {
	let status = {
		connState: "idle",
		outboxPending: 0,
		outboxFailed: 0,
		inboundPending: 0,
		inboundFailed: 0,
		sessions: 0,
		wsReady: false
	};
	if (file) try {
		const raw = readFileSync(file, "utf8");
		status = {
			...status,
			...JSON.parse(raw)
		};
	} catch {}
	const persist = () => {
		if (!file) return;
		try {
			writeFileSync(file, JSON.stringify(status, null, 2), { mode: 384 });
		} catch {}
	};
	return {
		get: () => ({ ...status }),
		update(patch) {
			status = {
				...status,
				...patch
			};
			persist();
			return this.get();
		},
		setConn(state, extra) {
			const patch = {
				connState: state,
				...extra
			};
			if (state === "connected") patch.connectedAt = now();
			status = {
				...status,
				...patch
			};
			persist();
			return this.get();
		},
		refreshCounters(counters) {
			status = {
				...status,
				...counters
			};
			persist();
		}
	};
}
//#endregion
//#region src/common/logger.ts
function createLogger(scope, minLevel = "info", sink = void 0) {
	const levelRank = {
		debug: 0,
		info: 1,
		warn: 2,
		error: 3
	};
	const emit = (level, msg, meta) => {
		if (levelRank[level] < levelRank[minLevel]) return;
		const line = `[${(/* @__PURE__ */ new Date()).toISOString()}] [${level.toUpperCase()}] [${scope}] ${msg}${meta ? ` ${JSON.stringify(meta)}` : ""}`;
		if (level === "error") process.stderr.write(line + "\n");
		else process.stdout.write(line + "\n");
		try {
			sink?.write(level, msg, meta);
		} catch {}
	};
	return {
		debug: (m, meta) => emit("debug", m, meta),
		info: (m, meta) => emit("info", m, meta),
		warn: (m, meta) => emit("warn", m, meta),
		error: (m, meta) => emit("error", m, meta)
	};
}
//#endregion
//#region src/common/log-file.ts
/** 1.0.7: 插件日志落盘（运行时目录下 logs/），按本地日期滚动，保留 14 天。 */
function logDayKey(ms) {
	const d = new Date(ms);
	const pad = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
/** 行内时间戳：带本地时区偏移的 ISO，与文件名用的本地日期一致。 */
function logStamp(ms) {
	const d = new Date(ms);
	const pad = (n, w = 2) => String(n).padStart(w, "0");
	const off = -d.getTimezoneOffset();
	const sign = off >= 0 ? "+" : "-";
	const abs = Math.abs(off);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}
/** 单行日志脱敏：沿用诊断包的脱敏规则，凭据（appSecret / token / Bearer）不落盘。 */
function redactLogLine(line, secrets = []) {
	return redactSecrets(String(line ?? ""), secrets);
}
/** 删除 keepDays 天以前的日滚动日志；按文件名日期判断，非日志文件不动。失败静默。 */
function pruneLogFiles(dir, opts = {}) {
	const now = opts.now ?? Date.now();
	const keepDays = typeof opts.keepDays === "number" ? opts.keepDays : 14;
	const readdir = opts.readdirSync ?? readdirSync;
	const unlink = opts.unlinkSync ?? unlinkSync;
	const cutoff = logDayKey(now - keepDays * 864e5);
	let removed = 0;
	try {
		for (const name of readdir(dir)) {
			const m = /^lark-link-(\d{4}-\d{2}-\d{2})\.log$/.exec(String(name));
			if (!m || m[1] >= cutoff) continue;
			try {
				unlink(`${dir}/${name}`);
				removed++;
			} catch {}
		}
	} catch {}
	return removed;
}
/** 异步追加写日志文件；跨天自动换文件并清理过期日志，写失败一律静默，绝不影响桥。 */
function createLogFile(dir, opts = {}) {
	const now = opts.now ?? Date.now;
	const prune = opts.prune ?? pruneLogFiles;
	let stream;
	let day = "";
	const open = (key) => {
		if (stream) {
			try {
				stream.end();
			} catch {}
			stream = void 0;
		}
		try {
			mkdirSync(dir, { recursive: true });
		} catch {}
		try {
			const next = createWriteStream(`${dir}/lark-link-${key}.log`, { flags: "a" });
			next.on?.("error", () => {
				if (stream === next) stream = void 0;
			});
			stream = next;
		} catch {
			stream = void 0;
		}
		day = key;
		try {
			prune(dir, { now: now() });
		} catch {}
	};
	try {
		prune(dir, { now: now() });
	} catch {}
	return {
		dir,
		write(level, msg, meta) {
			try {
				const key = logDayKey(now());
				if (key !== day || !stream) open(key);
				const line = `${logStamp(now())} ${String(level ?? "info").toUpperCase()} ${String(msg ?? "")}${meta === void 0 ? "" : ` ${JSON.stringify(meta)}`}`;
				stream?.write(redactLogLine(line) + "\n");
			} catch {}
		},
		close() {
			try {
				stream?.end();
			} catch {}
			stream = void 0;
			day = "";
		}
	};
}
//#endregion
//#region src/common/dedupe-store.ts
const MAX_RECORDS = 1e4;
function createDedupeStore(file, now = Date.now) {
	let records = [];
	try {
		const raw = readFileSync(file, "utf8");
		records = JSON.parse(raw).slice(-1e4);
	} catch {
		records = [];
	}
	const persist = () => {
		try {
			writeFileSync(file, JSON.stringify(records.slice(-1e4), null, 2), { mode: 384 });
		} catch {}
	};
	return {
		seen(messageId) {
			return records.some((r) => r.messageId === messageId);
		},
		add(messageId) {
			if (records.some((r) => r.messageId === messageId)) return false;
			records.push({
				messageId,
				at: now()
			});
			if (records.length > MAX_RECORDS) records = records.slice(-1e4);
			persist();
			return true;
		},
		prune(ttlMs) {
			const cutoff = now() - ttlMs;
			const before = records.length;
			records = records.filter((r) => r.at >= cutoff);
			if (records.length !== before) persist();
		}
	};
}
//#endregion
//#region src/common/chat-activity.ts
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
//#endregion
//#region src/inbound/inbound-wal.ts
function createInboundWal(deps) {
	const dir = deps.dir;
	const replayRetentionMs = deps.replayRetentionMs ?? 18e5;
	const maxReplayAttempts = deps.maxReplayAttempts ?? 2;
	const failedRetentionMs = deps.failedRetentionMs ?? 6048e5;
	const now = deps.now ?? Date.now;
	mkdirSync(dir, { recursive: true });
	/** messageId -> record (bounded set; pruned over time). */
	const records = /* @__PURE__ */ new Map();
	function load() {
		let segs = [];
		try {
			segs = readdirSync(dir).filter((f) => /^seg-.*\.jsonl$/.test(f)).sort();
		} catch {
			segs = [];
		}
		for (const seg of segs) try {
			const lines = readFileSync(join(dir, seg), "utf8").split("\n").filter(Boolean);
			for (const line of lines) try {
				const rec = JSON.parse(line);
				if (rec?.messageId) records.set(rec.messageId, rec);
			} catch {}
		} catch {}
	}
	function persistAll() {
		try {
			const segFile = join(dir, `seg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jsonl`);
			const tmp = `${segFile}.tmp`;
			writeFileSync(tmp, [...records.values()].map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 384 });
			let oldSegs = [];
			try {
				oldSegs = readdirSync(dir).filter((f) => /^seg-.*\.jsonl$/.test(f));
			} catch {
				oldSegs = [];
			}
			renameSync(tmp, segFile);
			for (const old of oldSegs) if (old !== basename(segFile)) try {
				rmSync(join(dir, old), { force: true });
			} catch {}
		} catch {}
	}
	load();
	return {
		accept(rec) {
			const full = {
				...rec,
				acceptedAt: now(),
				attempts: 0,
				state: "accepted"
			};
			records.set(rec.messageId, full);
			persistAll();
			return full;
		},
		delivered(messageId) {
			const rec = records.get(messageId);
			if (!rec || rec.state === "delivered") return;
			rec.state = "delivered";
			persistAll();
		},
		fail(messageId) {
			const rec = records.get(messageId);
			if (!rec || rec.state === "delivered" || rec.state === "failed") return;
			rec.state = "failed";
			rec.failedAt = now();
			persistAll();
		},
		markReplay(messageId) {
			const rec = records.get(messageId);
			if (!rec) return false;
			if (rec.state === "delivered") return false;
			if (rec.attempts >= maxReplayAttempts) {
				if (rec.state !== "failed") {
					rec.state = "failed";
					rec.failedAt = now();
					persistAll();
				}
				return false;
			}
			if (now() - rec.acceptedAt > replayRetentionMs) {
				if (rec.state !== "failed") {
					rec.state = "failed";
					rec.failedAt = now();
					persistAll();
				}
				return false;
			}
			rec.attempts += 1;
			rec.state = "replayed";
			persistAll();
			return true;
		},
		pendingReplays() {
			const cutoff = now() - replayRetentionMs;
			return [...records.values()].filter((r) => r.state !== "delivered" && r.state !== "failed" && r.attempts < maxReplayAttempts && r.acceptedAt >= cutoff).sort((a, b) => a.acceptedAt - b.acceptedAt);
		},
		prune() {
			const nowMs = now();
			const deliveredCutoff = nowMs - replayRetentionMs;
			const failedCutoff = nowMs - failedRetentionMs;
			let changed = false;
			for (const [id, r] of records) {
				if (r.state === "delivered") {
					if (r.acceptedAt < deliveredCutoff) {
						records.delete(id);
						changed = true;
					}
					continue;
				}
				if (r.state === "failed") {
					if ((r.failedAt ?? r.acceptedAt) < failedCutoff) {
						records.delete(id);
						changed = true;
					}
					continue;
				}
				if (!(r.attempts < maxReplayAttempts && r.acceptedAt >= deliveredCutoff)) {
					r.state = "failed";
					r.failedAt = nowMs;
					changed = true;
				}
			}
			if (changed) persistAll();
		},
		remove(messageId) {
			if (records.delete(messageId)) persistAll();
		},
		failedCount: () => [...records.values()].filter((r) => r.state === "failed").length,
		pendingCount: () => records.size,
		list: () => [...records.values()].sort((a, b) => a.acceptedAt - b.acceptedAt).map((r) => ({ ...r }))
	};
}
//#endregion
//#region src/inbound/replay-salvage.ts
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
						threadMessageId: (() => {
							const m = /^dm:[^:]+:r:(.+)$/.exec(rec.sessionKey ?? "");
							return m ? m[1] : "";
						})(),
						...rec.quoteMessageId ? { quoteMessageId: rec.quoteMessageId } : {}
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
//#endregion
//#region src/inbound/replay-runner.ts
function createReplayRunner(deps) {
	return { async run() {
		let salvaged = 0;
		let replayed = 0;
		let skipped = 0;
		deps.prune?.();
		for (const rec of deps.wal.pendingReplays()) {
			if (!deps.wal.markReplay(rec.messageId)) {
				skipped++;
				continue;
			}
			if (await deps.salvage(rec, deps.activeSessionId(rec.sessionKey))) {
				salvaged++;
				continue;
			}
			try {
				await deps.redispatch(rec);
				replayed++;
			} catch (err) {
				skipped++;
				deps.logger?.warn(`inbound replay failed for ${rec.messageId}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		if (salvaged > 0 || replayed > 0) deps.logger?.info(`inbound replay: ${salvaged} answered from session logs, ${replayed} re-dispatched`);
		return {
			salvaged,
			replayed,
			skipped,
			pending: deps.wal.pendingReplays().length,
			failed: deps.wal.failedCount()
		};
	} };
}
//#endregion
//#region src/common/quota-governor.ts
function createQuotaGovernor(historyFile, opts = {
	windowMinutes: 60,
	limit: 12
}) {
	const now = opts.now ?? Date.now;
	const windowMs = opts.windowMinutes * 6e4;
	let history = [];
	try {
		history = readFileSync(historyFile, "utf8").split("\n").filter(Boolean).map((l) => {
			try {
				return JSON.parse(l);
			} catch {
				return;
			}
		}).filter((r) => r !== void 0);
	} catch {
		history = [];
	}
	const persist = () => {
		try {
			mkdirSync(join(historyFile, ".."), { recursive: true });
			writeFileSync(historyFile, history.slice(-500).map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 384 });
		} catch {}
	};
	const prune = () => {
		const cutoff = now() - windowMs;
		history = history.filter((r) => r.at >= cutoff);
	};
	return {
		recordConnect() {
			prune();
			history.push({
				at: now(),
				ok: true
			});
			persist();
			return history.length;
		},
		recordFailure() {
			prune();
			history.push({
				at: now(),
				ok: false
			});
			persist();
		},
		tripped() {
			prune();
			return history.filter((r) => !r.ok).length >= opts.limit;
		},
		remaining() {
			prune();
			return Math.max(0, opts.limit - history.filter((r) => !r.ok).length);
		},
		resetAt() {
			prune();
			const oldest = history.filter((r) => !r.ok)[0];
			return oldest ? oldest.at + windowMs : void 0;
		},
		reset() {
			history = [];
			persist();
		}
	};
}
//#endregion
//#region src/presentation/task-cards.ts
/**
* Generate a text-based progress bar, e.g. `[████░░░░░░░░░░░░] 25.0%`.
*/
function renderProgressBar(completed, total, width = 14) {
	if (total <= 0) return "[░░░░░░░░░░░░░░] 0.0%";
	const ratio = Math.min(1, Math.max(0, completed / total));
	const filled = Math.round(ratio * width);
	const empty = width - filled;
	return `\`[${"█".repeat(filled) + "░".repeat(empty)}]\` **${(ratio * 100).toFixed(1)}%** (${completed}/${total})`;
}
/**
* Format todo item lines with appropriate visual badges.
*/
function formatTodoList(todos, isFolded = true, maxFoldItems = 6) {
	if (todos.length === 0) return "*(暂无任务清单)*";
	const formatItem = (t, i) => {
		switch (t.status) {
			case "in_progress": return `🔵 **#${i + 1} ${t.content}** *(进行中)*`;
			case "completed": return `🟢 ~#${i + 1} ${t.content}~`;
			default: return `◌ #${i + 1} ${t.content}`;
		}
	};
	if (!isFolded || todos.length <= maxFoldItems) return todos.map((t, i) => formatItem(t, i)).join("\n");
	const inProgIdx = todos.findIndex((t) => t.status === "in_progress");
	const displayItems = [];
	todos.forEach((t, i) => {
		if (i < 3 || inProgIdx !== -1 && Math.abs(i - inProgIdx) <= 1 || i === todos.length - 1) {
			if (!displayItems.some((d) => d.index === i)) displayItems.push({
				item: t,
				index: i
			});
		}
	});
	displayItems.sort((a, b) => a.index - b.index);
	const lines = [];
	let lastIdx = -1;
	for (const { item, index } of displayItems) {
		if (lastIdx !== -1 && index > lastIdx + 1) {
			const hiddenCount = index - lastIdx - 1;
			lines.push(`*... (已折叠 ${hiddenCount} 项待处理任务) ...*`);
		}
		lines.push(formatItem(item, index));
		lastIdx = index;
	}
	if (lastIdx < todos.length - 1) {
		const hiddenCount = todos.length - 1 - lastIdx;
		lines.push(`*... (还有 ${hiddenCount} 项待处理任务已折叠) ...*`);
	}
	return lines.join("\n");
}
/**
* Main Task & Goal Board Card (Schema 2.0).
* Matches the DSH native task monitor UI shown in user screenshots.
*/
function buildTaskBoardCard(state, opts = {}) {
	const isFolded = opts.isFolded ?? state.isFolded ?? true;
	const todos = state.todos ?? [];
	const inProgressCount = todos.filter((t) => t.status === "in_progress").length;
	const completedCount = todos.filter((t) => t.status === "completed").length;
	const pendingCount = todos.filter((t) => t.status === "pending").length;
	const totalCount = todos.length;
	let statusLabel = "执行中";
	if (state.goal) switch (state.goal.phase) {
		case "complete":
			statusLabel = "已完成";
			break;
		case "paused":
			statusLabel = "已暂停";
			break;
		case "blocked":
			statusLabel = "已阻塞";
			break;
		default: statusLabel = "执行中";
	}
	else if (totalCount > 0 && completedCount === totalCount) statusLabel = "已完成";
	const elements = [];
	if (state.goal) {
		elements.push({
			tag: "markdown",
			content: `**🎯 进行中的目标**\n${state.goal.objective}`
		});
		if (state.goal.phase === "blocked" && state.goal.blockedReason) elements.push({
			tag: "markdown",
			content: `> ⚠️ **阻塞原因**: \`${state.goal.blockedReason.code}\` - ${state.goal.blockedReason.message}`
		});
		const wsDisplay = state.workspacePath ? state.workspacePath.split("/").filter(Boolean).pop() ?? state.workspacePath : "默认工作区";
		elements.push({
			tag: "column_set",
			flex_mode: "flow",
			columns: [
				{
					tag: "column",
					width: "weighted",
					weight: 1,
					elements: [{
						tag: "markdown",
						content: `📁 **工作区**\n\`${wsDisplay}\``
					}]
				},
				{
					tag: "column",
					width: "weighted",
					weight: 1,
					elements: [{
						tag: "markdown",
						content: `🔄 **执行轮次**\n\`${state.goal.roundsStarted}\` / ${state.goal.maxGoalRounds}`
					}]
				},
				{
					tag: "column",
					width: "weighted",
					weight: 1,
					elements: [{
						tag: "markdown",
						content: `📊 **总进度**\n${totalCount > 0 ? `${Math.round(completedCount / totalCount * 100)}%` : "0%"}`
					}]
				}
			]
		});
		elements.push({ tag: "hr" });
	}
	elements.push({
		tag: "markdown",
		content: [`**📊 任务总览** ⚡ ${inProgressCount} 进行中 · ⏳ ${pendingCount} 待处理 · ✅ ${completedCount} 已完成`, renderProgressBar(completedCount, totalCount)].join("\n")
	});
	elements.push({
		tag: "markdown",
		content: `**📋 任务执行清单**:\n\n${formatTodoList(todos, isFolded)}`
	});
	elements.push({ tag: "hr" });
	const actionCols = [];
	if (state.goal?.phase === "paused") actionCols.push({
		tag: "column",
		width: "weighted",
		weight: 1,
		elements: [button("▶️ 恢复执行", {
			op: "goal:resume",
			goalId: state.goal.id,
			revision: state.goal.revision
		}, "primary")]
	});
	else if (state.goal?.phase === "active" || !state.goal && inProgressCount > 0) actionCols.push({
		tag: "column",
		width: "weighted",
		weight: 1,
		elements: [button("⏸ 暂停目标", {
			op: "goal:pause",
			goalId: state.goal?.id,
			revision: state.goal?.revision
		})]
	});
	actionCols.push({
		tag: "column",
		width: "weighted",
		weight: 1,
		elements: [button("🛑 终止任务", {
			op: "goal:clear",
			goalId: state.goal?.id,
			revision: state.goal?.revision
		}, "danger")]
	});
	if (totalCount > 6) actionCols.push({
		tag: "column",
		width: "weighted",
		weight: 1,
		elements: [button(isFolded ? "📋 展开详情" : "🔼 收起列表", {
			op: "task:toggle_fold",
			folded: !isFolded
		})]
	});
	elements.push({
		tag: "column_set",
		flex_mode: "flow",
		columns: actionCols
	});
	return {
		schema: "2.0",
		config: {
			update_multi: true,
			streaming_mode: false
		},
		header: {
			title: {
				tag: "plain_text",
				content: `🎯 DSH 任务看板 · ${statusLabel} (${completedCount}/${totalCount})`
			},
			subtitle: {
				tag: "plain_text",
				content: `${inProgressCount} 进行中 · ${pendingCount} 待处理 · ${completedCount} 已完成`
			}
		},
		body: { elements }
	};
}
/**
* Briefing card sent when an agent session is restored via `/resume`.
*/
function buildSessionResumedCard(briefing) {
	return {
		schema: "2.0",
		header: { title: {
			tag: "plain_text",
			content: briefing.title ? `🔄 已切换：${String(briefing.title).slice(0, 24)}` : "🔄 已切换会话"
		} },
		body: { elements: [{
			tag: "markdown",
			content: `**会话**: ${briefing.title ?? "（无标题）"} · \`${shortSid(briefing.sessionId)}\`\n**工作区**: \`${briefing.workspacePath ?? "默认"}\`${briefing.preset ? ` · **模式**: \`${briefing.preset}\`` : ""}${briefing.status ? `\n**当前状态**: ${briefing.status}` : ""}`
		}, {
			tag: "markdown",
			content: briefing.running ? "⏳ 这个会话**正在运行**，本轮结束后会在这里通知你；你现在发的消息会插进当前轮（模型做完手头这一步就能看到）。" : "💡 直接发送消息即可继续对话。"
		}] }
	};
}
/**
* 会话结束通知卡：结果 + 耗时 + 最后回复摘要 + 动作按钮。
*/
function turnEndCard(opts) {
	const ok = opts.label === "完成";
	const title = opts.title ? `会话已结束：${String(opts.title).slice(0, 24)}` : "会话已结束";
	const d = typeof opts.durationMs === "number" ? opts.durationMs : void 0;
	const dur = d === void 0 ? "" : d >= 6e4 ? ` · **耗时**: ${Math.floor(d / 6e4)} 分 ${Math.round(d % 6e4 / 1e3)} 秒` : ` · **耗时**: ${Math.max(1, Math.round(d / 1e3))} 秒`;
	const turn = opts.turn === void 0 || opts.turn === null ? "" : String(opts.turn);
	const raw = String(opts.text ?? "").trim();
	const summary = opts.fullText ? fitCardText(raw) : {
		text: raw ? raw.length > 300 ? `${raw.slice(0, 300)}…` : raw : "（这一轮没有文字回复）",
		truncated: false
	};
	const topicEntry = threadEntryButton({
		chatId: opts.chatId,
		threadMessageId: opts.threadMessageId,
		chatType: opts.chatType,
		sid: String(opts.sessionId ?? "")
	});
	return {
		schema: "2.0",
		config: { update_multi: true },
		header: { title: {
			tag: "plain_text",
			content: `${ok ? "✅" : "⚠️"} ${title}`
		} },
		body: { elements: [
			{
				tag: "markdown",
				content: `**结果**: ${opts.label}${dur}\n\`${shortSid(opts.sessionId)}\``
			},
			{
				tag: "markdown",
				content: summary.text
			},
			...opts.fullText && !summary.truncated ? [] : [button("看全文", { op: `turnfull:${encodeURIComponent(String(opts.sessionId ?? ""))}${turn ? `#${turn}` : ""}` }, "primary")],
			...topicEntry ? [topicEntry] : [],
			button("会话列表", { op: "sessions" })
		] }
	};
}
/**
* 生成截 DSH 主窗口（不截整屏）的 PowerShell 脚本。
*/
function shotPowerShell(outPath, hostPid) {
	const target = String(outPath).replace(/'/g, "''");
	const n = Number(hostPid);
	return `param([int]$hostPid = ${Number.isFinite(n) && n > 0 ? String(Math.trunc(n)) : "0"}, [switch]$ForceEnumWindows)
$ErrorActionPreference = 'Stop'
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
try {
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class DshShot {
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
[DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT rect, int size);
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
[DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
[DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr hdc);
[DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int w, int h);
[DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
[DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr hdc);
[DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr obj);
[DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
[DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hdc);
[DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
public static IntPtr FindLargestWindow(int[] pids) {
IntPtr best = IntPtr.Zero;
long bestArea = 0;
EnumWindows(delegate(IntPtr h, IntPtr l) {
uint pid = 0;
GetWindowThreadProcessId(h, out pid);
if (Array.IndexOf(pids, (int)pid) < 0) return true;
if (!IsWindowVisible(h)) return true;
if (IsIconic(h)) return true;
RECT r;
if (!GetWindowRect(h, out r)) return true;
long w = (long)r.Right - r.Left;
long ht = (long)r.Bottom - r.Top;
if (w <= 0 || ht <= 0) return true;
if (w * ht > bestArea) { bestArea = w * ht; best = h; }
return true;
}, IntPtr.Zero);
return best;
}
}
"@
} catch {
Write-Output ('ERR addtype ' + $_.Exception.Message)
exit 0
}
$ids = New-Object System.Collections.Generic.List[int]
if ($hostPid -gt 0) { $ids.Add($hostPid) }
$candidates = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
foreach ($c in $candidates) { if (-not $ids.Contains([int]$c.Id)) { $ids.Add([int]$c.Id) } }
$p = $null
if (-not $ForceEnumWindows) {
if ($hostPid -gt 0) { $p = Get-Process -Id $hostPid -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1 }
if (-not $p) { $p = $candidates | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1 }
}
if (-not $p) {
$hwnd = [DshShot]::FindLargestWindow($ids.ToArray())
if ($hwnd.ToInt64() -eq 0) {
$handles0 = 0
foreach ($id in $ids) { $x = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($x -and $x.MainWindowHandle -eq 0) { $handles0++ } }
Write-Output ('NOWINDOW candidates=' + $candidates.Count + ' ppid=' + $hostPid + ' handles0=' + $handles0)
exit 0
}
$wpid = [uint32]0
$null = [DshShot]::GetWindowThreadProcessId($hwnd, [ref]$wpid)
$r = New-Object DshShot+RECT
$size = [System.Runtime.InteropServices.Marshal]::SizeOf($r)
$null = [DshShot]::DwmGetWindowAttribute($hwnd, 9, [ref]$r, $size)
$w = $r.Right - $r.Left
$ht = $r.Bottom - $r.Top
if ($w -le 0 -or $ht -le 0) {
$null = [DshShot]::GetWindowRect($hwnd, [ref]$r)
$w = $r.Right - $r.Left
$ht = $r.Bottom - $r.Top
}
if ($w -le 0 -or $ht -le 0) { Write-Output ('BADRECT w=' + $w + ' h=' + $ht + ' pid=' + $wpid); exit 0 }
$pidUsed = $wpid
$how = 'enum'
} else {
$hwnd = $p.MainWindowHandle
if ([DshShot]::IsIconic($hwnd)) { Write-Output ('MINIMIZED pid=' + $p.Id); exit 0 }
$r = New-Object DshShot+RECT
$size = [System.Runtime.InteropServices.Marshal]::SizeOf($r)
$null = [DshShot]::DwmGetWindowAttribute($hwnd, 9, [ref]$r, $size)
$w = $r.Right - $r.Left
$ht = $r.Bottom - $r.Top
if ($w -le 0 -or $ht -le 0) { Write-Output ('BADRECT w=' + $w + ' h=' + $ht + ' pid=' + $p.Id); exit 0 }
$pidUsed = $p.Id
$how = 'main'
}
Add-Type -AssemblyName System.Drawing
$bmp = $null
$cap = 'copy'
$screenDc = [DshShot]::GetDC([IntPtr]::Zero)
$memDc = [DshShot]::CreateCompatibleDC($screenDc)
$hBmp = [DshShot]::CreateCompatibleBitmap($screenDc, $w, $ht)
$oldObj = [DshShot]::SelectObject($memDc, $hBmp)
try {
if ([DshShot]::PrintWindow($hwnd, $memDc, 2)) {
$bmp = [System.Drawing.Image]::FromHbitmap($hBmp)
$cap = 'printwindow'
}
} catch {
$cap = 'copy'
} finally {
$null = [DshShot]::SelectObject($memDc, $oldObj)
$null = [DshShot]::DeleteObject($hBmp)
$null = [DshShot]::DeleteDC($memDc)
$null = [DshShot]::ReleaseDC([IntPtr]::Zero, $screenDc)
}
if (-not $bmp) {
$bmp = New-Object System.Drawing.Bitmap $w, $ht
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.Left, $r.Top, 0, 0, $bmp.Size)
$g.Dispose()
}
$bmp.Save('${target}', [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Output ('OK pid=' + $pidUsed + ' w=' + $w + ' h=' + $ht + ' via=' + $how + ' hwnd=' + $hwnd.ToInt64() + ' cap=' + $cap)
} catch {
Write-Output ('ERR ' + $_.Exception.Message)
exit 0
}`;
}
//#endregion
//#region src/outbound/task-card-syncer.ts
function createTaskCardSyncer(opts) {
	const states = /* @__PURE__ */ new Map();
	const timers = /* @__PURE__ */ new Map();
	const inFlight = /* @__PURE__ */ new Set();
	const debounceMs = opts.debounceMs ?? 1500;
	const now = opts.now ?? Date.now;
	const ensureState = (sessionKey, workspacePath) => {
		let st = states.get(sessionKey);
		if (!st) {
			st = {
				sessionKey,
				sequence: 0,
				todos: [],
				workspacePath,
				isFolded: true,
				lastUpdatedAt: now()
			};
			states.set(sessionKey, st);
		}
		if (workspacePath) st.workspacePath = workspacePath;
		return st;
	};
	const extractCardId = (res) => res?.card_id ?? res?.data?.card_id;
	async function pushCard(sessionKey) {
		const st = states.get(sessionKey);
		if (!st) return;
		const timer = timers.get(sessionKey);
		if (timer) {
			clearTimeout(timer);
			timers.delete(sessionKey);
		}
		if (inFlight.has(sessionKey)) {
			scheduleDebounce(sessionKey);
			return;
		}
		inFlight.add(sessionKey);
		st.lastUpdatedAt = now();
		try {
			const cardPayload = buildTaskBoardCard(st);
			const cardJsonStr = JSON.stringify(withSessionKey(cardPayload, sessionKey));
			if (!st.cardEntityId) {
				const cardId = extractCardId(await opts.api.createCard({
					type: "card_json",
					data: cardJsonStr
				}));
				if (!cardId) throw new Error("TaskCard create returned no card_id");
				st.cardEntityId = cardId;
				st.sequence = 1;
				if (opts.deliverCard && opts.routeFor) {
					const route = opts.routeFor(sessionKey);
					if (route?.chatId) await opts.deliverCard({
						chatId: route.chatId,
						cardId,
						sessionKey
					});
				} else await opts.api.deliverCard(cardId);
			} else {
				st.sequence += 1;
				await opts.api.updateCard(st.cardEntityId, {
					card: {
						type: "card_json",
						data: cardJsonStr
					},
					sequence: st.sequence,
					uuid: randomUUID()
				});
			}
		} catch (err) {
			opts.onError?.(err);
		} finally {
			inFlight.delete(sessionKey);
		}
	}
	function scheduleDebounce(sessionKey) {
		if (timers.has(sessionKey)) return;
		const timer = setTimeout(() => {
			timers.delete(sessionKey);
			pushCard(sessionKey);
		}, debounceMs);
		timers.set(sessionKey, timer);
	}
	async function updateGoal(sessionKey, goal, workspacePath) {
		const st = ensureState(sessionKey, workspacePath);
		st.goal = goal;
		if (goal.phase === "complete" || !st.cardEntityId) await pushCard(sessionKey);
		else scheduleDebounce(sessionKey);
	}
	async function updateTodos(sessionKey, todos, workspacePath) {
		const st = ensureState(sessionKey, workspacePath);
		st.todos = todos;
		const allCompleted = todos.length > 0 && todos.every((t) => t.status === "completed");
		if (!st.cardEntityId || allCompleted) await pushCard(sessionKey);
		else scheduleDebounce(sessionKey);
	}
	async function toggleFold(sessionKey, isFolded) {
		const st = states.get(sessionKey);
		if (!st) return;
		st.isFolded = isFolded ?? !st.isFolded;
		await pushCard(sessionKey);
	}
	function getState(sessionKey) {
		return states.get(sessionKey);
	}
	async function flush(sessionKey) {
		const timer = timers.get(sessionKey);
		if (timer) {
			clearTimeout(timer);
			timers.delete(sessionKey);
		}
		await pushCard(sessionKey);
	}
	function disposeSession(sessionKey) {
		const timer = timers.get(sessionKey);
		if (timer) {
			clearTimeout(timer);
			timers.delete(sessionKey);
		}
		states.delete(sessionKey);
		inFlight.delete(sessionKey);
	}
	return {
		updateGoal,
		updateTodos,
		toggleFold,
		getState,
		flush,
		disposeSession
	};
}
//#endregion
//#region src/outbound/root-summary.ts
/**
* 1.0.26 双发：话题会话有新进展时，额外在根会话（dm:<chatId>，即该单聊的主窗口）
* 发一张精简摘要卡。详细内容仍只发话题；这里只说「哪个话题有新进展」并给跳转按钮，
* 话题名用文字兜底（按钮失效也能看懂该找哪个话题）。
*/
/** 跳转话题的 applink；threadId 形如 omt_xxx。 */
function threadOpenUrl(chatId, threadId) {
	return `https://applink.feishu.cn/client/thread/open?open_chat_id=${chatId}&open_thread_id=${threadId}&thread_position=-1`;
}
/** 摘要卡：话题名文字 + 「跳转到话题」按钮；没有 threadId 时只发文字（不给坏按钮）。waiting=true 表示话题里有提问卡在等用户回复。 */
function buildRootSummaryCard(label, url, waiting) {
	const text = String(label ?? "").trim() || "会话";
	const elements = [{
		tag: "markdown",
		content: waiting ? `话题：${text}\n有问题在等你回复，点下面按钮去回答。` : `话题：${text}\n详情已发到该话题，点下面按钮直接打开。`
	}];
	if (url) elements.push({
		tag: "button",
		width: "fill",
		type: "primary",
		text: {
			tag: "plain_text",
			content: "跳转到话题"
		},
		behaviors: [{
			type: "open_url",
			default_url: url
		}]
	});
	return {
		schema: "2.0",
		header: { title: {
			tag: "plain_text",
			content: waiting ? `❓ ${text} 在等你回答` : `🔔 ${text} 有新进展`
		} },
		body: { elements }
	};
}
/**
* 1.0.28 待办汇总：把当前单聊下所有话题的待办理成列表（纯函数，便于单测）。
* pending 由调用方从 pendingQuestions 映射（chatId/sessionKey/label/questionText/at）；
* routes 来自 routes.json：rootSummaryAt 是最近一次摘要的发出时间，rootSummaryWaiting 标记那次摘要是不是提问提醒。
* 只有「摘要之后用户没在该话题里说过话」才算出未读：入站消息会把 route 整体 upsert 掉，rootSummaryAt 自然消失；
* 飞书没有已读回执，点开话题但不回复检测不到，这是本判据的已知退化。
*/
function collectThreadTodos(input) {
	const chatId = String(input?.chatId ?? "");
	const routes = Array.isArray(input?.routes) ? input.routes : [];
	const pending = Array.isArray(input?.pending) ? input.pending : [];
	const isThread = typeof input?.isThreadKey === "function" ? input.isThreadKey : () => true;
	const urlFor = typeof input?.threadOpenUrl === "function" ? input.threadOpenUrl : () => "";
	const labelFor = typeof input?.labelFor === "function" ? input.labelFor : () => "";
	const waiting = [];
	const seen = /* @__PURE__ */ new Set();
	for (const p of pending) {
		if (!p || String(p.chatId ?? "") !== chatId) continue;
		const sessionKey = String(p.sessionKey ?? "");
		const dedupe = sessionKey || `q:${String(p.questionId ?? "")}`;
		if (seen.has(dedupe)) continue;
		seen.add(dedupe);
		const route = routes.find((r) => String(r?.sessionKey ?? "") === sessionKey && String(r?.chatId ?? "") === chatId);
		waiting.push({
			kind: "waiting",
			sessionKey,
			label: String(p.label ?? "").trim() || labelFor(sessionKey) || "会话",
			question: String(p.questionText ?? "").trim(),
			url: String(p.url ?? "").trim() || (route?.threadId ? urlFor(chatId, route.threadId) : ""),
			at: Number(p.at ?? 0)
		});
	}
	const unread = [];
	for (const r of routes) {
		const sessionKey = String(r?.sessionKey ?? "");
		if (!sessionKey || !isThread(sessionKey)) continue;
		if (String(r?.chatId ?? "") !== chatId) continue;
		if (!Number(r?.rootSummaryAt ?? 0)) continue;
		if (r?.rootSummaryWaiting === true) continue;
		if (seen.has(sessionKey)) continue;
		seen.add(sessionKey);
		unread.push({
			kind: "progress",
			sessionKey,
			label: labelFor(sessionKey) || "会话",
			question: "",
			url: r?.threadId ? urlFor(chatId, r.threadId) : "",
			at: Number(r.rootSummaryAt)
		});
	}
	unread.sort((a, b) => b.at - a.at);
	return waiting.concat(unread);
}
/**
* 1.0.28 待办汇总卡：把「等你回答」「有新进展」两类条目列在一张卡里，每项一行文字 + 跳转按钮。
* 列表最多列 10 项（按钮铺满一张卡就够用），其余只报数量；没有待办时返回一张只有说明文字的卡，
* 空状态也算正常回执，不让用户看到空白。
*/
function buildThreadTodoCard(items) {
	const list = Array.isArray(items) ? items.filter(Boolean) : [];
	if (!list.length) return {
		schema: "2.0",
		header: { title: {
			tag: "plain_text",
			content: "📋 话题待办（0 项）"
		} },
		body: { elements: [{
			tag: "markdown",
			content: "当前没有待办：没有未读的话题进展，也没有在等你回答的问题。\n有新进展会在这里看到；发 /sessions 可看会话列表。"
		}] }
	};
	const waitingAll = list.filter((it) => it.kind === "waiting");
	const progressAll = list.filter((it) => it.kind !== "waiting");
	const budget = 10;
	const shownWaiting = waitingAll.slice(0, budget);
	const shownProgress = progressAll.slice(0, Math.max(0, budget - shownWaiting.length));
	const hidden = list.length - shownWaiting.length - shownProgress.length;
	const elements = [];
	const addSection = (title, all, shown) => {
		if (!all.length) return;
		elements.push({
			tag: "markdown",
			content: `**${title}（${all.length}）**`
		});
		for (const it of shown) {
			const label = String(it.label ?? "").trim() || "会话";
			if (it.kind === "waiting") elements.push({
				tag: "markdown",
				content: `❓ ${label}${it.question ? `\n问题：${it.question.slice(0, 120)}` : "\n有问题在等你回答。"}`
			});
			else elements.push({
				tag: "markdown",
				content: `🔔 ${label}\n有新进展还没看（摘要之后没在该话题里说话）。`
			});
			if (it.url) elements.push({
				tag: "button",
				width: "fill",
				type: it.kind === "waiting" ? "primary" : "default",
				text: {
					tag: "plain_text",
					content: it.kind === "waiting" ? "去回答" : "打开话题"
				},
				behaviors: [{
					type: "open_url",
					default_url: it.url
				}]
			});
			else elements.push({
				tag: "markdown",
				content: "（还没缓存话题链接：先去 /sessions 列表点「在话题中打开」，之后这里会有按钮）"
			});
		}
	};
	addSection("❓ 等你回答", waitingAll, shownWaiting);
	addSection("🔔 有新进展", progressAll, shownProgress);
	if (hidden > 0) elements.push({
		tag: "markdown",
		content: `还有 ${hidden} 项没列出（每次最多列 ${budget} 项）。`
	});
	return {
		schema: "2.0",
		header: { title: {
			tag: "plain_text",
			content: `📋 话题待办（${list.length} 项）`
		} },
		body: { elements }
	};
}
/**
* 双发摘要发送器。只认单聊话题（route.chatType=p2p 且键是 dm:<chatId>:r:<rootId>）：群聊/主窗口键没有可跳转的根会话，直接跳过。
* thread_id 首次发送时调飞书 GET /im/v1/messages/:message_id 取一次，写回 route（routes.json 持久化），之后复用。
* waiting=true 用于提问卡场景（文案「有问题在等你回复」），默认 false = 本轮有新进展。
* 摘要只是附加通知：任何失败都吞掉并记 warn，绝不影响话题内的详情投递。
* 返回值：真正发出摘要卡才 true；跳过/失败 false，调用方据此把「有过摘要」记到 route 上。
*/
function createRootSummarySender(deps) {
	async function notify(sessionKey, waiting) {
		try {
			if (!sessionKey || !deps.isThreadKey(sessionKey)) return false;
			const route = deps.routeFor(sessionKey);
			if (!route || route.chatType !== "p2p") return false;
			const chatId = route.chatId || deps.chatIdOfKey(sessionKey);
			const rootId = route.threadMessageId || deps.threadRootOfKey(sessionKey);
			if (!chatId || !rootId) return false;
			let threadId = route.threadId || "";
			if (!threadId) {
				const client = deps.client();
				if (!client?.getMessageThreadId) return false;
				threadId = await client.getMessageThreadId(rootId) || "";
				if (threadId) deps.setThreadId(sessionKey, threadId);
			}
			const url = threadId ? threadOpenUrl(chatId, threadId) : "";
			await deps.sendCard(chatId, buildRootSummaryCard(deps.labelFor(sessionKey), url, waiting));
			deps.logger?.info?.(`root summary: chat=${chatId} root=${rootId} thread=${threadId || "-"} url=${url || "-"} waiting=${Boolean(waiting)}`);
			return true;
		} catch (err) {
			deps.logger?.warn?.(`root summary failed: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
	}
	return { notify };
}
/**
* 1.0.29 兜底判据（纯函数）：p2p 主窗口来的消息（算出来的会话键就是 dm:<chatId>），而该键已经自动建过话题
* （conversation-overrides.json 里有 autoThreadRoot）——再往下走就会被 ensureAgent 建成一个用户在飞书里
* 看不到对应关系的新会话。这时要先问「这条消息发到哪个话题」。话题内消息的键是 dm:<chatId>:r:<rootId>，不在此列。
*/
function shouldOfferRoutePick(input) {
	if (!input?.threadsOn) return false;
	if (input.chatType !== "p2p" || !input.messageId) return false;
	const chatId = String(input.chatId ?? "");
	return Boolean(chatId) && input.key === `dm:${chatId}` && Boolean(input.autoThreadRoot);
}
/**
* 1.0.30 选择卡候选的时间说法：刚刚 / N 分钟前 / 今天 09:15 / 昨天 18:20 / 11-28 09:15。
* cards.ts 里 resumeCard 的 rel() 只在局部可用且粒度到「N 天前」，这里另起一个小纯函数（导出便于单测），
* 不动会话列表那份，避免改到「恢复历史会话」的既有文案。
*/
function relativeTimeText(ts, now) {
	const at = Number(ts ?? 0);
	if (!(at > 0)) return "时间未知";
	const cur = Number(now ?? Date.now());
	const when = new Date(at);
	const today = new Date(cur);
	const pad = (n) => String(n).padStart(2, "0");
	const hm = `${pad(when.getHours())}:${pad(when.getMinutes())}`;
	const diff = cur - at;
	if (diff < 6e4) return "刚刚";
	if (diff < 36e5) return `${Math.floor(diff / 6e4)} 分钟前`;
	const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
	if (sameDay(when, today)) return `今天 ${hm}`;
	if (sameDay(when, /* @__PURE__ */ new Date(cur - 864e5))) return `昨天 ${hm}`;
	if (when.getFullYear() === today.getFullYear()) return `${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${hm}`;
	return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
}
/**
* 1.0.30 短 id 末 4 位兜底：lark-link 会话 id 形如 lark-link:dm:oc_x:r:om_y:<nonce>:<gen>，
* 前 8 位恒为 "lark-lin"，末段是轮次号，只有 nonce 尾部还能区分——所以取「去掉 :轮次」后的末 4 位。
*/
function sidTail(sessionId) {
	return String(sessionId ?? "").replace(/:\d+$/, "").slice(-4);
}
/**
* 1.0.31 候选按钮文案：「工作区 · 会话名 · 相对时间」三段（用户实测认不出是哪个会话，原来只显示工作区 · 时间）。
* 会话名优先标题，没有就用会话短 id 末 4 位，再没有用话题根末 6 位；某段取不到就整段省略，不留空分隔符。
* 工作区名可能与会话名重复，这里不去重（保持简单）。
*/
function routeCandidateLabel(input) {
	const title = String(input?.title ?? "").trim().slice(0, 20);
	const parts = [String(input?.workspace ?? "").trim(), title || sidTail(input?.sessionId) || String(input?.sessionKey ?? "").trim().slice(-6)].filter(Boolean);
	if (!parts.length) parts.push("历史话题");
	return `${parts.join(" · ")} · ${relativeTimeText(input?.at, input?.now)}`;
}
/**
* 1.0.30 候选可用判据（死链过滤）：点进去要能落回某个会话——持久化的 activeSessionId 或进程内句柄二选一。
* 两者都没有的是老话题键：重放后 ensureAgent 只能另开一个新会话，用户看到的「历史话题」名不副实。
*/
function routeCandidateUsable(input) {
	if (!String(input?.sessionKey ?? "").trim()) return false;
	return Boolean(String(input?.activeSessionId ?? "").trim() || String(input?.liveSessionId ?? "").trim());
}
/**
* 1.0.30 候选列表（纯函数）：同一单聊的话题 route → 剔除死链 → 按 updatedAt 倒序取前 3 → 文案带相对时间。
* deps: routes / chatId / isThreadKey / usable(sessionKey) / titleFor(sessionKey) / workspaceFor(sessionKey)
* / sessionIdFor(sessionKey) / now()。最多 3 个：候选一多用户就分不清，卡片也不该铺满。
*/
function pickRouteCandidates(input) {
	const chatId = String(input?.chatId ?? "");
	const routes = Array.isArray(input?.routes) ? input.routes : [];
	const isThread = typeof input?.isThreadKey === "function" ? input.isThreadKey : () => true;
	const usable = typeof input?.usable === "function" ? input.usable : () => true;
	const now = typeof input?.now === "function" ? input.now : Date.now;
	const rows = [];
	for (const r of routes) {
		const sessionKey = String(r?.sessionKey ?? "");
		if (!sessionKey || String(r?.chatId ?? "") !== chatId || !isThread(sessionKey)) continue;
		if (!usable(sessionKey)) continue;
		rows.push({
			sessionKey,
			at: Number(r?.updatedAt ?? 0)
		});
	}
	rows.sort((a, b) => b.at - a.at);
	const cur = now();
	return rows.slice(0, 3).map((r) => ({
		sessionKey: r.sessionKey,
		at: r.at,
		label: routeCandidateLabel({
			title: input?.titleFor?.(r.sessionKey),
			workspace: input?.workspaceFor?.(r.sessionKey),
			sessionId: input?.sessionIdFor?.(r.sessionKey),
			sessionKey: r.sessionKey,
			at: r.at,
			now: cur
		})
	}));
}
/**
* 1.0.29 选择卡：列出候选话题（按钮 op=routepick:<token>:<下标>）+「开一个新话题」（op=routepick:<token>:n）。
* state 非 ask 时是收尾态（picked/expired/superseded/failed），只留一行说明，避免用户重复点同一张卡。
*/
function buildRoutePickCard(input) {
	const state = String(input?.state ?? "ask");
	if (state !== "ask") {
		const title = state === "picked" ? "✅ 已按你的选择处理" : state === "expired" ? "⌛ 选择已超时" : state === "superseded" ? "↩️ 已被新消息替代" : "❌ 这条消息没发出去";
		const note = state === "picked" ? `这条消息已发到：${String(input?.pickedLabel ?? "").trim() || "所选话题"}。` : state === "expired" ? "这条消息超过 10 分钟没人选择，没有发出去。重新发一次就会出现新的选择卡。" : state === "superseded" ? "这张卡对应的消息已被同一聊天里更新的消息替代；要发请重新发一次。" : "重放这条消息失败了（详见日志）；重新发一次试试。";
		return {
			schema: "2.0",
			header: { title: {
				tag: "plain_text",
				content: title
			} },
			body: { elements: [{
				tag: "markdown",
				content: note
			}] }
		};
	}
	const preview = String(input?.preview ?? "").trim().slice(0, 80);
	const candidates = Array.isArray(input?.candidates) ? input.candidates.filter(Boolean) : [];
	const token = String(input?.token ?? "");
	const elements = [{
		tag: "markdown",
		content: `收到你的消息：\n> ${preview || "（没有文字内容）"}`
	}, {
		tag: "markdown",
		content: candidates.length ? "点哪个，就把你这条消息送进哪个会话的话题；还没话题的会话会顺手建一个（10 分钟内有效）。" : "没有可用的历史会话了。可以开一个新话题来接收这条消息（10 分钟内有效）。"
	}];
	for (let i = 0; i < candidates.length; i++) {
		const label = String(candidates[i]?.label ?? "").trim() || String(candidates[i]?.sessionKey ?? "");
		elements.push({
			tag: "button",
			width: "fill",
			type: "default",
			text: {
				tag: "plain_text",
				content: String(label).slice(0, 60)
			},
			behaviors: [{
				type: "callback",
				value: { op: `routepick:${token}:${i}` }
			}]
		});
	}
	elements.push({
		tag: "button",
		width: "fill",
		type: "primary",
		text: {
			tag: "plain_text",
			content: "开一个新话题"
		},
		behaviors: [{
			type: "callback",
			value: { op: `routepick:${token}:n` }
		}]
	});
	return {
		schema: "2.0",
		header: { title: {
			tag: "plain_text",
			content: candidates.length ? "📌 这条消息送进哪个会话？" : "📌 这条消息怎么处理？"
		} },
		body: { elements }
	};
}
/**
* 1.0.29 选择卡暂存器：每个单聊最多一条等待中的消息，同一聊天的新消息会顶掉旧卡（旧卡改成「已被替代」）。
* 暂存只放内存：不落盘、不进 WAL、不进 dedupe。超时/重启都会丢掉这一条——这是「极简兜底」故意接受的取舍，
* 丢的只是正在等用户点的一条消息，不影响其它路径。
* deps: candidatesFor(chatId)->[{sessionKey,label,hasThread,sessionId,title}]、sendCard(chatId,card)->句柄、
* patchCard(句柄,card)、replay(entry,sessionKey)->bool、threadFor(entry,candidate)->新话题键（候选没话题时才调，
* 拿不到返回 ""）、newThread(entry)->bool、notifyExpired(entry)、ttlMs、logger。
* 1.0.32: 候选最多 4 个（+1 个「开一个新话题」），候选带 hasThread=false 表示这个会话还没有话题。
*/
function createRoutePickStore(deps) {
	const items = /* @__PURE__ */ new Map();
	const ttlMs = Number(deps?.ttlMs) > 0 ? Number(deps.ttlMs) : 6e5;
	const logger = deps?.logger;
	let seq = 0;
	const newToken = () => `${Date.now().toString(36)}${(seq = (seq + 1) % 1296).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const previewOf = (msg) => String(msg?.text ?? msg?.content ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
	const patch = (entry, card) => {
		try {
			if (!entry?.cardEntry?.cardId || typeof deps?.patchCard !== "function") return;
			Promise.resolve(deps.patchCard(entry.cardEntry, card)).catch(() => void 0);
		} catch {}
	};
	const drop = (entry, state) => {
		if (!entry) return;
		clearTimeout(entry.timer);
		if (items.get(entry.chatId) === entry) items.delete(entry.chatId);
		if (state) patch(entry, buildRoutePickCard({ state }));
	};
	async function offer(msg, attachments) {
		const chatId = String(msg?.chatId ?? "");
		if (!chatId || !msg?.messageId || typeof deps?.sendCard !== "function") return false;
		let all = [];
		try {
			all = await Promise.resolve(deps.candidatesFor?.(chatId) ?? []);
		} catch (err) {
			logger?.warn?.(`route pick candidates failed: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
		const candidates = (Array.isArray(all) ? all : []).filter((c) => c?.sessionKey || c?.sessionId).slice(0, 4).map((c) => ({
			...c,
			sessionKey: String(c?.sessionKey ?? ""),
			label: String(c?.label ?? "").trim()
		}));
		drop(items.get(chatId), "superseded");
		const token = newToken();
		const entry = {
			token,
			chatId,
			msg: { ...msg },
			attachments,
			candidates,
			cardEntry: void 0,
			timer: void 0,
			at: Date.now()
		};
		items.set(chatId, entry);
		try {
			entry.cardEntry = await deps.sendCard(chatId, buildRoutePickCard({
				preview: previewOf(msg),
				candidates,
				token
			}));
		} catch (err) {
			items.delete(chatId);
			logger?.warn?.(`route pick card failed: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
		const timer = setTimeout(() => {
			if (items.get(chatId) !== entry) return;
			drop(entry, "expired");
			try {
				Promise.resolve(deps.notifyExpired?.(entry)).catch(() => void 0);
			} catch {}
		}, ttlMs);
		timer.unref?.();
		entry.timer = timer;
		logger?.info?.(`route pick offered: chat=${chatId} candidates=${candidates.length} token=${token}`);
		return true;
	}
	function pick(token, choice) {
		if (!token) return void 0;
		let entry;
		for (const it of items.values()) if (it.token === token) {
			entry = it;
			break;
		}
		if (!entry) return void 0;
		clearTimeout(entry.timer);
		items.delete(entry.chatId);
		const isNew = choice === "n";
		const target = isNew ? void 0 : entry.candidates[Number(choice)];
		if (!isNew && !target) {
			patch(entry, buildRoutePickCard({ state: "expired" }));
			return {
				text: "没找到你选的话题（这张卡可能已失效），这条消息没发出去。",
				done: Promise.resolve(false)
			};
		}
		const label = target?.label || target?.sessionKey || "";
		const pickedLabel = isNew ? "新话题" : String(target?.title ?? "").trim() || label;
		logger?.info?.(`route pick: chat=${entry.chatId} target=${isNew ? "new-thread" : target.sessionKey || target.sessionId || "?"}`);
		const deliver = async () => {
			if (isNew) return await deps?.newThread?.(entry);
			if (target.hasThread === false) {
				const key = String(await deps?.threadFor?.(entry, target) ?? "");
				if (!key) return false;
				return await deps?.replay?.(entry, key);
			}
			return await deps?.replay?.(entry, target.sessionKey);
		};
		const done = Promise.resolve(deliver()).then((ok) => {
			patch(entry, buildRoutePickCard({
				state: ok === false ? "failed" : "picked",
				pickedLabel
			}));
			return ok !== false;
		}).catch((err) => {
			logger?.warn?.(`route pick replay failed: ${err instanceof Error ? err.message : String(err)}`);
			patch(entry, buildRoutePickCard({ state: "failed" }));
			return false;
		});
		return {
			text: isNew ? "✅ 已按你的选择开新话题，正在把这条消息发过去。" : `✅ 已发到：${pickedLabel || "所选话题"}`,
			done
		};
	}
	return {
		offer,
		pick,
		size: () => items.size,
		get: (chatId) => items.get(String(chatId ?? ""))
	};
}
//#endregion
//#region src/outbound/thread-sender.ts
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
//#endregion
//#region src/application/agent-error-notice.ts
/**
* Image-input rejections own a different path: the adapter marks the
* conversation and retries text-only, so they must never be reported as an
* upstream limit (GH #19 shares the handler with that retry).
*/
const IMAGE_REJECTION = /does not support (?:\w+ )?(?:image|vision)|(?:image|vision|multimodal) (?:input|content) is not supported|unsupported (?:image|content)|cannot represent .*image|UNSUPPORTED_CONTENT|model .* does not support/i;
const QUOTA_HINT = /quota|额度|配额|余额|resource[_ ]?exhausted|insufficient[_ ]?quota|billing|充值|超限/i;
const RATE_LIMIT_HINT = /rate[_ ]?limit|rate-limit|too many requests|requests? per (?:second|minute|hour|day)|throttl|限流|频率|请求过于频繁/i;
/** Absolute reset timestamps: "reset at 2026-11-23 00:00:00 +0800 CST". */
const RESET_ABSOLUTE = /(?:reset(?:s|ting)?\s+(?:at|on)\s+|(?:重置时间|恢复时间|额度重置)\s*[:：]?\s*|将于\s*|(?:将|会)在\s*)([0-9]{4}[-/][0-9]{1,2}[-/][0-9]{1,2}(?:[ T][0-9]{1,2}:[0-9]{2}(?::[0-9]{2})?)?)/i;
/** Relative reset hints: "retry after 3 hours", "2 小时后重置". */
const RESET_RELATIVE_EN = /(?:retry|reset|available|try again|come back|cooldown)\D{0,24}?(?:after|in|of)\s+(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/i;
const RESET_RELATIVE_ZH = /(\d+(?:\.\d+)?)\s*(秒|分钟|分|小时|天)\s*(?:后|之后|以后)/;
const UNIT_ZH = {
	s: "秒",
	秒: "秒",
	m: "分钟",
	分: "分钟",
	分钟: "分钟",
	h: "小时",
	小时: "小时",
	d: "天",
	天: "天"
};
function unitKey(raw) {
	const k = raw.toLowerCase();
	if (k.startsWith("sec") || k === "s") return "s";
	if (k.startsWith("min") || k === "m") return "m";
	if (k.startsWith("hour") || k === "hr" || k === "h") return "h";
	if (k.startsWith("day") || k === "d") return "d";
	return "s";
}
function extractResetAt(text) {
	const abs = RESET_ABSOLUTE.exec(text);
	if (abs) return abs[1];
	const relEn = RESET_RELATIVE_EN.exec(text);
	if (relEn) return `约 ${relEn[1]} ${UNIT_ZH[unitKey(relEn[2] ?? "")] ?? ""}后`;
	const relZh = RESET_RELATIVE_ZH.exec(text);
	if (relZh) return `约 ${relZh[1]} ${UNIT_ZH[relZh[2] ?? ""] ?? ""}后`;
}
/** Upstream code: the structured one, else the JSON/text token when obvious. */
function extractCode(explicit, text) {
	if (explicit && /[A-Za-z]/.test(explicit)) return explicit;
	const quoted = /"code"\s*:\s*"([^"]{1,80})"/.exec(text);
	if (quoted?.[1]) return quoted[1];
	return /\b(AccountQuotaExceeded|insufficient_quota|quota_exceeded|RESOURCE_EXHAUSTED|rate_limit_exceeded|RateLimitExceeded|TooManyRequests)\b/i.exec(text)?.[1];
}
function extractStatus(explicit, text) {
	if (explicit && /^\d{3}$/.test(explicit.trim())) return Number(explicit.trim());
	const m = /\b(429|503)\b/.exec(text);
	return m ? Number(m[1]) : void 0;
}
/**
* Classify one `agent/error` payload. Returns undefined for anything that is
* not an upstream quota/rate-limit failure (those keep their existing paths:
* image degradation, silent-turn recovery, ...).
*/
function classifyAgentError(info) {
	const text = info.text ?? "";
	const code = info.code?.trim() || void 0;
	const hay = `${code ?? ""} ${text}`;
	if (IMAGE_REJECTION.test(hay)) return void 0;
	const status = extractStatus(code, text);
	const quotaish = QUOTA_HINT.test(hay);
	const limited = RATE_LIMIT_HINT.test(hay) || status === 429;
	if (!quotaish && !limited) return void 0;
	return {
		kind: quotaish ? "quota" : "rate-limit",
		status,
		code: extractCode(code, text),
		resetAt: extractResetAt(text)
	};
}
/** The exact text the Feishu user receives. */
function formatAgentErrorNotice(verdict) {
	const head = verdict.kind === "quota" ? "⚠️ 模型额度已耗尽" : "⚠️ 模型侧限流";
	const detail = [verdict.status !== void 0 ? `上游 ${verdict.status}` : void 0, verdict.code].filter(Boolean).join(" · ");
	const lines = [detail ? `${head}（${detail}）。` : `${head}。`];
	if (verdict.resetAt) lines.push(`重置时间：${verdict.resetAt}。`);
	lines.push(verdict.kind === "quota" ? "请稍后再试，或让管理员切换模型 / 套餐。" : "请稍等片刻再发一条消息重试。");
	return lines.join("\n");
}
function createAgentErrorNotifier(deps) {
	const now = deps.now ?? Date.now;
	const cooldownMs = deps.cooldownMs ?? 10 * 6e4;
	const lastNoticeAt = /* @__PURE__ */ new Map();
	const mark = (key) => {
		lastNoticeAt.set(key, now());
	};
	return {
		handle(key, info) {
			const verdict = classifyAgentError(info);
			if (!verdict) return "ignored";
			const last = lastNoticeAt.get(key);
			if (last !== void 0 && now() - last < cooldownMs) return "duplicate";
			const text = formatAgentErrorNotice(verdict);
			mark(key);
			try {
				const pending = deps.notify(key, text);
				if (pending && typeof pending.catch === "function") pending.catch((err) => {
					deps.logger?.warn(`agent error notice delivery failed for ${key}: ${err instanceof Error ? err.message : String(err)}`);
				});
			} catch (err) {
				deps.logger?.warn(`agent error notice delivery failed for ${key}: ${err instanceof Error ? err.message : String(err)}`);
			}
			deps.logger?.info(`surfaced upstream ${verdict.kind} error to ${key} (cooldown ${cooldownMs}ms)`);
			return "notified";
		},
		mark,
		notifiedWithin(key, windowMs = cooldownMs) {
			const last = lastNoticeAt.get(key);
			return last !== void 0 && now() - last < windowMs;
		},
		clear(key) {
			if (key) lastNoticeAt.delete(key);
			else lastNoticeAt.clear();
		}
	};
}
//#endregion
//#region src/host/lark-client.ts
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
			const anyWs = wsClient;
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
		async getMessageThreadId(messageId) {
			const res = await sdkClient.request({
				url: `/open-apis/im/v1/messages/${messageId}`,
				method: "GET"
			});
			return (res?.data?.items ?? res?.items ?? [])[0]?.thread_id ?? res?.data?.thread_id ?? res?.thread_id ?? "";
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
//#endregion
//#region src/host/auth-setup.ts
/** Bridge-required event subscription: message arrival. */
const REQUIRED_EVENT = "im.message.receive_v1";
/** Bridge-dependent permission scopes (message + group-all + reactions). */
const SETUP_SCOPES = [
	"im:message",
	"im:message.send_as_bot",
	"im:chat",
	"im:resource",
	"im:message.group_msg",
	"im:message.reactions:write_only",
	"contact:user.base:readonly"
];
/** Pure function — unit-testable addon builder. */
function buildSetupAddons() {
	return {
		scopes: { tenant: [...SETUP_SCOPES] },
		events: { items: { tenant: [REQUIRED_EVENT] } },
		callbacks: { items: ["card.action.trigger"] }
	};
}
/** Detect Lark (international) vs Feishu (China) from the registerApp result. */
function detectDomain(userInfo) {
	return userInfo?.tenant_brand === "lark" ? "lark" : "feishu";
}
function createAuthSetup(deps) {
	return { async run(opts) {
		opts.onStatusChange?.("创建应用中…");
		const created = await deps.registerApp({
			source: "dsh-lark-link-pro",
			addons: buildSetupAddons(),
			onQRCodeReady: (info) => opts.onQRCodeReady(info),
			onStatusChange: (info) => opts.onStatusChange?.(info.status ?? "…")
		});
		const appId = created.client_id ?? "";
		const appSecret = created.client_secret ?? "";
		if (!appId || !appSecret) throw new Error("registerApp 未返回 client_id/client_secret");
		const domain = detectDomain(created.user_info);
		const userInfo = normalizeUserInfo(created.user_info);
		opts.onStatusChange?.("校验事件订阅…");
		const result = userInfo ? {
			appId,
			appSecret,
			domain,
			userInfo
		} : {
			appId,
			appSecret,
			domain
		};
		await deps.persist(result);
		opts.onStatusChange?.("完成 ✅");
		return result;
	} };
}
/** base64url(gzip(addons)) — matches the SDK's encodeAddons encoding. */
function encodeAddons(addons) {
	const json = JSON.stringify(addons);
	return gzipSync(Buffer.from(json, "utf8")).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function postForm(url, params, signal) {
	let res;
	try {
		res = await fetch(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Accept: "application/json",
				"User-Agent": "dsh-lark-link-pro (device-code client)"
			},
			body: new URLSearchParams(params).toString(),
			signal
		});
	} catch (err) {
		throw new Error(`registration request failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	let data;
	try {
		data = await res.json();
	} catch {
		data = {};
	}
	if (!res.ok && !data.error) throw new Error(`registration request failed: HTTP ${res.status}`);
	return data;
}
function sleep(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(/* @__PURE__ */ new Error("Registration was aborted"));
		const timer = setTimeout(() => {
			cleanup();
			resolve();
		}, ms);
		const onAbort = () => {
			cleanup();
			reject(/* @__PURE__ */ new Error("Registration was aborted"));
		};
		const cleanup = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
/**
* registerApp implementation over global fetch. Wire protocol mirrors
* @larksuiteoapi/node-sdk's registerApp (device-code flow against
* accounts.feishu.cn / accounts.larksuite.com), so the QR and created-app
* payload are byte-compatible with the SDK path.
*/
function registerAppWithFetch() {
	return async (options) => {
		const { source, signal, onQRCodeReady, onStatusChange, addons } = options;
		const baseUrl = "https://accounts.feishu.cn";
		const larkBaseUrl = "https://accounts.larksuite.com";
		const endpoint = "/oauth/v1/app/registration";
		const beginRes = await postForm("https://accounts.feishu.cn/oauth/v1/app/registration", {
			action: "begin",
			archetype: "PersonalAgent",
			auth_method: "client_secret",
			request_user_info: "open_id"
		}, signal);
		const verificationUri = beginRes.verification_uri_complete;
		if (typeof verificationUri !== "string" || verificationUri === "") throw new Error(beginRes.error_description ?? "registerApp begin 未返回 verification_uri_complete");
		let qrUrl;
		try {
			qrUrl = new URL(verificationUri);
		} catch {
			throw new Error(`registerApp begin 返回了无效的 verification_uri_complete: ${verificationUri.slice(0, 80)}`);
		}
		qrUrl.searchParams.set("from", "sdk");
		qrUrl.searchParams.set("source", `node-sdk/${source}`);
		qrUrl.searchParams.set("tp", "sdk");
		if (addons) qrUrl.searchParams.set("addons", encodeAddons(addons));
		onQRCodeReady({
			url: qrUrl.toString(),
			expireIn: beginRes.expires_in ?? 600
		});
		const deviceCode = beginRes.device_code;
		if (!deviceCode) throw new Error("registerApp begin 未返回 device_code");
		let currentBase = baseUrl;
		let interval = (beginRes.interval ?? 5) * 1e3;
		const deadline = Date.now() + (beginRes.expires_in ?? 600) * 1e3;
		let domainSwitched = false;
		while (Date.now() < deadline) {
			if (signal?.aborted) throw new Error("Registration was aborted");
			const pollRes = await postForm(currentBase + endpoint, {
				action: "poll",
				device_code: deviceCode
			}, signal);
			const userInfo = pollRes.user_info;
			if (userInfo?.tenant_brand === "lark" && !domainSwitched) {
				currentBase = larkBaseUrl;
				domainSwitched = true;
				onStatusChange?.({ status: "domain_switched" });
				continue;
			}
			const clientId = pollRes.client_id;
			const clientSecret = pollRes.client_secret;
			if (clientId && clientSecret) return {
				client_id: clientId,
				client_secret: clientSecret,
				user_info: userInfo
			};
			switch (pollRes.error) {
				case "authorization_pending":
					onStatusChange?.({ status: "polling" });
					break;
				case "slow_down":
					interval += 5e3;
					onStatusChange?.({
						status: "slow_down",
						interval: interval / 1e3
					});
					break;
				case "access_denied":
				case "expired_token": throw new Error(pollRes.error_description ?? `注册失败：${String(pollRes.error)}`);
				default: if (pollRes.error) throw new Error(pollRes.error_description ?? `注册失败：${String(pollRes.error)}`);
			}
			await sleep(interval, signal);
		}
		throw new Error("注册轮询超时（二维码已过期），请重新运行 /lark setup");
	};
}
//#endregion
//#region src/host/user-token.ts
/**
* 以「用户本人」身份调飞书开放平台：设备码授权（免 redirect_uri 白名单）、
* refresh_token 续期、以及 user_access_token 发消息。
*
* 协议参考飞书 OAuth 2.0 device flow：
*  - 授权发起：accounts.feishu.cn / oauth / v1 / device_authorization（Basic appId:appSecret）
*  - 换令牌：open.feishu.cn / open-apis / authen / v2 / oauth / token（grant_type=device_code）
*  - 续期：同一端点 grant_type=refresh_token
*/
const ACCOUNTS_BASE = {
	feishu: "https://accounts.feishu.cn",
	lark: "https://accounts.larksuite.com"
};
const OPEN_BASE = {
	feishu: "https://open.feishu.cn",
	lark: "https://open.larksuite.com"
};
/** 凭据引用（与机器人应用凭据分开存）。 */
const USER_TOKEN_REF = "LARK_LINK_USER_TOKEN";
/** 授权页展示的权限：发消息 + 读自己身份 + offline_access（没有它飞书不返回 refresh_token，2 小时就失效）。 */
const DEFAULT_USER_SCOPES = [
	"im:message",
	"im:message.send_as_user",
	"im:chat",
	"auth:user.id:read",
	"offline_access"
];
/** 令牌剩余有效期低于该值时提前续期。 */
const REFRESH_MARGIN_MS = 120 * 1e3;
function parseUserToken(raw) {
	if (!raw) return void 0;
	try {
		const p = JSON.parse(raw);
		if (typeof p.accessToken !== "string" || p.accessToken === "") return void 0;
		if (typeof p.refreshToken !== "string" || p.refreshToken === "") return void 0;
		if (typeof p.expiresAt !== "number") return void 0;
		const out = {
			accessToken: p.accessToken,
			refreshToken: p.refreshToken,
			expiresAt: p.expiresAt,
			appId: typeof p.appId === "string" ? p.appId : ""
		};
		if (typeof p.scope === "string") out.scope = p.scope;
		if (typeof p.openId === "string") out.openId = p.openId;
		if (typeof p.name === "string") out.name = p.name;
		return out;
	} catch {
		return;
	}
}
async function loadUserToken(store, ref = USER_TOKEN_REF) {
	return parseUserToken((await store.resolve(ref))?.value);
}
async function saveUserToken(store, state, ref = USER_TOKEN_REF) {
	await store.set(ref, JSON.stringify(state));
}
async function postTokenPayload(url, body, appId, appSecret) {
	const res = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
		body: new URLSearchParams(body).toString()
	});
	const json = await res.json().catch(() => ({}));
	return {
		http: res.status,
		json
	};
}
/** 换取 / 续期 user_access_token；成功后归一成 UserTokenState。 */
function toState(json, appId, prev) {
	const d = json;
	if (d.code !== void 0 && d.code !== 0) return { error: `code=${d.code} ${d.msg ?? d.error_description ?? ""}`.trim() };
	if (!d.access_token) return { error: d.error_description ?? d.error ?? "no access_token in response" };
	const expiresIn = typeof d.expires_in === "number" && d.expires_in > 0 ? d.expires_in : 7200;
	const refreshExpiresIn = typeof d.refresh_token_expires_in === "number" && d.refresh_token_expires_in > 0 ? d.refresh_token_expires_in : 720 * 3600;
	const state = {
		accessToken: d.access_token,
		refreshToken: d.refresh_token ?? prev?.refreshToken ?? "",
		expiresAt: Date.now() + expiresIn * 1e3,
		appId
	};
	if (typeof d.scope === "string") state.scope = d.scope;
	if (prev?.openId) state.openId = prev.openId;
	if (prev?.name) state.name = prev.name;
	return {
		state,
		refreshExpiresAt: Date.now() + refreshExpiresIn * 1e3
	};
}
/** 设备码授权第一步：拿 verification_uri_complete + device_code（只返回，不起本地服务）。 */
async function beginDeviceAuth(opts) {
	const base = ACCOUNTS_BASE[opts.domain === "lark" ? "lark" : "feishu"];
	const scopes = opts.scopes && opts.scopes.length > 0 ? opts.scopes : DEFAULT_USER_SCOPES;
	const res = await fetch(`${base}/oauth/v1/device_authorization`, {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			authorization: `Basic ${Buffer.from(`${opts.appId}:${opts.appSecret}`).toString("base64")}`
		},
		body: new URLSearchParams({
			client_id: opts.appId,
			scope: scopes.join(" ")
		}).toString()
	});
	const d = await res.json().catch(() => ({}));
	if (!d.device_code || !d.verification_uri_complete) return { error: d.error_description ?? d.error ?? `device_authorization failed (HTTP ${res.status})` };
	return {
		deviceCode: d.device_code,
		userCode: d.user_code ?? "",
		verificationUriComplete: d.verification_uri_complete,
		interval: typeof d.interval === "number" ? d.interval : 5,
		expiresIn: typeof d.expires_in === "number" ? d.expires_in : 600
	};
}
/** 设备码授权第二步：单次轮询。pending=true 表示用户还没点。 */
async function pollDeviceAuth(opts) {
	const base = OPEN_BASE[opts.domain === "lark" ? "lark" : "feishu"];
	const { http, json } = await postTokenPayload(`${base}/open-apis/authen/v2/oauth/token`, {
		grant_type: "urn:ietf:params:oauth:grant-type:device_code",
		client_id: opts.appId,
		client_secret: opts.appSecret,
		device_code: opts.deviceCode
	}, opts.appId, opts.appSecret);
	const d = json;
	if (!d.access_token) {
		const err = d.error ?? d.code;
		if (err === "authorization_pending" || d.code === 20031) return { pending: true };
		if (err === "slow_down" || d.code === 20030) return {
			pending: true,
			slowDown: true
		};
		return { error: d.error_description ?? d.msg ?? d.error ?? `token request failed (HTTP ${http})` };
	}
	return toState(json, opts.appId);
}
/** 用 refresh_token 续期；失败说明需要重新授权。 */
async function refreshUserToken(opts) {
	const base = OPEN_BASE[opts.domain === "lark" ? "lark" : "feishu"];
	const { http, json } = await postTokenPayload(`${base}/open-apis/authen/v2/oauth/token`, {
		grant_type: "refresh_token",
		client_id: opts.appId,
		client_secret: opts.appSecret,
		refresh_token: opts.refreshToken
	}, opts.appId, opts.appSecret);
	const d = json;
	if (typeof d.code === "number" && d.code !== 0) return { error: `code=${d.code} ${d.msg ?? ""}`.trim() };
	if (!d.access_token) return { error: d.error_description ?? d.error ?? `refresh failed (HTTP ${http})` };
	return toState(json, opts.appId, {
		refreshToken: opts.refreshToken,
		openId: opts.openId,
		name: opts.name
	});
}
/** 取可用的 access token；快要过期先用 refresh_token 续。返回错误字符串表示需要重新授权。 */
async function ensureUserToken(opts) {
	const st = opts.state ?? await loadUserToken(opts.store, opts.ref);
	if (!st) return { error: "尚未授权（凭据里没有 user token），请先运行 lark_authorize_as_user" };
	if (st.expiresAt - Date.now() > REFRESH_MARGIN_MS) return { token: st };
	const r = await refreshUserToken({
		appId: opts.appId,
		appSecret: opts.appSecret,
		refreshToken: st.refreshToken,
		openId: st.openId,
		name: st.name,
		domain: opts.domain
	});
	if (r.error) return { error: `续期失败：${r.error}，请重新运行 lark_authorize_as_user` };
	await saveUserToken(opts.store, r.state, opts.ref);
	return { token: r.state };
}
/** 以用户身份发文本消息。receiveIdType: chat_id | open_id | email | user_id。 */
async function sendMessageAsUser(opts) {
	const url = `${OPEN_BASE[opts.domain === "lark" ? "lark" : "feishu"]}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(opts.receiveIdType)}`;
	const d = await (await fetch(url, {
		method: "POST",
		headers: {
			authorization: `Bearer ${opts.accessToken}`,
			"content-type": "application/json; charset=utf-8"
		},
		body: JSON.stringify({
			receive_id: opts.receiveId,
			msg_type: "text",
			content: JSON.stringify({ text: opts.text })
		})
	})).json().catch(() => ({}));
	if (d.code !== 0) return { error: `code=${d.code} ${d.msg ?? ""}`.trim() };
	return {
		messageId: d.data?.message_id ?? "",
		chatId: d.data?.chat_id ?? "",
		senderId: d.data?.sender?.id ?? ""
	};
}
//#endregion
//#region src/common/paths.ts
/** True for a path that is absolute on the CURRENT platform OR Windows-shaped
* (drive letter / UNC) — a superset check so drive paths never get joined
* under a Unix cwd (GH #7). */
function isAbsoluteAny(p) {
	return isAbsolute(p) || win32.isAbsolute(p);
}
/**
* Resolve a /workspace argument against the current workspace (GH #7).
* - `~` / `~/…` expands to the user's home directory
* - absolute (posix OR windows drive/UNC) stays verbatim (normalized)
* - anything else joins onto curWs
*/
function resolveWorkspaceTarget(arg, curWs) {
	const expanded = arg === "~" || arg.startsWith("~/") ? join(homedir(), arg.slice(arg.startsWith("~/") ? 2 : 1)) : arg;
	if (!isAbsoluteAny(expanded)) return resolve(join(curWs, expanded));
	if (win32.isAbsolute(expanded) && !isAbsolute(expanded)) return win32.normalize(expanded);
	return resolve(expanded);
}
/**
* Resolve a file path for the lark_send_local_file tool and check that it
* stays inside the workspace root (GH #7).
* Returns { abs, ok } — ok=false means the path escapes the workspace and
* must be rejected (拒绝: 路径不在工作区内).
*/
function resolveInWorkspacePath(p, root) {
	const abs = isAbsoluteAny(p) ? resolveWorkspaceTarget(p, root) : resolve(join(root, p));
	const rel = win32.isAbsolute(root) || win32.isAbsolute(abs) ? win32.relative(root, abs) : relative(root, abs);
	return {
		abs,
		ok: rel === "" || !rel.startsWith("..") && !isAbsolute(rel) && !win32.isAbsolute(rel)
	};
}
//#endregion
//#region src/update/update.ts
/**
* 1.0.12: 自更新核心——查 Nexus 上的本包最新版，把 profile manifest 里
* 这一个依赖换成新版本的 tgz URL，再用 DSH 内置 pnpm install。
*
* 所有外部能力（fs / path / fetch / 子进程 / 时钟 / 日志）都从参数注入，
* 版本比较、依赖改写、元数据解析、路径推导这些纯逻辑函数不引用任何 import，
* 便于 test/mock.test.cjs 与端到端脚本从 dist/index.js 里抽出来直接驱动。
*/
function parseSemver(raw) {
	const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(raw ?? "").trim());
	if (!m) return void 0;
	return {
		major: Number(m[1]),
		minor: Number(m[2]),
		patch: Number(m[3]),
		pre: m[4] ? m[4].split(".") : []
	};
}
/**
* 标准 semver 大小比较：返回 -1 / 0 / 1。预发布号按 semver 规则比较
* （有预发布号 < 无预发布号；数字段按数值、字母段按字典序）。
*/
function compareSemver(a, b) {
	const x = parseSemver(a);
	const y = parseSemver(b);
	if (!x || !y) return 0;
	for (const key of [
		"major",
		"minor",
		"patch"
	]) if (x[key] !== y[key]) return x[key] < y[key] ? -1 : 1;
	if (x.pre.length === 0 && y.pre.length === 0) return 0;
	if (x.pre.length === 0) return 1;
	if (y.pre.length === 0) return -1;
	const len = Math.max(x.pre.length, y.pre.length);
	for (let i = 0; i < len; i++) {
		const p = x.pre[i];
		const q = y.pre[i];
		if (p === void 0) return -1;
		if (q === void 0) return 1;
		if (p === q) continue;
		const pNum = /^\d+$/.test(p);
		const qNum = /^\d+$/.test(q);
		if (pNum && qNum) return Number(p) < Number(q) ? -1 : 1;
		if (pNum) return -1;
		if (qNum) return 1;
		return p < q ? -1 : 1;
	}
	return 0;
}
/** latest 是否比 current 新（两边都必须是合法 semver，否则一律 false）。 */
function isNewerVersion(current, latest) {
	if (!parseSemver(current) || !parseSemver(latest)) return false;
	return compareSemver(latest, current) > 0;
}
/**
* 只改 package.json 里 `"<packageName>": "<旧值>"` 这一处的值，其余字节（缩进、
* 换行风格、键顺序、尾随换行）原样保留。出现 0 处或 2 处以上都拒绝改写。
*/
function rewriteDependencyPin(text, packageName, pin) {
	const source = String(text ?? "");
	const dependency = String(packageName ?? "");
	if (!dependency) return {
		ok: false,
		error: "依赖名称为空"
	};
	const escaped = dependency.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(`"${escaped}"(\\s*):(\\s*)"([^"]*)"`, "g");
	const hits = [];
	let match;
	while ((match = re.exec(source)) !== null) hits.push(match);
	if (hits.length === 0) return {
		ok: false,
		error: `package.json 的 dependencies 里没有 ${dependency}`
	};
	if (hits.length > 1) return {
		ok: false,
		error: `package.json 里出现了 ${hits.length} 处 ${dependency}，拒绝批量改写`
	};
	const hit = hits[0];
	const previous = hit[3];
	const rewritten = source.slice(0, hit.index) + `"${dependency}"` + hit[1] + ":" + hit[2] + `"${pin}"` + source.slice(hit.index + hit[0].length);
	let parsed;
	try {
		parsed = JSON.parse(rewritten);
	} catch {
		return {
			ok: false,
			error: "改写后 package.json 不是合法 JSON"
		};
	}
	if (!parsed || typeof parsed !== "object" || parsed.dependencies?.[dependency] !== pin) return {
		ok: false,
		error: `改写后 dependencies.${dependency} 不是目标值`
	};
	return {
		ok: true,
		text: rewritten,
		previous
	};
}
/**
* 从 registry 元数据里取 dist-tags.latest 与对应 tarball 地址；元数据里没有
* dist.tarball 时按 Nexus 的固定路径拼出来。
*/
function pickUpdateMeta(meta, registry, packageName) {
	const doc = meta && typeof meta === "object" ? meta : {};
	const tags = doc["dist-tags"] ?? doc.distTags ?? {};
	const latest = typeof tags.latest === "string" ? tags.latest.trim() : "";
	if (!latest) return {
		ok: false,
		error: "registry 元数据里没有 dist-tags.latest"
	};
	if (!parseSemver(latest)) return {
		ok: false,
		error: `dist-tags.latest 不是合法 semver：${latest}`
	};
	const fromMeta = typeof doc.versions?.[latest]?.dist?.tarball === "string" ? doc.versions[latest].dist.tarball.trim() : "";
	const base = String(registry ?? "").replace(/\/+$/, "");
	const tarball = fromMeta || `${base}/${packageName}/-/${packageName}-${latest}.tgz`;
	if (!/^https?:\/\//i.test(tarball)) return {
		ok: false,
		error: `tarball 地址不是 http(s)：${tarball}`
	};
	return {
		ok: true,
		latest,
		tarball,
		fromMeta: Boolean(fromMeta)
	};
}
/**
* 从本包安装目录向上找 profile 目录：第一个自身 package.json 的
* dependencies / devDependencies 里含本包的祖先目录。兼容 hoisted
* （…/profiles/<name>/node_modules/<pkg>）与 pnpm 虚拟目录
* （…/profiles/<name>/node_modules/.pnpm/<pkg>@<ver>/node_modules/<pkg>）两种布局。
*/
function locateProfileDir(pluginDir, packageName, fsDeps, pathDeps) {
	if (!pathDeps?.join || !pathDeps?.dirname) return void 0;
	let dir = pathDeps.resolve ? pathDeps.resolve(String(pluginDir ?? "")) : String(pluginDir ?? "");
	for (let depth = 0; depth < 8; depth++) {
		if (!dir) return void 0;
		const manifestPath = pathDeps.join(dir, "package.json");
		let manifest;
		try {
			manifest = JSON.parse(fsDeps.readFileSync(manifestPath, "utf8"));
		} catch {}
		const deps = manifest?.dependencies ?? {};
		const devDeps = manifest?.devDependencies ?? {};
		if (Object.hasOwn(deps, packageName) || Object.hasOwn(devDeps, packageName)) return dir;
		const parent = pathDeps.dirname(dir);
		if (!parent || parent === dir) return void 0;
		dir = parent;
	}
}
/**
* 找 DSH 内置的 node 与 pnpm（不硬编码用户名）：依次尝试 DSH_RUNTIME_DIR、
* ~/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies、<resourcesPath>/runtime/
* primary-runtime/dependencies、<resourcesPath>/runtime/dependencies。都找不到
* 返回 { error }，文案里列全尝试过的路径，不静默。
*/
function locateDshRuntime(deps) {
	const fsDeps = deps?.fs ?? {};
	const pathDeps = deps?.path ?? {};
	const exists = (candidate) => {
		if (!candidate) return false;
		try {
			return Boolean(fsDeps.existsSync(candidate));
		} catch {
			return false;
		}
	};
	const bases = [];
	if (deps?.env?.DSH_RUNTIME_DIR) bases.push(deps.env.DSH_RUNTIME_DIR);
	if (deps?.home && pathDeps.join) bases.push(pathDeps.join(deps.home, ".dsh", "dsh-runtimes", "dsh-primary-runtime", "dependencies"));
	if (deps?.resourcesPath && pathDeps.join) bases.push(pathDeps.join(deps.resourcesPath, "runtime", "primary-runtime", "dependencies"));
	if (deps?.resourcesPath && pathDeps.join) bases.push(pathDeps.join(deps.resourcesPath, "runtime", "dependencies"));
	const tried = [];
	for (const base of bases) {
		const nodeCandidates = [
			pathDeps.join(base, "node", "bin", "node.exe"),
			pathDeps.join(base, "node", "bin", "node"),
			pathDeps.join(base, "node", "node.exe"),
			pathDeps.join(base, "node", "node")
		];
		const pnpmCandidates = [pathDeps.join(base, "pnpm", "bin", "pnpm.cjs"), pathDeps.join(base, "pnpm", "bin", "pnpm.js")];
		tried.push(...nodeCandidates, ...pnpmCandidates);
		const nodePath = nodeCandidates.find(exists);
		const pnpmPath = pnpmCandidates.find(exists);
		if (nodePath && pnpmPath) return {
			nodePath,
			pnpmPath,
			base,
			tried
		};
	}
	return { error: `找不到 DSH 内置 node/pnpm，已尝试：${tried.length ? tried.join("；") : "（没有可用的候选路径，DSH_RUNTIME_DIR / homedir / resourcesPath 都缺失）"}。可设置环境变量 DSH_RUNTIME_DIR 指向 DSH 运行时的 dependencies 目录，或手动运行 pnpm install。` };
}
/**
* 更新服务：check(force) 查版本（缓存 10 分钟且按 registry 绑定，force 时必重查）；
* install() 换 pin + 跑 pnpm install + 校验版本，失败还原 manifest。同一时间只允许一次 install。
*/
function createUpdateService(deps) {
	const fsDeps = deps.fs;
	const pathDeps = deps.path;
	const packageName = deps.packageName;
	const pluginDir = deps.pluginDir;
	const stateDir = deps.stateDir;
	const log = deps.logger ?? {
		info: () => {},
		warn: () => {}
	};
	const now = deps.now ?? (() => Date.now());
	const fetchJson = deps.fetchJson ?? (async (url) => {
		const timeout = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(15e3) : void 0;
		const res = await fetch(url, {
			headers: { accept: "application/vnd.npm.install-v1+json, application/json" },
			signal: timeout
		});
		if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
		return await res.json();
	});
	const state = {
		current: String(deps.currentVersion ?? ""),
		latest: "",
		available: false,
		checkedAt: 0,
		status: "idle",
		message: "",
		error: "",
		profile: "",
		registry: "",
		logTail: ""
	};
	let cache = {
		at: 0,
		registry: "",
		latest: "",
		tarball: ""
	};
	let installing = false;
	let manifestPath = "";
	let manifestOriginal = "";
	let wrotePin = false;
	const getRegistry = () => {
		const raw = String(deps.getRegistry?.() ?? "").trim();
		return raw ? raw.replace(/\/+$/, "") + "/" : "";
	};
	const snapshot = () => ({
		ok: true,
		current: state.current,
		latest: state.latest,
		available: state.available,
		checkedAt: state.checkedAt,
		status: state.status,
		message: state.message,
		error: state.error,
		profile: state.profile,
		registry: state.registry,
		installing,
		logTail: state.logTail.slice(-2e3),
		installedVersion: readInstalledVersion() ?? null
	});
	const applyMeta = (picked, fromCache) => {
		state.latest = picked.latest;
		state.checkedAt = cache.at || now();
		state.error = "";
		const installed = readInstalledVersion();
		if (installed && installed !== state.current && isNewerVersion(state.current, installed)) {
			state.status = "installed";
			state.available = false;
			state.message = `已装好 ${installed}，重启 DSH 生效`;
			log.info(`update pending restart: running=${state.current} installed=${installed}`);
		} else {
			state.available = isNewerVersion(state.current, picked.latest);
			state.status = state.available ? "available" : "current";
			state.message = state.available ? `发现新版本 ${picked.latest}` : `已是最新 ${state.current}`;
		}
		log.info(`update check: current=${state.current} latest=${picked.latest} source=${state.registry}${fromCache ? " (cached)" : ""}`);
	};
	async function check(force) {
		if (installing) return snapshot();
		const registry = getRegistry();
		state.registry = registry;
		if (!registry) {
			state.status = "failed";
			state.error = "未配置更新 registry";
			state.message = "未配置更新 registry";
			return snapshot();
		}
		if (!force && cache.at && cache.latest && cache.registry === registry && now() - cache.at < 6e5) {
			applyMeta(cache, true);
			return snapshot();
		}
		state.status = "checking";
		state.message = "正在检查更新…";
		try {
			const picked = pickUpdateMeta(await fetchJson(`${registry}${packageName}`), registry, packageName);
			if (!picked.ok) throw new Error(picked.error);
			cache = {
				at: now(),
				registry,
				latest: picked.latest,
				tarball: picked.tarball
			};
			applyMeta(picked, false);
		} catch (err) {
			state.status = "failed";
			state.error = String(err?.message ?? err);
			state.message = `检查更新失败：${state.error}`;
			log.warn(`update check failed: ${state.error}`);
		}
		return snapshot();
	}
	const readInstalledVersion = () => {
		const profileDir = state.profile || locateProfileDir(pluginDir, packageName, fsDeps, pathDeps) || "";
		if (!profileDir) return void 0;
		try {
			return JSON.parse(fsDeps.readFileSync(pathDeps.join(profileDir, "node_modules", packageName, "package.json"), "utf8")).version;
		} catch {
			return;
		}
	};
	const runPnpm = async () => {
		let streamed = false;
		const r = await deps.runPnpm({
			nodePath: deps.runtime.nodePath,
			pnpmPath: deps.runtime.pnpmPath,
			profileDir: state.profile,
			registry: String(deps.getInstallRegistry?.() ?? "").trim(),
			onOutput: (chunk) => {
				const text = String(chunk ?? "");
				if (!text) return;
				streamed = true;
				state.logTail = (state.logTail + text).slice(-8e3);
			}
		});
		const tail = [r?.stdout, r?.stderr].filter(Boolean).join("\n").trim();
		if (tail && !streamed) state.logTail = `${state.logTail}\n${tail}`.slice(-8e3);
		return {
			ok: r?.code === 0,
			code: r?.code,
			tail
		};
	};
	async function install() {
		if (installing) return {
			...snapshot(),
			ok: false,
			error: "更新正在进行中，请稍候"
		};
		const registry = getRegistry();
		if (!cache.tarball || cache.registry !== registry || !state.available) {
			const checked = await check(true);
			if (!checked.available) return {
				...checked,
				ok: false,
				error: checked.error || `没有可用新版本（当前 ${state.current}）`
			};
		}
		const target = state.latest;
		const tarball = cache.tarball;
		installing = true;
		wrotePin = false;
		manifestPath = "";
		manifestOriginal = "";
		state.status = "installing";
		state.error = "";
		state.message = `正在安装 ${target}…`;
		state.logTail = "";
		/**
		* 1.0.12 修复：回滚失败不再静默吞掉。写回原 manifest 或重跑 pnpm 任一步失败，
		* 都 warn 一行并把原因带回给调用方，由最终 message 提示用户手动 pnpm install。
		*/
		const rollback = async () => {
			if (!wrotePin || !manifestPath || !manifestOriginal) return "";
			let why = "";
			try {
				fsDeps.writeFileSync(manifestPath, manifestOriginal, "utf8");
				wrotePin = false;
			} catch (err) {
				why = `写回 package.json 失败：${String(err?.message ?? err)}`;
			}
			if (!why) try {
				const r = await runPnpm();
				if (!r.ok) why = `pnpm install 退出码 ${r.code}`;
			} catch (err) {
				why = `pnpm install 抛错：${String(err?.message ?? err)}`;
			}
			if (!why) return "";
			log.warn(`update rollback failed: ${why}`);
			return why;
		};
		/**
		* 1.0.12 修复：返回给前端的快照必须如实反映本次 install 已结束。原来 return
		* snapshot() 在 finally 置 installing=false 之前求值，响应里一直是 installing:true。
		*/
		const finish = (payload) => {
			installing = false;
			return {
				...snapshot(),
				...payload
			};
		};
		try {
			const profileDir = locateProfileDir(pluginDir, packageName, fsDeps, pathDeps);
			if (!profileDir) throw new Error(`找不到 profile 目录：从 ${pluginDir} 向上没有找到 dependencies 里含 ${packageName} 的 package.json`);
			state.profile = profileDir;
			const runtime = locateDshRuntime({
				fs: fsDeps,
				path: pathDeps,
				home: deps.home,
				resourcesPath: deps.resourcesPath,
				env: deps.env
			});
			if (runtime.error) throw new Error(runtime.error);
			deps.runtime = runtime;
			manifestPath = pathDeps.join(profileDir, "package.json");
			manifestOriginal = fsDeps.readFileSync(manifestPath, "utf8");
			const rewritten = rewriteDependencyPin(manifestOriginal, packageName, tarball);
			if (!rewritten.ok) throw new Error(rewritten.error);
			const backupDir = pathDeps.join(stateDir, "updates");
			fsDeps.mkdirSync(backupDir, { recursive: true });
			const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
			const backupPath = pathDeps.join(backupDir, `profile-package-${stamp}.json`);
			fsDeps.writeFileSync(backupPath, manifestOriginal, "utf8");
			log.info(`update start: target=${target} profile=${profileDir}`);
			log.info(`update pin: ${packageName} ${rewritten.previous} -> ${tarball}`);
			fsDeps.writeFileSync(manifestPath, rewritten.text, "utf8");
			wrotePin = true;
			log.info(`update install registry: ${deps.getInstallRegistry?.() || "(未配置，沿用 pnpm 默认)"}`);
			const first = await runPnpm();
			let failure = first.ok ? "" : `pnpm install 失败（退出码 ${first.code}）`;
			if (!failure) {
				const installed = readInstalledVersion();
				if (installed !== target) failure = `安装后 node_modules 里是 ${installed ?? "未知版本"}，不是 ${target}`;
			}
			if (failure) {
				const restoreError = await rollback();
				state.status = "failed";
				state.error = failure;
				state.message = `更新失败：${failure}${restoreError ? `（自动还原也失败：${restoreError}，请手动运行 pnpm install）` : ""}`;
				log.warn(`update failed: ${failure}`);
				return finish({
					ok: false,
					error: failure
				});
			}
			state.status = "installed";
			state.available = false;
			state.error = "";
			state.message = `已装好 ${target}，重启 DSH 生效`;
			cache = {
				at: now(),
				registry,
				latest: target,
				tarball
			};
			log.info(`update done: version=${target} profile=${profileDir}`);
			return finish({});
		} catch (err) {
			const message = String(err?.message ?? err);
			const restoreError = await rollback();
			state.status = "failed";
			state.error = message;
			state.message = `更新失败：${message}${restoreError ? `（自动还原也失败：${restoreError}，请手动运行 pnpm install）` : ""}`;
			log.warn(`update failed: ${message}`);
			return finish({
				ok: false,
				error: message
			});
		} finally {
			installing = false;
		}
	}
	return {
		check,
		install,
		getState: snapshot
	};
}
//#endregion
//#region src/index.ts
const name = "dsh-lark-link-pro";
const inject = [
	"tools",
	"commands",
	"agents",
	"systemPrompt",
	"credentials",
	"webServer"
];
/** Bridge state directory (<DSH_HOME>/lark-link-pro, overridable). */
function stateDir() {
	return process.env.DSH_LARK_LINK_HOME ?? join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "lark-link-pro");
}
/**
* 1.0.12: 本插件安装目录（dist/index.js 的上一级）。DSH 用文件 URL 加载入口，
* import.meta.url 直接可用；异常时退回 cwd 下的 node_modules 布局。
*/
function pluginRootDir() {
	try {
		return fileURLToPath(new URL("../", import.meta.url)).replace(/[\\/]+$/, "");
	} catch {
		return join(process.cwd(), "node_modules", name);
	}
}
/** 读插件自身 package.json 的 version（读不到返回空串）。 */
function readPackageVersion(dir) {
	try {
		return String(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version ?? "");
	} catch {
		return "";
	}
}
/** 1.0.20 未发布：env 凭据（新名优先，兼容旧 DSH_LARK_LINK_*）；两项齐全才返回。 */
function credentialsFromEnv() {
	const appId = (process.env.DSH_LARK_APP_ID ?? process.env.DSH_LARK_LINK_APP_ID)?.trim();
	const appSecret = (process.env.DSH_LARK_APP_SECRET ?? process.env.DSH_LARK_LINK_APP_SECRET)?.trim();
	if (!appId || !appSecret) return;
	return {
		appId,
		appSecret,
		domain: process.env.DSH_LARK_DOMAIN === "lark" ? "lark" : "feishu"
	};
}
/**
* 1.0.12: 跑 DSH 内置 pnpm（node <pnpm.cjs> install --dir <profile> --ignore-scripts）。参数数组
* 传递、不经 shell；带 --ignore-scripts 跳过依赖安装脚本（pnpm 11 拦截 protobufjs 的 postinstall 会返回非零退出码，更新会被判失败并回滚，与 README.md 一致）；registry 来自配置，非空才追加 --registry，空则沿用 pnpm 默认；不设任何自动 kill 超时——卡住就一直保持「更新中」并留日志。
*/
function runPnpmInstall(args) {
	return new Promise((resolvePromise) => {
		let stdout = "";
		let stderr = "";
		let settled = false;
		const done = (code) => {
			if (settled) return;
			settled = true;
			resolvePromise({
				code,
				stdout,
				stderr
			});
		};
		Promise.resolve().then(() => import("node:child_process")).then(({ spawn }) => {
			let child;
			try {
				const registry = typeof args.registry === "string" ? args.registry.trim() : "";
				const pnpmArgs = [
					args.pnpmPath,
					"install",
					"--dir",
					args.profileDir,
					"--ignore-scripts",
					...registry ? ["--registry", registry] : []
				];
				child = spawn(args.nodePath, pnpmArgs, {
					cwd: args.profileDir,
					windowsHide: true,
					env: process.env
				});
			} catch (err) {
				stderr += String(err);
				done(-1);
				return;
			}
			child.stdout?.on("data", (chunk) => {
				const text = String(chunk);
				stdout = (stdout + text).slice(-2e4);
				args.onOutput?.(text);
			});
			child.stderr?.on("data", (chunk) => {
				const text = String(chunk);
				stderr = (stderr + text).slice(-2e4);
				args.onOutput?.(text);
			});
			child.on("error", (err) => {
				stderr += String(err);
				done(-1);
			});
			child.on("close", (code) => done(code ?? -1));
		}).catch((err) => {
			stderr += String(err);
			done(-1);
		});
	});
}
/**
* 1.0.21: `/model` 参数解析——第一个斜杠前是 provider，斜杠后全部是 model（model id 本身可含斜杠）。
*/
function parseModelArg(arg, fallbackProvider) {
	const text = String(arg ?? "").trim();
	const fallback = fallbackProvider ?? "";
	const slash = text.indexOf("/");
	if (slash > 0) return {
		provider: text.slice(0, slash).trim(),
		model: text.slice(slash + 1).trim()
	};
	return {
		provider: fallback,
		model: text
	};
}
/**
* 1.0.12: `/log [天数]` 参数解析——空参发今天的日志，N 发最近 N 天（1-14），其余回用法。
*/
function parseLogArg(raw) {
	const text = String(raw ?? "").trim();
	if (!text) return {
		ok: true,
		days: 0
	};
	if (!/^\d+$/.test(text)) return {
		ok: false,
		days: 0
	};
	const n = Number(text);
	if (!Number.isInteger(n) || n < 1 || n > 14) return {
		ok: false,
		days: 0
	};
	return {
		ok: true,
		days: n
	};
}
/**
* 1.0.12: `/fulltext` 参数解析——空参回当前状态与用法，on/off 切换，其余回用法。
*/
function parseFullTextArg(raw) {
	const text = String(raw ?? "").trim().toLowerCase();
	if (!text) return { kind: "status" };
	if (text === "on") return {
		kind: "set",
		enabled: true
	};
	if (text === "off") return {
		kind: "set",
		enabled: false
	};
	return { kind: "usage" };
}
/**
* 1.0.12: 「看全文」回调 op 解析。新卡是 turnfull:<encodeURIComponent(sid)>#<turn>，旧卡没有 #turn；
* sid 已编码，# 不会出现在编码后的 sid 里，所以按最后一个 # 切。
*/
function parseTurnFullOp(op) {
	const raw = String(op ?? "");
	const body = raw.startsWith("turnfull:") ? raw.slice(9) : raw;
	const at = body.lastIndexOf("#");
	let sidRaw = at === -1 ? body : body.slice(0, at);
	const turn = at === -1 ? "" : body.slice(at + 1);
	try {
		sidRaw = decodeURIComponent(sidRaw);
	} catch {}
	return {
		sid: sidRaw,
		turn
	};
}
/**
* 1.0.12: 先按 sid#turn 取，取不到退回 sid（旧卡 / 兜底），再不到才是 miss。
*/
function resolveTurnFull(map, op) {
	const { sid, turn } = parseTurnFullOp(op);
	let text;
	let hit = "miss";
	if (turn) {
		text = map.get(`${sid}#${turn}`);
		if (text) hit = "sid#turn";
	}
	if (!text) {
		text = map.get(sid);
		if (text) hit = "sid";
	}
	return {
		sid,
		turn,
		hit,
		text
	};
}
/**
* 1.0.10: 有挂起提问时这条入站文本算什么——命令照常走命令，空白照常走 agent，其余才当成这次提问的答案。
* 回执与日志都在这里拼：回执只截题干 30 字 / 答案 60 字，日志只带 qid、不带答案原文。
*/
function inboundAnswerPlan(pending, text) {
	const raw = String(text ?? "").trim();
	if (!pending || raw === "") return {
		kind: "pass",
		text: raw,
		command: "",
		receipt: "",
		log: ""
	};
	const command = bridgeCommandName(raw);
	if (command) return {
		kind: "command",
		text: raw,
		command,
		receipt: "",
		log: ""
	};
	const qid = String(pending.questionId ?? "");
	const title = String(pending.q?.question ?? "").replace(/\s+/g, " ").trim().slice(0, 30);
	const answer = raw.slice(0, 60);
	return {
		kind: "answer",
		text: raw,
		command: "",
		receipt: title ? `已作为「${title}」的答案提交：${answer}` : `已作为提问的答案提交：${answer}`,
		log: `inbound taken as answer: qid=${qid || "?"}`
	};
}
/**
* 1.0.10: 「这张卡是否已被顶到上面」只在发送出口标记，不逐个调用点手加。
* 所有真正落到聊天里的出站（sendMessage 发的文字/卡片/文件、CardKit 投递）都会经过 client，
* 这里统一包一层：投递成功后记一笔该 chat 的最新消息序号。失败不管（失败本来就没发出去）。
*/
function trackChatOutbound(client, onSend) {
	if (!client || typeof onSend !== "function") return client;
	const wrapped = { ...client };
	const note = (chatId) => {
		try {
			if (chatId) onSend(String(chatId));
		} catch {}
	};
	if (typeof client.sendMessage === "function") wrapped.sendMessage = async (args) => {
		const res = await client.sendMessage(args);
		note(args?.params?.receive_id);
		return res;
	};
	if (typeof client.cardkitDeliverCard === "function") wrapped.cardkitDeliverCard = async (args) => {
		const res = await client.cardkitDeliverCard(args);
		note(args?.chatId);
		return res;
	};
	if (typeof client.replyMessage === "function") wrapped.replyMessage = async (args) => {
		const res = await client.replyMessage(args);
		note(args?.chatId);
		return res;
	};
	return wrapped;
}
/**
* 1.0.20 兜底: 出站落点只认会话键（keyForSessionId + routes.json），拿不到就顶层；
* 这里按会话配置（conversation-overrides.json）里 activeSessionId === sessionId 的键反查
* 该会话已登记的话题根。纯内存读，不按「最近活跃话题」猜；多个命中取 route.updatedAt 最新者。
*/
function pickTopicKeyForSession(sessionId, keys, activeOf, routeOf) {
	if (!sessionId) return void 0;
	let best;
	for (const key of keys ?? []) {
		if (activeOf?.(key) !== sessionId) continue;
		const route = routeOf?.(key);
		if (!route?.threadMessageId) continue;
		if (best && (route.updatedAt ?? 0) <= (best.updatedAt ?? 0)) continue;
		best = {
			key,
			threadMessageId: route.threadMessageId,
			updatedAt: route.updatedAt ?? 0
		};
	}
	return best ? {
		key: best.key,
		threadMessageId: best.threadMessageId
	} : void 0;
}
/**
* 1.0.20 出站落点: 会话键优先；命中主窗口键/群聊键（没有话题根）时按设计留在顶层；
* 会话键反查为空（或键是话题键却丢了根）再按会话 id 兜底找已登记话题。都没有返回空落点。
*/
function resolveThreadRoute(sessionId, keyOf, routeOf, topicOf) {
	const key = keyOf?.(sessionId) || "";
	const route = key ? routeOf?.(key) : void 0;
	if (route?.threadMessageId) return {
		key,
		chatId: route.chatId ?? "",
		threadMessageId: route.threadMessageId,
		quoteMessageId: route.quoteMessageId ?? ""
	};
	if (key && route && !isThreadKey(key)) return {
		key,
		chatId: route.chatId ?? "",
		threadMessageId: "",
		quoteMessageId: route.quoteMessageId ?? ""
	};
	const hit = topicOf?.(sessionId);
	if (hit) {
		const hitRoute = routeOf?.(hit.key);
		return {
			key: hit.key,
			chatId: hitRoute?.chatId ?? "",
			threadMessageId: hit.threadMessageId,
			quoteMessageId: ""
		};
	}
	return {
		key,
		chatId: route?.chatId ?? "",
		threadMessageId: "",
		quoteMessageId: route?.quoteMessageId ?? ""
	};
}
/**
* 1.0.29 冷读标题的三级超时预算（毫秒）：prompt / title 快，磁盘兜底给足 1.5 秒。
*/
const ROUTE_PICK_TIMEOUT_MS = {
	prompt: 300,
	title: 300,
	disk: 1500
};
/**
* 1.0.29 单级超时：每次调用各自计时，超时 resolve undefined；结束时清掉定时器，不留 dangling timer。
* 1.0.28 的 bug 是三级共用同一个 timer：prompt 级耗满超时后，title / disk 级 race 会同步拿到已 resolve 的
* undefined，磁盘兜底根本没执行。每级独立计时后互不影响。
* 注意不能给 timer 加 unref：调用方 await 的是这个 race，一旦 event loop 只剩这根 unref 的 timer，
* 进程会提前退出、await 永远不 resolve（单测里表现为后面的用例静默不执行）。靠 clearTimeout 收尾即可。
*/
function withTimeout(p, ms) {
	let timer;
	const timeout = new Promise((resolve) => {
		timer = setTimeout(() => resolve(void 0), ms);
	});
	return Promise.race([Promise.resolve(p), timeout]).finally(() => clearTimeout(timer));
}
/**
* 1.0.32 选择卡标题补全：内存标题缺失时按 prompt → title → disk 三级冷读。
* prompt 取 sessionPersistence.inspect(sid).events 里的第一句用户话（旧会话不在内存时也能认出话题）；
* title 是 sessionQuery.readTitle（标题服务）；disk 直接冷读 session.v4.jsonl.zstd（服务都不可用时兜底）。
* 任何一级接口不存在 / 读不到 / 抛错都保持原 label，不抛、不阻塞：每级各自超时，
* 三张候选并行读，单张卡住不拖住整张选择卡。
* deps: query（dshService(ctx,"sessionQuery")）/ persistence（dshService(ctx,"sessionPersistence")）
* / sessionsRoot / sessionIdFor(key) / liveTitle(sid) / workspaceFor(key) / now() / logger。
*/
async function fillRoutePickLabels(picks, deps) {
	const rows = Array.isArray(picks) ? picks : [];
	const logger = deps?.logger;
	const nowMs = typeof deps?.now === "function" ? deps.now() : deps?.now;
	const failure = (sid, source, err) => logger?.warn?.(`route pick title failed: sid=${sid} source=${source} ${err instanceof Error ? err.message : String(err)}`);
	return Promise.all(rows.map(async (pick) => {
		const sessionKey = String(pick?.sessionKey ?? "");
		const sid = String(deps?.sessionIdFor?.(sessionKey) ?? "");
		if (!sid) {
			logger?.info?.(`route pick title: sk=${sessionKey} sid= source=none title=`);
			return pick;
		}
		let title = "";
		let source = "live";
		try {
			title = String(deps?.liveTitle?.(sid) ?? "").trim();
		} catch {
			title = "";
		}
		if (!title) {
			source = "prompt";
			try {
				const inspected = await withTimeout(deps?.persistence?.inspect?.(sid), ROUTE_PICK_TIMEOUT_MS.prompt);
				title = String(extractFirstPromptFromEvents(inspected?.events)?.text ?? "").trim();
			} catch (err) {
				failure(sid, "prompt", err);
			}
			if (!title) {
				source = "title";
				try {
					const r = await withTimeout(deps?.query?.readTitle?.(sid), ROUTE_PICK_TIMEOUT_MS.title);
					title = (typeof r === "string" ? r : String(r?.title ?? "")).trim();
				} catch (err) {
					failure(sid, "title", err);
				}
			}
			if (!title) {
				source = "disk";
				try {
					const hit = await withTimeout(readFirstPromptFromDisk({
						sessionsRoot: deps?.sessionsRoot,
						sessionId: sid,
						logger
					}), ROUTE_PICK_TIMEOUT_MS.disk);
					title = String(hit?.text ?? "").trim();
				} catch (err) {
					failure(sid, "disk", err);
				}
			}
		}
		if (!title) source = "none";
		logger?.info?.(`route pick title: sk=${sessionKey} sid=${sid} source=${source} title=${title.replace(/\s+/g, " ").slice(0, 40)}`);
		if (!title) return pick;
		return {
			...pick,
			label: routeCandidateLabel({
				title,
				workspace: deps?.workspaceFor?.(sessionKey),
				sessionId: sid,
				sessionKey,
				at: pick?.at,
				now: nowMs
			})
		};
	}));
}
/** 1.0.32 选择卡候选上限：4 个会话 + 1 个「开一个新话题」，飞书卡片按钮再多用户就分不清了。 */
const SESSION_PICK_LIMIT = 4;
/**
* 这版起选择卡候选映射（纯函数，便于单测）：候选不再是「已经有话题的历史话题」，
* 而是「用户最近聊过的 DSH 会话」（来源见 listDshSessions，已按 updatedAt 倒序、已剔除 subagent）。
* 这里做三件事：1) 剔除 updatedAt 为 0 的空会话（刚 fork / 从没说过话的占位不占按钮）；
* 2) 纯按 updatedAt 倒序，不再把「当前会话」置顶（现在：绑定的 activeSessionId 可能是早已过期、
* 半个月没动过的老会话，置顶反而把它顶到第一位，用户会以为选错了）；3) 文案「标签 · 相对时间」，
* 没话题的加「（点这里开话题）」。
* sessionKey 非空 = 该会话已有飞书话题（topicKeyForSession 命中），点击直接重投；空 = 点击先建话题再投。
* 标签兜底链：rows[].title（listDshSessions 内部已走 sessionTitle → sessionQuery.readTitle）→ 调用方补的磁盘冷读
* → 去 session- 前缀后前 8 位并加「会话 」，id 为空时只用「会话」；这里只负责最后一级兜底。
*/
function buildSessionPickCandidates(input) {
	const rows = Array.isArray(input?.rows) ? input.rows : [];
	const chatId = String(input?.chatId ?? "");
	const nowMs = typeof input?.now === "function" ? input.now() : Number(input?.now ?? Date.now());
	const limit = Number(input?.limit) > 0 ? Number(input.limit) : SESSION_PICK_LIMIT;
	const mapped = [];
	for (const row of rows) {
		const sessionId = String(row?.sessionId ?? "");
		const at = Number(row?.updatedAt ?? 0);
		if (!sessionId || !(at > 0)) continue;
		const sessionKey = String(row?.sessionKey ?? "");
		const title = String(row?.title ?? "").trim() || `会话 ${sessionId.replace(/^session-/, "").slice(0, 8)}`.trimEnd();
		mapped.push({
			sessionId,
			at,
			title,
			label: `${title} · ${relativeTimeText(at, nowMs)}${sessionKey ? "" : "（点这里开话题）"}`,
			sessionKey,
			workspaceRoot: String(row?.workspaceRoot ?? ""),
			chatId,
			chatType: "p2p",
			hasThread: Boolean(sessionKey)
		});
	}
	mapped.sort((a, b) => b.at - a.at);
	return mapped.slice(0, limit);
}
function apply(ctx, rawConfig) {
	const cfg = rawConfig;
	if (cfg?.enabled === false) return;
	const dir = stateDir();
	mkdirSync(dir, { recursive: true });
	const logDir = join(dir, "logs");
	const logger = createLogger("lark-link", "info", createLogFile(logDir));
	logger.info("log dir: " + logDir);
	logger.info("bridge version " + (readPackageVersion(pluginRootDir()) || "1.0.0") + " loaded");
	const configStore = createConfigStore(dir, {
		groupPolicy: cfg?.groupPolicy,
		denyList: cfg?.denyList,
		replay: cfg?.replay
	}, logger);
	const status = createStatusStore(join(dir, "status.json"));
	const routeStore = createRouteStore(join(dir, "routes.json"));
	const dedupe = createDedupeStore(join(dir, "dedupe.jsonl"));
	const getCfg = () => configStore.get();
	/**
	* 1.0.12: 自更新。registry 取值顺序：DSH_LARK_UPDATE_REGISTRY 环境变量 →
	* stateDir/runtime-overrides.json 里的 updateRegistry（改文件后下一次检查即生效，
	* 方便指向本地假仓库联调）→ 配置默认值（Nexus npm-host）。不往飞书推消息。
	*/
	const updateRegistryFromFile = () => {
		const value = readJsonFileLoose(configStore.path(), logger)?.updateRegistry;
		if (typeof value === "string" && value.trim()) return value.trim();
	};
	/**
	* 安装用 registry（与 check 用的 updateRegistry 分开）：空 = 不传 --registry，pnpm
	* 沿用 profile 目录 .npmrc 或全局默认。取值顺序：DSH_LARK_INSTALL_REGISTRY 环境变量 →
	* runtime-overrides.json 里的 installRegistry → 配置默认值（默认空）。
	*/
	const installRegistryFromFile = () => {
		const value = readJsonFileLoose(configStore.path(), logger)?.installRegistry;
		if (typeof value === "string" && value.trim()) return value.trim();
	};
	const getInstallRegistry = () => process.env.DSH_LARK_INSTALL_REGISTRY?.trim() || installRegistryFromFile() || getCfg().installRegistry || "";
	const updateService = createUpdateService({
		packageName: name,
		pluginDir: pluginRootDir(),
		stateDir: dir,
		currentVersion: readPackageVersion(pluginRootDir()) || "1.0.0",
		getRegistry: () => process.env.DSH_LARK_UPDATE_REGISTRY?.trim() || updateRegistryFromFile() || getCfg().updateRegistry,
		getInstallRegistry,
		fs: {
			existsSync,
			mkdirSync,
			readFileSync,
			writeFileSync
		},
		path: {
			join,
			dirname,
			basename,
			resolve
		},
		home: homedir(),
		resourcesPath: process.resourcesPath,
		env: process.env,
		runPnpm: runPnpmInstall,
		logger,
		now: () => Date.now()
	});
	const inboundWal = createInboundWal({
		dir: join(dir, "inbound-wal"),
		replayRetentionMs: getCfg().replay.retentionMinutes * 6e4,
		maxReplayAttempts: getCfg().replay.maxAttempts
	});
	const convCfg = createConversationConfigStore(join(dir, "conversation-overrides.json"));
	/**
	* 1.0.17: 当前会话 id 以持久化（conversation-overrides.json）为准，内存句柄次之。
	* 原来只读内存句柄，句柄被回收或 DSH 重启后 /sessions 的 📍 当前标不出来。
	*/
	const currentSessionIdFor = (key) => convCfg.get(key)?.activeSessionId || bridge.backend?.get?.(key)?.sessionId || "";
	const liveModelSelection = {
		provider: "",
		model: ""
	};
	const admService = ctx.get?.("agentDefaultModel");
	{
		const cur = admService?.currentSelection?.();
		if (cur?.provider && cur.model) {
			liveModelSelection.provider = cur.provider;
			liveModelSelection.model = cur.model;
		}
	}
	const liveModels = /* @__PURE__ */ new Map();
	const liveModelFor = (key) => {
		let m = liveModels.get(key);
		if (!m) {
			const o = convCfg.get(key);
			m = {
				provider: o.provider ?? liveModelSelection.provider,
				model: o.model ?? liveModelSelection.model,
				override: Boolean(o.provider && o.model)
			};
			liveModels.set(key, m);
		}
		return m;
	};
	const runNonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const agentErrorNotifier = createAgentErrorNotifier({
		notify: (key, text) => {
			const chatId = routeStore.get(key)?.chatId;
			if (!chatId) return;
			return sender.sendText(chatId, text, threadForKey(key)).catch(() => void 0);
		},
		logger
	});
	let backend;
	try {
		backend = createDshAdapter({
			ctx,
			sessionPrefix: "lark-link",
			runNonce,
			logger,
			cwd: (key) => convCfg.get(key).workspaceRoot ?? (getCfg().workspaceRoot || process.cwd()),
			preset: (key) => {
				return resolveAgentPresetId(ctx.get?.("agentPresets"), convCfg.get(key).preset, getCfg().agentPreset);
			},
			modelSelection: { currentFor: (key) => {
				const m = liveModelFor(key);
				return m.provider && m.model ? m : void 0;
			} },
			activeSessionId: (key) => convCfg.get(key).activeSessionId,
			setActiveSessionId: (key, sessionId) => {
				convCfg.set(key, { activeSessionId: sessionId });
			},
			askUserQuestion,
			onAgentError: (key, info) => agentErrorNotifier.handle(key, info),
			permissionMode: () => getCfg().permissionMode
		});
	} catch (err) {
		logger.warn(`DSH adapter unavailable — using in-memory backend: ${String(err)}`);
		backend = createMemoryDshBackend();
	}
	let larkClient;
	const getLarkClient = () => larkClient;
	const chatActivity = createChatActivity();
	const credStore = {
		resolve: (ref) => dshService(ctx, "credentials")?.resolve(ref) ?? Promise.resolve(void 0),
		set: (ref, value) => dshService(ctx, "credentials")?.set(ref, value) ?? Promise.resolve(),
		unset: (ref) => dshService(ctx, "credentials")?.unset(ref) ?? Promise.resolve()
	};
	let startBlocker;
	const maskId = (id) => id.length <= 8 ? "****" : `${id.slice(0, 6)}…${id.slice(-4)}`;
	let activeQr;
	const webServer = ctx.webServer;
	if (webServer) {
		ctx.effect(() => webServer.register({
			kind: "exact",
			path: "/plugins/lark-link/qr",
			handler: (_req, res) => {
				const r = res;
				if (activeQr && Date.now() < activeQr.expireAt) {
					r.writeHead(200, {
						"Content-Type": "image/png",
						"Cache-Control": "no-store"
					});
					r.end(activeQr.png);
				} else {
					r.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
					r.end("no active lark-link setup qr (run /lark setup)");
				}
			}
		}), "lark-link: webui qr route");
		ctx.effect(() => webServer.register({
			kind: "exact",
			path: "/plugins/lark-link/status",
			handler: async (_req, res) => {
				const r = res;
				const cfg = getCfg();
				const creds = await resolveCredentials(credStore, cfg.credentialRef);
				const configured = Boolean(creds);
				const livePresets = backend ? await backend.listPresets() : [];
				const presetRoster = (livePresets.length > 0 ? livePresets : AGENT_PRESETS).filter((p) => !p.broken).map((p) => ({
					id: p.id,
					label: p.label
				}));
				const presetDefault = normalizeAgentPreset(dshDefaultAgentPreset(ctx.get?.("agentPresets")));
				r.writeHead(200, {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store"
				});
				r.end(JSON.stringify({
					...status.get(),
					configured,
					config: {
						appId: creds?.appId || "",
						groupPolicy: cfg.groupPolicy || "mention",
						agentPreset: typeof cfg.agentPreset === "string" ? normalizeAgentPreset(cfg.agentPreset) : "",
						agentPresets: presetRoster,
						agentPresetDefault: presetDefault,
						permissionMode: cfg.permissionMode || "full",
						replay: cfg.replay ?? {
							auto: true,
							retentionMinutes: 30,
							maxAttempts: 2
						}
					}
				}));
			}
		}), "lark-link: webui status route");
		ctx.effect(() => webServer.register({
			kind: "exact",
			path: "/plugins/lark-link/icon.svg",
			handler: (_req, res) => {
				const r = res;
				try {
					const candidates = [
						join(process.cwd(), "assets/icon.svg"),
						join(process.cwd(), "icon.svg"),
						join(process.cwd(), "node_modules/dsh-lark-link-pro/assets/icon.svg"),
						join(homedir(), ".dsh/plugins/dsh-lark-link-pro/assets/icon.svg")
					];
					for (const cand of candidates) if (existsSync(cand)) {
						r.writeHead(200, {
							"Content-Type": "image/svg+xml; charset=utf-8",
							"Cache-Control": "public, max-age=86400"
						});
						r.end(readFileSync(cand, "utf8"));
						return;
					}
				} catch {}
				r.writeHead(404, { "Content-Type": "text/plain" });
				r.end("icon not found");
			}
		}), "lark-link: webui icon route");
		/**
		* 1.0.12: GET -> 只读状态；?refresh=1 强制查询（绕过 10 分钟缓存）。
		* POST {action:"check"} 同样强制重查，{action:"install"} 触发一键更新。
		* 安装子进程不设超时，前端靠 installing 字段显示「更新中…」。
		*/
		ctx.effect(() => webServer.register({
			kind: "exact",
			path: "/plugins/lark-link/update",
			handler: async (req, res) => {
				const r = res;
				const send = (code, payload) => {
					r.writeHead(code, {
						"Content-Type": "application/json; charset=utf-8",
						"Cache-Control": "no-store"
					});
					r.end(JSON.stringify(payload));
				};
				try {
					if (String(req?.method ?? "GET").toUpperCase() === "GET") {
						send(200, String(req?.url ?? "").includes("refresh=1") ? await updateService.check(true) : updateService.getState());
						return;
					}
					let bodyText = "";
					const rReq = req;
					if (rReq && typeof rReq.on === "function") await new Promise((resolveBody) => {
						rReq.on("data", (chunk) => {
							bodyText += String(chunk);
						});
						rReq.on("end", () => resolveBody());
					});
					const body = bodyText ? JSON.parse(bodyText) : {};
					const action = String(body.action ?? "check").trim();
					if (action === "install") {
						send(200, await updateService.install());
						return;
					}
					if (action === "check") {
						send(200, await updateService.check(true));
						return;
					}
					send(400, {
						ok: false,
						error: `未知 action：${action}`
					});
				} catch (err) {
					send(500, {
						ok: false,
						error: String(err?.message ?? err)
					});
				}
			}
		}), "lark-link: webui update route");
	}
	/**
	* 1.0.15: 单聊话题会话的唯一发送出口（实现见 outbound/thread-sender.ts）。
	* thread.threadMessageId 有值时 reply + reply_in_thread，让出站落进该话题；
	* 1.0.20: thread.quoteMessageId 用于「用户手动引用回复」——reply 但不进话题（顶层引用）。
	* reply 失败回落顶层 create，绝不丢消息。群聊、没有话题根时与 1.0.14 一致。
	* 1.0.20（方案③）: 固定话题机制始终可用——只有 rootId 命中本地登记才分会话、才落话题；
	* p2pThreadSessions 不再是总开关（默认 false 就是方案③），改作 1.0.15 兼容开关，见 bridge-context。
	*/
	const threadsOn = () => true;
	const sendOut = async (chatId, msgType, content, thread) => await sendToChat(getLarkClient(), {
		chatId,
		msgType,
		content,
		threadMessageId: threadsOn() ? thread?.threadMessageId ?? "" : "",
		quoteMessageId: threadsOn() ? thread?.quoteMessageId ?? "" : "",
		sessionKey: thread?.sessionKey ?? "",
		logger
	});
	const sender = {
		async replyTo(msg, textOrCard) {
			const rootId = msg?.rootId || "";
			const inThread = Boolean(rootId) && threadsOn() && bridge.isThreadRoot(msg.chatId, rootId);
			const thread = {
				sessionKey: bridge.conversationKeyFor(msg),
				threadMessageId: inThread ? rootId : "",
				quoteMessageId: rootId && !inThread && threadsOn() ? rootId : ""
			};
			if (typeof textOrCard === "string") await sender.sendText(msg.chatId, textOrCard, thread);
			else await sender.sendCard(msg.chatId, textOrCard, thread);
		},
		async sendText(chatId, text, thread) {
			if (looksLikeMarkdown(text) && text.length <= 28e3) return await sendOut(chatId, "interactive", JSON.stringify(withSessionKey(markdownCard(text), thread?.sessionKey)), thread);
			return await sendOut(chatId, "text", JSON.stringify({ text }), thread);
		},
		async sendCard(chatId, card, thread) {
			return await sendOut(chatId, "interactive", JSON.stringify(withSessionKey(card, thread?.sessionKey)), thread);
		},
		async sendCardUpdatable(chatId, card, thread) {
			const client = getLarkClient();
			const payload = withSessionKey(card, thread?.sessionKey);
			if (!(threadsOn() ? thread?.quoteMessageId ?? "" : "") && client?.cardkitCreateCard && client?.cardkitDeliverCard) {
				const created = await client.cardkitCreateCard({
					type: "card_json",
					data: JSON.stringify(payload)
				});
				const cardId = created?.card_id ?? created?.data?.card_id;
				if (!cardId) throw new Error("CardKit create returned no card_id");
				await client.cardkitDeliverCard({
					chatId,
					cardId,
					threadMessageId: threadsOn() ? thread?.threadMessageId ?? "" : ""
				});
				return {
					cardId,
					sequence: 0,
					chatId
				};
			}
			await sender.sendCard(chatId, payload, thread);
			return {
				cardId: void 0,
				sequence: 0,
				chatId
			};
		},
		async addReaction(messageId, emojiType) {
			const client = getLarkClient();
			if (!client?.addReaction) throw new Error("lark client not ready");
			await client.addReaction({
				message_id: messageId,
				emoji_type: emojiType
			});
		},
		async sendFile(chatId, fileKey, type, thread) {
			return await sendOut(chatId, type, JSON.stringify(type === "image" ? { image_key: fileKey } : { file_key: fileKey }), thread);
		},
		async listMessages({ chatId, startTimeMs, endTimeMs }) {
			const client = getLarkClient();
			if (!client?.listMessages) return [];
			return ((await client.listMessages({
				container_id_type: "chat",
				container_id: chatId,
				start_time: String(startTimeMs),
				end_time: String(endTimeMs)
			})).items ?? []).map((i) => ({
				messageId: i.message_id ?? "",
				rootId: i.root_id ?? "",
				threadId: i.thread_id ?? "",
				timestampMs: Number(i.create_time ?? 0)
			}));
		}
	};
	const bridge = createBridgeContext({
		logger,
		cfg: getCfg,
		configStore,
		status,
		backend,
		router: routeStore,
		sender,
		attachmentsRef: () => ctx.get?.("attachments")
	});
	const approvalPending = /* @__PURE__ */ new Map();
	const APPROVAL_TIMEOUT_MS = 3e5;
	let approvalSeq = 0;
	const APPROVAL_SHELL_NAMES = /* @__PURE__ */ new Set([
		"pwsh",
		"bash",
		"shell",
		"terminal",
		"run_terminal_cmd",
		"run_shell_command",
		"execute_command"
	]);
	const APPROVAL_WRITE_NAMES = /* @__PURE__ */ new Set([
		"write",
		"edit",
		"multi_edit",
		"apply_patch",
		"str_replace_editor",
		"create_file",
		"write_file",
		"delete_file",
		"remove_file",
		"delete",
		"remove"
	]);
	const APPROVAL_DANGER_CMD = /\b(?:rm\s+-r|rmdir|Remove-Item|rd\s+\/s|del\s+\/|format\s+[a-z]:|diskpart|shutdown|Stop-Computer|reg\s+delete|git\s+push|npm\s+publish|pnpm\s+publish|sc\s+delete|taskkill\s+\/f)\b/i;
	const APPROVAL_PROTECTED_PATH = /(?:^|[\\/])(?:Windows|System32)(?:[\\/]|$)|^[a-z]:\\Pro(?:[\\/]|$)/i;
	const APPROVAL_WRITE_VERB = /(?:>|>>|\bcopy\b|\bmove\b|\bren\b|\bSet-Content\b|\bOut-File\b|\bRemove-Item\b|\bdel\b|\bNew-Item\b|\bmkdir\b|\brmdir\b)/i;
	const approvalTextOf = (exec) => {
		const args = exec?.arguments;
		if (typeof args === "string") return args;
		if (!args || typeof args !== "object") return "";
		const parts = [];
		for (const k of [
			"command",
			"script",
			"cmd",
			"code"
		]) if (typeof args[k] === "string") parts.push(args[k]);
		if (!parts.length) try {
			return JSON.stringify(args);
		} catch {
			return "";
		}
		return parts.join("\n");
	};
	const approvalPathOf = (args) => {
		if (!args || typeof args !== "object") return "";
		for (const k of [
			"path",
			"file_path",
			"filePath",
			"target",
			"destination",
			"filename"
		]) if (typeof args[k] === "string") return args[k];
		return "";
	};
	const approvalNeeded = (exec) => {
		const name = String(exec?.name ?? "");
		const text = approvalTextOf(exec);
		if (APPROVAL_SHELL_NAMES.has(name)) {
			if (APPROVAL_DANGER_CMD.test(text)) return true;
			return APPROVAL_PROTECTED_PATH.test(text) && APPROVAL_WRITE_VERB.test(text);
		}
		if (APPROVAL_WRITE_NAMES.has(name)) {
			const p = approvalPathOf(exec?.arguments);
			return p !== "" && APPROVAL_PROTECTED_PATH.test(p);
		}
		return false;
	};
	const buildApprovalCard = (entry, status) => {
		const title = status === "allowed" ? "✅ 已允许" : status === "denied" ? "❌ 已拒绝" : status === "timeout" ? "⏳ 超时未确认 · 已按拒绝处理" : "🔐 操作确认（需你在飞书点允许）";
		const detail = entry.detail.length > 0 ? entry.detail : "(无参数)";
		const elements = [{
			tag: "markdown",
			content: `**工具**：\`${entry.tool}\`\n**会话**：${entry.sessionKey}\n**命令/参数**：\n\`\`\`\n${detail.slice(0, 700)}\n\`\`\``
		}];
		if (status === "pending") elements.push({
			tag: "column_set",
			flex_mode: "flow",
			columns: [{
				tag: "column",
				width: "auto",
				elements: [button("✅ 允许", { op: `approval:allow:${entry.id}` }, "primary")]
			}, {
				tag: "column",
				width: "auto",
				elements: [button("❌ 拒绝", { op: `approval:deny:${entry.id}` }, "danger")]
			}]
		});
		return {
			schema: "2.0",
			config: {
				update_multi: true,
				streaming_mode: false
			},
			header: { title: {
				tag: "plain_text",
				content: title
			} },
			body: { elements }
		};
	};
	const deliverApprovalCard = async (chatId, card, thread) => {
		const client = getLarkClient();
		const payload = withSessionKey(card, thread?.sessionKey);
		if (client?.cardkitCreateCard && client?.cardkitDeliverCard) try {
			const created = await client.cardkitCreateCard({
				type: "card_json",
				data: JSON.stringify(payload)
			});
			const cardId = created?.card_id ?? created?.data?.card_id;
			if (cardId) {
				await client.cardkitDeliverCard({
					chatId,
					cardId,
					threadMessageId: threadsOn() ? thread?.threadMessageId ?? "" : ""
				});
				return cardId;
			}
		} catch (err) {
			logger.warn(`approval card via cardkit failed: ${String(err)}`);
		}
		await sender.sendCard(chatId, payload, thread);
	};
	const patchApprovalCard = async (cardId, card, sequence) => {
		const client = getLarkClient();
		if (!cardId || !client?.cardkitUpdateCard) return;
		try {
			await client.cardkitUpdateCard(cardId, {
				card: {
					type: "card_json",
					data: JSON.stringify(card)
				},
				sequence,
				uuid: randomUUID()
			});
		} catch (err) {
			logger.warn(`approval card update failed for ${cardId}: ${String(err)}`);
		}
	};
	const sessionIdOfExec = (exec) => {
		const ag = exec?.agent;
		if (!ag) return "";
		for (const v of [
			ag.session?.id,
			ag.sessionId,
			ag.id
		]) if (typeof v === "string" && v !== "") return v;
		return "";
	};
	const approvalRouteForExec = (exec) => {
		const sid = sessionIdOfExec(exec);
		if (sid === "") return void 0;
		const landed = resolveThreadFor(sid);
		if (!landed.chatId) return void 0;
		return {
			key: landed.key,
			chatId: landed.chatId,
			threadMessageId: threadsOn() ? landed.threadMessageId : ""
		};
	};
	const askInFeishu = (exec, route) => new Promise((resolve) => {
		const id = `ap${Date.now().toString(36)}${(++approvalSeq).toString(36)}`;
		const thread = {
			sessionKey: route.key,
			threadMessageId: route.threadMessageId
		};
		const entry = {
			id,
			tool: String(exec?.name ?? ""),
			detail: approvalTextOf(exec),
			sessionKey: route.key,
			chatId: route.chatId,
			cardId: void 0,
			sequence: 0
		};
		const settle = (verdict, status) => {
			const pending = approvalPending.get(id);
			if (!pending) return;
			approvalPending.delete(id);
			clearTimeout(pending.timer);
			if (status !== void 0) {
				entry.sequence = (entry.sequence ?? 0) + 1;
				patchApprovalCard(entry.cardId, buildApprovalCard(entry, status), entry.sequence);
			}
			resolve(verdict);
		};
		const timer = setTimeout(() => {
			sender.sendText(route.chatId, "⏳ 审批卡 5 分钟未确认，已按拒绝处理。", thread).catch(() => void 0);
			settle("deny-timeout", "timeout");
		}, APPROVAL_TIMEOUT_MS);
		timer.unref?.();
		approvalPending.set(id, {
			resolve,
			timer,
			entry,
			chatId: route.chatId
		});
		deliverApprovalCard(route.chatId, buildApprovalCard(entry, "pending"), thread).then((cardId) => {
			entry.cardId = cardId;
		}).catch((err) => {
			logger.warn(`approval card send failed: ${String(err)}`);
			settle("deny-send-failed");
		});
		const onAbort = () => settle("deny-aborted");
		if (exec?.signal?.aborted) onAbort();
		else exec?.signal?.addEventListener?.("abort", onAbort, { once: true });
	});
	ctx.on("tools/pre-execute", async (exec, next) => {
		try {
			if (!exec || typeof exec !== "object") return next();
			if (!approvalNeeded(exec)) return next();
			const route = approvalRouteForExec(exec);
			if (!route) return next();
			const verdict = await askInFeishu(exec, route);
			if (verdict === "allow") return next();
			return {
				kind: "deny",
				reason: verdict === "deny-timeout" ? "飞书审批 5 分钟内未确认，已按拒绝处理" : verdict === "deny-aborted" ? "操作在等待飞书确认时被中断" : verdict === "deny-send-failed" ? "飞书审批卡发送失败，已按拒绝处理" : "用户在飞书中拒绝了该操作"
			};
		} catch (err) {
			logger.warn(`approval gate failed: ${String(err)}`);
			return next();
		}
	});
	const outbox = createOutbox({
		dir: join(dir, "outbox"),
		sender: { async deliver(env, payload) {
			const chatId = env.route.chatId;
			const thread = {
				sessionKey: env.route.sessionKey,
				threadMessageId: env.route.threadMessageId,
				quoteMessageId: env.route.quoteMessageId
			};
			try {
				if (payload.kind === "text") if (payload.card !== void 0) await sender.sendCard(chatId, payload.card, thread);
				else await sender.sendText(chatId, payload.text, thread);
				else if (payload.kind === "card") await sender.sendCard(chatId, payload.card, thread);
				else if (payload.kind === "media") await sender.sendFile(chatId, payload.fileKey, payload.type, thread);
				else if (payload.kind === "reaction") await sender.addReaction(payload.messageId, payload.emojiType);
				return { ok: true };
			} catch (err) {
				return {
					ok: false,
					retryable: true,
					error: err instanceof Error ? err.message : String(err)
				};
			}
		} },
		cfg: getCfg().outbox,
		onStatsChange: (stats) => {
			try {
				status.refreshCounters({
					outboxPending: stats.pending,
					outboxFailed: stats.failed
				});
			} catch {}
		}
	});
	const streamHandles = /* @__PURE__ */ new Map();
	const cardkitNotified = /* @__PURE__ */ new Set();
	const resolveRawAgent = (handle) => {
		if (!handle) return void 0;
		const h = handle;
		if (h.rawAgent) return h.rawAgent;
		if (h.agentId) {
			const found = (ctx.get?.("agents"))?.get?.(h.agentId);
			if (found) return found;
		}
		return handle;
	};
	/**
	* Resolve the live agent that currently serves a bridge conversation key.
	* A reused or resumed agent keeps its recorded model selection, so agentOptions
	* alone never moves it; /model must call agent.model.select() on this agent.
	*/
	const liveAgentFor = (key) => {
		const raw = resolveRawAgent(backend?.get?.(key));
		if (raw?.model?.select) return raw;
		const sid = convCfg.get(key)?.activeSessionId;
		if (sid) {
			const found = ctx.get?.("agents")?.get?.(sid);
			if (found?.model?.select) return found;
		}
	};
	const notifyCardkitFailure = (sessionKey, err) => {
		if (cardkitNotified.has(sessionKey)) return;
		cardkitNotified.add(sessionKey);
		const chatId = routeStore.get(sessionKey)?.chatId;
		if (!chatId) return;
		const msg = err instanceof Error ? err.message : String(err);
		sender.sendText(chatId, `⚠️ 流式卡片创建失败，本轮已回退普通消息（原因: ${msg.slice(0, 200)}）。常见排查：应用未开通 CardKit 卡片权限（cardkit:card）、飞书客户端版本过旧、或 stream 文本超限。错误只提示一次。`, threadForKey(sessionKey)).catch(() => void 0);
	};
	const taskCardSyncer = createTaskCardSyncer({
		api: {
			createCard: async (payload) => {
				const client = getLarkClient();
				if (!client?.cardkitCreateCard) return void 0;
				return await client.cardkitCreateCard(payload);
			},
			deliverCard: async (cardId) => {},
			streamText: async (cardId, elementId, body) => {
				const client = getLarkClient();
				return client?.cardkitStreamText ? await client.cardkitStreamText(cardId, elementId, body) : {};
			},
			patchSettings: async (cardId, body) => {
				const client = getLarkClient();
				return client?.cardkitPatchSettings ? await client.cardkitPatchSettings(cardId, body) : {};
			},
			updateCard: async (cardId, body) => {
				const client = getLarkClient();
				return client?.cardkitUpdateCard ? await client.cardkitUpdateCard(cardId, body) : {};
			}
		},
		routeFor: (key) => routeStore.get(key),
		deliverCard: async ({ chatId, cardId, sessionKey }) => {
			const client = getLarkClient();
			const route = sessionKey ? routeStore.get(sessionKey) : void 0;
			const sid = sessionKey ? currentSessionIdFor(sessionKey) : "";
			const landed = sid ? resolveThreadFor(sid) : void 0;
			const threadMessageId = route?.threadMessageId || landed?.threadMessageId || "";
			return client?.cardkitDeliverCard ? await client.cardkitDeliverCard({
				chatId,
				cardId,
				threadMessageId: threadsOn() ? threadMessageId : ""
			}) : {};
		},
		debounceMs: 1500,
		onError: (err) => logger.warn(`task card syncer error: ${err instanceof Error ? err.message : String(err)}`)
	});
	const sessionLastError = /* @__PURE__ */ new Map();
	const watchTurnEnd = /* @__PURE__ */ new Map();
	const sessionsCardByCk = /* @__PURE__ */ new Map();
	const rememberSessionsCard = (entry) => {
		sessionsCardByCk.set(entry.ck, entry);
		while (sessionsCardByCk.size > 50) sessionsCardByCk.delete(sessionsCardByCk.keys().next().value);
	};
	const cardChatTypeFor = (cardKey, chatId, ck) => {
		if (cardKey) return cardKey.startsWith("group:") ? "group" : "p2p";
		const cached = ck ? sessionsCardByCk.get(ck) : void 0;
		if (cached?.key) return cached.key.startsWith("group:") ? "group" : "p2p";
		return routeStore.all().filter((r) => r.chatId === chatId).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]?.chatType === "group" ? "group" : "p2p";
	};
	const sendSessionsCard = async (chatId, key, items, currentSessionId, all, resultLine, thread) => {
		const ck = randomUUID().replace(/-/g, "").slice(0, 10);
		const data = await sessionsCardData(key);
		const inThread = isThreadKey(key);
		const card = withSessionKey(sessionsCard(items, currentSessionId, void 0, all, {
			...data,
			ck,
			resultLine,
			inThread
		}), key);
		const client = getLarkClient();
		if (client?.cardkitCreateCard && client?.cardkitDeliverCard) try {
			const created = await client.cardkitCreateCard({
				type: "card_json",
				data: JSON.stringify(card)
			});
			const cardId = created?.card_id ?? created?.data?.card_id;
			if (cardId) {
				await client.cardkitDeliverCard({
					chatId,
					cardId,
					threadMessageId: threadsOn() ? thread?.threadMessageId ?? "" : ""
				});
				rememberSessionsCard({
					ck,
					cardId,
					sequence: 0,
					chatId,
					key,
					all
				});
				return {
					ck,
					cardId
				};
			}
			logger.warn("sessions card: cardkit create returned no card_id");
		} catch (err) {
			logger.warn(`sessions card via cardkit failed: ${err instanceof Error ? err.message : String(err)}`);
		}
		await sender.sendCard(chatId, withSessionKey(sessionsCard(items, currentSessionId, void 0, all, {
			...data,
			resultLine,
			inThread
		}), key), thread);
		return {};
	};
	const updateSessionsCard = async (entry, items, currentSessionId, resultLine) => {
		const client = getLarkClient();
		if (!entry?.cardId || !client?.cardkitUpdateCard) return false;
		entry.sequence = (entry.sequence ?? 0) + 1;
		const data = await sessionsCardData(entry.key);
		const card = withSessionKey(sessionsCard(items, currentSessionId, void 0, entry.all, {
			...data,
			ck: entry.ck,
			resultLine,
			inThread: isThreadKey(entry.key)
		}), entry.key);
		try {
			await client.cardkitUpdateCard(entry.cardId, {
				card: {
					type: "card_json",
					data: JSON.stringify(card)
				},
				sequence: entry.sequence,
				uuid: randomUUID()
			});
			return true;
		} catch (err) {
			logger.warn(`sessions card update failed for ${entry.cardId}: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
	};
	const sessionsCardItems = async (all, currentSessionId) => listDshSessions(all ? 10 : 8, currentSessionId);
	const modelGroupsFor = async () => {
		const groups = [];
		const llm = ctx.get?.("llm");
		let providers = [];
		try {
			providers = llm?.listProviders?.() ?? [];
		} catch {
			providers = [];
		}
		for (const p of providers) {
			let models = [];
			try {
				models = await llm?.listModels?.(p.id ?? "") ?? [];
			} catch {}
			if (models.length > 0) groups.push({
				provider: p.id ?? "",
				label: p.name ?? p.id,
				models
			});
		}
		return groups;
	};
	/** /sessions 卡要和 /model、/permission 显示同一份当前状态与选项。 */
	const sessionsCardData = async (key) => {
		const mine = liveModelFor(key);
		return {
			current: mine.provider && mine.model ? {
				provider: mine.provider,
				model: mine.model
			} : admService?.currentSelection?.() ?? {},
			permission: getCfg().permissionMode,
			modelGroups: await modelGroupsFor()
		};
	};
	const turnStartAt = /* @__PURE__ */ new Map();
	const lastTextBySession = /* @__PURE__ */ new Map();
	ctx.on?.("session/event", (session, event) => {
		try {
			const sid = session?.id;
			if (!sid) return;
			if (isSubagentSession(session)) return;
			if (event?.type === "turn/start") {
				turnStartAt.set(sid, event.time ?? Date.now());
				return;
			}
			if (event?.type === "assistant/message") {
				const t = textOf(event.data?.message?.content);
				if (t && t.trim()) {
					const turn = event.data?.turn;
					lastTextBySession.set(sid, t);
					if (turn !== void 0 && turn !== null && turn !== "") lastTextBySession.set(`${sid}#${turn}`, t);
					while (lastTextBySession.size > 200) lastTextBySession.delete(lastTextBySession.keys().next().value);
				}
				return;
			}
			if (event?.type !== "turn/end") return;
			const reason = event.data?.reason ?? event.reason ?? {};
			sessionLastError.set(sid, reason.kind === "error" || reason.error ? reason.error?.message || "出错" : void 0);
			const watch = watchTurnEnd.get(sid);
			const startedAt = turnStartAt.get(sid);
			const durationMs = startedAt ? Math.max(0, (event.time ?? Date.now()) - startedAt) : void 0;
			turnStartAt.delete(sid);
			const turn = event.data?.turn;
			if (watch && !turnCardSync.owns(sid)) {
				if (typeof watch.remaining === "number" && watch.remaining > 1) watch.remaining -= 1;
				else watchTurnEnd.delete(sid);
				const kind = reason?.kind;
				const label = kind === "error" ? `出错（${reason?.error?.message || "未知错误"}）` : kind === "aborted" ? "被中止" : kind === "blocked" ? "被阻塞" : kind === "max-tokens" ? "超上下文" : kind === "interrupted" ? "被打断" : "完成";
				const watchThread = resolveThreadFor(sid);
				sender.sendCard(watch.chatId, turnEndCard({
					title: watch.title,
					sessionId: sid,
					label,
					durationMs,
					text: lastTextBySession.get(sid),
					fullText: getCfg().fullText === true,
					turn,
					chatId: watch.chatId,
					threadMessageId: threadsOn() ? watchThread.threadMessageId : "",
					chatType: chatTypeForSession(sid)
				}), {
					sessionKey: watchThread.key,
					threadMessageId: threadsOn() ? watchThread.threadMessageId : ""
				}).catch((e) => logger.warn(`turn-end notify failed: ${e instanceof Error ? e.message : String(e)}`));
			}
		} catch {}
	});
	const describeSession = async (sessionId) => {
		try {
			const ctl = new AbortController();
			const timer = setTimeout(() => ctl.abort(), 4e3);
			timer.unref?.();
			try {
				const sc = ctx.get?.("sessionController");
				let state;
				try {
					state = await sc?.state?.({ sessionId }, ctl.signal);
				} catch {
					state = void 0;
				}
				let title;
				try {
					const sess = ctx.get?.("sessions")?.get?.(sessionId);
					if (sess) title = ctx.get?.("sessionTitle")?.get?.(sess)?.title;
					if (!title && ctx.get?.("sessionQuery")?.readTitle) title = (await ctx.get("sessionQuery").readTitle(sessionId))?.title;
				} catch {}
				let cwd;
				try {
					const listed = await sc?.list?.({}, ctl.signal);
					cwd = (Array.isArray(listed?.items) ? listed.items : []).find((x) => x?.sessionId === sessionId)?.cwd;
				} catch {}
				return {
					sessionId,
					title,
					status: sessionStatusLabel(state, sessionLastError.get(sessionId)),
					running: !!state?.running,
					cwd
				};
			} finally {
				clearTimeout(timer);
			}
		} catch {
			return { sessionId };
		}
	};
	const chatIdForSession = (sid) => {
		try {
			if (!sid) return void 0;
			const ownKey = backend?.keyForSessionId?.(sid);
			const own = ownKey ? routeStore.get(ownKey)?.chatId : void 0;
			if (own) return own;
			for (const key of convCfg.keys?.() ?? []) {
				const cfg = convCfg.get(key);
				if (!cfg || cfg.activeSessionId !== sid) continue;
				const chat = routeStore.get(key)?.chatId;
				if (chat) return chat;
				if (key.startsWith("dm:")) return key.slice(3);
				if (key.startsWith("group:")) return key.slice(6);
			}
			const fallback = pickLatestRouteChatId(routeStore.all?.() ?? []);
			if (fallback) return fallback;
		} catch (err) {
			logger.warn(`chatIdForSession failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	};
	const chatTypeForSession = (sid) => {
		try {
			const ownKey = bridge.backend?.keyForSessionId?.(sid) ?? "";
			if (ownKey) return ownKey.startsWith("group:") ? "group" : "p2p";
			const chatId = chatIdForSession(sid);
			const latest = (routeStore.all?.() ?? []).filter((r) => r.chatId === chatId).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
			return latest?.chatType === "group" || String(latest?.sessionKey ?? "").startsWith("group:") ? "group" : "p2p";
		} catch {
			return "p2p";
		}
	};
	const quickSessionTitle = (sid) => {
		try {
			const sess = ctx.get?.("sessions")?.get?.(sid);
			if (!sess) return "";
			return ctx.get?.("sessionTitle")?.get?.(sess)?.title ?? "";
		} catch {
			return "";
		}
	};
	/** 1.0.20: 卡片顶部标识「会话名 · 短 id」，让回复卡/流式卡/提问卡一眼归属到会话。 */
	const sessionCardLabel = (key, sid) => {
		const s = sid || (key ? currentSessionIdFor(key) : "");
		return `${((s ? quickSessionTitle(s) : "") || "会话").slice(0, 24)} · ${s ? shortSid(s) : "—"}`;
	};
	/**
	* 1.0.30 选择卡候选的工作区名（标题取不到时的第二选择）：会话 header 的 cwd → 该键的 workspaceRoot → 全局工作区。
	* 全部取不到返回空串，候选文案再降级到会话短 id 末 4 位；这里只读内存里的 session 对象，不额外打 DSH 接口。
	*/
	const workspaceNameFor = (key) => {
		try {
			const sid = currentSessionIdFor(key);
			const sess = sid ? ctx.get?.("sessions")?.get?.(sid) : void 0;
			const cwd = sess?.header?.cwd || sess?.meta?.cwd || convCfg.get(key)?.workspaceRoot || getCfg().workspaceRoot || "";
			return cwd ? basename(String(cwd).replace(/\\/g, "/")) : "";
		} catch {
			return "";
		}
	};
	const turnCardSync = createTurnCardSync({
		activity: chatActivity,
		thresholdMs: 12e4,
		logger,
		fullText: () => getCfg().fullText === true,
		chatFor: chatIdForSession,
		titleFor: quickSessionTitle,
		keyFor: (sid) => bridge.backend?.keyForSessionId?.(sid) ?? "",
		threadRootFor: (sid) => threadsOn() ? resolveThreadFor(sid).threadMessageId : "",
		chatTypeFor: chatTypeForSession,
		api: {
			createCard: (payload) => {
				const client = getLarkClient();
				if (!client?.cardkitCreateCard) throw new Error("cardkit unavailable");
				return client.cardkitCreateCard(payload);
			},
			deliverCard: (args) => {
				const client = getLarkClient();
				if (!client?.cardkitDeliverCard) throw new Error("cardkit unavailable");
				return client.cardkitDeliverCard(args);
			},
			updateCard: (cardId, body) => {
				const client = getLarkClient();
				if (!client?.cardkitUpdateCard) throw new Error("cardkit unavailable");
				return client.cardkitUpdateCard(cardId, body);
			}
		},
		onFallback: (opts) => {
			const chatId = opts.chatId || chatIdForSession(opts.sid);
			logger?.info?.(`turn card fallback: sid=${opts.sid} chat=${chatId}`);
			if (!chatId) return;
			const fbThread = resolveThreadFor(opts.sid);
			sender.sendCard(chatId, turnEndCard({
				title: opts.title,
				sessionId: opts.sid,
				label: opts.label,
				durationMs: opts.durationMs,
				text: opts.text,
				fullText: getCfg().fullText === true,
				turn: opts.turn,
				chatId,
				threadMessageId: threadsOn() ? fbThread.threadMessageId : "",
				chatType: chatTypeForSession(opts.sid)
			}), {
				sessionKey: fbThread.key,
				threadMessageId: threadsOn() ? fbThread.threadMessageId : ""
			}).catch(() => void 0);
		}
	});
	const questionPager = createQuestionPager({
		activity: chatActivity,
		logger,
		api: {
			createCard: async (chatId, card, thread) => {
				const entry = await sender.sendCardUpdatable(chatId, card, thread);
				return {
					cardId: entry?.cardId,
					sequence: entry?.sequence ?? 0
				};
			},
			updateCard: async (cardId, body) => {
				const client = getLarkClient();
				if (!client?.cardkitUpdateCard) throw new Error("cardkit unavailable");
				return client.cardkitUpdateCard(cardId, body);
			}
		}
	});
	ctx.on?.("session/event", (session, event) => {
		try {
			const sid = session?.id;
			if (!sid || !event) return;
			if (isSubagentSession(session)) return;
			if (event.type === "turn/start") turnCardSync.onTurnStart(sid, event);
			else if (event.type === "assistant/message") turnCardSync.onAssistantMessage(sid, textOf(event.data?.message?.content) || event.text || "", event.data?.turn);
			else if (event.type === "turn/end") turnCardSync.onTurnEnd(sid, event);
			if (event.type === "assistant/message" || event.type === "turn/end") {
				const hit = pickTopicKeyForSession(sid, convCfg.keys(), (k) => convCfg.get(k).activeSessionId, (k) => routeStore.get(k));
				if (hit) routeStore.touch(hit.key);
			}
		} catch (err) {
			logger.warn(`turn card sync failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	});
	const settleQuestionCard = (pending, note) => {
		logger.info(`question settled: qid=${pending?.questionId ?? "?"} via=${/网页/.test(String(note ?? "")) ? "web" : "feishu"}`);
		if (!pending) return;
		if (pending.embedded) {
			turnCardSync.questionAnswered(pending.sessionId, note, pending.questionId).catch(() => void 0);
			return;
		}
		if (pending.qcardToken) {
			questionPager.answered(pending.qcardToken, pending.questionId, note);
			return;
		}
		const entry = pending.cardEntry;
		if (!entry?.cardId) return;
		const client = getLarkClient();
		if (!client?.cardkitUpdateCard) return;
		const card = questionAnsweredCard(pending.q ?? {
			question: "",
			id: pending.questionId
		}, note);
		entry.sequence = (entry.sequence ?? 0) + 1;
		client.cardkitUpdateCard(entry.cardId, {
			card: {
				type: "card_json",
				data: JSON.stringify(card)
			},
			sequence: entry.sequence,
			uuid: randomUUID()
		}).then(() => logger.info(`question card updated: qid=${pending.questionId} card=${entry.cardId} state=answered`)).catch((err) => logger.warn(`question card update failed: qid=${pending.questionId} card=${entry.cardId} error=${err instanceof Error ? err.message : String(err)}`));
	};
	const sessionModelPermission = async (sc, sessionId, signal) => {
		let model = "";
		let permission = "";
		try {
			if (typeof sc?.projections === "function") {
				const values = (await sc.projections({ sessionId }, signal))?.values ?? {};
				const sel = values.modelSelection?.next ?? values.modelSelection?.lastUsed;
				if (sel?.provider && sel?.model) model = `${sel.provider}/${sel.model}`;
				if (values.permissions?.currentValue) permission = String(values.permissions.currentValue);
			}
		} catch {}
		if (!model) try {
			const sel = ctx.get?.("agents")?.get?.(sessionId)?.model?.current?.();
			if (sel?.provider && sel?.model) model = `${sel.provider}/${sel.model}`;
		} catch {}
		if (!permission) try {
			const sess = ctx.get?.("sessions")?.get?.(sessionId);
			if (sess) permission = ctx.get?.("permissionPresets")?.current?.(sess) ?? "";
		} catch {}
		const preset = PERMISSION_PRESETS.find((p) => p.id === permission);
		return {
			model,
			permission: permission ? preset?.label ?? permission : ""
		};
	};
	const listDshSessions = async (limit = 8, keepId, maxAgeMs) => {
		const ctl = new AbortController();
		const timer = setTimeout(() => ctl.abort(), 4e3);
		timer.unref?.();
		try {
			const sc = ctx.get?.("sessionController");
			if (!sc?.list) return [];
			const res = await sc.list({}, ctl.signal);
			const all = (Array.isArray(res?.items) ? res.items : []).filter((x) => x && x.origin !== "subagent");
			let top = (maxAgeMs ? all.filter((x) => Date.now() - (x.updatedAt ?? 0) <= maxAgeMs) : all).slice(0, limit);
			if (keepId && !top.some((x) => x.sessionId === keepId)) {
				const keep = all.find((x) => x.sessionId === keepId);
				if (keep) top = top.slice(0, Math.max(0, limit - 1)).concat([keep]);
			}
			const liveSessions = ctx.get?.("sessions");
			const titleService = ctx.get?.("sessionTitle");
			const query = ctx.get?.("sessionQuery");
			return (await Promise.all(top.map(async (x) => {
				let st;
				try {
					st = await sc.state({ sessionId: x.sessionId }, ctl.signal);
				} catch {
					st = void 0;
				}
				let title;
				try {
					const sess = liveSessions?.get?.(x.sessionId);
					if (sess) title = titleService?.get?.(sess)?.title;
					if (!title && query?.readTitle) title = (await query.readTitle(x.sessionId))?.title;
				} catch {}
				const mp = await sessionModelPermission(sc, x.sessionId, ctl.signal);
				return {
					sessionId: x.sessionId,
					updatedAt: x.updatedAt,
					cwd: x.cwd,
					running: x.running,
					status: sessionStatusLabel(st, sessionLastError.get(x.sessionId)),
					title,
					model: mp.model,
					permission: mp.permission
				};
			}))).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
		} finally {
			clearTimeout(timer);
		}
	};
	const promptSessionInto = async (sid, text, chatId) => {
		const sc = ctx.get?.("sessionController");
		if (!sc?.prompt) throw new Error("当前 DSH 不支持直接发消息");
		const before = await describeSession(sid);
		const mode = promptModeFor(before);
		await sc.prompt({
			requestId: randomUUID(),
			sessionId: sid,
			mode,
			content: [{
				type: "text",
				text
			}]
		}, new AbortController().signal);
		if (mode === "steer") sender.sendText(chatId, STEER_NOTICE, threadForKey(bridge.backend?.keyForSessionId?.(sid) ?? "")).catch(() => void 0);
		else turnCardSync.notePrompt(sid, chatId);
		return before;
	};
	const cancelSessionTurn = async (sid) => {
		try {
			const sc = ctx.get?.("sessionController");
			if (!sc?.cancel) throw new Error("当前 DSH 没有 sessionController.cancel");
			await sc.cancel({ sessionId: sid });
			return {
				stopped: true,
				why: ""
			};
		} catch (err) {
			const why = err instanceof Error ? err.message : String(err);
			try {
				const liveAgent = resolveRawAgent(ctx.get?.("agents")?.get?.(sid));
				if (!liveAgent?.cancel) throw new Error(why);
				await liveAgent.cancel({ kind: "user" }, { keepInbox: true });
				return {
					stopped: true,
					why: ""
				};
			} catch (err2) {
				return {
					stopped: false,
					why: err2 instanceof Error ? err2.message : String(err2)
				};
			}
		}
	};
	const applySessionSwitch = async (key, chatId, pick) => {
		const curWs = convCfg.get(key).workspaceRoot ?? (getCfg().workspaceRoot || process.cwd());
		const keyKind = key.startsWith("group:") ? "group" : isThreadKey(key) ? "thread" : "dm";
		logger.info(`switch: keyKind=${keyKind} pick=${pick.sessionId ? "yes" : "no"} beforeSet=${convCfg.get(key)?.activeSessionId ? "yes" : "no"}`);
		if (pick.cwd && pick.cwd !== curWs) convCfg.set(key, {
			workspaceRoot: pick.cwd,
			activeSessionId: void 0
		});
		await bridge.backend?.resumeAgent(key, pick.sessionId);
		const liveSessionId = bridge.backend?.get?.(key)?.sessionId ?? "";
		logger.info(`switch: keyKind=${keyKind} afterLive=${liveSessionId && liveSessionId === pick.sessionId ? "match" : "mismatch"}`);
		if (!pick.sessionId || liveSessionId !== pick.sessionId) {
			const why = liveSessionId ? `恢复后当前会话是 ${shortSid(liveSessionId)}，不是 ${shortSid(pick.sessionId || "")}` : "恢复后没有拿到会话 id";
			logger.warn(`session switch not applied for ${key}: wanted ${pick.sessionId || "(none)"}, got ${liveSessionId || "(none)"}`);
			return {
				pick,
				status: "",
				running: false,
				curWs,
				switched: false,
				switchError: why
			};
		}
		convCfg.set(key, { activeSessionId: pick.sessionId });
		resolveRawAgent(bridge.backend?.get(key));
		let status = "";
		let running = false;
		try {
			const ctl = new AbortController();
			const timer = setTimeout(() => ctl.abort(), 4e3);
			timer.unref?.();
			try {
				const st = await ctx.get?.("sessionController")?.state?.({ sessionId: pick.sessionId }, ctl.signal);
				running = !!st?.running;
				status = sessionStatusLabel(st, sessionLastError.get(pick.sessionId));
			} finally {
				clearTimeout(timer);
			}
		} catch (err) {
			logger.warn(`sessions: state failed: ${err instanceof Error ? err.message : String(err)}`);
		}
		if (running && chatId) watchTurnEnd.set(pick.sessionId, {
			chatId,
			sessionId: pick.sessionId,
			title: pick.title,
			at: Date.now()
		});
		return {
			pick,
			status,
			running,
			curWs,
			switched: true,
			switchError: ""
		};
	};
	const switchFailureText = (prefix, err, action) => isInactiveCtxError(err) ? inactiveCtxNotice(action) : `${prefix}${err instanceof Error ? err.message : String(err)}`;
	const findSessionForSwitch = async (sid) => {
		return (await listDshSessions(40)).find((x) => x.sessionId === sid || String(x.sessionId).startsWith(sid));
	};
	const rootSummary = createRootSummarySender({
		logger,
		routeFor: (key) => routeStore.get(key),
		setThreadId: (key, threadId) => routeStore.setThreadId(key, threadId),
		client: () => getLarkClient(),
		isThreadKey,
		chatIdOfKey,
		threadRootOfKey,
		labelFor: (key) => sessionCardLabel(key),
		sendCard: (chatId, card) => sender.sendCard(chatId, card, {
			sessionKey: "",
			threadMessageId: ""
		})
	});
	/** 1.0.28 待办汇总：摘要卡真正发出去后，把「有过摘要」和「是否提问提醒」记到 route（routes.json 持久化）；
	* 用户之后在这个话题里说话，message-handler 的整体 upsert 会覆盖 route，标记自然消失 = 「摘要之后没再看」的判据。 */
	const notifyRootSummary = async (key, waiting) => {
		try {
			if (!await rootSummary.notify(key, waiting) || !key || !isThreadKey(key)) return false;
			const route = routeStore.get(key);
			if (!route) return false;
			routeStore.upsert({
				...route,
				rootSummaryAt: Date.now(),
				rootSummaryWaiting: Boolean(waiting)
			});
			return true;
		} catch (err) {
			logger.warn(`root summary mark failed: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
	};
	const routePick = createRoutePickStore({
		logger,
		ttlMs: 6e5,
		candidatesFor: async (chatId) => {
			const currentSessionId = currentSessionIdFor(`dm:${chatId}`);
			let rows = [];
			try {
				rows = await listDshSessions(SESSION_PICK_LIMIT + 1, currentSessionId, 7 * 864e5);
			} catch (err) {
				logger.warn(`route pick sessions failed: ${err instanceof Error ? err.message : String(err)}`);
			}
			const mapped = rows.map((r) => ({
				sessionId: r.sessionId,
				updatedAt: r.updatedAt,
				title: r.title,
				workspaceRoot: r.cwd,
				sessionKey: topicKeyForSession(r.sessionId)?.key ?? ""
			}));
			const sessionsRoot = join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "sessions");
			await Promise.all(mapped.map(async (row) => {
				if (row.title) return;
				try {
					const hit = await withTimeout(readFirstPromptFromDisk({
						sessionsRoot,
						sessionId: row.sessionId,
						logger
					}), ROUTE_PICK_TIMEOUT_MS.disk);
					if (hit?.text) row.title = String(hit.text).trim();
				} catch (err) {
					logger.warn(`route pick cold title failed: sid=${row.sessionId} ${err instanceof Error ? err.message : String(err)}`);
				}
			}));
			const picks = buildSessionPickCandidates({
				rows: mapped,
				chatId,
				limit: SESSION_PICK_LIMIT
			});
			if (picks.length) {
				logger.info(`route pick candidates: chat=${chatId} sessions=${rows.length} picks=${picks.length} threads=${picks.filter((p) => p.hasThread).length}`);
				return picks;
			}
			const fallback = pickRouteCandidates({
				chatId,
				routes: routeStore.all?.() ?? [],
				isThreadKey,
				usable: (sessionKey) => routeCandidateUsable({
					sessionKey,
					activeSessionId: convCfg.get(sessionKey)?.activeSessionId,
					liveSessionId: bridge.backend?.get?.(sessionKey)?.sessionId
				}),
				titleFor: (sessionKey) => quickSessionTitle(currentSessionIdFor(sessionKey)),
				workspaceFor: (sessionKey) => workspaceNameFor(sessionKey),
				sessionIdFor: (sessionKey) => currentSessionIdFor(sessionKey)
			});
			let query;
			try {
				query = dshService(ctx, "sessionQuery");
			} catch {
				query = void 0;
			}
			let persistence;
			try {
				persistence = dshService(ctx, "sessionPersistence");
			} catch {
				persistence = void 0;
			}
			logger.info(`route pick fallback to routes: chat=${chatId} candidates=${fallback.length}`);
			return fillRoutePickLabels(fallback, {
				query,
				persistence,
				sessionsRoot,
				sessionIdFor: (sessionKey) => currentSessionIdFor(sessionKey),
				liveTitle: (sid) => quickSessionTitle(sid),
				workspaceFor: (sessionKey) => workspaceNameFor(sessionKey),
				logger
			});
		},
		sendCard: (chatId, card) => sender.sendCardUpdatable(chatId, card, {
			sessionKey: "",
			threadMessageId: "",
			quoteMessageId: ""
		}),
		patchCard: (entry, card) => {
			const client = getLarkClient();
			if (!client?.cardkitUpdateCard || !entry?.cardId) return;
			entry.sequence = (entry.sequence ?? 0) + 1;
			return client.cardkitUpdateCard(entry.cardId, {
				card: {
					type: "card_json",
					data: JSON.stringify(withSessionKey(card, ""))
				},
				sequence: entry.sequence,
				uuid: randomUUID()
			});
		},
		notifyExpired: (entry) => sender.sendText(entry.chatId, "⌛ 你刚才那条消息超过 10 分钟没人选择，没有发出去；重新发一次就会出现新的选择卡。", {
			sessionKey: "",
			threadMessageId: ""
		}).catch(() => void 0),
		threadFor: async (entry, target) => {
			try {
				const key = await openThreadForSession(entry?.chatId ?? "", {
					sessionId: target?.sessionId ?? "",
					cwd: target?.workspaceRoot || void 0,
					title: target?.title || target?.label || ""
				});
				logger.info(`route pick thread: chat=${entry?.chatId ?? ""} sid=${target?.sessionId ?? ""} key=${key || "-"}`);
				return key;
			} catch (err) {
				logger.warn(`route pick thread failed: ${err instanceof Error ? err.message : String(err)}`);
				return "";
			}
		},
		replay: async (entry, sessionKey) => {
			const rootId = threadRootOfKey(sessionKey);
			if (!rootId) return false;
			const msg = {
				...entry.msg,
				rootId
			};
			routeStore.touch?.(sessionKey, msg.messageId);
			await conversations.handleMessage(msg, entry.attachments);
			return true;
		},
		newThread: async (entry) => {
			const msg = {
				...entry.msg,
				rootId: "",
				parentId: ""
			};
			const key = `dm:${msg.chatId}`;
			convCfg.set(key, { pendingThread: true });
			if (!autoThreadForPending(msg)) {
				convCfg.set(key, { pendingThread: false });
				return false;
			}
			await conversations.handleMessage(msg, entry.attachments);
			return true;
		}
	});
	/**
	* 1.0.29 入站兜底判据（在 message-handler 的 handle 里、autoThreadFor 之后、keyFor 之前调用）：
	* 命中就存下这条消息、回选择卡并接管；返回 true = 这条消息不再往下走（不建会话、不进 WAL）。
	*/
	async function routePickFor(msg, resolveAttachments) {
		const key = `dm:${msg?.chatId ?? ""}`;
		if (!shouldOfferRoutePick({
			threadsOn: threadsOn(),
			chatType: msg?.chatType,
			messageId: msg?.messageId,
			chatId: msg?.chatId,
			key: bridge.conversationKeyFor(msg),
			autoThreadRoot: convCfg.get(key).autoThreadRoot
		})) return false;
		let attachments;
		try {
			attachments = await resolveAttachments?.(msg);
		} catch (err) {
			logger.warn(`route pick attachments failed: ${err instanceof Error ? err.message : String(err)}`);
		}
		return await routePick.offer(msg, attachments);
	}
	const forwarder = createEventForwarder({
		outbox,
		taskCardSyncer,
		notifyRootSummary: (key) => notifyRootSummary(key, false),
		routeFor: (key) => routeStore.get(key),
		streamFor: (sessionKey) => {
			const route = routeStore.get(sessionKey);
			if (!route) return void 0;
			const sid = currentSessionIdFor(sessionKey);
			const landed = sid ? resolveThreadFor(sid) : void 0;
			const streamThreadId = threadsOn() ? landed?.threadMessageId || route.threadMessageId || "" : "";
			const streamQuoteId = streamThreadId ? "" : threadsOn() ? route.quoteMessageId ?? "" : "";
			return {
				route: {
					sessionKey: route.sessionKey,
					chatId: route.chatId,
					chatType: route.chatType,
					threadMessageId: streamThreadId,
					...streamQuoteId ? { quoteMessageId: streamQuoteId } : {}
				},
				ensureStream: () => {
					const client = getLarkClient();
					if (!client?.cardkitCreateCard || !client.cardkitDeliverCard) return void 0;
					const existing = streamHandles.get(sessionKey);
					if (existing && !existing.disposed) return existing;
					streamHandles.delete(sessionKey);
					const cfgStream = getCfg().streaming;
					const handle = createCardKitStream({
						api: {
							createCard: async (payload) => {
								try {
									return await client.cardkitCreateCard(payload);
								} catch (err) {
									notifyCardkitFailure(sessionKey, err);
									throw err;
								}
							},
							deliverCard: (cardId) => client.cardkitDeliverCard({
								chatId: route.chatId,
								cardId,
								threadMessageId: streamThreadId
							}),
							streamText: (cardId, elementId, body) => client.cardkitStreamText(cardId, elementId, body),
							patchSettings: (cardId, body) => client.cardkitPatchSettings(cardId, body),
							updateCard: (cardId, body) => client.cardkitUpdateCard(cardId, body)
						},
						printFrequencyMs: cfgStream.printFrequencyMs,
						printStep: cfgStream.printStep,
						minPushIntervalMs: 800,
						header: `💬 ${sessionCardLabel(sessionKey)}`,
						onError: (err) => {
							const errStr = String(err);
							if (!errStr.includes("230020") && !errStr.includes("rate limit")) logger.warn(`cardkit stream error for ${sessionKey}: ${err instanceof Error ? err.message : String(err)}`);
						}
					});
					streamHandles.set(sessionKey, handle);
					return handle;
				},
				fallbackText: async (text) => {
					await outbox.enqueue({
						dedupeKey: `${sessionKey}:fallback:${Date.now()}`,
						laneKey: sessionKey,
						route: {
							sessionKey: route.sessionKey,
							chatId: route.chatId,
							chatType: route.chatType,
							threadMessageId: streamThreadId,
							...streamQuoteId ? { quoteMessageId: streamQuoteId } : {}
						},
						kind: "assistant-output",
						payload: {
							kind: "text",
							text
						}
					});
				},
				markDone: () => bridge.markDone(sessionKey, route.lastMessageId)
			};
		},
		cfg: () => ({ streamingEnabled: getCfg().streaming.enabled }),
		onDelivered: (sessionKey) => {
			try {
				routeStore.touch(sessionKey);
				const route = routeStore.get(sessionKey);
				if (route?.lastMessageId) inboundWal.delivered(route.lastMessageId);
			} catch {}
		}
	});
	const groupTrigger = createGroupTrigger({
		cfg: () => ({
			policy: getCfg().groupPolicy,
			keywords: getCfg().groupKeywords,
			alsoOnReply: getCfg().alsoOnReply
		}),
		botOpenId: () => bridge.botOpenId()
	});
	const diagnostics = createDiagnosticsService({
		logDir,
		ctx: bridge,
		secrets: []
	});
	const pendingQuestions = /* @__PURE__ */ new Map();
	async function askUserQuestion(questions, agentId) {
		const answers = [];
		const key = backend?.keyForSessionId?.(agentId);
		const landed = key ? void 0 : resolveThreadFor(agentId);
		const route = key ? routeStore.get(key) : void 0;
		const chatId = route?.chatId || landed?.chatId;
		const thread = {
			sessionKey: key || landed?.key || "",
			threadMessageId: threadsOn() ? route?.threadMessageId || landed?.threadMessageId || "" : "",
			quoteMessageId: threadsOn() ? route?.quoteMessageId ?? "" : ""
		};
		if (!chatId) {
			logger.warn(`ask_user_question: no Feishu route for ${agentId}`);
			return { answers: questions.map((q) => ({
				id: q.id,
				selected: ["(无会话，未回答)"]
			})) };
		}
		for (const q of questions) {
			const answer = await new Promise((resolve) => {
				const timer = setTimeout(() => {
					pendingQuestions.delete(q.id);
					resolve({
						id: q.id,
						selected: ["(超时未回答)"]
					});
				}, 6e5);
				timer.unref?.();
				pendingQuestions.set(q.id, {
					resolve,
					chatId,
					questionId: q.id,
					timer,
					options: q.options ?? [],
					sessionId: agentId,
					q
				});
				sender.sendCardUpdatable(chatId, questionCard(q.header ? q : {
					...q,
					header: `❓ ${sessionCardLabel(key, agentId)} 在等你回答`
				}), thread).then((entry) => {
					const p = pendingQuestions.get(q.id);
					if (p) p.cardEntry = entry;
					notifyRootSummary(thread.sessionKey, true);
				}).catch((err) => {
					clearTimeout(timer);
					pendingQuestions.delete(q.id);
					resolve({
						id: q.id,
						selected: [`(卡片发送失败: ${err instanceof Error ? err.message : String(err)})`]
					});
				});
			});
			answers.push(answer);
		}
		return { answers };
	}
	let gqSeq = 0;
	ctx.on?.("user-questions/request", async (request, next) => {
		const questions = Array.isArray(request?.questions) ? request.questions : [];
		const ag = request?.agent;
		const sid = ag?.session?.id ?? ag?.sessionId ?? ag?.id;
		if (!sid || !questions.length) return next();
		let usedNext = false;
		const emptyAnswers = () => ({ answers: questions.map((q) => ({
			id: q.id,
			selected: []
		})) });
		try {
			const ownKey = backend?.keyForSessionId?.(sid);
			const ownLanded = ownKey ? void 0 : resolveThreadFor(sid);
			const ownChatId = ownKey ? routeStore.get(ownKey)?.chatId : void 0;
			const routes = routeStore.all?.() ?? [];
			const chatId = ownChatId || ownLanded?.chatId || pickLatestRouteChatId(routes);
			if (!chatId) return next();
			const ownRoute = ownKey ? routeStore.get(ownKey) : void 0;
			const questionThread = {
				sessionKey: ownKey || ownLanded?.key || "",
				threadMessageId: threadsOn() ? ownRoute?.threadMessageId || ownLanded?.threadMessageId || "" : "",
				quoteMessageId: threadsOn() ? ownRoute?.quoteMessageId ?? "" : ""
			};
			let title = "";
			try {
				title = (await describeSession(sid))?.title ?? "";
			} catch {}
			const localIds = [];
			let sendFailed = false;
			const questionCards = [];
			const questionItems = questions.map((q) => {
				const localId = `gq${Date.now().toString(36)}${(++gqSeq).toString(36)}`;
				localIds.push(localId);
				const full = questionCard({
					...q,
					id: localId,
					header: `❓ 「${(title || "会话").slice(0, 20)} · ${shortSid(sid)}」在等你回答`
				});
				const entry = {
					resolve: void 0,
					chatId,
					questionId: localId,
					timer: void 0,
					options: q.options ?? [],
					sessionId: sid,
					q: {
						...q,
						id: localId,
						header: full.header?.title?.content
					},
					embedded: false,
					qcardToken: void 0
				};
				const answer = new Promise((resolve) => {
					entry.resolve = resolve;
				});
				pendingQuestions.set(localId, entry);
				questionCards.push({ pending: entry });
				return {
					pending: entry,
					answer,
					localId,
					header: full.header?.title?.content ?? "",
					question: {
						id: localId,
						title: q.question ?? "",
						elements: questionCardElements({
							...q,
							id: localId
						}),
						staticElements: questionStaticElements(q)
					}
				};
			});
			const feishu = (async () => {
				let mode = "turn-card";
				try {
					const raised = await turnCardSync.questionRaised(sid, chatId, questionItems.map((it) => it.question));
					let cardId = "";
					let target = "update";
					if (raised?.ok) {
						cardId = raised.cardId ?? "";
						target = raised.target ?? "update";
						for (const it of questionItems) it.pending.embedded = true;
					} else {
						mode = "standalone";
						const opened = await questionPager.open(chatId, questionItems[0]?.header ?? "❓ 在等你回答", questionItems.map((it) => it.question), questionThread);
						cardId = opened.cardId ?? "";
						target = "new";
						for (const it of questionItems) it.pending.qcardToken = opened.token;
					}
					logger.info(`question card sent: chat=${chatId} questions=${questionItems.length} mode=${mode} target=${target} card=${cardId}`);
					notifyRootSummary(questionThread.sessionKey, true);
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					logger.warn(`question card send failed: sid=${sid} qid=${localIds.join(",")} mode=${mode} error=${message}`);
					sendFailed = true;
					for (const it of questionItems) {
						pendingQuestions.delete(it.localId);
						it.pending.resolve({
							id: it.localId,
							selected: [`(卡片发送失败: ${message})`]
						});
					}
					return [];
				}
				return Promise.all(questionItems.map((it) => it.answer));
			})();
			const originalSignal = request?.signal;
			const retract = new AbortController();
			try {
				request.signal = originalSignal ? AbortSignal.any([originalSignal, retract.signal]) : retract.signal;
			} catch (err) {
				logger.warn(`user-questions: cannot attach retract signal: ${err instanceof Error ? err.message : String(err)}`);
			}
			usedNext = true;
			const nextCall = Promise.resolve().then(() => next());
			const downstream = nextCall.then((value) => ({
				gui: true,
				value
			}), () => new Promise(() => {}));
			const abort = originalSignal ? new Promise((resolve) => {
				if (originalSignal.aborted) return resolve({ abort: true });
				originalSignal.addEventListener?.("abort", () => resolve({ abort: true }), { once: true });
			}) : new Promise(() => {});
			const cleanup = () => {
				for (const id of localIds) {
					const p = pendingQuestions.get(id);
					if (p) {
						if (p.timer) clearTimeout(p.timer);
						pendingQuestions.delete(id);
					}
				}
			};
			const outcome = await Promise.race([
				feishu.then((answers) => ({
					feishu: true,
					answers
				})),
				downstream,
				abort
			]);
			if (outcome.feishu) {
				if (sendFailed) {
					cleanup();
					try {
						return await nextCall;
					} catch {
						return emptyAnswers();
					}
				}
				try {
					retract.abort(/* @__PURE__ */ new Error("answered in Feishu"));
				} catch {}
				return { answers: questions.map((q, i) => {
					const a = outcome.answers[i] ?? {};
					return {
						id: q.id,
						selected: a.selected ?? [],
						...a.custom !== void 0 ? { custom: a.custom } : {}
					};
				}) };
			}
			cleanup();
			if (outcome.abort) {
				logger.info(`question card kept on cancel: sid=${sid} qid=${localIds.join(",")}`);
				return emptyAnswers();
			}
			questionCards.forEach((item, i) => settleQuestionCard(item.pending, `✅ 已在网页回答${summarizeAnswers(outcome.value, i)}`));
			return outcome.value;
		} catch (err) {
			logger.warn(`user-questions bridge failed: ${err instanceof Error ? err.message : String(err)}`);
			if (!usedNext) return next();
			return emptyAnswers();
		}
	}, { prepend: true });
	const dshCommands = {
		has: (name, agentId) => {
			try {
				const agent = agentId ? dshService(ctx, "agents")?.get?.(agentId) : void 0;
				if (!agent) return false;
				return Boolean(dshService(ctx, "commands")?.find?.(agent, name));
			} catch {
				return false;
			}
		},
		async run(name, rawInput, agentId) {
			try {
				const commands = dshService(ctx, "commands");
				const agent = dshService(ctx, "agents")?.get?.(agentId);
				if (!commands?.execute || !agent) return {
					kind: "error",
					text: "commands service unavailable"
				};
				const line = rawInput.trim() ? `/${name} ${rawInput.trim()}` : `/${name}`;
				const out = await commands.execute(agent, line, new AbortController().signal);
				if (!out?.result) return {
					kind: "error",
					text: `未知命令 /${name}`
				};
				return {
					kind: out.result.kind,
					text: out.result.text
				};
			} catch (err) {
				return {
					kind: "error",
					text: err instanceof Error ? err.message : String(err)
				};
			}
		}
	};
	const takeDshShot = async (chatId, thread) => {
		let out;
		let exe = "powershell.exe";
		let stderrTail = "";
		try {
			const { execFile } = await import("node:child_process");
			out = join(tmpdir(), `dsh-shot-${randomUUID()}.png`);
			const run = (file) => new Promise((resolve, reject) => {
				const ps = shotPowerShell(out, process.ppid);
				const psFile = join(tmpdir(), `dsh-shot-${process.pid}-${randomUUID()}.ps1`);
				const cleanup = () => {
					try {
						rmSync(psFile, { force: true });
					} catch {}
				};
				try {
					writeFileSync(psFile, `\ufeff${ps}`, "utf8");
				} catch (writeErr) {
					cleanup();
					reject(writeErr);
					return;
				}
				execFile(file, [
					"-NoProfile",
					"-NonInteractive",
					"-ExecutionPolicy",
					"Bypass",
					"-File",
					psFile
				], {
					windowsHide: true,
					timeout: 6e4
				}, (err, so, se) => {
					cleanup();
					const stderr = String(se ?? "");
					if (err) {
						const failure = /* @__PURE__ */ new Error(`powershell 执行失败：${(stderr || String(err.message ?? err)).trim()}`);
						failure.code = err.code;
						failure.killed = err.killed;
						failure.stderr = stderr;
						reject(failure);
						return;
					}
					resolve({
						stdout: String(so ?? ""),
						stderr
					});
				});
			});
			const absExe = join(process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows", "System32\\WindowsPowerShell\\v1.0\\powershell.exe");
			let res;
			try {
				res = await run(exe);
			} catch (startErr) {
				if (startErr?.code === "ENOENT" && absExe !== exe && existsSync(absExe)) {
					exe = absExe;
					res = await run(exe);
				} else throw startErr;
			}
			stderrTail = res.stderr.trim().slice(-300);
			if (!res.stdout.trim()) {
				if (absExe !== exe && existsSync(absExe)) {
					exe = absExe;
					res = await run(exe);
					stderrTail = res.stderr.trim().slice(-300);
				}
			}
			const mark = String(res.stdout ?? "").trim();
			const note = `exe=${exe} stdout=${mark.slice(0, 300) || "(empty)"} stderr=${stderrTail || "(empty)"}`;
			if (!mark) {
				logger.warn(`shot: powershell exit=0 stdout empty exe=${exe} stderr=${stderrTail || "(empty)"}`);
				return {
					ok: false,
					text: `截图失败：PowerShell 没有任何输出（stderr=${stderrTail || "空"}）。可能被安全软件拦截，或 PATH 上的 powershell.exe 被替换`
				};
			}
			const outLines = mark.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
			const errAt = outLines.findIndex((l) => l.startsWith("ERR "));
			if (errAt >= 0) {
				const errText = outLines.slice(errAt).join(" ").slice(4).slice(0, 300);
				logger.warn(`shot: powershell ERR ${note}`);
				return {
					ok: false,
					text: errText.startsWith("addtype ") ? `截图失败：截图脚本初始化失败（${errText}）` : `截图失败：${errText}`
				};
			}
			if (mark.includes("NOWINDOW")) {
				logger.warn(`shot: NOWINDOW ${note}`);
				return {
					ok: false,
					text: `没找到 DSH 窗口（${mark}）`
				};
			}
			if (mark.includes("MINIMIZED")) {
				logger.warn(`shot: MINIMIZED ${note}`);
				return {
					ok: false,
					text: "DSH 窗口最小化了，先把它还原再截"
				};
			}
			if (mark.includes("BADRECT")) {
				logger.warn(`shot: BADRECT ${note}`);
				return {
					ok: false,
					text: `取不到窗口位置（${mark}）`
				};
			}
			if (!existsSync(out)) {
				logger.warn(`shot: no file ${note}`);
				return {
					ok: false,
					text: `截图失败：没生成文件（${mark.slice(0, 200)}）`
				};
			}
			const client = getLarkClient();
			if (!client?.uploadImage) return {
				ok: false,
				text: "截图失败：lark 客户端未就绪"
			};
			const uploadKey = extractUploadKey(await client.uploadImage({ image: readFileSync(out) }), "image_key");
			if (!uploadKey) return {
				ok: false,
				text: "截图失败：上传失败"
			};
			await sender.sendFile(chatId, uploadKey, "image", thread);
			return {
				ok: true,
				text: "📸 截图已发送"
			};
		} catch (err) {
			const code = err?.code ?? "-";
			const killed = err?.killed ?? "-";
			const tail = String(err?.stderr ?? "").trim().slice(-300) || stderrTail || "(empty)";
			logger.warn(`shot failed: code=${code} killed=${killed} stderr=${tail} error=${err instanceof Error ? err.message : String(err)}`);
			return {
				ok: false,
				text: `截图失败：${err instanceof Error ? err.message : String(err)}（code=${code} killed=${killed} stderr=${tail}）`
			};
		} finally {
			if (out) try {
				rmSync(out, { force: true });
			} catch {}
		}
	};
	const LOG_FILE_RE = /^lark-link-\d{4}-\d{2}-\d{2}\.log$/;
	const sendLogFiles = async (chatId, days, thread) => {
		let names = [];
		try {
			names = readdirSync(logDir).map((n) => String(n)).filter((n) => LOG_FILE_RE.test(n));
		} catch {}
		names.sort();
		names.reverse();
		if (names.length === 0) return {
			ok: false,
			text: `日志目录里还没有日志文件：${logDir}`
		};
		let picked;
		if (days === 0) {
			const today = `lark-link-${logDayKey(Date.now())}.log`;
			if (!names.includes(today)) return {
				ok: false,
				text: `今天还没有日志文件：${join(logDir, today)}\n（日志目录：${logDir}；发 /log 3 可取最近几天的日志）`
			};
			picked = [today];
		} else picked = names.slice(0, days);
		const client = getLarkClient();
		if (!client?.uploadFile) return {
			ok: false,
			text: "发日志失败：lark 客户端未就绪"
		};
		let fileName;
		let buf;
		if (days === 0) {
			fileName = picked[0];
			buf = readFileSync(join(logDir, picked[0]));
		} else {
			const { zipSync, strToU8 } = await import("fflate");
			const entries = {};
			for (const n of picked) entries[n] = strToU8(readFileSync(join(logDir, n), "utf8"));
			buf = Buffer.from(zipSync(entries, { level: 6 }));
			fileName = `lark-link-logs-${logDayKey(Date.now())}.zip`;
		}
		const uploadKey = extractUploadKey(await client.uploadFile({
			file_type: "file",
			file_name: fileName,
			file: buf
		}), "file_key");
		if (!uploadKey) return {
			ok: false,
			text: "发日志失败：上传没有返回 file_key"
		};
		await sender.sendFile(chatId, uploadKey, "file", thread);
		logger.info(`log files sent: chat=${chatId} days=${days} files=${picked.length} name=${fileName} size=${buf.length}`);
		return {
			ok: true,
			text: ""
		};
	};
	/** 1.0.20: 命令出站的话题落点——话题内命令落回该话题；主窗口命令留主窗口；
	* 用户手动引用回复（root 未登记）只落回被引用那条消息，不进话题。
	*/
	const replyThreadFor = (key, msg) => {
		const rootId = threadsOn() && msg?.chatType === "p2p" ? msg.rootId || "" : "";
		const inThread = Boolean(rootId) && Boolean(msg?.chatId) && bridge.isThreadRoot(msg.chatId, rootId);
		return {
			sessionKey: key,
			threadMessageId: inThread ? rootId : "",
			quoteMessageId: rootId && !inThread ? rootId : ""
		};
	};
	/** 1.0.15: 已知会话键时的话题落点（卡片/工具/提示等非命令场景）。 */
	const threadForKey = (key) => {
		const route = threadsOn() && key ? routeStore.get(key) : void 0;
		return {
			sessionKey: key,
			threadMessageId: route?.threadMessageId ?? "",
			quoteMessageId: route?.quoteMessageId ?? ""
		};
	};
	/** 1.0.15: 找这个会话已经占用的话题键（同一单聊里一个会话最多挂一个话题根）。 */
	const threadKeyForSession = (chatId, sessionId) => {
		for (const r of routeStore.all?.() ?? []) {
			if (r.chatId !== chatId || !isThreadKey(r.sessionKey)) continue;
			const bound = currentSessionIdFor(r.sessionKey);
			if (bound && bound === sessionId) return r.sessionKey;
		}
		return "";
	};
	/** 1.0.20 兜底: 会话 id → 它已登记的话题键（会话配置里 activeSessionId 命中且有话题根）。 */
	const topicKeyForSession = (sessionId) => pickTopicKeyForSession(sessionId, convCfg.keys?.() ?? [], (key) => convCfg.get(key)?.activeSessionId, (key) => routeStore.get(key));
	/**
	* 1.0.20 出站落点: 出站落点只认会话键，拿不到就顶层，这是兜底。
	* 返回 { key, chatId, threadMessageId, quoteMessageId }，threadMessageId 为空即顶层行为。
	*/
	const resolveThreadFor = (sessionId) => resolveThreadRoute(sessionId, (sid) => bridge.backend?.keyForSessionId?.(sid) ?? "", (key) => routeStore.get(key), topicKeyForSession);
	/**
	* 1.0.28 待办汇总：这个单聊（chatId）下所有话题的待办 = 挂起提问（pendingQuestions，实时）
	* + 未看的进展摘要（route 上的 rootSummaryAt 标记，入站消息把 route 整体 upsert 掉，标记随之消失）。
	* 提问项的话题键先用「该会话已占用的话题」反查，再用会话配置兜底；都找不到也照样列出（只是没有跳转按钮）。
	*/
	const threadTodoItems = (chatId) => collectThreadTodos({
		chatId,
		routes: routeStore.all?.() ?? [],
		pending: [...pendingQuestions.values()].map((p) => {
			const bound = threadKeyForSession(p.chatId, p.sessionId ?? "") || topicKeyForSession(p.sessionId ?? "");
			const sk = bound && chatIdOfKey(bound) === p.chatId ? bound : "";
			return {
				chatId: p.chatId,
				sessionKey: sk,
				questionId: p.questionId ?? "",
				questionText: p.q?.question ?? "",
				label: sessionCardLabel(sk, p.sessionId),
				at: 0
			};
		}),
		isThreadKey,
		threadOpenUrl,
		labelFor: (key) => sessionCardLabel(key)
	});
	/**
	* 1.0.20（方案③）: 把「切换到某会话」落成目标落点。
	* 群聊 / 开关关闭 → 旧键 + 空话题根（1.0.14 行为）。
	* 话题内（rootId 命中本地登记）→ 就地用本话题。
	* 主窗口 → 直接切主窗口会话，出站留在顶层，**不再**自动建话题（建话题只在用户点「在话题中打开」时发生）。
	*/
	const resolveSwitchTarget = (msg, pick) => {
		if (!threadsOn() || msg.chatType !== "p2p") return {
			key: bridge.conversationKeyFor(msg),
			threadMessageId: ""
		};
		if (msg.rootId && bridge.isThreadRoot(msg.chatId, msg.rootId)) return {
			key: threadSessionKey(msg.chatId, msg.rootId),
			threadMessageId: msg.rootId
		};
		return {
			key: bridge.conversationKeyFor(msg),
			threadMessageId: ""
		};
	};
	/**
	* 1.0.21: 「新会话」后的懒建话题。点新会话只 rotate + 打标记，等下一条主窗口消息进来时
	* 拿它自己的 message_id 当话题根（省掉多发一条根消息，也不会先留一个空话题）。
	* 键切成 dm:<chat>:r:<messageId>，route 登记 threadMessageId 后出站自动 reply_in_thread 进话题。
	* 群聊不覆盖：群聊键恒为 group:<chatId>（见 session-routing.ts ownKeyForMsg），
	* 要按会话分会话得先有群聊话题键规则，TODO 留到那时。
	*/
	const autoThreadForPending = (msg) => {
		if (!threadsOn() || msg?.chatType !== "p2p" || !msg.messageId || msg.rootId) return false;
		const key = `dm:${msg.chatId}`;
		const pending = convCfg.get(key);
		const explicit = Boolean(pending.pendingThread);
		const auto = !explicit && !pending.activeSessionId && !pending.autoThreadRoot && !bridge.backend?.get?.(key);
		if (!explicit && !auto) return false;
		const rootId = msg.messageId;
		const newKey = threadSessionKey(msg.chatId, rootId);
		routeStore.upsert({
			sessionKey: newKey,
			chatId: msg.chatId,
			chatType: "p2p",
			lastMessageId: rootId,
			threadMessageId: rootId,
			updatedAt: Date.now()
		});
		convCfg.set(newKey, {
			workspaceRoot: pending.workspaceRoot,
			preset: pending.preset,
			provider: pending.provider,
			model: pending.model
		});
		convCfg.set(key, explicit ? {
			pendingThread: false,
			autoThreadRoot: rootId
		} : { autoThreadRoot: rootId });
		msg.rootId = rootId;
		logger.info(`auto thread on new session: root=${rootId} sk=${key} -> ${newKey}`);
		return true;
	};
	/**
	* 1.0.20（方案③）: 「在话题中打开」——点了才给这个会话建固定话题。
	* 先复用该会话已有话题；没有就顶层发一条带会话名的根消息，再 reply_in_thread 一条确认卡，
	* 飞书据此把根消息变成话题根，映射写进 routes.json（重启后按 root 命中即恢复）。
	* 返回话题键；拿不到根消息 id 时返回 ""。
	*/
	const openThreadForSession = async (chatId, pick) => {
		const title = (pick.title || shortSid(pick.sessionId)).slice(0, 40);
		const existing = threadKeyForSession(chatId, pick.sessionId);
		const existingRoot = existing ? routeStore.get(existing)?.threadMessageId ?? "" : "";
		if (existing && existingRoot) {
			await applySessionSwitch(existing, chatId, pick);
			await sender.sendCard(chatId, markdownCard(`✅ 已在话题中打开：${title} · \`${shortSid(pick.sessionId)}\`\n这个会话已有的固定话题就在上面，后续在本话题里发消息即可。`), {
				sessionKey: existing,
				threadMessageId: existingRoot
			}).catch(() => void 0);
			return existing;
		}
		const created = await sender.sendText(chatId, `【${title}】的话题已建好。这个话题固定连接「${title}」· \`${shortSid(pick.sessionId)}\`，在本话题里发的消息都进这个会话。`);
		const rootId = created?.data?.message_id ?? created?.message_id ?? "";
		if (!rootId) {
			logger.warn("sthread: 新建话题没拿到根消息 id，已放弃（不建映射）");
			return "";
		}
		const newKey = threadSessionKey(chatId, rootId);
		routeStore.upsert({
			sessionKey: newKey,
			chatId,
			chatType: "p2p",
			lastMessageId: rootId,
			threadMessageId: rootId,
			updatedAt: Date.now()
		});
		await applySessionSwitch(newKey, chatId, pick);
		await sender.sendCard(chatId, markdownCard(`✅ 已在话题中打开：${title} · \`${shortSid(pick.sessionId)}\`\n本话题只连这一个会话；要换会话回主窗口。`), {
			sessionKey: newKey,
			threadMessageId: rootId
		}).catch(() => void 0);
		return newKey;
	};
	/** 1.0.15: 切换会话 + 把「已切换」卡发到话题里（命令与 /sessions 卡片按钮共用）。 */
	const switchWithThread = async (msg, pick) => {
		const target = resolveSwitchTarget(msg, pick);
		const sw = await applySessionSwitch(target.key, msg.chatId, pick);
		if (!sw.switched) {
			await durableReply("sessions", msg, switchFailureText("❌ 切换未生效：", new Error(sw.switchError), "会话切换"));
			return {
				key: target.key,
				threadMessageId: target.threadMessageId,
				...sw
			};
		}
		await sender.sendCard(msg.chatId, buildSessionResumedCard({
			sessionId: pick.sessionId,
			title: pick.title,
			workspacePath: pick.cwd ?? sw.curWs,
			status: sw.status,
			running: sw.running
		}), {
			sessionKey: target.key,
			threadMessageId: target.threadMessageId
		});
		if (threadsOn() && msg.chatType === "p2p" && !msg.rootId) await sender.sendText(msg.chatId, `已切换到「${(pick.title || shortSid(pick.sessionId)).slice(0, 40)}」，直接在这个单聊里发消息即可。要单独聊这个会话，去 /sessions 点「在话题中打开」。`).catch(() => void 0);
		return {
			key: target.key,
			threadMessageId: target.threadMessageId,
			...sw
		};
	};
	const durableReply = async (cmdName, msg, textOrCard) => {
		const key = bridge.commandKeyFor?.(msg) ?? bridge.conversationKeyFor(msg);
		const thread = replyThreadFor(key, msg);
		await outbox.enqueue({
			dedupeKey: `bridge:${cmdName}:${msg.messageId}`,
			laneKey: key,
			route: {
				sessionKey: key,
				chatId: msg.chatId,
				chatType: msg.chatType,
				threadMessageId: thread.threadMessageId,
				...thread.quoteMessageId ? { quoteMessageId: thread.quoteMessageId } : {}
			},
			kind: "command-reply",
			payload: typeof textOrCard === "string" ? {
				kind: "text",
				text: textOrCard
			} : {
				kind: "card",
				card: textOrCard
			}
		});
	};
	const applyModelSwitch = async (msg, arg) => {
		const modelKey = bridge.commandKeyFor(msg);
		const mine = liveModelFor(modelKey);
		let provider = (mine.provider && mine.model ? {
			provider: mine.provider,
			model: mine.model
		} : admService?.currentSelection?.())?.provider ?? "";
		let model = arg;
		const parsed = parseModelArg(arg, provider);
		provider = parsed.provider;
		model = parsed.model;
		if (!provider || !model) {
			await durableReply("model", msg, "用法：/model <provider>/<model> 或 /model <model>");
			return true;
		}
		convCfg.set(modelKey, {
			provider,
			model
		});
		const entry = liveModelFor(modelKey);
		entry.provider = provider;
		entry.model = model;
		entry.override = true;
		backend?.clearImageUnsupported?.(modelKey);
		let liveSwitch = "none";
		try {
			const liveAgent = liveAgentFor(modelKey);
			if (liveAgent?.model?.select) {
				liveAgent.model.select({
					provider,
					model
				});
				liveSwitch = "ok";
			}
		} catch (err) {
			liveSwitch = "failed";
			logger.warn(`/model: live model select ${provider}/${model} failed for ${modelKey}: ${err instanceof Error ? err.message : String(err)}`);
		}
		const modelSid = currentSessionIdFor(modelKey);
		const modelLabel = sessionIdentityLabel(modelKey, modelSid, modelSid ? quickSessionTitle(modelSid) : "");
		await durableReply("model", msg, modelSwitchReceipt(provider, model, modelLabel, liveSwitch === "failed"));
		return true;
	};
	const applyPermissionSwitch = async (msg, arg) => {
		if (!PERMISSION_PRESETS.some((p) => p.id === arg)) {
			await durableReply("permission", msg, `未知权限 ${arg}（可用: ${PERMISSION_PRESETS.map((p) => p.id).join(", ")}）`);
			return true;
		}
		try {
			const services = ctx;
			const sessionId = bridge.backend?.get(bridge.commandKeyFor(msg))?.sessionId;
			const agent = sessionId ? (services.get?.("agents"))?.get?.(sessionId) : void 0;
			const permission = services.get?.("permissionPresets");
			if (agent?.session && permission?.apply) permission.apply(agent.session, arg, (policy) => {
				(services.get?.("approval"))?.setPolicy?.(agent, policy);
			});
		} catch (err) {
			logger.warn(`permission switch failed: ${err instanceof Error ? err.message : String(err)}`);
		}
		configStore.update({ permissionMode: arg });
		configStore.saveOverrides();
		await durableReply("permission", msg, `权限已切换为 ${arg}（仅桥接会话生效）`);
		return true;
	};
	const bridgeHandler = async (name, _rawInput, msg) => {
		switch (name) {
			case "status": {
				const bridgeText = formatStatusLine(status.get()) + "\n\n" + statusDetailLines(status.get()).join("\n");
				const curKey = bridge.commandKeyFor(msg);
				const curSid = currentSessionIdFor(curKey);
				try {
					const cur = curSid ? await describeSession(curSid) : { sessionId: void 0 };
					await sender.sendCard(msg.chatId, statusCard(bridgeText, cur), replyThreadFor(curKey, msg));
				} catch (err) {
					logger.warn(`status card failed: ${err instanceof Error ? err.message : String(err)}`);
					await durableReply(name, msg, bridgeText);
				}
				return true;
			}
			case "shot": {
				const shot = await takeDshShot(msg.chatId, replyThreadFor(bridge.commandKeyFor(msg), msg));
				if (!shot.ok) await durableReply(name, msg, shot.text);
				return true;
			}
			case "log": {
				const parsed = parseLogArg(_rawInput);
				if (!parsed.ok) {
					await durableReply(name, msg, "用法：/log [天数]（天数 1-14，发最近 N 天存在的日志；不带参数发今天的日志）");
					return true;
				}
				try {
					const sent = await sendLogFiles(msg.chatId, parsed.days, replyThreadFor(bridge.commandKeyFor(msg), msg));
					if (!sent.ok) await durableReply(name, msg, sent.text);
				} catch (err) {
					const why = err instanceof Error ? err.message : String(err);
					logger.warn(`log send failed: days=${parsed.days} error=${why}`);
					await durableReply(name, msg, `发日志失败：${why}`);
				}
				return true;
			}
			case "fulltext": {
				const parsed = parseFullTextArg(_rawInput);
				if (parsed.kind === "usage") {
					await durableReply(name, msg, "用法：/fulltext on|off（不带参数查看当前状态）");
					return true;
				}
				if (parsed.kind === "status") {
					await durableReply(name, msg, `完成卡片默认显示全文：${getCfg().fullText ? "已开启" : "已关闭"}\n用法：/fulltext on|off`);
					return true;
				}
				const enabled = parsed.enabled;
				try {
					configStore.update(buildHotReloadPatch("fullText", enabled));
					configStore.saveOverrides();
				} catch (err) {
					await durableReply(name, msg, `切换失败：${err instanceof Error ? err.message : String(err)}`);
					return true;
				}
				await durableReply(name, msg, enabled ? "已开启：完成卡片默认显示全文" : "已关闭：完成卡片默认显示摘要（300 字 + 「看全文」）");
				return true;
			}
			case "feishu-config":
			case "lark-config": {
				const arg = _rawInput.trim();
				if (!arg) {
					await durableReply(name, msg, formatStatusLine(status.get()) + "\n\n" + statusDetailLines(status.get()).join("\n"));
					return true;
				}
				const eq = arg.indexOf("=");
				if (eq === -1) {
					await durableReply(name, msg, "用法：/lark-config key=value（可热改: " + HOT_RELOADABLE.join(", ") + "；嵌套键用点路径，如 streaming.enabled=true）");
					return true;
				}
				const key = arg.slice(0, eq).trim();
				const rawVal = arg.slice(eq + 1).trim();
				let val = rawVal;
				if (rawVal === "true" || rawVal === "false") val = rawVal === "true";
				else if (rawVal !== "" && !Number.isNaN(Number(rawVal))) val = Number(rawVal);
				let presetAliasNote = "";
				if (key === "agentPreset" && typeof val === "string") if (val === "default" || val === "follow") {
					val = "";
					presetAliasNote = "（已清空：跟随 DSH 桌面端默认预设）";
				} else {
					const normalized = normalizeAgentPreset(val);
					if (normalized !== val) presetAliasNote = `（已映射 ${val} → ${normalized}：DSH 的 preset id 是 ${normalized}）`;
					val = normalized;
				}
				try {
					configStore.update(buildHotReloadPatch(key, val));
					configStore.saveOverrides();
				} catch (err) {
					await durableReply(name, msg, err instanceof Error && /not hot-reloadable/.test(err.message) ? `"${key}" 不可热改（可改: ${HOT_RELOADABLE.join(", ")}）` : `更新失败: ${err instanceof Error ? err.message : String(err)}`);
					return true;
				}
				await durableReply(name, msg, `已更新 ${key}=${JSON.stringify(val)}${presetAliasNote}`);
				return true;
			}
			case "support":
			case "doctor": {
				const diag = await diagnostics.build();
				const client = getLarkClient();
				if (client?.uploadFile) try {
					const key = bridge.commandKeyFor(msg);
					const sessionId = bridge.backend?.get(key)?.sessionId ?? findLatestLarkSessionId();
					const zipBuf = sessionId ? await buildSessionExportZip(sessionId, diag.text, diag.issueMd) : void 0;
					if (zipBuf) {
						const fileName = `lark-link-doctor-${Date.now()}.zip`;
						const uploadKey = extractUploadKey(await client.uploadFile({
							file_type: "file",
							file_name: fileName,
							file: zipBuf
						}), "file_key");
						if (uploadKey) {
							await sender.sendFile(msg.chatId, uploadKey, "file", replyThreadFor(bridge.commandKeyFor(msg), msg));
							return true;
						}
					}
					const fileName = `lark-link-doctor-${Date.now()}.md`;
					const buf = Buffer.from(`# dsh-lark-link-pro 诊断包\n\n${diag.text}\n\n${diag.issueMd}\n`, "utf8");
					const uploadKey = extractUploadKey(await client.uploadFile({
						file_type: "file",
						file_name: fileName,
						file: buf
					}), "file_key");
					if (uploadKey) {
						await sender.sendFile(msg.chatId, uploadKey, "file", replyThreadFor(bridge.commandKeyFor(msg), msg));
						return true;
					}
				} catch (err) {
					logger.warn(`doctor file send failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				await durableReply(name, msg, diag.text);
				return true;
			}
			case "sessions": {
				const key = bridge.commandKeyFor(msg);
				const arg = _rawInput.trim();
				const currentSessionId = currentSessionIdFor(key);
				const wantAll = arg === "all" || arg === "全部" || arg.toLowerCase() === "all";
				if (arg.toLowerCase() === "todo" || arg === "待办") {
					try {
						await sender.sendCard(msg.chatId, buildThreadTodoCard(threadTodoItems(msg.chatId)), replyThreadFor(key, msg));
					} catch (err) {
						const detail = err?.response?.data ? JSON.stringify(err.response.data).slice(0, 300) : err instanceof Error ? err.message : String(err);
						logger.warn(`sessions: todo card send failed: ${detail}`);
						await sender.sendText(msg.chatId, "待办汇总卡发送失败：" + detail, replyThreadFor(key, msg)).catch(() => {});
					}
					return true;
				}
				if (!arg || wantAll) {
					let items = [];
					try {
						items = await listDshSessions(wantAll ? 10 : 8, currentSessionId);
					} catch (err) {
						logger.warn(`sessions: list failed: ${err instanceof Error ? err.message : String(err)}`);
					}
					try {
						await sendSessionsCard(msg.chatId, key, items, currentSessionId, wantAll, void 0, replyThreadFor(key, msg));
					} catch (err) {
						const detail = err?.response?.data ? JSON.stringify(err.response.data).slice(0, 300) : err instanceof Error ? err.message : String(err);
						logger.warn(`sessions: card send failed: ${detail}`);
						await sender.sendText(msg.chatId, "会话列表卡片发送失败：" + detail, replyThreadFor(key, msg)).catch(() => {});
					}
					if (!isThreadKey(key)) {
						const todos = threadTodoItems(msg.chatId);
						if (todos.length) await sender.sendCard(msg.chatId, buildThreadTodoCard(todos), replyThreadFor(key, msg)).catch((err) => {
							logger.warn(`sessions: todo card send failed: ${err instanceof Error ? err.message : String(err)}`);
						});
					}
					return true;
				}
				if (isThreadKey(key)) {
					await durableReply(name, msg, "本话题已固定连接，不能切换；要换会话请回主窗口 /sessions 里点「在话题中打开」");
					return true;
				}
				let sel = arg;
				try {
					if (sel.includes("%")) sel = decodeURIComponent(sel);
				} catch {}
				let items = [];
				try {
					items = await listDshSessions(40);
				} catch (err) {
					logger.warn(`sessions: list failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				const pick = items.find((x) => x.sessionId === sel || x.sessionId.startsWith(sel));
				if (!pick) {
					await durableReply(name, msg, `未找到会话 «${arg}»（发送 /sessions 查看列表）`);
					return true;
				}
				try {
					await switchWithThread(msg, pick);
				} catch (err) {
					await durableReply(name, msg, switchFailureText("切换失败: ", err, "会话切换"));
				}
				return true;
			}
			case "help":
				await durableReply(name, msg, helpCard());
				return true;
			case "workspace": {
				const arg = _rawInput.trim();
				const wsKey = bridge.commandKeyFor(msg);
				const curWs = convCfg.get(wsKey).workspaceRoot ?? (getCfg().workspaceRoot || process.cwd());
				if (!arg) {
					await durableReply(name, msg, `工作区: ${curWs}`);
					return true;
				}
				const target = resolveWorkspaceTarget(arg, curWs);
				if (!isAbsoluteAny(target)) {
					await durableReply(name, msg, `无效路径: ${arg}`);
					return true;
				}
				try {
					if (!statSync(target).isDirectory()) {
						await durableReply(name, msg, `不是有效目录: ${target}`);
						return true;
					}
				} catch {
					await durableReply(name, msg, `目录不存在: ${target}`);
					return true;
				}
				convCfg.set(wsKey, {
					workspaceRoot: target,
					activeSessionId: void 0
				});
				await conversations?.rotate(wsKey);
				await durableReply(name, msg, `工作区已切换: ${target}\n当前会话已重置，下一条消息在新工作区生效（其他会话不受影响）。`);
				return true;
			}
			case "resume": {
				const key = bridge.commandKeyFor(msg);
				const wsRoot = convCfg.get(key).workspaceRoot ?? (getCfg().workspaceRoot || process.cwd());
				const currentSessionId = currentSessionIdFor(key);
				const persistence = ctx.get?.("sessionPersistence");
				let sessions = [];
				const titleService = ctx.get?.("sessionTitle");
				const liveSessions = ctx.get?.("sessions");
				const titleFor = (sid) => {
					try {
						const sess = liveSessions?.get?.(sid);
						if (sess) {
							if (titleService?.get) {
								const res = titleService.get(sess);
								if (res?.title) return res.title;
							}
							if (sess.events) {
								const extracted = extractTitleFromEvents(sess.events);
								if (extracted) return extracted;
							}
						}
					} catch {}
				};
				try {
					sessions = await listWorkspaceSessions({
						sessionsRoot: join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "sessions"),
						cwd: wsRoot,
						persistence: persistence?.list ? {
							list: async () => await persistence.list(),
							inspect: persistence.inspect ? async (id) => await persistence.inspect(id) : void 0,
							load: persistence.load ? async (id) => await persistence.load(id) : void 0,
							readFrom: persistence.readFrom ? async (id, fromSeq) => await persistence.readFrom(id, fromSeq) : void 0
						} : void 0,
						titleFor
					});
				} catch (err) {
					logger.warn(`resume: listing workspace sessions failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				const arg = _rawInput.trim();
				if (!arg) {
					await sender.sendCard(msg.chatId, resumeCard(sessions, currentSessionId), replyThreadFor(bridge.commandKeyFor(msg), msg));
					return true;
				}
				let sel = arg;
				try {
					if (arg.includes("%")) sel = decodeURIComponent(arg);
				} catch {}
				const resumable = sessions.filter((s) => s.id !== currentSessionId);
				const pick = /^\d+$/.test(sel) ? resumable[Number(sel) - 1] : resumable.find((s) => s.id === sel || s.id.startsWith(sel) || s.id.endsWith(`:${sel}`));
				if (!pick) {
					await durableReply(name, msg, `未找到会话 «${arg}»（发送 /resume 查看当前工作区的历史会话）`);
					return true;
				}
				try {
					await bridge.backend?.resumeAgent(key, pick.id, pick.preset ? { preset: pick.preset } : void 0);
					convCfg.set(key, { activeSessionId: pick.id });
					const resumedHandle = bridge.backend?.get(key);
					resolveRawAgent(resumedHandle);
					await sender.sendCard(msg.chatId, buildSessionResumedCard({
						sessionId: pick.id,
						workspacePath: wsRoot,
						preset: pick.preset
					}));
				} catch (err) {
					await durableReply(name, msg, switchFailureText("恢复失败: ", err, "会话恢复"));
				}
				return true;
			}
			case "goal": {
				const key = bridge.commandKeyFor(msg);
				const arg = _rawInput.trim();
				let agentHandle = bridge.backend?.get(key);
				if (!agentHandle) try {
					agentHandle = await bridge.backend?.ensureAgent?.(key);
				} catch {}
				const rawAgent = resolveRawAgent(agentHandle);
				const goalsService = ctx.get?.("goals");
				let currentGoal;
				try {
					currentGoal = rawAgent && goalsService?.get ? goalsService.get(rawAgent) : void 0;
				} catch {
					currentGoal = void 0;
				}
				if (!arg) {
					if (currentGoal) {
						let phaseLabel = "已暂停";
						if (currentGoal.phase === "active") phaseLabel = "执行中";
						else if (currentGoal.phase === "complete") phaseLabel = "已完成";
						await durableReply(name, msg, `🎯 当前目标 (${phaseLabel})：${currentGoal.objective}\n🔄 轮次：${currentGoal.roundsStarted}/${currentGoal.maxGoalRounds}\n💡 可发送 /goal pause 暂停、/goal resume 恢复、/goal clear 清除。`);
					} else await durableReply(name, msg, "🎯 **目标模式 (/goal)**：发送 `/goal <任务目标>` 即可启动目标长任务。\n\n常用命令：\n- `/goal <目标描述>`：设定新目标并开始自主执行\n- `/goal pause`：暂停当前目标\n- `/goal resume`：恢复执行目标\n- `/goal clear`：清除当前目标");
					return true;
				}
				if (arg === "pause") {
					if (!currentGoal) {
						await durableReply(name, msg, "当前没有正在运行的目标。");
						return true;
					}
					try {
						goalsService?.pause?.(rawAgent, {
							id: currentGoal.id,
							revision: currentGoal.revision
						});
						await durableReply(name, msg, "⏸ 目标已暂停。发送 /goal resume 可恢复执行。");
					} catch (err) {
						await durableReply(name, msg, `暂停失败: ${err instanceof Error ? err.message : String(err)}`);
					}
					return true;
				}
				if (arg === "resume") {
					if (!currentGoal) {
						await durableReply(name, msg, "当前没有可恢复的目标。");
						return true;
					}
					try {
						goalsService?.resume?.(rawAgent, {
							id: currentGoal.id,
							revision: currentGoal.revision
						});
						await durableReply(name, msg, "▶️ 目标已恢复执行。");
					} catch (err) {
						await durableReply(name, msg, `恢复失败: ${err instanceof Error ? err.message : String(err)}`);
					}
					return true;
				}
				if (arg === "clear") {
					if (!currentGoal) {
						await durableReply(name, msg, "当前没有活跃的目标。");
						return true;
					}
					try {
						goalsService?.clear?.(rawAgent, {
							id: currentGoal.id,
							revision: currentGoal.revision
						});
						await bridge.conversations?.stop(key);
						await durableReply(name, msg, "🛑 目标已清除并停止当前任务轮次。");
					} catch (err) {
						await durableReply(name, msg, `清除失败: ${err instanceof Error ? err.message : String(err)}`);
					}
					return true;
				}
				try {
					goalsService?.create?.(rawAgent, { objective: arg });
					await durableReply(name, msg, `🎯 已启动目标：${arg}\nAgent 将围绕该目标自主执行。`);
				} catch (err) {
					await durableReply(name, msg, `目标启动失败: ${err instanceof Error ? err.message : String(err)}`);
				}
				return true;
			}
			case "stop": {
				const key = bridge.commandKeyFor(msg);
				await bridge.conversations?.stop(key);
				await durableReply(name, msg, "已停止当前轮任务（排队的消息保留，后续轮次继续处理）");
				return true;
			}
			case "new": {
				const key = bridge.commandKeyFor(msg);
				convCfg.set(key, { activeSessionId: void 0 });
				await conversations?.rotate(key);
				const mainKey = msg.chatType === "p2p" && /^dm:[^:]+$/.test(key) ? key : "";
				if (mainKey) convCfg.set(mainKey, { pendingThread: true });
				const newWs = convCfg.get(key).workspaceRoot ?? (getCfg().workspaceRoot || process.cwd());
				await durableReply(name, msg, mainKey ? `已开启新会话（工作区: ${newWs}）。下一条消息会自动开一个新话题，之后在这个话题里继续聊。` : `已开启新会话（工作区: ${newWs}）。下一条消息开始全新上下文。`);
				return true;
			}
			case "model": {
				const arg = _rawInput.trim();
				if (!arg) {
					const mine = liveModelFor(bridge.commandKeyFor(msg));
					const current = mine.provider && mine.model ? {
						provider: mine.provider,
						model: mine.model
					} : admService?.currentSelection?.();
					await sender.sendCard(msg.chatId, modelCard(current, await modelGroupsFor()), replyThreadFor(bridge.commandKeyFor(msg), msg));
					return true;
				}
				return applyModelSwitch(msg, arg);
			}
			case "mode": {
				const live = backend ? await backend.listPresets() : [];
				const roster = live.length > 0 ? live : [...AGENT_PRESETS];
				const arg = _rawInput.trim().toLowerCase();
				const requested = arg ? normalizeAgentPreset(arg) : "";
				if (!arg) {
					const current = resolveAgentPresetId(ctx.get?.("agentPresets"), void 0, getCfg().agentPreset);
					const unknownCurrent = live.length > 0 && !live.some((p) => p.id === current);
					await sender.sendCard(msg.chatId, withButtons(modeCard(current, roster), roster.filter((p) => !p.broken).map((p) => button(p.label, { op: `mode:${p.id}` }))), replyThreadFor(bridge.commandKeyFor(msg), msg));
					if (unknownCurrent) await durableReply(name, msg, `⚠️ 当前配置 agentPreset=${current} 不在 DSH roster（可用: ${live.map((p) => p.id).join(", ")}）——新建 agent 会失败。请点选模式切换，或 \`/lark-config agentPreset=<id>\`。`);
					return true;
				}
				if (!roster.some((p) => p.id === requested)) {
					await durableReply(name, msg, `未知模式 ${arg}（可用: ${roster.map((p) => p.id).join(", ")}）`);
					return true;
				}
				const modeKey = bridge.commandKeyFor(msg);
				convCfg.set(modeKey, {
					preset: requested,
					activeSessionId: void 0
				});
				await conversations?.rotate(modeKey);
				const picked = roster.find((p) => p.id === requested);
				await durableReply(name, msg, `模式已切换为 ${picked?.label ?? requested}${picked?.trust === "user" ? "（自定义）" : ""}（当前会话已重置，下条消息生效；其他会话不受影响）`);
				return true;
			}
			case "permission": {
				const arg = _rawInput.trim().toLowerCase();
				if (!arg) {
					await sender.sendCard(msg.chatId, withButtons(permissionCard(getCfg().permissionMode), PERMISSION_PRESETS.map((p) => button(p.label, { op: `permission:${p.id}` }))), replyThreadFor(bridge.commandKeyFor(msg), msg));
					return true;
				}
				return applyPermissionSwitch(msg, arg);
			}
			case "lark":
				await durableReply(name, msg, await runLarkSubcommand(_rawInput.trim()));
				return true;
			default: return false;
		}
	};
	const commandRouter = createCommandRouter({
		ctx: bridge,
		commands: dshCommands,
		bridgeHandler
	});
	const handleCardAction = async (data) => {
		try {
			const raw = data;
			const value = raw.action?.value ?? {};
			const op = typeof value.op === "string" ? value.op : "";
			logger.info(`card action data: ${JSON.stringify(raw).slice(0, 600)}`);
			const chatId = raw.context?.open_chat_id ?? raw.operator?.operator_id?.open_id ?? raw.open_id ?? "";
			const messageId = raw.message?.message_id ?? "";
			const cardKey = typeof value.sk === "string" && value.sk ? value.sk : "";
			const cardThread = {
				sessionKey: cardKey,
				threadMessageId: threadsOn() && cardKey ? threadRootOfKey(cardKey) || routeStore.get(cardKey)?.threadMessageId || "" : "",
				quoteMessageId: threadsOn() && cardKey ? routeStore.get(cardKey)?.quoteMessageId ?? "" : ""
			};
			/** 1.0.15: 卡片回调的收据/提示统一发回卡片所在话题。 */
			const ack = (chat, text) => sender.sendText(chat, text, cardThread).catch(() => void 0);
			if (!op) return;
			const pseudoChatType = cardChatTypeFor(cardKey, chatId, typeof value.ck === "string" ? value.ck : "");
			const pseudo = {
				messageId: messageId ? `${messageId}#${op}` : `card#${Date.now()}#${op}`,
				chatId: (cardKey ? chatIdOfKey(cardKey) : "") || chatId,
				chatType: pseudoChatType,
				chatMode: pseudoChatType === "group" ? "group_all" : "p2p",
				senderOpenId: chatId,
				msgType: "interactive",
				content: "",
				text: "",
				mentions: [],
				timestamp: Date.now(),
				sessionKey: cardKey || void 0,
				rootId: threadRootOfKey(cardKey) || void 0
			};
			if (op.startsWith("approval:")) {
				const parts = op.split(":");
				const id = parts[2] ?? "";
				const allow = parts[1] === "allow";
				const pending = approvalPending.get(id);
				if (pending) {
					approvalPending.delete(id);
					clearTimeout(pending.timer);
					const status = allow ? "allowed" : "denied";
					pending.entry.sequence = (pending.entry.sequence ?? 0) + 1;
					patchApprovalCard(pending.entry.cardId, buildApprovalCard(pending.entry, status), pending.entry.sequence).catch(() => void 0);
					pending.resolve(allow ? "allow" : "deny-user");
					ack(chatId || pending.chatId, allow ? "已允许该操作 ✅" : "已拒绝该操作 ❌");
				} else ack(chatId, "该审批已失效（可能超时或已处理）。");
				return;
			}
			if (op.startsWith("uqam:")) {
				const questionId = op.slice(5);
				const pending = pendingQuestions.get(questionId);
				if (pending) {
					const fv = questionFormValues(raw, questionId);
					const answer = fv.answer;
					const selected = (Array.isArray(answer) ? answer.map((v) => String(v)) : typeof answer === "string" && answer ? [answer] : []).map((v) => {
						const i = Number(v);
						return Number.isInteger(i) && pending.options[i] ? pending.options[i].label : v;
					});
					const custom = String(fv.custom ?? "").trim();
					if (!selected.length && !custom) {
						ack(pending.chatId, "还没选也没写，先选选项或写自定义答案再提交。");
						return;
					}
					clearTimeout(pending.timer);
					pendingQuestions.delete(questionId);
					const receipt = [selected.join("、"), custom ? `自定义：${custom.slice(0, 40)}` : ""].filter(Boolean).join("；");
					settleQuestionCard(pending, `✅ 已在飞书回答：${receipt}`);
					ack(pending.chatId, `已收到你的选择 ✅（${receipt}）`);
					pending.resolve({
						id: questionId,
						selected,
						...custom ? { custom } : {}
					});
				}
				return;
			}
			if (op.startsWith("uqac:")) {
				const questionId = op.slice(5);
				const pending = pendingQuestions.get(questionId);
				if (pending) {
					const text = String(questionFormValues(raw, questionId).custom ?? "").trim();
					if (!text) {
						ack(pending.chatId, "输入框是空的，先写内容再提交。");
						return;
					}
					settleQuestionCard(pending, `✅ 已在飞书回答：${text.slice(0, 60)}`);
					clearTimeout(pending.timer);
					pendingQuestions.delete(questionId);
					ack(pending.chatId, `已收到你的自定义答案 ✅（${text.slice(0, 40)}）`);
					pending.resolve({
						id: questionId,
						selected: [],
						custom: text
					});
				}
				return;
			}
			if (op.startsWith("uqnav:")) {
				const parts = op.split(":");
				let sid = "";
				try {
					sid = decodeURIComponent(parts[1] ?? "");
				} catch {
					sid = parts[1] ?? "";
				}
				turnCardSync.navigate(sid, Number(parts[2] ?? NaN));
				return;
			}
			if (op.startsWith("uqnavc:")) {
				const parts = op.split(":");
				let token = "";
				try {
					token = decodeURIComponent(parts[1] ?? "");
				} catch {
					token = parts[1] ?? "";
				}
				questionPager.navigate(token, Number(parts[2] ?? NaN));
				return;
			}
			if (op.startsWith("uqa:")) {
				const parts = op.split(":");
				const questionId = parts[1] ?? "";
				const optionIndex = Number(parts[2] ?? NaN);
				const pending = pendingQuestions.get(questionId);
				if (pending) {
					clearTimeout(pending.timer);
					pendingQuestions.delete(questionId);
					const label = pending.options[optionIndex]?.label ?? String(optionIndex);
					settleQuestionCard(pending, `✅ 已在飞书回答：${label}`);
					ack(pending.chatId, `已收到你的选择 ✅（${label}）`);
					pending.resolve({
						id: questionId,
						selected: [label]
					});
				}
				return;
			}
			if (op === "task:toggle_fold") {
				const sessionKey = (cardKey || routeStore.all().find((r) => r.chatId === chatId)?.sessionKey) ?? (chatId ? `dm:${chatId}` : "");
				if (sessionKey) {
					const isFolded = typeof value.folded === "boolean" ? value.folded : void 0;
					await taskCardSyncer.toggleFold(sessionKey, isFolded);
				}
				return;
			}
			if (op === "task:focus_board") {
				const sessionKey = (cardKey || routeStore.all().find((r) => r.chatId === chatId)?.sessionKey) ?? (chatId ? `dm:${chatId}` : "");
				if (sessionKey) {
					const st = taskCardSyncer.getState(sessionKey);
					if (st) await sender.sendCard(chatId, buildTaskBoardCard(st), cardThread);
					else ack(chatId, "当前会话暂无活跃任务看板。");
				}
				return;
			}
			if (op.startsWith("plan:approve_goal:")) {
				const questionId = op.slice(18);
				const pending = pendingQuestions.get(questionId);
				if (pending) {
					clearTimeout(pending.timer);
					pendingQuestions.delete(questionId);
					ack(pending.chatId, "已批准方案，正在启动目标执行 🚀");
					pending.resolve({
						id: questionId,
						selected: ["Approve"]
					});
					const sessionKey = (cardKey || routeStore.all().find((r) => r.chatId === chatId)?.sessionKey) ?? (chatId ? `dm:${chatId}` : "");
					const rawAgent = resolveRawAgent(sessionKey ? bridge.backend?.get(sessionKey) : void 0);
					const goalsService = ctx.get?.("goals");
					if (rawAgent && goalsService?.create) try {
						const opt = pending.options[0];
						const firstLine = (opt?.description ?? opt?.label ?? "").split("\n")[0] || "执行已批准的规划方案";
						goalsService.create(rawAgent, { objective: firstLine });
					} catch {}
				}
				return;
			}
			if (op.startsWith("plan:approve_plain:")) {
				const questionId = op.slice(19);
				const pending = pendingQuestions.get(questionId);
				if (pending) {
					clearTimeout(pending.timer);
					pendingQuestions.delete(questionId);
					ack(pending.chatId, "已批准方案 ✅，退出 Plan 模式继续执行。");
					pending.resolve({
						id: questionId,
						selected: ["Approve"]
					});
				}
				return;
			}
			if (op.startsWith("plan:feedback:")) {
				const questionId = op.slice(14);
				const pending = pendingQuestions.get(questionId);
				if (pending) ack(pending.chatId, "请在聊天框直接回复你的修改建议 💬，Agent 将在 Plan 模式下调整方案。");
				return;
			}
			if (op.startsWith("plan:cancel:")) {
				const questionId = op.slice(12);
				const pending = pendingQuestions.get(questionId);
				if (pending) {
					clearTimeout(pending.timer);
					pendingQuestions.delete(questionId);
					ack(pending.chatId, "已放弃当前方案 🛑，退出 Plan 模式。");
					const planModeService = ctx.get?.("planMode");
					const sessionKey = (cardKey || routeStore.all().find((r) => r.chatId === chatId)?.sessionKey) ?? (chatId ? `dm:${chatId}` : "");
					const rawAgent = resolveRawAgent(sessionKey ? bridge.backend?.get(sessionKey) : void 0);
					if (rawAgent && planModeService?.set) try {
						planModeService.set(rawAgent, false);
					} catch {}
					pending.resolve({
						id: questionId,
						selected: ["Keep planning"]
					});
				}
				return;
			}
			if (op.startsWith("goal:tpl:")) {
				const tpl = op.slice(9);
				const sessionKey = (cardKey || routeStore.all().find((r) => r.chatId === chatId)?.sessionKey) ?? (chatId ? `dm:${chatId}` : "");
				convCfg.get(sessionKey).workspaceRoot ?? (getCfg().workspaceRoot || process.cwd());
				let obj = "构建工程并运行全量测试验证";
				if (tpl === "fix") obj = "诊断并修复当前工程中的已知问题与测试失败";
				else if (tpl === "refactor") obj = "重构核心模块并补齐单元测试与文档";
				let agentHandle = sessionKey ? bridge.backend?.get(sessionKey) : void 0;
				if (!agentHandle && sessionKey) try {
					agentHandle = await bridge.backend?.ensureAgent?.(sessionKey);
				} catch {}
				const rawAgent = resolveRawAgent(agentHandle);
				const goalsService = ctx.get?.("goals");
				try {
					if (rawAgent && goalsService?.create) goalsService.create(rawAgent, { objective: obj });
					ack(chatId, `🎯 已设定目标：${obj}\nAgent 将围绕该目标自主执行。`);
				} catch (err) {
					ack(chatId, `设定目标失败: ${err instanceof Error ? err.message : String(err)}`);
				}
				return;
			}
			if (op.startsWith("sstop:")) {
				try {
					let sid = op.slice(6);
					try {
						sid = decodeURIComponent(sid);
					} catch {}
					const ck = typeof value.ck === "string" ? value.ck : "";
					const entry = ck ? sessionsCardByCk.get(ck) : void 0;
					const entryChatId = entry?.chatId || chatId;
					let who = "";
					try {
						const sess = ctx.get?.("sessions")?.get?.(sid);
						who = (sess ? ctx.get?.("sessionTitle")?.get?.(sess)?.title : "") || "";
					} catch {}
					const { stopped, why } = await cancelSessionTurn(sid);
					const resultLine = stopped ? `⏹ 已停止：${who || shortSid(sid)}` : `❌ 停止失败：${why}`;
					if (stopped) logger.info(`sessions card: stopped ${sid}`);
					if (!entry) {
						await ack(chatId, resultLine);
						return;
					}
					const currentSessionId = currentSessionIdFor(entry.key);
					let items = [];
					try {
						items = await sessionsCardItems(entry.all, currentSessionId);
					} catch (err) {
						logger.warn(`sessions stop list failed: ${err instanceof Error ? err.message : String(err)}`);
					}
					if (!await updateSessionsCard(entry, items, currentSessionId, resultLine)) await ack(entryChatId, resultLine);
				} catch (err) {
					logger.warn(`sstop failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				return;
			}
			if (op.startsWith("tstop:")) {
				try {
					let sid = op.slice(6);
					try {
						sid = decodeURIComponent(sid);
					} catch {}
					const result = await cancelSessionTurn(sid);
					sender.sendText(chatId, result.stopped ? "⏹ 已停止这一轮（排队的消息保留）" : `❌ 停止失败：${result.why}`, cardThread).catch(() => void 0);
				} catch (err) {
					logger.warn(`tstop failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				return;
			}
			if (op === "sshot") {
				try {
					const ck = typeof value.ck === "string" ? value.ck : "";
					const entry = ck ? sessionsCardByCk.get(ck) : void 0;
					const entryChatId = entry?.chatId || chatId;
					const shot = await takeDshShot(entryChatId || chatId, cardThread);
					const resultLine = shot.ok ? "📸 截图已发送" : `❌ ${shot.text}`;
					if (!entry) {
						await ack(chatId, resultLine);
						return;
					}
					const currentSessionId = currentSessionIdFor(entry.key);
					let items = [];
					try {
						items = await sessionsCardItems(entry.all, currentSessionId);
					} catch (err) {
						logger.warn(`sessions shot list failed: ${err instanceof Error ? err.message : String(err)}`);
					}
					if (!await updateSessionsCard(entry, items, currentSessionId, resultLine)) await ack(entryChatId, resultLine);
				} catch (err) {
					logger.warn(`sshot failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				return;
			}
			if (op.startsWith("sthread:")) {
				try {
					const ck = typeof value.ck === "string" ? value.ck : "";
					const entry = ck ? sessionsCardByCk.get(ck) : void 0;
					const entryChatId = entry?.chatId || chatId;
					let sid = op.slice(8);
					try {
						sid = decodeURIComponent(sid);
					} catch {}
					if (isThreadKey(cardKey)) {
						await ack(entryChatId, "本话题已固定连接，不能再开话题；新话题请在主窗口的会话卡里点「在话题中打开」");
						return;
					}
					if (cardChatTypeFor(cardKey, entryChatId, ck) === "group") {
						await ack(entryChatId, "群聊不支持固定话题：群里发消息本来就是同一个会话");
						return;
					}
					const pick = await findSessionForSwitch(sid);
					if (!pick) {
						await ack(entryChatId, `❌ 没找到会话 ${sid}`);
						return;
					}
					const threadKey = await openThreadForSession(entryChatId, pick);
					const resultLine = threadKey ? `✅ 已在话题中打开：${pick.title || shortSid(pick.sessionId)}` : "❌ 建话题失败：没拿到根消息 id（详见日志）";
					if (threadKey) logger.info(`sthread: ${pick.sessionId} -> ${threadKey}`);
					if (!entry) {
						await ack(entryChatId, resultLine);
						return;
					}
					const currentSessionId = currentSessionIdFor(entry.key);
					let items = [];
					try {
						items = await sessionsCardItems(entry.all, currentSessionId);
					} catch (err) {
						logger.warn(`sthread list failed: ${err instanceof Error ? err.message : String(err)}`);
					}
					if (!await updateSessionsCard(entry, items, currentSessionId, resultLine)) await ack(entryChatId, resultLine);
				} catch (err) {
					logger.warn(`sthread failed: ${err instanceof Error ? err.message : String(err)}`);
					await ack(chatId, `❌ 在话题中打开失败：${err instanceof Error ? err.message : String(err)}`);
				}
				return;
			}
			if (op === "sessions:refresh" || op === "sessions:send" || op.startsWith("sessions:") && typeof value.ck === "string" && value.ck) {
				try {
					const ck = typeof value.ck === "string" ? value.ck : "";
					const entry = ck ? sessionsCardByCk.get(ck) : void 0;
					const entryChatId = entry?.chatId || chatId;
					if (op === "sessions:refresh") {
						if (!entry) {
							await ack(chatId, "这张卡已过期，发 /sessions 重新打开列表");
							return;
						}
						const currentSessionId = currentSessionIdFor(entry.key);
						let items = [];
						try {
							items = await sessionsCardItems(entry.all, currentSessionId);
						} catch (err) {
							logger.warn(`sessions refresh list failed: ${err instanceof Error ? err.message : String(err)}`);
						}
						const resultLine = `🔄 已刷新 ${(/* @__PURE__ */ new Date()).toTimeString().slice(0, 5)}`;
						if (!await updateSessionsCard(entry, items, currentSessionId, resultLine)) await ack(entryChatId, resultLine);
						return;
					}
					if (op === "sessions:send") {
						const fv = raw.action?.formValue ?? raw.action?.form_value ?? {};
						const sid = String(fv.target ?? "").trim();
						const text = String(fv.reply ?? "").trim();
						let resultLine;
						let sent = false;
						if (!sid) resultLine = "❌ 没选会话，没发送";
						else if (!text) resultLine = "消息是空的，没发送";
						else try {
							resultLine = `📨 已发给：${(await promptSessionInto(sid, text, entryChatId || chatId)).title || shortSid(sid)}`;
							sent = true;
						} catch (err) {
							const why = err instanceof Error ? err.message : String(err);
							resultLine = `❌ 发送失败：${why}${/ownership/i.test(why) ? "（这是子代理会话，不能直接发消息）" : ""}`;
						}
						if (!entry) {
							await ack(chatId, resultLine);
							return;
						}
						const currentSessionId = currentSessionIdFor(entry.key);
						let items = [];
						try {
							items = await sessionsCardItems(entry.all, currentSessionId);
						} catch (err) {
							logger.warn(`sessions send list failed: ${err instanceof Error ? err.message : String(err)}`);
						}
						if (!await updateSessionsCard(entry, items, currentSessionId, resultLine)) await ack(entryChatId, resultLine);
						if (sent) logger.info(`sessions card: reply sent to ${sid}`);
						return;
					}
					let sid = op.slice(9);
					try {
						sid = decodeURIComponent(sid);
					} catch {}
					if (!entry) {
						await ack(chatId, "这张卡已过期，发 /sessions 重新打开列表");
						return;
					}
					if (isThreadKey(entry.key)) {
						await ack(entryChatId, "本话题已固定连接，不能切换；要换会话请回主窗口 /sessions 里点「在话题中打开」");
						return;
					}
					let resultLine;
					let switched;
					let switchThread;
					try {
						const pick = await findSessionForSwitch(sid);
						if (!pick) resultLine = `❌ 切换失败：未找到会话 ${sid}`;
						else {
							const target = await resolveSwitchTarget({
								chatId: entryChatId,
								chatType: cardChatTypeFor(cardKey, entryChatId || chatId, typeof value.ck === "string" ? value.ck : ""),
								rootId: threadRootOfKey(cardKey)
							}, pick);
							switched = await applySessionSwitch(target.key, entryChatId, pick);
							switchThread = {
								sessionKey: target.key,
								threadMessageId: target.threadMessageId
							};
							resultLine = switched.switched ? `✅ 已切换到：${pick.title || shortSid(pick.sessionId)}（${switched.status}）` : switchFailureText("❌ 切换未生效：", new Error(switched.switchError), "会话切换");
						}
					} catch (err) {
						resultLine = switchFailureText("❌ 切换失败：", err, "会话切换");
					}
					const currentSessionId = currentSessionIdFor(switched?.switched ? switchThread?.sessionKey : entry.key);
					let items = [];
					try {
						items = await sessionsCardItems(entry.all, currentSessionId);
					} catch (err) {
						logger.warn(`sessions switch list failed: ${err instanceof Error ? err.message : String(err)}`);
					}
					if (!await updateSessionsCard(entry, items, currentSessionId, resultLine)) {
						await ack(entryChatId, resultLine);
						if (switched?.switched) await sender.sendCard(entryChatId, buildSessionResumedCard({
							sessionId: switched.pick.sessionId,
							title: switched.pick.title,
							workspacePath: switched.pick.cwd ?? switched.curWs,
							status: switched.status,
							running: switched.running
						}), switchThread ?? cardThread).catch(() => void 0);
					}
				} catch (err) {
					logger.warn(`sessions card action failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				return;
			}
			if (op.startsWith("sreply:")) {
				try {
					let sid = op.slice(7);
					try {
						sid = decodeURIComponent(sid);
					} catch {}
					const fv = raw.action?.formValue ?? raw.action?.form_value ?? {};
					const text = String(fv.reply ?? Object.entries(fv).find(([k, v]) => k.startsWith("reply_") && typeof v === "string")?.[1] ?? "").trim();
					if (!text) {
						await ack(chatId, "没收到内容：请先在输入框里写好再点发送。");
						return;
					}
					try {
						const before = await promptSessionInto(sid, text, chatId);
						ack(chatId, `📨 已发给「${before.title || shortSid(sid)}」${before.running ? "（它正在跑，已插入当前轮）" : "，处理完会在这里通知你"}`);
					} catch (err) {
						const why = err instanceof Error ? err.message : String(err);
						ack(chatId, `发送失败：${why}${/ownership/i.test(why) ? "\n这是子代理会话，不能直接发消息。" : ""}`);
					}
				} catch (err) {
					logger.warn(`sreply failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				return;
			}
			if (op.startsWith("turnfull:")) {
				try {
					const full = resolveTurnFull(lastTextBySession, op);
					logger.info(`turnfull: sid=${full.sid} turn=${full.turn || "-"} hit=${full.hit} size=${full.text ? full.text.length : 0}`);
					if (full.text) ack(chatId, full.text.length > 28e3 ? `${full.text.slice(0, 28e3)}\n…（已截断）` : full.text);
					else ack(chatId, "这一轮的回复已不在缓存里了（插件重启后会清空）。");
				} catch (err) {
					logger.warn(`turnfull failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				return;
			}
			if (op === "pick:model" || op === "pick:permission") {
				const picked = selectStaticValue(raw);
				const idx = picked.indexOf(":");
				if (idx === -1) {
					await ack(chatId, "没取到选中的值，请重试；也可以直接发命令。");
					return;
				}
				await bridgeHandler(picked.slice(0, idx), picked.slice(idx + 1), pseudo);
				return;
			}
			if (op.startsWith("routepick:")) {
				const parts = op.split(":");
				const picked = routePick.pick(parts[1] ?? "", parts[2] ?? "");
				if (!picked) {
					await ack(chatId, "这张选择卡已失效（超时或已经处理过）。");
					return;
				}
				ack(chatId, picked.text);
				picked.done.catch((err) => logger.warn(`route pick failed: ${err instanceof Error ? err.message : String(err)}`));
				return;
			}
			const sep = op.indexOf(":");
			await bridgeHandler(sep === -1 ? op : op.slice(0, sep), sep === -1 ? "" : op.slice(sep + 1), pseudo);
		} catch (err) {
			logger.error(`card action failed: ${String(err)}`);
		}
	};
	const sessionPersistenceService = ctx.get?.("sessionPersistence");
	const replaySalvage = createReplaySalvage({
		loadSession: async (id) => sessionPersistenceService?.load?.(id),
		enqueue: (input) => outbox.enqueue(input),
		wal: inboundWal,
		logger
	});
	const messageHandler = createMessageHandler({
		ctx: bridge,
		commands: commandRouter,
		groupTrigger,
		dedupe,
		allowlist: () => getCfg().allowlist,
		wal: inboundWal,
		inboundDir: getCfg().attachments.dir.trim() || join(tmpdir(), "dsh-lark-link-pro", "inbound"),
		autoThreadFor: autoThreadForPending,
		routePick: routePickFor
	});
	const runInboundReplay = createReplayRunner({
		wal: inboundWal,
		salvage: (rec, sessionId) => replaySalvage.salvage(rec, sessionId),
		activeSessionId: (sessionKey) => convCfg.get(sessionKey).activeSessionId,
		redispatch: (rec) => messageHandler.handleCompensated({
			messageId: rec.messageId,
			chatId: rec.chatId,
			chatType: rec.chatType,
			chatMode: rec.chatType === "p2p" ? "p2p" : "group_all",
			senderOpenId: rec.senderOpenId,
			msgType: "text",
			content: rec.text,
			text: rec.text,
			mentions: [],
			rootId: rec.rootId || "",
			quoteMessageId: rec.quoteMessageId || "",
			timestamp: rec.acceptedAt
		}),
		prune: () => inboundWal.prune(),
		logger
	});
	const turnDelivered = /* @__PURE__ */ new Set();
	const conversations = createConversationManager({
		noteInbound: (sidOrKey) => {
			const undoKey = turnCardSync.noteInbound(sidOrKey);
			const sid = backend?.get?.(sidOrKey)?.sessionId;
			const undoSid = sid && sid !== sidOrKey ? turnCardSync.noteInbound(sid) : void 0;
			return () => {
				undoKey?.();
				undoSid?.();
			};
		},
		notify: (chatId, text, key) => chatId ? sender.sendText(chatId, text, threadForKey(key ?? "")).catch((err) => logger.warn(`steer notice failed: ${err instanceof Error ? err.message : String(err)}`)) : void 0,
		backend,
		p2pThreads: () => getCfg().p2pThreadSessions === true,
		isThreadRoot: (chatId, rootId) => bridge.isThreadRoot(chatId, rootId),
		maxSessions: getCfg().maxSessions,
		skipSweepKey: (key) => {
			const sid = backend?.get?.(key)?.sessionId;
			return Boolean(sid && turnCardSync.isTurnActive(sid));
		},
		idleTtlMs: getCfg().sessionIdleTtlMs,
		logger,
		onEvent: (key, event) => {
			forwarder.onSessionEvent(key, event).catch((e) => logger.warn(`forwarder: ${String(e)}`));
			if (event.type === "todo/write") {
				const ws = convCfg.get(key).workspaceRoot ?? (getCfg().workspaceRoot || process.cwd());
				taskCardSyncer.updateTodos(key, event.todos, ws).catch((e) => logger.warn(`task card todos: ${String(e)}`));
			}
			if (event.type === "goal/change") {
				const ws = convCfg.get(key).workspaceRoot ?? (getCfg().workspaceRoot || process.cwd());
				taskCardSyncer.updateGoal(key, event.goal, ws).catch((e) => logger.warn(`task card goal: ${String(e)}`));
			}
			if (event.type === "turn/start") {
				turnDelivered.delete(key);
				streamHandles.delete(key);
			}
			if (event.type === "assistant/message" && (event.text ?? "").trim() !== "") turnDelivered.add(key);
			if (event.type === "turn/end") {
				streamHandles.delete(key);
				const reason = event.reason;
				const silent = !turnDelivered.has(key) && (reason === "rejected" || reason === "failed" || reason === "error");
				turnDelivered.delete(key);
				if (silent && backend.consumeImageRetryGrace?.(key)) logger.warn(`turn ended '${reason}' for ${key} but an image-degrade retry is in flight; skipping error notice`);
				else if (silent) {
					logger.warn(`turn ended '${reason}' with no output for ${key}`);
					const chatId = routeStore.get(key)?.chatId;
					if (chatId) sender.sendText(chatId, `⚠️ 本轮没有产出回复（turn ended: ${reason}）。请再发一条消息重试。若仍无回复，请检查 /model 是否指向可用的模型。`, threadForKey(key)).catch(() => void 0);
				}
			}
		}
	});
	const compensation = createMissedCompensation({
		routes: routeStore,
		listMessages: (p) => sender.listMessages(p),
		reinject: (msg) => messageHandler.handleCompensated(msg),
		logger
	});
	let lastModelSig = liveModelSelection.provider && liveModelSelection.model ? `${liveModelSelection.provider}/${liveModelSelection.model}` : "";
	let modelPollTimer;
	const startModelDefaultPoll = () => {
		if (modelPollTimer || !admService?.currentSelection) return;
		const t = setInterval(() => {
			try {
				const cur = admService?.currentSelection?.();
				if (!cur?.provider || !cur.model) return;
				const sig = `${cur.provider}/${cur.model}`;
				if (sig === lastModelSig) return;
				lastModelSig = sig;
				liveModelSelection.provider = cur.provider;
				liveModelSelection.model = cur.model;
				logger.info(`bridge default model now ${sig} (GUI-side switch)`);
			} catch {}
		}, 1e4);
		t.unref?.();
		modelPollTimer = t;
	};
	const stopModelDefaultPoll = () => {
		if (modelPollTimer) clearInterval(modelPollTimer);
		modelPollTimer = void 0;
	};
	let lifecycleStarted = false;
	let supervisor;
	const startBridge = async () => {
		if (lifecycleStarted) return;
		const ref = getCfg().credentialRef;
		let creds = await resolveCredentials(credStore, ref);
		if (!creds) {
			const envCreds = credentialsFromEnv();
			if (envCreds) {
				try {
					await persistCredentials(credStore, ref, envCreds);
				} catch (err) {
					logger.warn(`env creds persist failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				creds = envCreds;
				logger.info(`creds seeded from env (appId=${maskId(envCreds.appId)})`);
			}
		}
		if (!creds) {
			startBlocker = `未配置飞书凭据（ref=${ref}）。请先运行 /lark setup 扫码，或设置 DSH_LARK_APP_ID/DSH_LARK_APP_SECRET 后重启 DSH。`;
			logger.warn(startBlocker);
			return;
		}
		startBlocker = void 0;
		logger.info("starting bridge…");
		try {
			larkClient = trackChatOutbound(await buildLarkClient({
				appId: creds.appId,
				appSecret: creds.appSecret,
				domain: creds.domain,
				logger
			}), (chatId) => chatActivity.bump(chatId));
		} catch (err) {
			startBlocker = `lark client 构建失败: ${err instanceof Error ? err.message : String(err)}`;
			logger.error(startBlocker);
			return;
		}
		bridge.setConversations(conversations);
		bridge.setOutbox(outbox);
		bridge.setForwarder(forwarder);
		bridge.setCompensation(compensation);
		outbox.rebuildFromDisk();
		outbox.start();
		startModelDefaultPoll();
		const transport = createTransport({
			getClient: () => larkClient ?? {},
			onMessage: async (msg) => {
				chatActivity.bump(msg.chatId);
				const pendingForChat = [...pendingQuestions.values()].find((p) => p.chatId === msg.chatId);
				const plan = inboundAnswerPlan(pendingForChat, msg.text);
				if (plan.kind === "answer" && pendingForChat) {
					clearTimeout(pendingForChat.timer);
					pendingQuestions.delete(pendingForChat.questionId);
					settleQuestionCard(pendingForChat, `✅ 已在飞书回答：${plan.text.slice(0, 60)}`);
					logger.info(plan.log);
					sender.sendText(msg.chatId, plan.receipt, replyThreadFor(bridge.conversationKeyFor(msg), msg)).catch(() => void 0);
					pendingForChat.resolve({
						id: pendingForChat.questionId,
						selected: [],
						custom: plan.text
					});
					return;
				}
				await messageHandler.handleInbound(msg);
			},
			onEvent: (event, data) => {
				if (event === "card.action.trigger") handleCardAction(data);
			},
			logger
		});
		bridge.setTransport(transport);
		supervisor = createConnectionSupervisor({
			transport,
			quota: createQuotaGovernor(join(dir, "conn-history.jsonl"), {
				windowMinutes: getCfg().quota.windowMinutes,
				limit: getCfg().quota.limit
			}),
			status,
			cfg: {
				probeIntervalMs: getCfg().supervisor.probeIntervalMs,
				probeTimeoutMs: getCfg().supervisor.probeTimeoutMs,
				probeFailThreshold: getCfg().supervisor.probeFailThreshold,
				maxReconnectAttempts: getCfg().supervisor.maxReconnectAttempts,
				idleKeepaliveMs: getCfg().supervisor.idleKeepaliveMs,
				quotaWindowMinutes: getCfg().quota.windowMinutes,
				quotaLimit: getCfg().quota.limit
			},
			logger,
			onStateChange: (state, detail) => {
				if (state === "connected") bridge.setBotOpenId(transport.botOpenId());
				logger.info(`conn state: ${state}${detail ? ` (${detail})` : ""}`);
			}
		});
		await supervisor.start();
		bridge.setBotOpenId(transport.botOpenId());
		status.refreshCounters({
			outboxPending: outbox.pendingCount(),
			outboxFailed: outbox.failedCount(),
			inboundPending: inboundWal.pendingReplays().length,
			inboundFailed: inboundWal.failedCount()
		});
		status.setConn("connected", { wsReady: transport.wsReady() });
		bridge.setStarted(true);
		lifecycleStarted = true;
		if (autoReplayEnabled(getCfg().replay.auto)) (async () => {
			try {
				const r = await runInboundReplay.run();
				status.refreshCounters({
					inboundPending: r.pending,
					inboundFailed: r.failed
				});
			} catch (err) {
				logger.warn(`inbound replay errored: ${err instanceof Error ? err.message : String(err)}`);
			}
		})();
		else {
			logger.info("inbound auto replay is OFF (replay.auto=false) — pending requests stay in the WAL; run /lark replay to dispatch manually");
			inboundWal.prune();
			status.refreshCounters({
				inboundPending: inboundWal.pendingReplays().length,
				inboundFailed: inboundWal.failedCount()
			});
		}
		logger.info("bridge started (in-process) [HMR-RELOAD-MARKER-2]");
	};
	const stopBridge = async () => {
		if (!lifecycleStarted) return;
		logger.info("stopping bridge…");
		stopModelDefaultPoll();
		await supervisor?.stop();
		supervisor = void 0;
		await outbox.stop();
		await conversations.disposeAll();
		bridge.setStarted(false);
		status.setConn("stopped");
		lifecycleStarted = false;
		logger.info("bridge stopped");
	};
	ctx.tools.register(defineTool({
		name: "lark_send_local_file",
		description: "Send a local file or image to the current or most recently active Feishu chat. caption is sent as a separate text message.",
		parameters: {
			path: {
				type: "string",
				required: true,
				description: "Absolute local path"
			},
			kind: {
				type: "string",
				required: true,
				description: "image（png/jpeg/webp/gif，其他格式如 svg 自动按 file 发送）| file"
			},
			caption: {
				type: "string",
				description: "Optional caption text"
			}
		},
		output: {
			schema: { type: "string" },
			render: (_args, value) => [{
				type: "text",
				text: value
			}]
		},
		async execute(args, exec) {
			const sessionId = exec.agent?.id ?? "";
			const convKeyForWs = bridge.backend?.keyForSessionId?.(sessionId) ?? sessionId;
			const workspaceRoot = convCfg.get(convKeyForWs).workspaceRoot ?? (getCfg().workspaceRoot || process.cwd());
			const { abs, ok: inWorkspace } = resolveInWorkspacePath(args.path, workspaceRoot);
			if (!inWorkspace) return "拒绝: 路径不在工作区内";
			const key = bridge.backend?.keyForSessionId?.(sessionId) ?? (sessionId.startsWith("lark-link:") ? sessionId.slice(10).replace(/:[a-z0-9]{8,}$/, "") : sessionId);
			const route = routeStore.get(key) ?? routeStore.all().sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
			if (!route) return "错误: 无法定位当前飞书会话（还没有任何飞书会话记录；先在飞书里和机器人说一句话）";
			const client = getLarkClient();
			if (!client) return "错误: lark 客户端未就绪";
			const isImage = args.kind === "image" && /\.(png|jpe?g|webp|gif)$/i.test(args.path);
			if (isImage ? !client.uploadImage : !client.uploadFile) return "错误: lark 客户端未就绪";
			let buf;
			try {
				if (statSync(abs).size > 26214400) return "错误: 文件超过 25MB 上限";
				buf = readFileSync(abs);
			} catch (err) {
				return `错误: 读取文件失败 (${err instanceof Error ? err.message : String(err)})`;
			}
			const fileName = args.path.split(/[\\/]/).pop() ?? "file";
			let uploadKey;
			if (isImage) uploadKey = extractUploadKey(await client.uploadImage({ image: buf }), "image_key");
			else uploadKey = extractUploadKey(await client.uploadFile({
				file_type: "file",
				file_name: fileName,
				file: buf
			}), "file_key");
			if (!uploadKey) return "错误: 上传失败";
			await sender.sendFile(route.chatId, uploadKey, isImage ? "image" : "file", threadForKey(route.sessionKey));
			const caption = typeof args.caption === "string" ? args.caption.trim() : "";
			if (caption) await sender.sendText(route.chatId, caption, threadForKey(route.sessionKey));
			return `已发送 ${args.path}${route.sessionKey === key ? "" : ` → 最近活跃飞书会话 ${route.sessionKey}`}`;
		}
	}));
	const userAppCreds = async () => {
		const creds = await resolveCredentials(credStore, getCfg().credentialRef);
		if (!creds) return void 0;
		return creds;
	};
	const delay = (ms) => new Promise((r) => setTimeout(r, ms));
	ctx.tools.register(defineTool({
		name: "lark_send_as_user",
		description: "Send a text message to Feishu as the USER's own account (not the bot identity). Defaults to the current Feishu chat.",
		parameters: {
			text: {
				type: "string",
				required: true,
				description: "消息正文"
			},
			receive: {
				type: "string",
				description: "目标 chat_id 或 open_id；缺省为当前飞书会话"
			},
			receive_type: {
				type: "string",
				description: "chat_id | open_id（默认 chat_id；传 open_id 开头也自动识别）"
			}
		},
		output: {
			schema: { type: "string" },
			render: (_args, value) => [{
				type: "text",
				text: value
			}]
		},
		async execute(args, exec) {
			const app = await userAppCreds();
			if (!app) return "错误: 没有飞书应用凭据，无法续期 user token（先 /lark setup）";
			const ensured = await ensureUserToken({
				store: credStore,
				appId: app.appId,
				appSecret: app.appSecret,
				domain: app.domain
			});
			if (ensured.error) return `错误: ${ensured.error}`;
			let receive = args.receive;
			let receiveType = args.receive_type === "open_id" ? "open_id" : "chat_id";
			if (!receive) {
				const sessionId = exec.agent?.id ?? "";
				const key = bridge.backend?.keyForSessionId?.(sessionId) ?? (sessionId.startsWith("lark-link:") ? sessionId.slice(10).replace(/:[a-z0-9]{8,}$/, "") : sessionId);
				const route = routeStore.get(key) ?? routeStore.all().sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
				if (!route) return "错误: 无法定位当前飞书会话，请显式传 receive";
				receive = route.chatId;
			}
			if (receiveType === "chat_id" && receive.startsWith("ou_")) receiveType = "open_id";
			const r = await sendMessageAsUser({
				accessToken: ensured.token.accessToken,
				receiveIdType: receiveType,
				receiveId: receive,
				text: args.text,
				domain: app.domain
			});
			if (r.error) return `错误: 发送失败 (${r.error})`;
			return `已以本人身份发送 → ${receive}（message_id=${r.messageId}，chat_id=${r.chatId}）`;
		}
	}));
	ctx.tools.register(defineTool({
		name: "lark_authorize_as_user",
		description: "Start Feishu device-code authorization so this plugin can send messages as the user. Returns a link the user opens and approves; the token is saved in the background.",
		parameters: { scopes: {
			type: "string",
			description: "空格分隔的 scope 列表；缺省 im:message im:message.send_as_user im:chat auth:user.id:read"
		} },
		output: {
			schema: { type: "string" },
			render: (_args, value) => [{
				type: "text",
				text: value
			}]
		},
		async execute(args) {
			const app = await userAppCreds();
			if (!app) return "错误: 没有飞书应用凭据（先 /lark setup）";
			const began = await beginDeviceAuth({
				appId: app.appId,
				appSecret: app.appSecret,
				domain: app.domain,
				scopes: typeof args.scopes === "string" && args.scopes.trim() !== "" ? args.scopes.trim().split(/\s+/) : void 0
			});
			if (began.error) return `错误: ${began.error}`;
			(async () => {
				const deadline = Date.now() + began.expiresIn * 1e3;
				while (Date.now() < deadline) {
					await delay(began.interval * 1e3);
					const r = await pollDeviceAuth({
						appId: app.appId,
						appSecret: app.appSecret,
						deviceCode: began.deviceCode,
						domain: app.domain
					});
					if (r.state) {
						await saveUserToken(credStore, r.state);
						logger.info(`lark user token authorized (appId=${maskId(app.appId)})`);
						return;
					}
					if (r.error) {
						logger.warn(`lark user authorization ended: ${r.error}`);
						return;
					}
				}
				logger.warn("lark user authorization device code expired (600s)");
			})().catch((err) => {
				logger.warn(`lark user authorization poller crashed: ${err instanceof Error ? err.message : String(err)}`);
			});
			return `请用户打开链接完成授权（${Math.round(began.expiresIn / 60)} 分钟内有效）：\n${began.verificationUriComplete}\n用户码：${began.userCode}\n点完后令牌会在后台自动保存。`;
		}
	}));
	ctx.tools.register(defineTool({
		name: "lark_config_get",
		description: "Read bridge config (hot-reloadable keys).",
		parameters: {},
		output: {
			schema: { type: "string" },
			render: (_a, v) => [{
				type: "text",
				text: v
			}]
		},
		async execute() {
			return JSON.stringify(getCfg(), null, 2);
		}
	}));
	const commandsCtx = ctx;
	const registerCmd = (name, description, handler, inputHint) => {
		commandsCtx.commands?.register?.({
			name,
			description,
			...inputHint !== void 0 ? { input: { hint: inputHint } } : {},
			handler: async (inv) => ({
				kind: "success",
				text: await handler(inv?.rawInput ?? "")
			})
		});
	};
	const runReplaySubcommand = async (args) => {
		const op = (args[0] ?? "").toLowerCase();
		if (op === "list") {
			const recs = inboundWal.list();
			if (recs.length === 0) return "WAL 为空：没有待补发或失败的入站请求";
			const pending = inboundWal.pendingReplays().length;
			const lines = recs.slice(-20).map((r) => `[${r.state}] ×${r.attempts} ${new Date(r.acceptedAt).toISOString()} ${r.messageId} "${r.text.slice(0, 24)}"`);
			return `WAL 共 ${recs.length} 条（待补发 ${pending} / 失败 ${inboundWal.failedCount()}）：\n` + lines.join("\n");
		}
		if (op === "drop") {
			const id = args[1];
			if (!id) return "用法：/lark replay drop <messageId>（先用 /lark replay list 查看记录）";
			if (!inboundWal.list().some((r) => r.messageId === id)) return `没有 messageId 为 ${id} 的 WAL 记录`;
			inboundWal.remove(id);
			return `已丢弃 ${id}`;
		}
		if (op === "auto") {
			const val = (args[1] ?? "").toLowerCase();
			if (val !== "on" && val !== "off") return `启动自动补发当前：${getCfg().replay.auto ? "开" : "关"}（用法：/lark replay auto on|off）`;
			configStore.update({ replay: { auto: val === "on" } });
			configStore.saveOverrides();
			return `启动自动补发已${val === "on" ? "开启" : "关闭"}（下次启动生效；/lark replay 不受此开关影响）`;
		}
		const r = await runInboundReplay.run();
		status.refreshCounters({
			inboundPending: r.pending,
			inboundFailed: r.failed
		});
		return `补发完成：${r.salvaged} 条从会话日志救回，${r.replayed} 条重新分发，${r.skipped} 条跳过；剩余待补发 ${r.pending}，失败 ${r.failed}`;
	};
	const runLarkSubcommand = async (rawInput) => {
		const tokens = rawInput.trim().split(/\s+/).filter(Boolean);
		const sub = (tokens[0] ?? "").toLowerCase();
		const rest = tokens.slice(1);
		switch (sub) {
			case "status": return formatStatusLine(status.get());
			case "start":
				await startBridge();
				return lifecycleStarted ? "bridge started" : startBlocker ?? "bridge 未启动";
			case "stop":
				await stopBridge();
				return "bridge stopped";
			case "restart":
				await stopBridge();
				await startBridge();
				return lifecycleStarted ? "bridge restarted" : startBlocker ?? "bridge 未启动";
			case "setup": return await runSetup();
			case "uninstall-clean": return await runUninstallClean();
			case "replay": return await runReplaySubcommand(rest);
			default: return "Lark Link 用法：/lark setup | start | stop | restart | status | replay [list|drop <id>|auto on|off] | uninstall-clean";
		}
	};
	registerCmd("lark", "Lark Link bridge — usage: /lark setup|start|stop|restart|status|replay|uninstall-clean", async (rawInput) => runLarkSubcommand(rawInput), "setup|start|stop|restart|status|replay [list|drop <id>|auto on|off]|uninstall-clean");
	if (webServer) ctx.effect(() => webServer.register({
		kind: "exact",
		path: "/plugins/lark-link/action",
		handler: async (req, res) => {
			const r = res;
			try {
				let bodyText = "";
				const rReq = req;
				if (rReq && typeof rReq.on === "function") await new Promise((resolve) => {
					rReq.on("data", (chunk) => {
						bodyText += String(chunk);
					});
					rReq.on("end", () => resolve());
				});
				const body = bodyText ? JSON.parse(bodyText) : {};
				const action = String(body.action ?? "").trim();
				if (action === "updateConfig" && body.config) {
					configStore.update(body.config);
					configStore.saveOverrides();
					r.writeHead(200, {
						"Content-Type": "application/json; charset=utf-8",
						"Cache-Control": "no-store"
					});
					r.end(JSON.stringify({
						ok: true,
						message: "配置已更新"
					}));
					return;
				}
				const msg = await runLarkSubcommand(action);
				r.writeHead(200, {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store"
				});
				r.end(JSON.stringify({
					ok: true,
					message: msg
				}));
			} catch (err) {
				r.writeHead(500, {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store"
				});
				r.end(JSON.stringify({
					ok: false,
					error: String(err?.message ?? err)
				}));
			}
		}
	}), "lark-link: webui action route");
	/**
	* Locate the DSH session log for a bridge session id. Persisted logs live
	* at <DSH_HOME>/sessions/<workspace-dir>/<encoded-session-id>/session.jsonl.zstd
	* where ":" encodes as "~003A" — scan every workspace dir for the match.
	*/
	/** Scan ~/.dsh/sessions for the most recently written lark-link session id. */
	const findLatestLarkSessionId = () => {
		const sessionsRoot = join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "sessions");
		if (!existsSync(sessionsRoot)) return void 0;
		let latest;
		for (const wsDir of readdirSync(sessionsRoot)) {
			const wsPath = join(sessionsRoot, wsDir);
			let entries = [];
			try {
				entries = readdirSync(wsPath);
			} catch {
				continue;
			}
			for (const name of entries) {
				if (!name.includes("lark-link")) continue;
				const zstd = join(join(wsPath, name), "session.jsonl.zstd");
				if (!existsSync(zstd)) continue;
				let mtime = 0;
				try {
					mtime = statSync(zstd).mtimeMs;
				} catch {
					continue;
				}
				if (!latest || mtime > latest.mtime) latest = {
					id: name.replace(/~003A/g, ":"),
					mtime
				};
			}
		}
		return latest?.id;
	};
	const buildSessionExportZip = async (sessionId, diagText, issueMd) => {
		try {
			const services = ctx;
			const persistence = services.get?.("sessionPersistence");
			const query = services.get?.("sessionQuery");
			const files = [];
			let root;
			if (persistence?.readRaw) try {
				root = await persistence.readRaw(sessionId);
			} catch (err) {
				logger.warn(`doctor: sessionPersistence.readRaw failed: ${err instanceof Error ? err.message : String(err)}`);
			}
			else logger.warn("doctor: sessionPersistence service unavailable — falling back to file scan");
			if (root) {
				files.push({
					name: root.filename,
					data: Buffer.from(root.content, "utf8")
				});
				const seen = /* @__PURE__ */ new Set([sessionId]);
				const collect = async (nodes) => {
					for (const node of nodes) {
						const id = node.session.header.id;
						if (seen.has(id)) continue;
						seen.add(id);
						const raw = await persistence?.readRaw?.(id);
						if (raw !== void 0) {
							const safe = id.replace(/[^A-Za-z0-9_-]/g, "_");
							files.push({
								name: `subagents/${safe}/${raw.filename}`,
								data: Buffer.from(raw.content, "utf8")
							});
						}
						await collect(node.descendants ?? []);
					}
				};
				if (query?.traceSession) try {
					await collect((await query.traceSession(sessionId)).descendants);
				} catch (err) {
					logger.warn(`doctor: traceSession failed (subagents skipped): ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			if (files.length === 0) {
				const sessionsRoot = join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "sessions");
				const encoded = sessionId.replace(/:/g, "~003A");
				let zstdPath;
				if (existsSync(sessionsRoot)) for (const wsDir of readdirSync(sessionsRoot)) {
					const candidate = join(sessionsRoot, wsDir, encoded, "session.jsonl.zstd");
					if (existsSync(candidate)) {
						zstdPath = candidate;
						break;
					}
				}
				if (!zstdPath) {
					logger.warn(`doctor: no session log found for ${sessionId} (service + file scan)`);
					return;
				}
				const jsonl = zstdDecompressSync(readFileSync(zstdPath)).toString("utf8");
				logger.info(`doctor: file-scan fallback used: ${zstdPath}`);
				files.push({
					name: "session.jsonl",
					data: Buffer.from(jsonl, "utf8")
				});
			}
			files.push({
				name: "ISSUE.md",
				data: Buffer.from(`# dsh-lark-link-pro 诊断包\n\n${diagText}\n\n${issueMd}\n`, "utf8")
			});
			files.push({
				name: "README.txt",
				data: Buffer.from([
					"本压缩包内容：",
					"- session.jsonl: 当前会话的 DSH session log（与 WebUI 右上角 Session log 下载一致）",
					"- subagents/: 子代理会话日志",
					"- ISSUE.md: 脱敏诊断信息（配置/连接状态/Outbox 等）",
					"",
					"将本包直接发给维护者，或贴 ISSUE.md 给 AI 即可定位问题。"
				].join("\n"), "utf8")
			});
			const { zipSync, strToU8 } = await import("fflate");
			const entries = {};
			for (const f of files) entries[f.name] = strToU8(new TextDecoder().decode(f.data));
			const buf = Buffer.from(zipSync(entries, { level: 6 }));
			logger.info(`doctor: zip built (${files.length} files, ${buf.length} bytes)`);
			return buf;
		} catch (err) {
			logger.warn(`doctor: zip build failed: ${err instanceof Error ? err.message : String(err)}`);
			return;
		}
	};
	const runSetup = async () => {
		const ref = getCfg().credentialRef;
		const envCreds = credentialsFromEnv();
		if (envCreds) {
			await persistCredentials(credStore, ref, envCreds);
			return `凭据已保存（env 手动，appId=${maskId(envCreds.appId)}，domain=${envCreds.domain}）。运行 /lark start 启动。`;
		}
		let qrInfo;
		(async () => {
			const setup = createAuthSetup({
				registerApp: registerAppWithFetch(),
				persist: async (c) => {
					await persistCredentials(credStore, ref, c);
				},
				logger
			});
			try {
				const res = await setup.run({
					onQRCodeReady(info) {
						qrInfo = info;
						QRCode.toBuffer(info.url, {
							type: "png",
							margin: 1,
							width: 256
						}).then((png) => {
							activeQr = {
								png,
								expireAt: Date.now() + info.expireIn * 1e3
							};
						}).catch((e) => logger.warn(`qr png failed: ${e instanceof Error ? e.message : String(e)}`));
						try {
							qrcode.generate(info.url, { small: true }, (qr) => console.log(`\n${qr}`));
						} catch {}
					},
					onStatusChange: (s) => logger.info(`setup: ${s}`)
				});
				logger.info(`setup complete: appId=${res.appId} domain=${res.domain}`);
				activeQr = void 0;
			} catch (err) {
				logger.warn(`setup background failed: ${err instanceof Error ? err.message : String(err)}`);
				activeQr = void 0;
			}
		})();
		const deadline = Date.now() + 3e4;
		while (!qrInfo && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
		if (!qrInfo) return "扫码流程未在 30s 内就绪。可改用手动通道：设 DSH_LARK_APP_ID + DSH_LARK_APP_SECRET 后再 /lark setup。";
		console.log(`飞书授权二维码链接: ${qrInfo.url}（${qrInfo.expireIn} 秒后过期）`);
		return [
			"📱 飞书授权二维码已生成 —— 见左侧 🪶 Lark 面板（或终端），手机飞书扫码确认。",
			"",
			`二维码 ${qrInfo.expireIn} 秒后过期。扫码后凭据在后台写入，运行 /lark start 启动。`,
			`备用链接（手机浏览器打开）：${qrInfo.url}`,
			"看不到二维码？终端也打印了；或用 DSH_LARK_APP_ID/SECRET 手动通道。"
		].join("\n");
	};
	const runUninstallClean = async () => {
		await stopBridge();
		const ref = getCfg().credentialRef;
		await clearCredentials(credStore, ref);
		larkClient = void 0;
		for (const f of [
			"config.json",
			"routes.json",
			"dedupe.jsonl",
			"conn-history.jsonl",
			"status.json",
			"runtime-overrides.json"
		]) try {
			rmSync(join(dir, f), { force: true });
		} catch {}
		try {
			rmSync(join(dir, "outbox"), {
				recursive: true,
				force: true
			});
		} catch {}
		try {
			rmSync(join(dir, "inbound-wal"), {
				recursive: true,
				force: true
			});
		} catch {}
		return `已清除凭据（ref=${ref}）并清理状态目录 ${dir}。重新使用请运行 /lark setup。`;
	};
	try {
		ctx.systemPrompt?.section?.({
			priority: 200,
			section: () => ({
				role: "system",
				content: [
					"你正在通过飞书/Lark 桥接与用户对话。",
					"可用工具: lark_send_local_file（发送本地文件到当前飞书会话）、lark_config_get（读取桥配置）。",
					"回复要简洁；长输出会自动流式呈现给用户。"
				].join("\n")
			})
		});
	} catch {}
	ctx.effect(() => {
		startBridge();
		const stopMediaSweeper = startMediaSweeper({
			mediaDir: join(getCfg().attachments.dir.trim() || join(tmpdir(), "dsh-lark-link-pro", "inbound"), "media"),
			retentionHours: () => getCfg().attachments.retentionHours,
			logger
		});
		const sweep = setInterval(() => {
			if (conversations.sweep() > 0) status.refreshCounters({
				outboxPending: outbox.pendingCount(),
				outboxFailed: outbox.failedCount(),
				inboundPending: inboundWal.pendingReplays().length,
				inboundFailed: inboundWal.failedCount()
			});
		}, 6e4);
		sweep.unref?.();
		return async () => {
			clearInterval(sweep);
			stopMediaSweeper();
			await stopBridge();
		};
	});
}
//#endregion
export { apply, inject, name, stateDir };
