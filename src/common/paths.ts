import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, win32 } from "node:path";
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
export { isAbsoluteAny, resolveInWorkspacePath, resolveWorkspaceTarget };
