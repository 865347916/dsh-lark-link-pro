import { readFileSync, writeFileSync } from "node:fs";
function createRouteStore(file, now = Date.now) {
	let routes = /* @__PURE__ */ new Map();
	try {
		const raw = readFileSync(file, "utf8");
		const parsed = JSON.parse(raw);
		routes = new Map(parsed.map((r) => [r.sessionKey, r]));
	} catch {
		routes = /* @__PURE__ */ new Map();
	}
	// 1.0.30: touch 只刷新活跃时间，一轮出站可能多次触发；同一 key 在 3 秒窗口内合并成一次写盘。
	// 结构改动（upsert / remove / setThreadId / prune）仍走 persist 立即落盘，并清掉待写定时器。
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
		/** 1.0.26 双发：缓存话题 thread_id（omt_xxx），避免每轮摘要都调飞书 API。 */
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
export { createRouteStore };
