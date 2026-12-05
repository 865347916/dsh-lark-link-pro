import { HOT_RELOADABLE, autoReplayEnabled, buildHotReloadPatch, createConfigStore, dshDefaultAgentPreset, normalizeAgentPreset, readJsonFileLoose, resolveAgentPresetId } from "./common/config";
import { createDshAdapter, textOf } from "./sessions/dsh-adapter";
import { createMemoryDshBackend } from "./sessions/dsh-session-backend";
import { bridgeCommandName, createCommandRouter } from "./application/command-router";
import { createConversationManager } from "./sessions/conversation-manager";
import { createConversationConfigStore } from "./sessions/conversation-config";
import { extractTitleFromEvents, listWorkspaceSessions } from "./sessions/workspace-sessions";
import { extractFirstPromptFromEvents, readFirstPromptFromDisk } from "./sessions/session-first-prompt";
import { createOutbox } from "./outbound/outbox";
import { createCardKitStream, createEventForwarder } from "./outbound/event-forwarder";
import { createRouteStore } from "./outbound/outbound-router";
import { createTransport, extractUploadKey } from "./inbound/transport";
import { createConnectionSupervisor } from "./inbound/connection-supervisor";
import { createMissedCompensation } from "./inbound/missed-compensation";
import { createGroupTrigger } from "./inbound/group-trigger";
import { createBridgeContext } from "./application/bridge-context";
import { createMessageHandler } from "./application/message-handler";
import { startMediaSweeper } from "./application/media-retention";
import { formatStatusLine, statusDetailLines } from "./application/status-formatter";
import { createDiagnosticsService } from "./application/diagnostics-service";
import { createStatusStore } from "./common/connection-status";
import { dshService, inactiveCtxNotice, isInactiveCtxError } from "./common/inactive-ctx";
import { createLogger } from "./common/logger";
import { createLogFile, logDayKey } from "./common/log-file";
import { chatIdOfKey, isSubagentSession, isThreadKey, modelSwitchReceipt, pickLatestRouteChatId, sessionIdentityLabel, threadRootOfKey, threadSessionKey } from "./common/session-routing";
import { createDedupeStore } from "./common/dedupe-store";
import { createChatActivity } from "./common/chat-activity";
import { createInboundWal } from "./inbound/inbound-wal";
import { createReplaySalvage } from "./inbound/replay-salvage";
import { createReplayRunner } from "./inbound/replay-runner";
import { createQuotaGovernor } from "./common/quota-governor";
import { buildSessionResumedCard, buildTaskBoardCard, shotPowerShell, turnEndCard } from "./presentation/task-cards";
import { AGENT_PRESETS, PERMISSION_PRESETS, STEER_NOTICE, button, createQuestionPager, createTurnCardSync, helpCard, looksLikeMarkdown, markdownCard, modeCard, modelCard, permissionCard, promptModeFor, questionAnsweredCard, questionCard, questionCardElements, questionFormValues, questionStaticElements, resumeCard, selectStaticValue, sessionStatusLabel, sessionsCard, shortSid, statusCard, summarizeAnswers, withButtons, withSessionKey } from "./presentation/cards";
import { createTaskCardSyncer } from "./outbound/task-card-syncer";
import { buildThreadTodoCard, collectThreadTodos, createRootSummarySender, createRoutePickStore, pickRouteCandidates, relativeTimeText, routeCandidateLabel, routeCandidateUsable, shouldOfferRoutePick, threadOpenUrl } from "./outbound/root-summary";
import { sendToChat } from "./outbound/thread-sender";
import { createAgentErrorNotifier } from "./application/agent-error-notice";
import { buildLarkClient, clearCredentials, persistCredentials, resolveCredentials } from "./host/lark-client";
import { createAuthSetup, registerAppWithFetch } from "./host/auth-setup";
import { beginDeviceAuth, ensureUserToken, pollDeviceAuth, saveUserToken, sendMessageAsUser } from "./host/user-token";
import { isAbsoluteAny, resolveInWorkspacePath, resolveWorkspaceTarget } from "./common/paths";
import * as qrcode from "qrcode-terminal";
import QRCode from "qrcode";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { zstdDecompressSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { createUpdateService } from "./update/update";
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
	if (!text) return { ok: true, days: 0 };
	if (!/^\d+$/.test(text)) return { ok: false, days: 0 };
	const n = Number(text);
	if (!Number.isInteger(n) || n < 1 || n > 14) return { ok: false, days: 0 };
	return { ok: true, days: n };
}
/**
* 1.0.12: `/fulltext` 参数解析——空参回当前状态与用法，on/off 切换，其余回用法。
*/
function parseFullTextArg(raw) {
	const text = String(raw ?? "").trim().toLowerCase();
	if (!text) return { kind: "status" };
	if (text === "on") return { kind: "set", enabled: true };
	if (text === "off") return { kind: "set", enabled: false };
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
	try { sidRaw = decodeURIComponent(sidRaw); } catch {}
	return { sid: sidRaw, turn };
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
	return { sid, turn, hit, text };
}

