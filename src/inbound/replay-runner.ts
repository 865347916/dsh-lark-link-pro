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
export { createReplayRunner };
