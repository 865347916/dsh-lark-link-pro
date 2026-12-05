/**
* 1.0.26 双发：话题会话有新进展时，额外在根会话（dm:<chatId>，即该单聊的主窗口）
* 发一张精简摘要卡。详细内容仍只发话题；这里只说「哪个话题有新进展」并给跳转按钮，
* 话题名用文字兜底（按钮失效也能看懂该找哪个话题）。
*/
/** 跳转话题的 applink；threadId 形如 omt_xxx。 */
function threadOpenUrl(chatId, threadId) {
	return `https://applink.feishu.cn/client/thread/open?open_chat_id=${chatId}&open_thread_id=${threadId}&thread_position=-1`;
}
/** 摘要卡：话题名文字 + 「跳转到话题」按钮；没有 threadId 时只发文字（不给坏按钮）。waiting=true 表示话题里有提问卡在等用户回复。 */
function buildRootSummaryCard(label, url, waiting) {
	const text = String(label ?? "").trim() || "会话";
	const elements = [{ tag: "markdown", content: waiting ? `话题：${text}\n有问题在等你回复，点下面按钮去回答。` : `话题：${text}\n详情已发到该话题，点下面按钮直接打开。` }];
	if (url) elements.push({
		tag: "button",
		width: "fill",
		type: "primary",
		text: {
			tag: "plain_text",
			content: "跳转到话题"
		},
		behaviors: [{ type: "open_url", default_url: url }]
	});
	return {
		schema: "2.0",
		header: { title: {
			tag: "plain_text",
			content: waiting ? `❓ ${text} 在等你回答` : `🔔 ${text} 有新进展`
		} },
		body: { elements }
	};
}
/**
* 1.0.28 待办汇总：把当前单聊下所有话题的待办理成列表（纯函数，便于单测）。
* pending 由调用方从 pendingQuestions 映射（chatId/sessionKey/label/questionText/at）；
* routes 来自 routes.json：rootSummaryAt 是最近一次摘要的发出时间，rootSummaryWaiting 标记那次摘要是不是提问提醒。
* 只有「摘要之后用户没在该话题里说过话」才算出未读：入站消息会把 route 整体 upsert 掉，rootSummaryAt 自然消失；
* 飞书没有已读回执，点开话题但不回复检测不到，这是本判据的已知退化。
*/
function collectThreadTodos(input) {
	const chatId = String(input?.chatId ?? "");
	const routes = Array.isArray(input?.routes) ? input.routes : [];
	const pending = Array.isArray(input?.pending) ? input.pending : [];
	const isThread = typeof input?.isThreadKey === "function" ? input.isThreadKey : () => true;
	const urlFor = typeof input?.threadOpenUrl === "function" ? input.threadOpenUrl : () => "";
	const labelFor = typeof input?.labelFor === "function" ? input.labelFor : () => "";
	const waiting = [];
	const seen = new Set();
	for (const p of pending) {
		if (!p || String(p.chatId ?? "") !== chatId) continue;
		const sessionKey = String(p.sessionKey ?? "");
		const dedupe = sessionKey || `q:${String(p.questionId ?? "")}`;
		if (seen.has(dedupe)) continue;
		seen.add(dedupe);
		const route = routes.find((r) => String(r?.sessionKey ?? "") === sessionKey && String(r?.chatId ?? "") === chatId);
		waiting.push({
			kind: "waiting",
			sessionKey,
			label: String(p.label ?? "").trim() || labelFor(sessionKey) || "会话",
			question: String(p.questionText ?? "").trim(),
			url: String(p.url ?? "").trim() || (route?.threadId ? urlFor(chatId, route.threadId) : ""),
			at: Number(p.at ?? 0)
		});
	}
	const unread = [];
	for (const r of routes) {
		const sessionKey = String(r?.sessionKey ?? "");
		if (!sessionKey || !isThread(sessionKey)) continue;
		if (String(r?.chatId ?? "") !== chatId) continue;
		if (!Number(r?.rootSummaryAt ?? 0)) continue;
		// 提问提醒算「等你回答」，由 pendingQuestions 列出；这里只认进展摘要，避免同一话题列两遍。
		if (r?.rootSummaryWaiting === true) continue;
		if (seen.has(sessionKey)) continue;
		seen.add(sessionKey);
		unread.push({
			kind: "progress",
			sessionKey,
			label: labelFor(sessionKey) || "会话",
			question: "",
			url: r?.threadId ? urlFor(chatId, r.threadId) : "",
			at: Number(r.rootSummaryAt)
		});
	}
	unread.sort((a, b) => b.at - a.at);
	return waiting.concat(unread);
}
/**
* 1.0.28 待办汇总卡：把「等你回答」「有新进展」两类条目列在一张卡里，每项一行文字 + 跳转按钮。
* 列表最多列 10 项（按钮铺满一张卡就够用），其余只报数量；没有待办时返回一张只有说明文字的卡，
* 空状态也算正常回执，不让用户看到空白。
*/
function buildThreadTodoCard(items) {
	const list = Array.isArray(items) ? items.filter(Boolean) : [];
	if (!list.length) {
		return {
			schema: "2.0",
			header: { title: {
				tag: "plain_text",
				content: "📋 话题待办（0 项）"
			} },
			body: { elements: [{ tag: "markdown", content: "当前没有待办：没有未读的话题进展，也没有在等你回答的问题。\n有新进展会在这里看到；发 /sessions 可看会话列表。" }] }
		};
	}
	const waitingAll = list.filter((it) => it.kind === "waiting");
	const progressAll = list.filter((it) => it.kind !== "waiting");
	const budget = 10;
	const shownWaiting = waitingAll.slice(0, budget);
	const shownProgress = progressAll.slice(0, Math.max(0, budget - shownWaiting.length));
	const hidden = list.length - shownWaiting.length - shownProgress.length;
	const elements = [];
	const addSection = (title, all, shown) => {
		if (!all.length) return;
		elements.push({ tag: "markdown", content: `**${title}（${all.length}）**` });
		for (const it of shown) {
			const label = String(it.label ?? "").trim() || "会话";
			if (it.kind === "waiting") elements.push({ tag: "markdown", content: `❓ ${label}${it.question ? `\n问题：${it.question.slice(0, 120)}` : "\n有问题在等你回答。"}` });
			else elements.push({ tag: "markdown", content: `🔔 ${label}\n有新进展还没看（摘要之后没在该话题里说话）。` });
			if (it.url) elements.push({
				tag: "button",
				width: "fill",
				type: it.kind === "waiting" ? "primary" : "default",
				text: {
					tag: "plain_text",
					content: it.kind === "waiting" ? "去回答" : "打开话题"
				},
				behaviors: [{ type: "open_url", default_url: it.url }]
			});
			else elements.push({ tag: "markdown", content: "（还没缓存话题链接：先去 /sessions 列表点「在话题中打开」，之后这里会有按钮）" });
		}
	};
	addSection("❓ 等你回答", waitingAll, shownWaiting);
	addSection("🔔 有新进展", progressAll, shownProgress);
	if (hidden > 0) elements.push({ tag: "markdown", content: `还有 ${hidden} 项没列出（每次最多列 ${budget} 项）。` });
	return {
		schema: "2.0",
		header: { title: {
			tag: "plain_text",
			content: `📋 话题待办（${list.length} 项）`
		} },
		body: { elements }
	};
}
/**
* 双发摘要发送器。只认单聊话题（route.chatType=p2p 且键是 dm:<chatId>:r:<rootId>）：群聊/主窗口键没有可跳转的根会话，直接跳过。
* thread_id 首次发送时调飞书 GET /im/v1/messages/:message_id 取一次，写回 route（routes.json 持久化），之后复用。
* waiting=true 用于提问卡场景（文案「有问题在等你回复」），默认 false = 本轮有新进展。
* 摘要只是附加通知：任何失败都吞掉并记 warn，绝不影响话题内的详情投递。
* 返回值：真正发出摘要卡才 true；跳过/失败 false，调用方据此把「有过摘要」记到 route 上。
*/
function createRootSummarySender(deps) {
	async function notify(sessionKey, waiting) {
		try {
			if (!sessionKey || !deps.isThreadKey(sessionKey)) return false;
			const route = deps.routeFor(sessionKey);
			// 只对单聊（p2p）双发：群聊没有 dm:<chatId> 根会话，顶层再发一张摘要卡只是噪音。
			if (!route || route.chatType !== "p2p") return false;
			const chatId = route.chatId || deps.chatIdOfKey(sessionKey);
			const rootId = route.threadMessageId || deps.threadRootOfKey(sessionKey);
			if (!chatId || !rootId) return false;
			let threadId = route.threadId || "";
			if (!threadId) {
				const client = deps.client();
				if (!client?.getMessageThreadId) return false;
				threadId = await client.getMessageThreadId(rootId) || "";
				if (threadId) deps.setThreadId(sessionKey, threadId);
			}
			const url = threadId ? threadOpenUrl(chatId, threadId) : "";
			await deps.sendCard(chatId, buildRootSummaryCard(deps.labelFor(sessionKey), url, waiting));
			deps.logger?.info?.(`root summary: chat=${chatId} root=${rootId} thread=${threadId || "-"} url=${url || "-"} waiting=${Boolean(waiting)}`);
			return true;
		} catch (err) {
			deps.logger?.warn?.(`root summary failed: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
	}
	return { notify };
}
/**
* 1.0.29 兜底判据（纯函数）：p2p 主窗口来的消息（算出来的会话键就是 dm:<chatId>），而该键已经自动建过话题
* （conversation-overrides.json 里有 autoThreadRoot）——再往下走就会被 ensureAgent 建成一个用户在飞书里
* 看不到对应关系的新会话。这时要先问「这条消息发到哪个话题」。话题内消息的键是 dm:<chatId>:r:<rootId>，不在此列。
*/
function shouldOfferRoutePick(input) {
	if (!input?.threadsOn) return false;
	if (input.chatType !== "p2p" || !input.messageId) return false;
	const chatId = String(input.chatId ?? "");
	return Boolean(chatId) && input.key === `dm:${chatId}` && Boolean(input.autoThreadRoot);
}
/**
* 1.0.30 选择卡候选的时间说法：刚刚 / N 分钟前 / 今天 09:15 / 昨天 18:20 / 11-28 09:15。
* cards.ts 里 resumeCard 的 rel() 只在局部可用且粒度到「N 天前」，这里另起一个小纯函数（导出便于单测），
* 不动会话列表那份，避免改到「恢复历史会话」的既有文案。
*/
function relativeTimeText(ts, now) {
	const at = Number(ts ?? 0);
	if (!(at > 0)) return "时间未知";
	const cur = Number(now ?? Date.now());
	const when = new Date(at);
	const today = new Date(cur);
	const pad = (n) => String(n).padStart(2, "0");
	const hm = `${pad(when.getHours())}:${pad(when.getMinutes())}`;
	const diff = cur - at;
	if (diff < 6e4) return "刚刚";
	if (diff < 36e5) return `${Math.floor(diff / 6e4)} 分钟前`;
	const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
	if (sameDay(when, today)) return `今天 ${hm}`;
	if (sameDay(when, new Date(cur - 864e5))) return `昨天 ${hm}`;
	if (when.getFullYear() === today.getFullYear()) return `${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${hm}`;
	return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
}
/**
* 1.0.30 短 id 末 4 位兜底：lark-link 会话 id 形如 lark-link:dm:oc_x:r:om_y:<nonce>:<gen>，
* 前 8 位恒为 "lark-lin"，末段是轮次号，只有 nonce 尾部还能区分——所以取「去掉 :轮次」后的末 4 位。
*/
function sidTail(sessionId) {
	return String(sessionId ?? "").replace(/:\d+$/, "").slice(-4);
}
/**
* 1.0.31 候选按钮文案：「工作区 · 会话名 · 相对时间」三段（用户实测认不出是哪个会话，原来只显示工作区 · 时间）。
* 会话名优先标题，没有就用会话短 id 末 4 位，再没有用话题根末 6 位；某段取不到就整段省略，不留空分隔符。
* 工作区名可能与会话名重复，这里不去重（保持简单）。
*/
function routeCandidateLabel(input) {
	const title = String(input?.title ?? "").trim().slice(0, 20);
	const parts = [String(input?.workspace ?? "").trim(), title || sidTail(input?.sessionId) || String(input?.sessionKey ?? "").trim().slice(-6)].filter(Boolean);
	if (!parts.length) parts.push("历史话题");
	return `${parts.join(" · ")} · ${relativeTimeText(input?.at, input?.now)}`;
}
/**
* 1.0.30 候选可用判据（死链过滤）：点进去要能落回某个会话——持久化的 activeSessionId 或进程内句柄二选一。
* 两者都没有的是老话题键：重放后 ensureAgent 只能另开一个新会话，用户看到的「历史话题」名不副实。
*/
function routeCandidateUsable(input) {
	if (!String(input?.sessionKey ?? "").trim()) return false;
	return Boolean(String(input?.activeSessionId ?? "").trim() || String(input?.liveSessionId ?? "").trim());
}
/**
* 1.0.30 候选列表（纯函数）：同一单聊的话题 route → 剔除死链 → 按 updatedAt 倒序取前 3 → 文案带相对时间。
* deps: routes / chatId / isThreadKey / usable(sessionKey) / titleFor(sessionKey) / workspaceFor(sessionKey)
* / sessionIdFor(sessionKey) / now()。最多 3 个：候选一多用户就分不清，卡片也不该铺满。
*/
function pickRouteCandidates(input) {
	const chatId = String(input?.chatId ?? "");
	const routes = Array.isArray(input?.routes) ? input.routes : [];
	const isThread = typeof input?.isThreadKey === "function" ? input.isThreadKey : () => true;
	const usable = typeof input?.usable === "function" ? input.usable : () => true;
	const now = typeof input?.now === "function" ? input.now : Date.now;
	const rows = [];
	for (const r of routes) {
		const sessionKey = String(r?.sessionKey ?? "");
		if (!sessionKey || String(r?.chatId ?? "") !== chatId || !isThread(sessionKey)) continue;
		if (!usable(sessionKey)) continue;
		rows.push({ sessionKey, at: Number(r?.updatedAt ?? 0) });
	}
	rows.sort((a, b) => b.at - a.at);
	const cur = now();
	return rows.slice(0, 3).map((r) => ({
		sessionKey: r.sessionKey,
		at: r.at,
		label: routeCandidateLabel({
			title: input?.titleFor?.(r.sessionKey),
			workspace: input?.workspaceFor?.(r.sessionKey),
			sessionId: input?.sessionIdFor?.(r.sessionKey),
			sessionKey: r.sessionKey,
			at: r.at,
			now: cur
		})
	}));
}
/**
* 1.0.29 选择卡：列出候选话题（按钮 op=routepick:<token>:<下标>）+「开一个新话题」（op=routepick:<token>:n）。
* state 非 ask 时是收尾态（picked/expired/superseded/failed），只留一行说明，避免用户重复点同一张卡。
*/
function buildRoutePickCard(input) {
	const state = String(input?.state ?? "ask");
	if (state !== "ask") {
		const title = state === "picked" ? "✅ 已按你的选择处理" : state === "expired" ? "⌛ 选择已超时" : state === "superseded" ? "↩️ 已被新消息替代" : "❌ 这条消息没发出去";
		const note = state === "picked" ? `这条消息已发到：${String(input?.pickedLabel ?? "").trim() || "所选话题"}。` : state === "expired" ? "这条消息超过 10 分钟没人选择，没有发出去。重新发一次就会出现新的选择卡。" : state === "superseded" ? "这张卡对应的消息已被同一聊天里更新的消息替代；要发请重新发一次。" : "重放这条消息失败了（详见日志）；重新发一次试试。";
		return {
			schema: "2.0",
			header: { title: {
				tag: "plain_text",
				content: title
			} },
			body: { elements: [{ tag: "markdown", content: note }] }
		};
	}
	const preview = String(input?.preview ?? "").trim().slice(0, 80);
	const candidates = Array.isArray(input?.candidates) ? input.candidates.filter(Boolean) : [];
	const token = String(input?.token ?? "");
	const elements = [
		{ tag: "markdown", content: `收到你的消息：\n> ${preview || "（没有文字内容）"}` },
		// 1.0.32: 候选从「已经有的话题」换成「最近聊过的会话」，文案要点明点一下会发生什么。
		{ tag: "markdown", content: candidates.length ? "点哪个，就把你这条消息送进哪个会话的话题；还没话题的会话会顺手建一个（10 分钟内有效）。" : "没有可用的历史会话了。可以开一个新话题来接收这条消息（10 分钟内有效）。" }
	];
	for (let i = 0; i < candidates.length; i++) {
		const label = String(candidates[i]?.label ?? "").trim() || String(candidates[i]?.sessionKey ?? "");
		elements.push({
			tag: "button",
			width: "fill",
			type: "default",
			text: {
				tag: "plain_text",
				content: String(label).slice(0, 60)
			},
			behaviors: [{ type: "callback", value: { op: `routepick:${token}:${i}` } }]
		});
	}
	elements.push({
		tag: "button",
		width: "fill",
		type: "primary",
		text: {
			tag: "plain_text",
			content: "开一个新话题"
		},
		behaviors: [{ type: "callback", value: { op: `routepick:${token}:n` } }]
	});
	return {
		schema: "2.0",
		header: { title: {
			tag: "plain_text",
			content: candidates.length ? "📌 这条消息送进哪个会话？" : "📌 这条消息怎么处理？"
		} },
		body: { elements }
	};
}
/**
* 1.0.29 选择卡暂存器：每个单聊最多一条等待中的消息，同一聊天的新消息会顶掉旧卡（旧卡改成「已被替代」）。
* 暂存只放内存：不落盘、不进 WAL、不进 dedupe。超时/重启都会丢掉这一条——这是「极简兜底」故意接受的取舍，
* 丢的只是正在等用户点的一条消息，不影响其它路径。
* deps: candidatesFor(chatId)->[{sessionKey,label,hasThread,sessionId,title}]、sendCard(chatId,card)->句柄、
* patchCard(句柄,card)、replay(entry,sessionKey)->bool、threadFor(entry,candidate)->新话题键（候选没话题时才调，
* 拿不到返回 ""）、newThread(entry)->bool、notifyExpired(entry)、ttlMs、logger。
* 1.0.32: 候选最多 4 个（+1 个「开一个新话题」），候选带 hasThread=false 表示这个会话还没有话题。
*/
function createRoutePickStore(deps) {
	const items = new Map();
	const ttlMs = Number(deps?.ttlMs) > 0 ? Number(deps.ttlMs) : 6e5;
	const logger = deps?.logger;
	let seq = 0;
	const newToken = () => `${Date.now().toString(36)}${(seq = (seq + 1) % 1296).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const previewOf = (msg) => String(msg?.text ?? msg?.content ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
	const patch = (entry, card) => {
		try {
			if (!entry?.cardEntry?.cardId || typeof deps?.patchCard !== "function") return;
			Promise.resolve(deps.patchCard(entry.cardEntry, card)).catch(() => void 0);
		} catch {}
	};
	const drop = (entry, state) => {
		if (!entry) return;
		clearTimeout(entry.timer);
		if (items.get(entry.chatId) === entry) items.delete(entry.chatId);
		if (state) patch(entry, buildRoutePickCard({ state }));
	};
	async function offer(msg, attachments) {
		const chatId = String(msg?.chatId ?? "");
		if (!chatId || !msg?.messageId || typeof deps?.sendCard !== "function") return false;
		let all = [];
		try {
			all = await Promise.resolve(deps.candidatesFor?.(chatId) ?? []);
		} catch (err) {
			logger?.warn?.(`route pick candidates failed: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
		// 1.0.32: 候选可能还没话题（sessionKey 为空）——按 sessionId 也要留下，上限 4 个；保留 title/cwd 给建话题用。
		const candidates = (Array.isArray(all) ? all : []).filter((c) => c?.sessionKey || c?.sessionId).slice(0, 4).map((c) => ({
			...c,
			sessionKey: String(c?.sessionKey ?? ""),
			label: String(c?.label ?? "").trim()
		}));
		drop(items.get(chatId), "superseded");
		const token = newToken();
		const entry = {
			token,
			chatId,
			msg: { ...msg },
			attachments,
			candidates,
			cardEntry: void 0,
			timer: void 0,
			at: Date.now()
		};
		items.set(chatId, entry);
		try {
			entry.cardEntry = await deps.sendCard(chatId, buildRoutePickCard({
				preview: previewOf(msg),
				candidates,
				token
			}));
		} catch (err) {
			items.delete(chatId);
			logger?.warn?.(`route pick card failed: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
		const timer = setTimeout(() => {
			if (items.get(chatId) !== entry) return;
			drop(entry, "expired");
			try {
				Promise.resolve(deps.notifyExpired?.(entry)).catch(() => void 0);
			} catch {}
		}, ttlMs);
		timer.unref?.();
		entry.timer = timer;
		logger?.info?.(`route pick offered: chat=${chatId} candidates=${candidates.length} token=${token}`);
		return true;
	}
	function pick(token, choice) {
		if (!token) return void 0;
		let entry;
		for (const it of items.values()) if (it.token === token) {
			entry = it;
			break;
		}
		if (!entry) return void 0;
		clearTimeout(entry.timer);
		items.delete(entry.chatId);
		const isNew = choice === "n";
		const target = isNew ? void 0 : entry.candidates[Number(choice)];
		if (!isNew && !target) {
			patch(entry, buildRoutePickCard({ state: "expired" }));
			return {
				text: "没找到你选的话题（这张卡可能已失效），这条消息没发出去。",
				done: Promise.resolve(false)
			};
		}
		const label = target?.label || target?.sessionKey || "";
		const pickedLabel = isNew ? "新话题" : String(target?.title ?? "").trim() || label;
		logger?.info?.(`route pick: chat=${entry.chatId} target=${isNew ? "new-thread" : target.sessionKey || target.sessionId || "?"}`);
		// 1.0.32: 候选分两支——已有话题就按原行为直接重投；没有话题先建话题拿新键，再按新键重投。
		// 建话题失败（拿不到根消息 id / 发送报错）返回 false，由下面统一把卡片改成失败提示，不抛给回调层。
		const deliver = async () => {
			if (isNew) return await deps?.newThread?.(entry);
			if (target.hasThread === false) {
				const key = String(await deps?.threadFor?.(entry, target) ?? "");
				if (!key) return false;
				return await deps?.replay?.(entry, key);
			}
			return await deps?.replay?.(entry, target.sessionKey);
		};
		const done = Promise.resolve(deliver()).then((ok) => {
			patch(entry, buildRoutePickCard({
				state: ok === false ? "failed" : "picked",
				pickedLabel
			}));
			return ok !== false;
		}).catch((err) => {
			logger?.warn?.(`route pick replay failed: ${err instanceof Error ? err.message : String(err)}`);
			patch(entry, buildRoutePickCard({ state: "failed" }));
			return false;
		});
		return {
			text: isNew ? "✅ 已按你的选择开新话题，正在把这条消息发过去。" : `✅ 已发到：${pickedLabel || "所选话题"}`,
			done
		};
	}
	return {
		offer,
		pick,
		size: () => items.size,
		get: (chatId) => items.get(String(chatId ?? ""))
	};
}
export { buildRootSummaryCard, buildRoutePickCard, buildThreadTodoCard, collectThreadTodos, createRootSummarySender, createRoutePickStore, pickRouteCandidates, relativeTimeText, routeCandidateLabel, routeCandidateUsable, shouldOfferRoutePick, threadOpenUrl };