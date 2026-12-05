import { redactSecrets } from "../application/status-formatter";
import { createWriteStream, mkdirSync, readdirSync, unlinkSync } from "node:fs";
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
			try { stream.end(); } catch {}
			stream = void 0;
		}
		try { mkdirSync(dir, { recursive: true }); } catch {}
		try {
			const next = createWriteStream(`${dir}/lark-link-${key}.log`, { flags: "a" });
			next.on?.("error", () => { if (stream === next) stream = void 0; });
			stream = next;
		} catch { stream = void 0; }
		day = key;
		try { prune(dir, { now: now() }); } catch {}
	};
	try { prune(dir, { now: now() }); } catch {}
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
			try { stream?.end(); } catch {}
			stream = void 0;
			day = "";
		}
	};
}
export { createLogFile, logDayKey };