/**
* 1.0.10: 有挂起提问时这条入站文本算什么——命令照常走命令，空白照常走 agent，其余才当成这次提问的答案。
* 回执与日志都在这里拼：回执只截题干 30 字 / 答案 60 字，日志只带 qid、不带答案原文。
*/
function inboundAnswerPlan(pending, text) {
	const raw = String(text ?? "").trim();
	if (!pending || raw === "") return { kind: "pass", text: raw, command: "", receipt: "", log: "" };
	const command = bridgeCommandName(raw);
	if (command) return { kind: "command", text: raw, command, receipt: "", log: "" };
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
	// 1.0.15: reply 也落进同一个 chat（一个单聊里可能有多个话题，按 chatId 记账即可）。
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
		best = { key, threadMessageId: route.threadMessageId, updatedAt: route.updatedAt ?? 0 };
	}
	return best ? { key: best.key, threadMessageId: best.threadMessageId } : void 0;
}
/**
* 1.0.20 出站落点: 会话键优先；命中主窗口键/群聊键（没有话题根）时按设计留在顶层；
* 会话键反查为空（或键是话题键却丢了根）再按会话 id 兜底找已登记话题。都没有返回空落点。
*/
function resolveThreadRoute(sessionId, keyOf, routeOf, topicOf) {
	const key = keyOf?.(sessionId) || "";
	const route = key ? routeOf?.(key) : void 0;
	if (route?.threadMessageId) return { key, chatId: route.chatId ?? "", threadMessageId: route.threadMessageId, quoteMessageId: route.quoteMessageId ?? "" };
	if (key && route && !isThreadKey(key)) return { key, chatId: route.chatId ?? "", threadMessageId: "", quoteMessageId: route.quoteMessageId ?? "" };
	const hit = topicOf?.(sessionId);
	if (hit) {
		const hitRoute = routeOf?.(hit.key);
		return { key: hit.key, chatId: hitRoute?.chatId ?? "", threadMessageId: hit.threadMessageId, quoteMessageId: "" };
	}
	return { key, chatId: route?.chatId ?? "", threadMessageId: "", quoteMessageId: route?.quoteMessageId ?? "" };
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
		try { title = String(deps?.liveTitle?.(sid) ?? "").trim(); } catch { title = ""; }
		if (!title) {
			// 每级独立超时：sqlite / 磁盘扫描读不到也不让选择卡一直等（Promise.all 里单个卡住会拖住整张卡）。
			source = "prompt";
			try {
				const inspected = await withTimeout(deps?.persistence?.inspect?.(sid), ROUTE_PICK_TIMEOUT_MS.prompt);
				title = String(extractFirstPromptFromEvents(inspected?.events)?.text ?? "").trim();
			} catch (err) { failure(sid, "prompt", err); }
			if (!title) {
				source = "title";
				try {
					const r = await withTimeout(deps?.query?.readTitle?.(sid), ROUTE_PICK_TIMEOUT_MS.title);
					title = (typeof r === "string" ? r : String(r?.title ?? "")).trim();
				} catch (err) { failure(sid, "title", err); }
			}
			if (!title) {
				source = "disk";
				try {
					const hit = await withTimeout(readFirstPromptFromDisk({ sessionsRoot: deps?.sessionsRoot, sessionId: sid, logger }), ROUTE_PICK_TIMEOUT_MS.disk);
					title = String(hit?.text ?? "").trim();
				} catch (err) { failure(sid, "disk", err); }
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
	// 1.0.29: 启动打一行版本，现场一眼看出装的是哪版（热更新后旧进程不重启仍是旧版本）。
	logger.info("bridge version " + (readPackageVersion(pluginRootDir()) || (typeof __PKG_VERSION__ === "string" ? __PKG_VERSION__ : "")) + " loaded");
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
		return void 0;
	};
	/**
	* 安装用 registry（与 check 用的 updateRegistry 分开）：空 = 不传 --registry，pnpm
	* 沿用 profile 目录 .npmrc 或全局默认。取值顺序：DSH_LARK_INSTALL_REGISTRY 环境变量 →
	* runtime-overrides.json 里的 installRegistry → 配置默认值（默认空）。
	*/
	const installRegistryFromFile = () => {
		const value = readJsonFileLoose(configStore.path(), logger)?.installRegistry;
		if (typeof value === "string" && value.trim()) return value.trim();
		return void 0;
	};
	const getInstallRegistry = () => process.env.DSH_LARK_INSTALL_REGISTRY?.trim() || installRegistryFromFile() || getCfg().installRegistry || "";
	const updateService = createUpdateService({
		packageName: name,
		pluginDir: pluginRootDir(),
		stateDir: dir,
		currentVersion: readPackageVersion(pluginRootDir()) || (typeof __PKG_VERSION__ === "string" ? __PKG_VERSION__ : ""),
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
		logger,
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
	// 1.0.10: 每个 chat 的「最新消息」序号，用来判断轮次卡/提问卡是否已被顶到上面。
	const chatActivity = createChatActivity();
	// 1.0.17: 走不抛错查找——失联实例上 ctx.credentials 属性访问会抛 inactive context。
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
					const method = String(req?.method ?? "GET").toUpperCase();
					if (method === "GET") {
						// 1.0.12 修复：?refresh=1 必须强制查询（绕过 10 分钟缓存）；普通 GET 只回状态、不联网。
						const refresh = String(req?.url ?? "").includes("refresh=1");
						send(200, refresh ? await updateService.check(true) : updateService.getState());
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
			// 1.0.20: rootId 命中本地登记才算话题内；否则是用户手动引用回复，答复落回被引用那条消息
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
		/**
		* 1.0.5: CardKit 建卡 + 投递，返回可原地更新的句柄；CardKit 不可用时回退成普通发卡。
		*/
		async sendCardUpdatable(chatId, card, thread) {
			const client = getLarkClient();
			const payload = withSessionKey(card, thread?.sessionKey);
			// 1.0.20: 引用回复要落到被引用消息上，CardKit 投递只支持话题根 → 这种情况走普通发卡
			const quote = threadsOn() ? thread?.quoteMessageId ?? "" : "";
			if (!quote && client?.cardkitCreateCard && client?.cardkitDeliverCard) {
				const created = await client.cardkitCreateCard({ type: "card_json", data: JSON.stringify(payload) });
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
				// 1.0.20: 补拉回来的消息也要带 root/thread，补偿重投才能还原话题归属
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
	// ── 飞书审批卡：tools/pre-execute 闸门（危险操作需在飞书点「允许」）────────────
	const approvalPending = /* @__PURE__ */ new Map();
	const APPROVAL_TIMEOUT_MS = 3e5;
	let approvalSeq = 0;
	const APPROVAL_SHELL_NAMES = /* @__PURE__ */ new Set(["pwsh", "bash", "shell", "terminal", "run_terminal_cmd", "run_shell_command", "execute_command"]);
	const APPROVAL_WRITE_NAMES = /* @__PURE__ */ new Set(["write", "edit", "multi_edit", "apply_patch", "str_replace_editor", "create_file", "write_file", "delete_file", "remove_file", "delete", "remove"]);
	const APPROVAL_DANGER_CMD = /\b(?:rm\s+-r|rmdir|Remove-Item|rd\s+\/s|del\s+\/|format\s+[a-z]:|diskpart|shutdown|Stop-Computer|reg\s+delete|git\s+push|npm\s+publish|pnpm\s+publish|sc\s+delete|taskkill\s+\/f)\b/i;
	const APPROVAL_PROTECTED_PATH = /(?:^|[\\/])(?:Windows|System32)(?:[\\/]|$)|^[a-z]:\\Pro(?:[\\/]|$)/i;
	const APPROVAL_WRITE_VERB = /(?:>|>>|\bcopy\b|\bmove\b|\bren\b|\bSet-Content\b|\bOut-File\b|\bRemove-Item\b|\bdel\b|\bNew-Item\b|\bmkdir\b|\brmdir\b)/i;
	const approvalTextOf = (exec) => {
		const args = exec?.arguments;
		if (typeof args === "string") return args;
		if (!args || typeof args !== "object") return "";
		const parts = [];
		for (const k of ["command", "script", "cmd", "code"]) if (typeof args[k] === "string") parts.push(args[k]);
		if (!parts.length) {
			try {
				return JSON.stringify(args);
			} catch {
				return "";
			}
		}
		return parts.join("\n");
	};
	const approvalPathOf = (args) => {
		if (!args || typeof args !== "object") return "";
		for (const k of ["path", "file_path", "filePath", "target", "destination", "filename"]) if (typeof args[k] === "string") return args[k];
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
		const body = `**工具**：\`${entry.tool}\`\n**会话**：${entry.sessionKey}\n**命令/参数**：\n\`\`\`\n${detail.slice(0, 700)}\n\`\`\``;
		const elements = [{ tag: "markdown", content: body }];
		if (status === "pending") elements.push({
			tag: "column_set",
			flex_mode: "flow",
			columns: [
				{ tag: "column", width: "auto", elements: [button("✅ 允许", { op: `approval:allow:${entry.id}` }, "primary")] },
				{ tag: "column", width: "auto", elements: [button("❌ 拒绝", { op: `approval:deny:${entry.id}` }, "danger")] }
			]
		});
		return {
			schema: "2.0",
			config: { update_multi: true, streaming_mode: false },
			header: { title: { tag: "plain_text", content: title } },
			body: { elements }
		};
	};
	const deliverApprovalCard = async (chatId, card, thread) => {
		const client = getLarkClient();
		const payload = withSessionKey(card, thread?.sessionKey);
		if (client?.cardkitCreateCard && client?.cardkitDeliverCard) {
			try {
				const created = await client.cardkitCreateCard({ type: "card_json", data: JSON.stringify(payload) });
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
		}
		await sender.sendCard(chatId, payload, thread);
		return void 0;
	};
	const patchApprovalCard = async (cardId, card, sequence) => {
		const client = getLarkClient();
		if (!cardId || !client?.cardkitUpdateCard) return;
		try {
			await client.cardkitUpdateCard(cardId, { card: { type: "card_json", data: JSON.stringify(card) }, sequence, uuid: randomUUID() });
		} catch (err) {
			logger.warn(`approval card update failed for ${cardId}: ${String(err)}`);
		}
	};
	const sessionIdOfExec = (exec) => {
		const ag = exec?.agent;
		if (!ag) return "";
		for (const v of [ag.session?.id, ag.sessionId, ag.id]) if (typeof v === "string" && v !== "") return v;
		return "";
	};
	const approvalRouteForExec = (exec) => {
		const sid = sessionIdOfExec(exec);
		if (sid === "") return void 0;
		// 1.0.20: 会话键反查为空时按会话 id 兜底找已登记话题；仍没有可投递的 chat 就不发审批卡。
		const landed = resolveThreadFor(sid);
		if (!landed.chatId) return void 0;
		return { key: landed.key, chatId: landed.chatId, threadMessageId: threadsOn() ? landed.threadMessageId : "" };
	};
	const askInFeishu = (exec, route) => new Promise((resolve) => {
		const id = `ap${Date.now().toString(36)}${(++approvalSeq).toString(36)}`;
		const thread = { sessionKey: route.key, threadMessageId: route.threadMessageId };
		const entry = { id, tool: String(exec?.name ?? ""), detail: approvalTextOf(exec), sessionKey: route.key, chatId: route.chatId, cardId: void 0, sequence: 0 };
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
		approvalPending.set(id, { resolve, timer, entry, chatId: route.chatId });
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
			const reason = verdict === "deny-timeout" ? "飞书审批 5 分钟内未确认，已按拒绝处理" : verdict === "deny-aborted" ? "操作在等待飞书确认时被中断" : verdict === "deny-send-failed" ? "飞书审批卡发送失败，已按拒绝处理" : "用户在飞书中拒绝了该操作";
			return { kind: "deny", reason };
		} catch (err) {
			logger.warn(`approval gate failed: ${String(err)}`);
			return next();
		}
	});
	const outbox = createOutbox({
		dir: join(dir, "outbox"),
		sender: { async deliver(env, payload) {
			const chatId = env.route.chatId;
			// 1.0.15: route 带着话题根话题就 reply 进去（群聊/主窗口命令的 threadMessageId 为空 → 顶层发）。
			// 1.0.20: quoteMessageId 是未登记 root 的引用回复目标，同样要跟着 route 一起重试。
			const thread = {
				sessionKey: env.route.sessionKey,
				threadMessageId: env.route.threadMessageId,
				quoteMessageId: env.route.quoteMessageId
			};
			try {
				if (payload.kind === "text") {
					if (payload.card !== void 0) await sender.sendCard(chatId, payload.card, thread);
					else await sender.sendText(chatId, payload.text, thread);
				} else if (payload.kind === "card") await sender.sendCard(chatId, payload.card, thread);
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
		return void 0;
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
			// 1.0.20: 会话键反查为空时按会话 id 兜底找已登记话题（群聊/主窗口仍走顶层）。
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
	const sessionLastError = new Map();
	const watchTurnEnd = new Map();
	const sessionsCardByCk = new Map();
	const rememberSessionsCard = (entry) => {
		sessionsCardByCk.set(entry.ck, entry);
		while (sessionsCardByCk.size > 50) sessionsCardByCk.delete(sessionsCardByCk.keys().next().value);
	};
	// 1.0.19: 卡片回调的会话类型只看卡片自带的会话键（sk / ck），不再用 chatId 猜——
	// 飞书单聊的 chat_id 同样是 oc_ 开头，曾把单聊判成群聊，切换写进 group: 键、消息仍走 dm: 键。
	const cardChatTypeFor = (cardKey, chatId, ck) => {
		if (cardKey) return cardKey.startsWith("group:") ? "group" : "p2p";
		const cached = ck ? sessionsCardByCk.get(ck) : void 0;
		if (cached?.key) return cached.key.startsWith("group:") ? "group" : "p2p";
		const latest = routeStore.all().filter((r) => r.chatId === chatId).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
		return latest?.chatType === "group" ? "group" : "p2p";
	};
	const sendSessionsCard = async (chatId, key, items, currentSessionId, all, resultLine, thread) => {
		const ck = randomUUID().replace(/-/g, "").slice(0, 10);
		const data = await sessionsCardData(key);
		// 1.0.20: 话题内发的卡只显示「本话题固定连接」，不列其他会话、不给切换入口
		const inThread = isThreadKey(key);
		const card = withSessionKey(sessionsCard(items, currentSessionId, void 0, all, { ...data, ck, resultLine, inThread }), key);
		const client = getLarkClient();
		if (client?.cardkitCreateCard && client?.cardkitDeliverCard) {
			try {
				const created = await client.cardkitCreateCard({ type: "card_json", data: JSON.stringify(card) });
				const cardId = created?.card_id ?? created?.data?.card_id;
				if (cardId) {
					await client.cardkitDeliverCard({
						chatId,
						cardId,
						threadMessageId: threadsOn() ? thread?.threadMessageId ?? "" : ""
					});
					rememberSessionsCard({ ck, cardId, sequence: 0, chatId, key, all });
					return { ck, cardId };
				}
				logger.warn("sessions card: cardkit create returned no card_id");
			} catch (err) {
				logger.warn(`sessions card via cardkit failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		await sender.sendCard(chatId, withSessionKey(sessionsCard(items, currentSessionId, void 0, all, { ...data, resultLine, inThread }), key), thread);
		return {};
	};
	const updateSessionsCard = async (entry, items, currentSessionId, resultLine) => {
		const client = getLarkClient();
		if (!entry?.cardId || !client?.cardkitUpdateCard) return false;
		entry.sequence = (entry.sequence ?? 0) + 1;
		const data = await sessionsCardData(entry.key);
		// 1.0.19: 刷新卡也要打 sk，否则刷新一次后按钮/下拉回调就丢了会话键。
		// 1.0.20: 话题内的卡刷新后仍然只显示固定连接那一块
		const card = withSessionKey(sessionsCard(items, currentSessionId, void 0, entry.all, { ...data, ck: entry.ck, resultLine, inThread: isThreadKey(entry.key) }), entry.key);
		try {
			await client.cardkitUpdateCard(entry.cardId, { card: { type: "card_json", data: JSON.stringify(card) }, sequence: entry.sequence, uuid: randomUUID() });
			return true;
		} catch (err) {
			logger.warn(`sessions card update failed for ${entry.cardId}: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
	};
	const sessionsCardItems = async (all, currentSessionId) => listDshSessions(all ? 10 : 8, currentSessionId);
	// 1.0.18: 模型列表只组装一份——/model 卡与 /sessions 卡的下拉框共用。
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
		const current = mine.provider && mine.model ? {
			provider: mine.provider,
			model: mine.model
		} : admService?.currentSelection?.() ?? {};
		return {
			current,
			permission: getCfg().permissionMode,
			modelGroups: await modelGroupsFor()
		};
	};
	const turnStartAt = new Map();
	const lastTextBySession = new Map();
	ctx.on?.("session/event", (session, event) => {
		try {
			const sid = session?.id;
			if (!sid) return;
			// 1.0.12: 子代理会话不写全文缓存——否则子代理消息会把上限挤满，主会话的「看全文」落空。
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
			sessionLastError.set(sid, (reason.kind === "error" || reason.error) ? (reason.error?.message || "出错") : void 0);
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
				// 1.0.20: 轮次结束通知卡跟着会话走（会话键反查为空时按会话 id 兜底找已登记话题）。
				const watchThread = resolveThreadFor(sid);
				sender.sendCard(watch.chatId, turnEndCard({
					title: watch.title,
					sessionId: sid,
					label,
					durationMs,
					text: lastTextBySession.get(sid),
					fullText: getCfg().fullText === true,
					turn,
					// 入口渲染与投递落点用同一套判定（threadMessageId 与下面 sendCard 完全一致）。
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
			const timer = setTimeout(() => ctl.abort(), 4e3); timer.unref?.();
			try {
				const sc = ctx.get?.("sessionController");
				let state; try { state = await sc?.state?.({ sessionId }, ctl.signal); } catch { state = void 0; }
				let title; try {
					const sess = ctx.get?.("sessions")?.get?.(sessionId);
					if (sess) title = ctx.get?.("sessionTitle")?.get?.(sess)?.title;
					if (!title && ctx.get?.("sessionQuery")?.readTitle) title = (await ctx.get("sessionQuery").readTitle(sessionId))?.title;
				} catch {}
				let cwd; try {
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
			} finally { clearTimeout(timer); }
		} catch { return { sessionId }; }
	};
	// 1.0.7: sessionId → 飞书 chatId（绑定的优先；未绑定回落到最近活跃 route，与提问卡同一规则）。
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
		return void 0;
	};
	// 会话类型（轮次卡/结束卡要不要给「新建话题」入口）：群聊键 group:<chatId>；主窗口 dm:<chatId>
	// 和话题键 dm:<chatId>:r:<root> 都是单聊。反查不到会话键时按该 chatId 最新的 route 判，最后默认单聊。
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
		const title = s ? quickSessionTitle(s) : "";
		return `${(title || "会话").slice(0, 24)} · ${s ? shortSid(s) : "—"}`;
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
	// 1.0.5: 轮次卡状态机（独立于 forwarder 的监听，不受空闲回收影响）。
	const turnCardSync = createTurnCardSync({
		activity: chatActivity,
		thresholdMs: 12e4,
		logger,
		fullText: () => getCfg().fullText === true,
		chatFor: chatIdForSession,
		titleFor: quickSessionTitle,
		// 1.0.15: 轮次卡按会话键打 sk、按话题根投递（群聊返回空串 → 老行为）。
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
			// 1.0.20: 回落卡与轮次卡同一落点（会话键反查为空时按会话 id 兜底找已登记话题）。
			const fbThread = resolveThreadFor(opts.sid);
			sender.sendCard(chatId, turnEndCard({
				title: opts.title,
				sessionId: opts.sid,
				label: opts.label,
				durationMs: opts.durationMs,
				text: opts.text,
				fullText: getCfg().fullText === true,
				turn: opts.turn,
				// 入口渲染与投递落点用同一套判定（threadMessageId 与下面 sendCard 完全一致）。
				chatId,
				threadMessageId: threadsOn() ? fbThread.threadMessageId : "",
				chatType: chatTypeForSession(opts.sid)
			}), {
				sessionKey: fbThread.key,
				threadMessageId: threadsOn() ? fbThread.threadMessageId : ""
			}).catch(() => void 0);
		}
	});
	// 1.0.6: 独立提问卡（没有轮次卡可嵌时）——一次提问的多题合成一张可切换的卡。
	const questionPager = createQuestionPager({
		activity: chatActivity,
		logger,
		api: {
			createCard: async (chatId, card, thread) => {
				const entry = await sender.sendCardUpdatable(chatId, card, thread);
				return { cardId: entry?.cardId, sequence: entry?.sequence ?? 0 };
			},
			updateCard: async (cardId, body) => {
				const client = getLarkClient();
				if (!client?.cardkitUpdateCard) throw new Error("cardkit unavailable");
				return client.cardkitUpdateCard(cardId, body);
			}
		}
	});
	// 1.0.5: 独立的全局 session/event 订阅。网页上对已绑定会话发起的轮次也能建卡/更新；
	// 飞书入站消息发起的轮次照旧由 forwarder 推送，这里识别后跳过，避免重复。
	ctx.on?.("session/event", (session, event) => {
		try {
			const sid = session?.id;
			if (!sid || !event) return;
			if (isSubagentSession(session)) return;
			if (event.type === "turn/start") turnCardSync.onTurnStart(sid, event);
			else if (event.type === "assistant/message") turnCardSync.onAssistantMessage(sid, textOf(event.data?.message?.content) || event.text || "", event.data?.turn);
			else if (event.type === "turn/end") turnCardSync.onTurnEnd(sid, event);
			// 1.0.31: GUI 轮次不经过 forwarder（onDelivered 不触发），这里按会话反查话题键补刷活跃时间。
			if (event.type === "assistant/message" || event.type === "turn/end") {
				const hit = pickTopicKeyForSession(sid, convCfg.keys(), (k) => convCfg.get(k).activeSessionId, (k) => routeStore.get(k));
				if (hit) routeStore.touch(hit.key);
			}
		} catch (err) {
			logger.warn(`turn card sync failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	});
	// 1.0.5: 提问卡原地收尾（独立卡改为「已回答」，嵌在轮次卡里的让轮次卡回到运行中态并留答复记录）。
	const settleQuestionCard = (pending, note) => {
		logger.info(`question settled: qid=${pending?.questionId ?? "?"} via=${/网页/.test(String(note ?? "")) ? "web" : "feishu"}`);
		if (!pending) return;
		// 1.0.6: 嵌在轮次卡里 / 合并成一张独立卡的题，只标记该题并原地刷新那张卡。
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
		const card = questionAnsweredCard(pending.q ?? { question: "", id: pending.questionId }, note);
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
		if (!model) {
			try {
				const sel = ctx.get?.("agents")?.get?.(sessionId)?.model?.current?.();
				if (sel?.provider && sel?.model) model = `${sel.provider}/${sel.model}`;
			} catch {}
		}
		if (!permission) {
			try {
				const sess = ctx.get?.("sessions")?.get?.(sessionId);
				if (sess) permission = ctx.get?.("permissionPresets")?.current?.(sess) ?? "";
			} catch {}
		}
		const preset = PERMISSION_PRESETS.find((p) => p.id === permission);
		return { model, permission: permission ? (preset?.label ?? permission) : "" };
	};
	const listDshSessions = async (limit = 8, keepId, maxAgeMs) => {
		const ctl = new AbortController();
		const timer = setTimeout(() => ctl.abort(), 4e3); timer.unref?.();
		try {
			const sc = ctx.get?.("sessionController");
			if (!sc?.list) return [];
			const res = await sc.list({}, ctl.signal);
			const all = (Array.isArray(res?.items) ? res.items : []).filter((x) => x && x.origin !== "subagent");
			const fresh = maxAgeMs ? all.filter((x) => Date.now() - (x.updatedAt ?? 0) <= maxAgeMs) : all;
			let top = fresh.slice(0, limit);
			if (keepId && !top.some((x) => x.sessionId === keepId)) {
				const keep = all.find((x) => x.sessionId === keepId);
				if (keep) top = top.slice(0, Math.max(0, limit - 1)).concat([keep]);
			}
			const liveSessions = ctx.get?.("sessions");
			const titleService = ctx.get?.("sessionTitle");
			const query = ctx.get?.("sessionQuery");
			const out = await Promise.all(top.map(async (x) => {
				let st; try { st = await sc.state({ sessionId: x.sessionId }, ctl.signal); } catch { st = void 0; }
				let title; try {
					const sess = liveSessions?.get?.(x.sessionId);
					if (sess) title = titleService?.get?.(sess)?.title;
					if (!title && query?.readTitle) title = (await query.readTitle(x.sessionId))?.title;
				} catch {}
				const mp = await sessionModelPermission(sc, x.sessionId, ctl.signal);
				return { sessionId: x.sessionId, updatedAt: x.updatedAt, cwd: x.cwd, running: x.running, status: sessionStatusLabel(st, sessionLastError.get(x.sessionId)), title, model: mp.model, permission: mp.permission };
			}));
			return out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
		} finally { clearTimeout(timer); }
	};
	const promptSessionInto = async (sid, text, chatId) => {
		const sc = ctx.get?.("sessionController");
		if (!sc?.prompt) throw new Error("当前 DSH 不支持直接发消息");
		const before = await describeSession(sid);
		// 1.0.8: 在跑 → steer 插进当前轮；空闲 → queue 排下一轮（与飞书入站同一策略）。
		const mode = promptModeFor(before);
		await sc.prompt({ requestId: randomUUID(), sessionId: sid, mode, content: [{ type: "text", text }] }, new AbortController().signal);
		// steer 不产生 turn/start，notePrompt 只会留下一条没人消费的「prompt 轮次」标记，所以只在 queue 时记。
		if (mode === "steer") sender.sendText(chatId, STEER_NOTICE, threadForKey(bridge.backend?.keyForSessionId?.(sid) ?? "")).catch(() => void 0);
		else turnCardSync.notePrompt(sid, chatId);
		return before;
	};
	// 1.0.8: 统一的「停止只中止当前轮、不清排队消息」，/stop、会话列表停止、轮次卡停止共用。
	const cancelSessionTurn = async (sid) => {
		try {
			const sc = ctx.get?.("sessionController");
			if (!sc?.cancel) throw new Error("当前 DSH 没有 sessionController.cancel");
			await sc.cancel({ sessionId: sid });
			return { stopped: true, why: "" };
		} catch (err) {
			const why = err instanceof Error ? err.message : String(err);
			try {
				const liveAgent = resolveRawAgent(ctx.get?.("agents")?.get?.(sid));
				if (!liveAgent?.cancel) throw new Error(why);
				await liveAgent.cancel({ kind: "user" }, { keepInbox: true });
				return { stopped: true, why: "" };
			} catch (err2) {
				return { stopped: false, why: err2 instanceof Error ? err2.message : String(err2) };
			}
		}
	};
	const applySessionSwitch = async (key, chatId, pick) => {
		const curWs = convCfg.get(key).workspaceRoot ?? (getCfg().workspaceRoot || process.cwd());
		// 1.0.19: 切换定位日志——下次实测一眼看出落到哪种键、resume 是否真生效；不打印完整会话 id。
		const keyKind = key.startsWith("group:") ? "group" : isThreadKey(key) ? "thread" : "dm";
		logger.info(`switch: keyKind=${keyKind} pick=${pick.sessionId ? "yes" : "no"} beforeSet=${convCfg.get(key)?.activeSessionId ? "yes" : "no"}`);
		if (pick.cwd && pick.cwd !== curWs) convCfg.set(key, { workspaceRoot: pick.cwd, activeSessionId: void 0 });
		await bridge.backend?.resumeAgent(key, pick.sessionId);
		// 1.0.19: resume 之后核对真实会话 id，对不上就不写配置、不再报「已切换」，避免假成功。
		const liveSessionId = bridge.backend?.get?.(key)?.sessionId ?? "";
		logger.info(`switch: keyKind=${keyKind} afterLive=${liveSessionId && liveSessionId === pick.sessionId ? "match" : "mismatch"}`);
		if (!pick.sessionId || liveSessionId !== pick.sessionId) {
			const why = liveSessionId ? `恢复后当前会话是 ${shortSid(liveSessionId)}，不是 ${shortSid(pick.sessionId || "")}` : "恢复后没有拿到会话 id";
			logger.warn(`session switch not applied for ${key}: wanted ${pick.sessionId || "(none)"}, got ${liveSessionId || "(none)"}`);
			return { pick, status: "", running: false, curWs, switched: false, switchError: why };
		}
		// 1.0.17: 切换会话即持久化当前会话 id（原来只有工作区变化时才随 workspaceRoot 一起写，重启后 📍 当前会丢）。
		convCfg.set(key, { activeSessionId: pick.sessionId });
		resolveRawAgent(bridge.backend?.get(key));
		let status = "";
		let running = false;
		try {
			const ctl = new AbortController();
			const timer = setTimeout(() => ctl.abort(), 4e3); timer.unref?.();
			try {
				const st = await ctx.get?.("sessionController")?.state?.({ sessionId: pick.sessionId }, ctl.signal);
				running = !!st?.running;
				status = sessionStatusLabel(st, sessionLastError.get(pick.sessionId));
			} finally { clearTimeout(timer); }
		} catch (err) { logger.warn(`sessions: state failed: ${err instanceof Error ? err.message : String(err)}`); }
		if (running && chatId) watchTurnEnd.set(pick.sessionId, { chatId, sessionId: pick.sessionId, title: pick.title, at: Date.now() });
		return { pick, status, running, curWs, switched: true, switchError: "" };
	};
	// 1.0.17: 切换/恢复失败的统一回执——失联（inactive context）给可操作降级文案，其它错误保持原文。
	const switchFailureText = (prefix, err, action) => isInactiveCtxError(err) ? inactiveCtxNotice(action) : `${prefix}${err instanceof Error ? err.message : String(err)}`;
	const findSessionForSwitch = async (sid) => {
		const items = await listDshSessions(40);
		return items.find((x) => x.sessionId === sid || String(x.sessionId).startsWith(sid));
	};
	// 1.0.26 双发：话题会话每轮有输出后，额外在根会话（dm:<chatId> 主窗口）发一张跳转话题的摘要卡。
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
			const sent = await rootSummary.notify(key, waiting);
			if (!sent || !key || !isThreadKey(key)) return false;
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
	// 1.0.29 兜底：单聊已经自动建过话题后，主窗口再来的消息如果照常往下走，会被 ensureAgent 建成一个
	// 用户在飞书里看不到对应关系的新会话。改为在根会话回一张「这条消息发到哪个话题」的选择卡（候选话题
	// 从 routes.json 派生，不新增存储），消息只暂存在内存里，用户点了才真正投递；10 分钟没人点就作废。
	const routePick = createRoutePickStore({
		logger,
		ttlMs: 6e5,
		// 1.0.32: 候选改成「用户最近聊过的 DSH 会话」（含还没话题的）；没话题的点一下先建话题再把这条消息投进去。
		// 当前会话取主窗口键上的 activeSessionId / live 句柄，作为 listDshSessions 的 keepId，避免被 limit 截掉。
		candidatesFor: async (chatId) => {
			const dmKey = `dm:${chatId}`;
			const currentSessionId = currentSessionIdFor(dmKey);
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
			// 标题兜底：listDshSessions 内部已走过 sessionTitle → sessionQuery.readTitle，这里只补磁盘冷读这一级。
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
			// 降级：会话列表拿不到（或全是空会话）时退回 routes.json 派生的话题候选，别让用户点开卡片什么都没有。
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
			// 1.0.32: 服务必须走 dshService（先 ctx.get 再 ctx.root.get）。裸 ctx.get 在热切换后的
			// 旧实例上取不到 sessionQuery，标题恒为空，按钮只剩会话 id 片段。
			let query;
			try { query = dshService(ctx, "sessionQuery"); } catch { query = void 0; }
			let persistence;
			try { persistence = dshService(ctx, "sessionPersistence"); } catch { persistence = void 0; }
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
		// 1.0.32: 候选还没话题时先建话题（复用「在话题中打开」的 openThreadForSession），拿到新话题键再交给 replay；
		// 拿不到根消息 id / 发送失败返回 ""，pick 会把卡片改成失败提示，不抛。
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
		// 选中候选话题：把暂存消息的 rootId 指到该话题根，conversation-manager 的 keyFor 就会算出话题键，
		// 出站也按话题内的 reply_in_thread 走；touch 只刷新 lastMessageId/updatedAt，不覆盖 route 其它字段。
		replay: async (entry, sessionKey) => {
			const rootId = threadRootOfKey(sessionKey);
			if (!rootId) return false;
			const msg = { ...entry.msg, rootId };
			routeStore.touch?.(sessionKey, msg.messageId);
			await conversations.handleMessage(msg, entry.attachments);
			return true;
		},
		// 开新话题：等同 /new 之后的第一条主窗口消息——给 dm 键打上 pendingThread，再走同一份懒建话题逻辑，
		// 这条用户消息自己就是话题根。引用回复带来的 rootId 要先清掉，否则 autoThreadForPending 会当成话题内消息。
		newThread: async (entry) => {
			const msg = { ...entry.msg, rootId: "", parentId: "" };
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
		const needed = shouldOfferRoutePick({
			threadsOn: threadsOn(),
			chatType: msg?.chatType,
			messageId: msg?.messageId,
			chatId: msg?.chatId,
			key: bridge.conversationKeyFor(msg),
			autoThreadRoot: convCfg.get(key).autoThreadRoot
		});
		if (!needed) return false;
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
			// 1.0.20: 会话键反查为空时按会话 id 兜底找已登记话题（主窗口/群聊仍留顶层）。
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
					...(streamQuoteId ? { quoteMessageId: streamQuoteId } : {})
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
						// 1.0.20: 流式卡顶部标「会话名 · 短 id」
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
							...(streamQuoteId ? { quoteMessageId: streamQuoteId } : {})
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
				// 1.0.30: 助手出站回复也刷新话题活跃时间（原来只有入站刷新，聊了一整天的话题会被候选卡截掉）。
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
		// 1.0.20: 会话键反查为空时用 agentId 当会话 id 走兜底，找该会话已登记的话题根。
		const landed = key ? void 0 : resolveThreadFor(agentId);
		const route = key ? routeStore.get(key) : void 0;
		const chatId = route?.chatId || landed?.chatId;
		// 1.0.15: 提问卡也进话题（群聊/无话题根时 threadMessageId 为空）。
		// 1.0.20: 引用回复场景带上 quoteMessageId，答复落回被引用那条（CardKit 投递会降级成普通发卡）。
		const thread = {
			sessionKey: key || landed?.key || "",
			threadMessageId: threadsOn() ? (route?.threadMessageId || landed?.threadMessageId || "") : "",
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
				sender.sendCardUpdatable(chatId, questionCard(q.header ? q : { ...q, header: `❓ ${sessionCardLabel(key, agentId)} 在等你回答` }), thread).then((entry) => {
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
		const emptyAnswers = () => ({ answers: questions.map((q) => ({ id: q.id, selected: [] })) });
		try {
			const ownKey = backend?.keyForSessionId?.(sid);
			// 1.0.20: 会话键反查为空时按会话 id 兜底找已登记话题（chatId 兜底保持不动）。
			const ownLanded = ownKey ? void 0 : resolveThreadFor(sid);
			const ownChatId = ownKey ? routeStore.get(ownKey)?.chatId : void 0;
			const routes = routeStore.all?.() ?? [];
			const chatId = ownChatId || ownLanded?.chatId || pickLatestRouteChatId(routes);
			if (!chatId) return next();
			// 1.0.15: 提问卡跟着所属会话走，单聊里有话题根就 reply 进该话题。
			// 1.0.20: 引用回复目标也要带上（未登记 root）
			const ownRoute = ownKey ? routeStore.get(ownKey) : void 0;
			const questionThread = {
				sessionKey: ownKey || ownLanded?.key || "",
				threadMessageId: threadsOn() ? (ownRoute?.threadMessageId || ownLanded?.threadMessageId || "") : "",
				quoteMessageId: threadsOn() ? ownRoute?.quoteMessageId ?? "" : ""
			};
			let title = "";
			try { title = (await describeSession(sid))?.title ?? ""; } catch {}
			const localIds = [];
			let sendFailed = false;
			const questionCards = [];
			const questionItems = questions.map((q) => {
				const localId = `gq${Date.now().toString(36)}${(++gqSeq).toString(36)}`;
				localIds.push(localId);
				const full = questionCard({ ...q, id: localId, header: `❓ 「${(title || "会话").slice(0, 20)} · ${shortSid(sid)}」在等你回答` });
				const entry = {
					resolve: void 0,
					chatId,
					questionId: localId,
					timer: void 0,
					options: q.options ?? [],
					sessionId: sid,
					q: { ...q, id: localId, header: full.header?.title?.content },
					embedded: false,
					qcardToken: void 0
				};
				const answer = new Promise((resolve) => { entry.resolve = resolve; });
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
						elements: questionCardElements({ ...q, id: localId }),
						staticElements: questionStaticElements(q)
					}
				};
			});
			// 1.0.6: 同一次提问的所有题只投一张卡（嵌进轮次卡，或一张可切换的独立卡）。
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
					// 1.0.27 双发：提问卡照常发到话题，同时在根会话（dm:<chatId> 主窗口）提醒「有问题等你回复」；非话题键/p2p 由 sender 自行跳过。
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
			try { request.signal = originalSignal ? AbortSignal.any([originalSignal, retract.signal]) : retract.signal; } catch (err) { logger.warn(`user-questions: cannot attach retract signal: ${err instanceof Error ? err.message : String(err)}`); }
			usedNext = true;
			const nextCall = Promise.resolve().then(() => next());
			const downstream = nextCall.then((value) => ({ gui: true, value }), () => new Promise(() => {}));
			const abort = originalSignal ? new Promise((resolve) => {
				if (originalSignal.aborted) return resolve({ abort: true });
				originalSignal.addEventListener?.("abort", () => resolve({ abort: true }), { once: true });
			}) : new Promise(() => {});
			const cleanup = () => {
				for (const id of localIds) {
					const p = pendingQuestions.get(id);
					if (p) { if (p.timer) clearTimeout(p.timer); pendingQuestions.delete(id); }
				}
			};
			const outcome = await Promise.race([feishu.then((answers) => ({ feishu: true, answers })), downstream, abort]);
			if (outcome.feishu) {
				if (sendFailed) {
					cleanup();
					try { return await nextCall; } catch { return emptyAnswers(); }
				}
				try { retract.abort(new Error("answered in Feishu")); } catch {}
				return { answers: questions.map((q, i) => {
					const a = outcome.answers[i] ?? {};
					return { id: q.id, selected: a.selected ?? [], ...(a.custom !== undefined ? { custom: a.custom } : {}) };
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
				// 1.0.17: 不抛错查找（失联实例上 ctx.agents / ctx.commands 属性访问会抛 inactive context）。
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
				// 1.0.13: 本机安全软件拦截 powershell.exe -EncodedCommand（进程秒退、stdout/stderr 全空），改走临时 .ps1 + -File。
				const psFile = join(tmpdir(), `dsh-shot-${process.pid}-${randomUUID()}.ps1`);
				const cleanup = () => {
					try { rmSync(psFile, { force: true }); } catch {}
				};
				try {
					// 带 BOM：Windows PowerShell 5.1 读无 BOM 的 UTF-8 脚本会按 ANSI 解析，路径含中文时乱码。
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
				], { windowsHide: true, timeout: 6e4 }, (err, so, se) => {
					cleanup();
					const stderr = String(se ?? "");
					if (err) {
						const failure = new Error(`powershell 执行失败：${(stderr || String(err.message ?? err)).trim()}`);
						failure.code = err.code;
						failure.killed = err.killed;
						failure.stderr = stderr;
						reject(failure);
						return;
					}
					resolve({ stdout: String(so ?? ""), stderr });
				});
			});
			const absExe = join(process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows", "System32\\WindowsPowerShell\\v1.0\\powershell.exe");
			let res;
			try {
				res = await run(exe);
			} catch (startErr) {
				// PATH 上的 powershell.exe 直接启动失败（ENOENT 等）时同样回退到系统绝对路径。
				if (startErr?.code === "ENOENT" && absExe !== exe && existsSync(absExe)) {
					exe = absExe;
					res = await run(exe);
				} else throw startErr;
			}
			stderrTail = res.stderr.trim().slice(-300);
			if (!res.stdout.trim()) {
				// 1.0.12: PATH 上的 powershell.exe 可能被安全软件替换/拦截——换系统绝对路径再试一次。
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
				return { ok: false, text: `截图失败：PowerShell 没有任何输出（stderr=${stderrTail || "空"}）。可能被安全软件拦截，或 PATH 上的 powershell.exe 被替换` };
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
				return { ok: false, text: `没找到 DSH 窗口（${mark}）` };
			}
			if (mark.includes("MINIMIZED")) {
				logger.warn(`shot: MINIMIZED ${note}`);
				return { ok: false, text: "DSH 窗口最小化了，先把它还原再截" };
			}
			if (mark.includes("BADRECT")) {
				logger.warn(`shot: BADRECT ${note}`);
				return { ok: false, text: `取不到窗口位置（${mark}）` };
			}
			if (!existsSync(out)) {
				logger.warn(`shot: no file ${note}`);
				return { ok: false, text: `截图失败：没生成文件（${mark.slice(0, 200)}）` };
			}
			const client = getLarkClient();
			if (!client?.uploadImage) return { ok: false, text: "截图失败：lark 客户端未就绪" };
			const uploadKey = extractUploadKey(await client.uploadImage({ image: readFileSync(out) }), "image_key");
			if (!uploadKey) return { ok: false, text: "截图失败：上传失败" };
			await sender.sendFile(chatId, uploadKey, "image", thread);
			return { ok: true, text: "📸 截图已发送" };
		} catch (err) {
			const code = err?.code ?? "-";
			const killed = err?.killed ?? "-";
			const tail = String(err?.stderr ?? "").trim().slice(-300) || stderrTail || "(empty)";
			logger.warn(`shot failed: code=${code} killed=${killed} stderr=${tail} error=${err instanceof Error ? err.message : String(err)}`);
			return { ok: false, text: `截图失败：${err instanceof Error ? err.message : String(err)}（code=${code} killed=${killed} stderr=${tail}）` };
		} finally {
			if (out) {
				try { rmSync(out, { force: true }); } catch {}
			}
		}
	};
	// 1.0.12: `/log [天数]`——默认发今天的日志文件，带天数则把最近 N 天存在的日志打成一个 zip。
	const LOG_FILE_RE = /^lark-link-\d{4}-\d{2}-\d{2}\.log$/;
	const sendLogFiles = async (chatId, days, thread) => {
		let names = [];
		try {
			names = readdirSync(logDir).map((n) => String(n)).filter((n) => LOG_FILE_RE.test(n));
		} catch {}
		names.sort();
		names.reverse();
		if (names.length === 0) return { ok: false, text: `日志目录里还没有日志文件：${logDir}` };
		let picked;
		if (days === 0) {
			const today = `lark-link-${logDayKey(Date.now())}.log`;
			if (!names.includes(today)) return { ok: false, text: `今天还没有日志文件：${join(logDir, today)}\n（日志目录：${logDir}；发 /log 3 可取最近几天的日志）` };
			picked = [today];
		} else picked = names.slice(0, days);
		const client = getLarkClient();
		if (!client?.uploadFile) return { ok: false, text: "发日志失败：lark 客户端未就绪" };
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
		if (!uploadKey) return { ok: false, text: "发日志失败：上传没有返回 file_key" };
		await sender.sendFile(chatId, uploadKey, "file", thread);
		logger.info(`log files sent: chat=${chatId} days=${days} files=${picked.length} name=${fileName} size=${buf.length}`);
		return { ok: true, text: "" };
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
		// 1.0.27: /new 打的显式标记优先；否则按自动判据——该键没有 live agent、没有 activeSessionId、
		// 也没自动开过话题时，把这条消息当「新会话第一条消息」懒建话题（autoThreadRoot 防同一键重复建）。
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
		// 会话级配置跟着搬到话题键，否则新话题会掉回全局默认工作区/模型
		convCfg.set(newKey, {
			workspaceRoot: pending.workspaceRoot,
			preset: pending.preset,
			provider: pending.provider,
			model: pending.model
		});
		// 显式路径照旧清 pendingThread；两条路径都记 autoThreadRoot，防止同一 dm 键反复自动建话题。
		convCfg.set(key, explicit ? { pendingThread: false, autoThreadRoot: rootId } : { autoThreadRoot: rootId });
		// 这条消息就地成为话题根：后续 keyFor / threadRootFor 都按「rootId 命中已登记话题」处理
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
			await sender.sendCard(chatId, markdownCard(`✅ 已在话题中打开：${title} · \`${shortSid(pick.sessionId)}\`\n这个会话已有的固定话题就在上面，后续在本话题里发消息即可。`), { sessionKey: existing, threadMessageId: existingRoot }).catch(() => void 0);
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
		// 这条 reply_in_thread 让根消息真正成为话题，确认卡也落在话题里
		await sender.sendCard(chatId, markdownCard(`✅ 已在话题中打开：${title} · \`${shortSid(pick.sessionId)}\`\n本话题只连这一个会话；要换会话回主窗口。`), { sessionKey: newKey, threadMessageId: rootId }).catch(() => void 0);
		return newKey;
	};
	/** 1.0.15: 切换会话 + 把「已切换」卡发到话题里（命令与 /sessions 卡片按钮共用）。 */
	const switchWithThread = async (msg, pick) => {
		const target = resolveSwitchTarget(msg, pick);
		const sw = await applySessionSwitch(target.key, msg.chatId, pick);
		if (!sw.switched) {
			// 1.0.19: 切换没有真正生效就不再发「已切换」卡，只回报原因（inactive context 仍走降级文案）。
			await durableReply("sessions", msg, switchFailureText("❌ 切换未生效：", new Error(sw.switchError), "会话切换"));
			return { key: target.key, threadMessageId: target.threadMessageId, ...sw };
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
		// 1.0.20: 主窗口切换不再自动开话题，确认一句「就地生效」；要话题得点「在话题中打开」。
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
				...(thread.quoteMessageId ? { quoteMessageId: thread.quoteMessageId } : {})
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
	// 1.0.18: 模型切换只有一份实现——`/model <p>/<m>`、/sessions 卡的下拉回调、旧卡片的 model: 按钮都走这里。
	const applyModelSwitch = async (msg, arg) => {
		const modelKey = bridge.commandKeyFor(msg);
		const mine = liveModelFor(modelKey);
		const current = mine.provider && mine.model ? {
			provider: mine.provider,
			model: mine.model
		} : admService?.currentSelection?.();
		let provider = current?.provider ?? "";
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
		// 1.0.17: 回执带上「生效会话」（会话名优先，没有标题就用会话键 + 短 id），看出模型切换落在哪个会话。
		const modelSid = currentSessionIdFor(modelKey);
		const modelLabel = sessionIdentityLabel(modelKey, modelSid, modelSid ? quickSessionTitle(modelSid) : "");
		await durableReply("model", msg, modelSwitchReceipt(provider, model, modelLabel, liveSwitch === "failed"));
		return true;
	};
	// 1.0.18: 权限切换同理，/permission 命令与 /sessions 卡的下拉回调共用。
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
				if (key === "agentPreset" && typeof val === "string") {
					if (val === "default" || val === "follow") {
						val = "";
						presetAliasNote = "（已清空：跟随 DSH 桌面端默认预设）";
					} else {
						const normalized = normalizeAgentPreset(val);
						if (normalized !== val) presetAliasNote = `（已映射 ${val} → ${normalized}：DSH 的 preset id 是 ${normalized}）`;
						val = normalized;
					}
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
				// 1.0.28 待办汇总：/sessions todo（待办）只发「等你回答 + 有新进展」汇总，不发会话列表。
				if (arg.toLowerCase() === "todo" || arg === "待办") {
					try {
						await sender.sendCard(msg.chatId, buildThreadTodoCard(threadTodoItems(msg.chatId)), replyThreadFor(key, msg));
					} catch (err) {
						const detail = err?.response?.data ? JSON.stringify(err.response.data).slice(0, 300) : (err instanceof Error ? err.message : String(err));
						logger.warn(`sessions: todo card send failed: ${detail}`);
						await sender.sendText(msg.chatId, "待办汇总卡发送失败：" + detail, replyThreadFor(key, msg)).catch(() => {});
					}
					return true;
				}
				if (!arg || wantAll) {
					let items = [];
					try { items = await listDshSessions(wantAll ? 10 : 8, currentSessionId); } catch (err) { logger.warn(`sessions: list failed: ${err instanceof Error ? err.message : String(err)}`); }
					try {
						await sendSessionsCard(msg.chatId, key, items, currentSessionId, wantAll, void 0, replyThreadFor(key, msg));
					} catch (err) {
						const detail = err?.response?.data ? JSON.stringify(err.response.data).slice(0, 300) : (err instanceof Error ? err.message : String(err));
						logger.warn(`sessions: card send failed: ${detail}`);
						await sender.sendText(msg.chatId, "会话列表卡片发送失败：" + detail, replyThreadFor(key, msg)).catch(() => {});
					}
					// 1.0.28 主窗口：有待办时在会话列表后补一张待办卡；话题内不打扰。
					if (!isThreadKey(key)) {
						const todos = threadTodoItems(msg.chatId);
						if (todos.length) await sender.sendCard(msg.chatId, buildThreadTodoCard(todos), replyThreadFor(key, msg)).catch((err) => {
							logger.warn(`sessions: todo card send failed: ${err instanceof Error ? err.message : String(err)}`);
						});
					}
					return true;
				}
				// 1.0.20: 话题固定连接一个会话，`/sessions <会话>` 在话题内不生效
				if (isThreadKey(key)) {
					await durableReply(name, msg, "本话题已固定连接，不能切换；要换会话请回主窗口 /sessions 里点「在话题中打开」");
					return true;
				}
				let sel = arg;
				try { if (sel.includes("%")) sel = decodeURIComponent(sel); } catch {}
				let items = [];
				try { items = await listDshSessions(40); } catch (err) { logger.warn(`sessions: list failed: ${err instanceof Error ? err.message : String(err)}`); }
				const pick = items.find((x) => x.sessionId === sel || x.sessionId.startsWith(sel));
				if (!pick) {
					await durableReply(name, msg, `未找到会话 «${arg}»（发送 /sessions 查看列表）`);
					return true;
				}
				try {
					// 1.0.15: 单聊切到某会话时落到话题里（已有话题就复用，没有就新建），群聊照旧。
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
					// 1.0.17: /resume 选中的会话也持久化成当前会话（/sessions 的 📍 当前据此标记）。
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
				// 1.0.21: 单聊主窗口懒建话题——这里只打标记，下一条消息进来时才建话题（不留空话题）。
				// 群聊键恒为 group:<chatId>，群聊侧不开话题，文案与行为保持 1.0.20 原样（见 autoThreadForPending 的 TODO）。
				const mainKey = msg.chatType === "p2p" && /^dm:[^:]+$/.test(key) ? key : "";
				if (mainKey) convCfg.set(mainKey, { pendingThread: true });
				const newWs = convCfg.get(key).workspaceRoot ?? (getCfg().workspaceRoot || process.cwd());
				await durableReply(name, msg, mainKey ? `已开启新会话（工作区: ${newWs}）。下一条消息会自动开一个新话题，之后在这个话题里继续聊。` : `已开启新会话（工作区: ${newWs}）。下一条消息开始全新上下文。`);
				return true;
			}
			case "model": {
				const arg = _rawInput.trim();
				if (!arg) {
					const modelKey = bridge.commandKeyFor(msg);
					const mine = liveModelFor(modelKey);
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
			// 1.0.15（req 5）: 按钮 value 里带着 sk（会话键），回调靠它还原本会话，不再拿 chatId 猜。
			const cardKey = typeof value.sk === "string" && value.sk ? value.sk : "";
			const cardThread = {
				sessionKey: cardKey,
				threadMessageId: threadsOn() && cardKey ? threadRootOfKey(cardKey) || routeStore.get(cardKey)?.threadMessageId || "" : "",
				// 1.0.20: 引用回复场景（未登记 root）的回执落回被引用那条消息
				quoteMessageId: threadsOn() && cardKey ? routeStore.get(cardKey)?.quoteMessageId ?? "" : ""
			};
			/** 1.0.15: 卡片回调的收据/提示统一发回卡片所在话题。 */
			const ack = (chat, text) => sender.sendText(chat, text, cardThread).catch(() => void 0);
			if (!op) return;
			// 1.0.15（req 5）: 伪消息带上 sk/话题根，命令类分支才能用 commandKeyFor 还原到正确会话。
			// 1.0.19: 会话类型只按 sk/ck 判，不再被 chatId 对应的旧 group 路由带偏。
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
						...(custom ? { custom } : {})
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
					// 1.0.6: 先确认有内容再收尾，避免空提交把这道题从卡片上抹掉。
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
				// 1.0.6: 轮次卡翻页 —— 只改当前题下标并原地 updateCard，立刻返回（回调 3 秒内必须回）。
				const parts = op.split(":");
				let sid = "";
				try { sid = decodeURIComponent(parts[1] ?? ""); } catch { sid = parts[1] ?? ""; }
				void turnCardSync.navigate(sid, Number(parts[2] ?? NaN));
				return;
			}
			if (op.startsWith("uqnavc:")) {
				// 1.0.6: 独立提问卡翻页（没有轮次卡可嵌时）。
				const parts = op.split(":");
				let token = "";
				try { token = decodeURIComponent(parts[1] ?? ""); } catch { token = parts[1] ?? ""; }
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
					const agentHandle = sessionKey ? bridge.backend?.get(sessionKey) : void 0;
					const rawAgent = resolveRawAgent(agentHandle);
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
					const agentHandle = sessionKey ? bridge.backend?.get(sessionKey) : void 0;
					const rawAgent = resolveRawAgent(agentHandle);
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
					let sid = op.slice("sstop:".length);
					try { sid = decodeURIComponent(sid); } catch {}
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
					try { items = await sessionsCardItems(entry.all, currentSessionId); } catch (err) { logger.warn(`sessions stop list failed: ${err instanceof Error ? err.message : String(err)}`); }
					if (!(await updateSessionsCard(entry, items, currentSessionId, resultLine))) await ack(entryChatId, resultLine);
				} catch (err) {
					logger.warn(`sstop failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				return;
			}
				if (op.startsWith("tstop:")) {
					try {
						let sid = op.slice("tstop:".length);
						try { sid = decodeURIComponent(sid); } catch {}
						const result = await cancelSessionTurn(sid);
						// 回执不 await：卡片回调要尽快返回。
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
					try { items = await sessionsCardItems(entry.all, currentSessionId); } catch (err) { logger.warn(`sessions shot list failed: ${err instanceof Error ? err.message : String(err)}`); }
					if (!(await updateSessionsCard(entry, items, currentSessionId, resultLine))) await ack(entryChatId, resultLine);
				} catch (err) {
					logger.warn(`sshot failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				return;
			}
			// 1.0.20（方案③）: 会话卡列表行的「在话题中打开」——点了才给这个会话建固定话题并绑定。
			if (op.startsWith("sthread:")) {
				try {
					const ck = typeof value.ck === "string" ? value.ck : "";
					const entry = ck ? sessionsCardByCk.get(ck) : void 0;
					const entryChatId = entry?.chatId || chatId;
					let sid = op.slice("sthread:".length);
					try { sid = decodeURIComponent(sid); } catch {}
					// 话题内不再开新话题；群聊本来就不分话题（1.0.20 明确不动群聊）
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
					try { items = await sessionsCardItems(entry.all, currentSessionId); } catch (err) { logger.warn(`sthread list failed: ${err instanceof Error ? err.message : String(err)}`); }
					if (!(await updateSessionsCard(entry, items, currentSessionId, resultLine))) await ack(entryChatId, resultLine);
				} catch (err) {
					logger.warn(`sthread failed: ${err instanceof Error ? err.message : String(err)}`);
					await ack(chatId, `❌ 在话题中打开失败：${err instanceof Error ? err.message : String(err)}`);
				}
				return;
			}
			if (op === "sessions:refresh" || op === "sessions:send" || (op.startsWith("sessions:") && typeof value.ck === "string" && value.ck)) {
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
						try { items = await sessionsCardItems(entry.all, currentSessionId); } catch (err) { logger.warn(`sessions refresh list failed: ${err instanceof Error ? err.message : String(err)}`); }
						const resultLine = `🔄 已刷新 ${new Date().toTimeString().slice(0, 5)}`;
						if (!(await updateSessionsCard(entry, items, currentSessionId, resultLine))) await ack(entryChatId, resultLine);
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
						else {
							try {
								const before = await promptSessionInto(sid, text, entryChatId || chatId);
								resultLine = `📨 已发给：${before.title || shortSid(sid)}`;
								sent = true;
							} catch (err) {
								const why = err instanceof Error ? err.message : String(err);
								resultLine = `❌ 发送失败：${why}${/ownership/i.test(why) ? "（这是子代理会话，不能直接发消息）" : ""}`;
							}
						}
						if (!entry) {
							await ack(chatId, resultLine);
							return;
						}
						const currentSessionId = currentSessionIdFor(entry.key);
						let items = [];
						try { items = await sessionsCardItems(entry.all, currentSessionId); } catch (err) { logger.warn(`sessions send list failed: ${err instanceof Error ? err.message : String(err)}`); }
						if (!(await updateSessionsCard(entry, items, currentSessionId, resultLine))) await ack(entryChatId, resultLine);
						if (sent) logger.info(`sessions card: reply sent to ${sid}`);
						return;
					}
					let sid = op.slice("sessions:".length);
					try { sid = decodeURIComponent(sid); } catch {}
					if (!entry) {
						await ack(chatId, "这张卡已过期，发 /sessions 重新打开列表");
						return;
					}
					// 1.0.20: 话题固定连接一个会话，话题内不提供切换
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
							// 1.0.15（req 3/5）: 卡片按钮里带着 sk，能还原本会话；单聊切会话落到话题里，群聊照旧。
							const cardChatType = cardChatTypeFor(cardKey, entryChatId || chatId, typeof value.ck === "string" ? value.ck : "");
							const target = await resolveSwitchTarget({ chatId: entryChatId, chatType: cardChatType, rootId: threadRootOfKey(cardKey) }, pick);
							switched = await applySessionSwitch(target.key, entryChatId, pick);
							switchThread = { sessionKey: target.key, threadMessageId: target.threadMessageId };
							resultLine = switched.switched ? `✅ 已切换到：${pick.title || shortSid(pick.sessionId)}（${switched.status}）` : switchFailureText("❌ 切换未生效：", new Error(switched.switchError), "会话切换");
						}
					} catch (err) {
						resultLine = switchFailureText("❌ 切换失败：", err, "会话切换");
					}
					// 1.0.17: 刚切换过就按切换后的会话键取当前 id，📍 当前立即落在新会话上。
					const currentSessionId = currentSessionIdFor(switched?.switched ? switchThread?.sessionKey : entry.key);
					let items = [];
					try { items = await sessionsCardItems(entry.all, currentSessionId); } catch (err) { logger.warn(`sessions switch list failed: ${err instanceof Error ? err.message : String(err)}`); }
					if (!(await updateSessionsCard(entry, items, currentSessionId, resultLine))) {
						await ack(entryChatId, resultLine);
						if (switched?.switched) await sender.sendCard(entryChatId, buildSessionResumedCard({ sessionId: switched.pick.sessionId, title: switched.pick.title, workspacePath: switched.pick.cwd ?? switched.curWs, status: switched.status, running: switched.running }), switchThread ?? cardThread).catch(() => void 0);
					}
				} catch (err) {
					logger.warn(`sessions card action failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				return;
			}
			if (op.startsWith("sreply:")) {
				try {
					let sid = op.slice("sreply:".length);
					try { sid = decodeURIComponent(sid); } catch {}
					const fv = raw.action?.formValue ?? raw.action?.form_value ?? {};
					const text = String(fv.reply ?? Object.entries(fv).find(([k, v]) => k.startsWith("reply_") && typeof v === "string")?.[1] ?? "").trim();
					if (!text) {
						await ack(chatId, "没收到内容：请先在输入框里写好再点发送。");
						return;
					}
					try {
						const before = await promptSessionInto(sid, text, chatId);
						const who = before.title || shortSid(sid);
						ack(chatId, `📨 已发给「${who}」${before.running ? "（它正在跑，已插入当前轮）" : "，处理完会在这里通知你"}`);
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
			// 1.0.18: /sessions 卡的下拉框——选项值就是命令参数（model:<p>/<m> / permission:<id>），
			// 直接交给同一份切换实现，回执与命令完全一致。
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
			// 1.0.29 兜底选择卡：点了才把暂存的那条消息投递到所选话题（或开新话题），卡片同时改成收尾态防止重复点。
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
			const cmd = sep === -1 ? op : op.slice(0, sep);
			const arg = sep === -1 ? "" : op.slice(sep + 1);
			await bridgeHandler(cmd, arg, pseudo);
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
		// 1.0.21: 懒建话题的消费点——/new 打上的 pendingThread 标记在这里被下一条主窗口消息用掉
		autoThreadFor: autoThreadForPending,
		// 1.0.29: 已经自动建过话题的单聊，主窗口新消息先回选择卡（见 routePickFor），不再直接建会话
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
			// 1.0.20: 补回 rootId/引用目标，补发的回复才不会掉回主窗口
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
		// 1.0.15: 单聊按话题根分会话。1.0.20（方案③）: 只有 rootId 命中本地登记的固定话题才进话题会话，
// 其余（主窗口普通消息、用户手动引用回复）都回主窗口会话；p2pThreadSessions=true 才恢复「任意 root 都当话题」。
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
			// 1.0.20 未发布：store 无凭据时才用 env 兜底落盘（已有凭据绝不覆盖）。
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
				// 1.0.10: 入站消息先记一笔——它会把之前建的轮次卡/提问卡顶到上面去。
				chatActivity.bump(msg.chatId);
				const pendingForChat = [...pendingQuestions.values()].find((p) => p.chatId === msg.chatId);
				const plan = inboundAnswerPlan(pendingForChat, msg.text);
				if (plan.kind === "answer" && pendingForChat) {
					clearTimeout(pendingForChat.timer);
					pendingQuestions.delete(pendingForChat.questionId);
					settleQuestionCard(pendingForChat, `✅ 已在飞书回答：${plan.text.slice(0, 60)}`);
					// 1.0.10: 被当成答案的文字要回执，否则用户以为消息被吞了（命令以 / 开头的不在此列，照常走命令）。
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
	// 以用户本人身份（user_access_token）发消息 / 设备码授权。
	// user token 与机器人应用凭据分开存（USER_TOKEN_REF），探针脚本名：.tmp-lark-*（不入库）。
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
				const sessionDir = join(wsPath, name);
				const zstd = join(sessionDir, "session.jsonl.zstd");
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
export { apply, inject, name, stateDir };
