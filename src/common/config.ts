import { dirname, join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
		return void 0;
	}
	const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
	try {
		return JSON.parse(text);
	} catch (err) {
		logger?.warn?.(`配置文件不是合法 JSON，已忽略：${file}（${String(err?.message ?? err)}）`);
		return void 0;
	}
}
const DEFAULT_CONFIG = {
	credentialRef: "LARK_LINK_APP",
	groupPolicy: "open",
	groupKeywords: ["lark", "小斯"],
	alsoOnReply: true,
	// 1.0.12: /fulltext on|off 的全局开关（默认关闭 = 完成卡只给 300 字摘要 + 「看全文」）。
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
	// 1.0.20: 固定话题（方案③）兼容开关。默认 false = 只有 /sessions 点「在话题中打开」建过的话题才分会话；
	// 置 true 恢复 1.0.15 语义（单聊里任意 rootId 都当话题）；群聊与「在话题中打开」都不受它影响。
	p2pThreadSessions: false,
	workspaceRoot: "",
	// 1.0.14: "" = 跟随 DSH 桌面端默认预设（agentPresets.defaultId）
	agentPreset: "",
	permissionMode: "danger-full-access",
	replay: {
		auto: true,
		retentionMinutes: 30,
		maxAttempts: 2
	},
	// 自更新版本源与安装 registry：默认走公开 npm registry。
	// 可用环境变量 DSH_LARK_UPDATE_REGISTRY / DSH_LARK_INSTALL_REGISTRY
	// 或 runtime-overrides.json 里的同名键覆盖，无需重启。
	updateRegistry: "https://registry.npmjs.org/",
	// 安装用 registry：默认公开 npm registry，能同时解析本包与公共 scoped 包。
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
	for (const raw of [override, configured, dshDefaultAgentPreset(presets)]) {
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
export { HOT_RELOADABLE, autoReplayEnabled, buildHotReloadPatch, createConfigStore, dshDefaultAgentPreset, normalizeAgentPreset, readJsonFileLoose, resolveAgentPresetId };
