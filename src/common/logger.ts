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
		try { sink?.write(level, msg, meta); } catch {}
	};
	return {
		debug: (m, meta) => emit("debug", m, meta),
		info: (m, meta) => emit("info", m, meta),
		warn: (m, meta) => emit("warn", m, meta),
		error: (m, meta) => emit("error", m, meta)
	};
}
export { createLogger };
