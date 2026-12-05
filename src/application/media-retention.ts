import { join } from "node:path";
import { readdirSync, rmSync, statSync } from "node:fs";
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
export { startMediaSweeper };
