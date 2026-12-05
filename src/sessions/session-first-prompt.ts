import { access, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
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
	return void 0;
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
		// 1.0.29: 实测 <sessionsRoot> 下有 1000+ 个 projectKey 目录，逐目录串行 access 要 1 秒以上；
		// 改成分批并发探测（32 个一批），命中即停止后续批次。
		const batchSize = 32;
		for (let i = 0; i < projects.length && !logPath; i += batchSize) {
			const found = await Promise.all(projects.slice(i, i + batchSize).map(async (project) => {
				const candidate = join(sessionsRoot, project, encoded, "session.v4.jsonl.zstd");
				try {
					await access(candidate);
					return candidate;
				} catch {
					return "";
				}
			}));
			logPath = found.find(Boolean) ?? void 0;
		}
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
		return void 0;
	}
}
export { extractFirstPromptFromEvents, readFirstPromptFromDisk };