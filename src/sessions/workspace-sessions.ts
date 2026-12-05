import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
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
export { extractTitleFromEvents, listWorkspaceSessions };
