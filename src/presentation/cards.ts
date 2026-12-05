import { randomUUID } from "node:crypto";
/**
* 1.0.15: 给卡片里所有回调按钮的 value 补上会话键（sk），卡片回调据此还原所属会话，
* 不再靠 chatId 猜（单聊多话题共用一个 chatId 时猜必错）。
*/
function withSessionKey(card, sessionKey) {
	if (!sessionKey || !card || typeof card !== "object") return card;
	const walk = (node) => {
		if (Array.isArray(node)) {
			for (const item of node) walk(item);
			return;
		}
		if (!node || typeof node !== "object") return;
		for (const [key, value] of Object.entries(node)) {
			if (key === "behaviors" && Array.isArray(value)) for (const beh of value) {
				if (beh && typeof beh === "object" && beh.type === "callback" && beh.value && typeof beh.value === "object" && !Array.isArray(beh.value) && !beh.value.sk) beh.value.sk = sessionKey;
				else walk(beh);
			} else walk(value);
		}
	};
	walk(card);
	return card;
}
/**
* schema 2.0 按钮：直接作为组件放 elements（平铺、宽度完整不缩略）；
* 交互回传用 behaviors:[{type:"callback",value}]（card.action.trigger 回调返回 value）。
*/
function button(text, value, style) {
	const b = {
		tag: "button",
		width: "fill",
		text: {
			tag: "plain_text",
			content: text
		},
		behaviors: [{
			type: "callback",
			value
		}]
	};
	if (style === "primary") b.type = "primary";
	if (style === "danger") b.type = "danger";
	return b;
}
/**
* 还没绑话题的单聊卡片给一个「新建话题」入口，点了复用 sthread 回调（建话题 + 绑定 + 话题内发确认卡）。
* threadMessageId 非空 = 会话已绑话题、卡片会进话题，不再给入口；不传（undefined）= 调用方没有话题上下文，也不给入口；
* 只有显式传空串才表示「确认没有话题」，避免老调用点凭空多出按钮。群聊没有话题概念（sthread 会被拒），直接不渲染。
*/
function threadEntryButton(opts = {}) {
	const sid = String(opts.sid ?? "");
	if (!sid) return void 0;
	if (opts.chatType === "group") return void 0;
	if (typeof opts.threadMessageId !== "string" || opts.threadMessageId) return void 0;
	return button("新建话题", { op: `sthread:${encodeURIComponent(sid)}` });
}
/**
* Heuristic: does this reply carry markdown worth rendering as a card?
* Matches headings, lists, fenced code, blockquotes, bold, tables and
* paragraph breaks (pi-feishu-link rich-text mode selection).
*/
function looksLikeMarkdown(text) {
	const t = text.trim();
	if (!t) return false;
	if (/(^|\n)\s*(#{1,6}\s|[-*+]\s|\d+\.\s|```|>\s|\*\*|\|.*\|)/.test(t) || t.includes("\n\n")) return true;
	return false;
}
function markdownCard(markdown, opts = {}) {
	return {
		schema: "2.0",
		...opts.header ? { header: {
			title: {
				tag: "plain_text",
				content: opts.header
			},
		} } : {},
		body: { elements: [{
			tag: "markdown",
			content: markdown
		}] }
	};
}
/**
* Agent preset options (DSH agent-presets).
*
* `AGENT_PRESETS` is the FALLBACK roster — the four shipped presets — used
* when the live DSH agentPresets service is unreachable. When the service is
* up, the bridge renders the dynamic roster (shipped + user-authored) instead;
* see the DshSessionBackend.listPresets surface.
*/
const AGENT_PRESETS = [
	{
		id: "standard",
		label: "标准模式",
		desc: "全能：文件/Shell/检索/Skills/目标/子代理/工作流",
		trust: "system"
	},
	{
		id: "ptc",
		label: "PTC 模式",
		desc: "标准能力 + Code Mode（多步操作一次执行，更快）",
		trust: "system"
	},
	{
		id: "minimal",
		label: "极简模式",
		desc: "仅 bash + 文件编辑，轻量省 token",
		trust: "system"
	},
	{
		id: "cordis",
		label: "创造模式",
		desc: "标准能力 + preset 创作工具（面向开发者）",
		trust: "system"
	}
];
/** Permission preset options (dsh-permission-presets). */
const PERMISSION_PRESETS = [
	{
		id: "read-only",
		label: "只读",
		desc: "沙箱只读，危险操作需审批"
	},
	{
		id: "workspace-write",
		label: "工作区写",
		desc: "仅工作区可写，危险操作需审批"
	},
	{
		id: "danger-full-access",
		label: "Full access",
		desc: "全访问 + 审批 never（默认）"
	}
];
/** Append action buttons to a markdown card's body. */
function withButtons(card, buttons) {
	const c = card;
	return {
		...c,
		body: {
			...c.body ?? {},
			elements: [...c.body?.elements ?? [], ...buttons]
		}
	};
}
/**
* Intent-confirmation card (DSH ask_user_question → Feishu).
*
* Single-select (default): one button per option, answered immediately via op
* "uqa:<questionId>:<optionIndex>".
*
* Multi-select (multiSelect === true): a form_container with a
* multi_select_static dropdown; the user taps 提交 and the onSubmit callback
* returns action.formValue.answer (string[] of option indexes) via op
* "uqam:<questionId>".
*
* The footer always invites a plain-text reply as a custom answer.
*/
function questionCard(q) {
	const header = q.header ? { header: {
		title: {
			tag: "plain_text",
			content: q.header
		},
	} } : {};
	if (q.multiSelect) {
		const options = (q.options ?? []).map((o, i) => ({
			text: {
				tag: "plain_text",
				content: o.label
			},
			value: String(i)
		}));
		return {
			schema: "2.0",
			...header,
			body: { elements: [
				{
					tag: "markdown",
					content: q.question
				},
				...q.detail ? [{
					tag: "markdown",
					content: q.detail
				}] : [],
				{
					tag: "form",
					name: `qform_${q.id}`,
					elements: [
						{
							tag: "multi_select_static",
							name: `answer_${q.id}`,
							placeholder: {
							tag: "plain_text",
							content: "请选择（可多选）…"
							},
							options
						},
						{
							tag: "input",
							name: `custom_${q.id}`,
							width: "fill",
							placeholder: {
								tag: "plain_text",
								content: "不选选项？在这里写自定义答案…"
							},
							max_length: 1000
						},
						{
							tag: "button",
							text: { tag: "plain_text", content: "提交" },
							type: "primary",
							form_action_type: "submit",
							name: `qsubmit_${q.id}`,
							behaviors: [{ type: "callback", value: { op: `uqam:${q.id}` } }]
						}
					]
				},
				{
					tag: "markdown",
					content: "勾选后提交；也可以在输入框写自定义答案，或直接发消息"
				}
			] }
		};
	}
	const elements = [{
		tag: "markdown",
		content: q.question
	}, ...q.detail ? [{
		tag: "markdown",
		content: q.detail
	}] : []];
	(q.options ?? []).forEach((o, i) => {
		elements.push(button(o.label, { op: `uqa:${q.id}:${i}` }));
	});
	elements.push({
		tag: "form",
		name: `qform_${q.id}`,
		elements: [
			{
				tag: "input",
				name: `custom_${q.id}`,
				width: "fill",
				placeholder: {
					tag: "plain_text",
					content: "不选选项？在这里写自定义答案…"
				},
				max_length: 1000
			},
			{
				tag: "button",
				name: `qsubmit_${q.id}`,
				text: { tag: "plain_text", content: "提交自定义答案" },
				type: "primary",
				width: "fill",
				form_action_type: "submit",
				behaviors: [{ type: "callback", value: { op: `uqac:${q.id}` } }]
			}
		]
	});
	elements.push({
		tag: "markdown",
		content: "点选项直接作答；也可以在输入框写自定义答案，或直接发消息"
	});
	return {
		schema: "2.0",
		...header,
		body: { elements }
	};
}
/**
* 1.0.5: 只取提问里的交互元素（选项按钮 / 表单），用于把提问直接嵌进轮次卡。
*/
function questionCardElements(q) {
	return questionCard(q).body.elements;
}
/**
* 1.0.5: 提问卡的收尾态 —— 去掉按钮与表单，只留问题、答复记录与提示。
*/
function questionAnsweredCard(q, note) {
	const header = q?.header ? {
		header: {
			title: {
				tag: "plain_text",
				content: q.header
			},
		}
	} : {};
	const elements = [];
	if (q?.question) elements.push({ tag: "markdown", content: q.question });
	if (q?.detail) elements.push({ tag: "markdown", content: q.detail });
	elements.push({ tag: "markdown", content: note });
	elements.push({ tag: "markdown", content: "这条提问已结束，可以直接发消息继续。" });
	return {
		schema: "2.0",
		...header,
		body: { elements }
	};
}
/**
* 1.0.6: 提问的纯文本要素（题目 + 说明），已答的题只展示内容、不再展示按钮与表单。
*/
function questionStaticElements(q) {
	const elements = [];
	if (q?.question) elements.push({ tag: "markdown", content: String(q.question) });
	if (q?.detail) elements.push({ tag: "markdown", content: String(q.detail) });
	return elements;
}
/**
* 1.0.6: 多题里找下一道未答题（从 from 之后开始，绕回开头）。
*/
function nextUnansweredIndex(items, from) {
	const list = Array.isArray(items) ? items : [];
	const n = list.length;
	for (let k = 1; k <= n; k++) {
		const i = (from + k) % n;
		if (!list[i]?.answer) return i;
	}
	return -1;
}
/**
* 1.0.6: 多题切换的翻页按钮（不设颜色，size=small）。
*/
function pagerButton(text, op) {
	return {
		tag: "button",
		size: "small",
		text: { tag: "plain_text", content: text },
		behaviors: [{ type: "callback", value: { op } }]
	};
}
/**
* 1.0.6: 一次只渲染当前一题：上方「第 i/n 题」，中间是这一题自己的按钮/表单（已答则换成答复记录），
* 底部一行「‹ 上一题」「下一题 ›」。题与题不再平铺。
* items: [{ id, title, elements, staticElements, answer }]，answer 非空表示已答。
*/
function questionPagerElements(items, index, navOp) {
	const list = Array.isArray(items) ? items.filter(Boolean) : [];
	const total = list.length;
	if (!total) return [];
	const raw = Number(index);
	const idx = Math.min(Math.max(Number.isFinite(raw) ? Math.floor(raw) : 0, 0), total - 1);
	const cur = list[idx] ?? {};
	const elements = [];
	if (total > 1) elements.push({ tag: "markdown", content: `**第 ${idx + 1}/${total} 题**` });
	const body = cur.answer ? cur.staticElements ?? [] : cur.elements ?? [];
	for (const el of body) elements.push(el);
	if (cur.answer) elements.push({ tag: "markdown", content: String(cur.answer) });
	if (total > 1 && typeof navOp === "function") {
		const navs = [];
		if (idx > 0) navs.push(pagerButton("‹ 上一题", navOp(idx - 1)));
		if (idx < total - 1) navs.push(pagerButton("下一题 ›", navOp(idx + 1)));
		if (navs.length) elements.push({
			tag: "column_set",
			flex_mode: "flow",
			columns: navs.map((nav) => ({ tag: "column", width: "auto", elements: [nav] }))
		});
	}
	return elements;
}
/**
* 1.0.6: 独立提问卡 —— 没有轮次卡可嵌时，同一次 ask_user_question 的多道题合成一张可切换的卡：
* 建卡一次，之后作答、切换都原地 updateCard，不再每题一张。
* deps: { api: { createCard(chatId, card) -> {cardId, sequence}, updateCard(cardId, body) }, logger, uuid }
*/
function createQuestionPager(deps = {}) {
	const groups = /* @__PURE__ */ new Map();
	let seq = 0;
	const render = (g) => {
		const allAnswered = g.items.length > 0 && g.items.every((it) => Boolean(it.answer));
		const elements = questionPagerElements(g.items, g.index, (i) => `uqnavc:${encodeURIComponent(g.token)}:${i}`);
		if (allAnswered) elements.push({ tag: "markdown", content: "这条提问已结束，可以直接发消息继续。" });
		return {
			schema: "2.0",
			header: {
				title: { tag: "plain_text", content: g.header },
			},
			body: { elements }
		};
	};
	const seqOf = (chatId) => {
		try {
			return Number(deps.activity?.seq?.(chatId) ?? 0) || 0;
		} catch {
			return 0;
		}
	};
	const pushedUp = (g) => Boolean(g.cardId && g.anchorSeq !== void 0 && seqOf(g.chatId) > g.anchorSeq);
	const parkedCard = (g) => ({
		schema: "2.0",
		header: { title: { tag: "plain_text", content: g.header || "提问" } },
		body: { elements: [{ tag: "markdown", content: "已移到下方 ↓" }] }
	});
	const put = async (g) => {
		if (!g.cardId) return false;
		g.sequence = (g.sequence ?? 0) + 1;
		try {
			await deps.api.updateCard(g.cardId, {
				card: { type: "card_json", data: JSON.stringify(render(g)) },
				sequence: g.sequence,
				uuid: deps.uuid?.() ?? randomUUID()
			});
			return true;
		} catch (err) {
			deps.logger?.warn?.(`question pager update failed: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
	};
	/** 1.0.10: 提问卡被顶到上面后，在聊天底部重开一张，旧卡原地收成一行提示。 */
	const moveDown = async (g) => {
		const oldCardId = g.cardId;
		const oldSequence = g.sequence ?? 0;
		let card;
		try {
			const entry = await deps.api.createCard(g.chatId, render(g), g.thread);
			const cardId = entry?.cardId;
			if (!cardId) throw new Error("CardKit create returned no card_id");
			g.cardId = cardId;
			g.sequence = entry?.sequence ?? 0;
			g.anchorSeq = seqOf(g.chatId);
			card = parkedCard(g);
			deps.logger?.info?.(`question pager moved: token=${g.token} card=${cardId}`);
		} catch (err) {
			deps.logger?.warn?.(`question pager move failed: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
		if (oldCardId && oldCardId !== g.cardId) {
			try {
				await deps.api.updateCard(oldCardId, {
					card: { type: "card_json", data: JSON.stringify(card) },
					sequence: oldSequence + 1,
					uuid: deps.uuid?.() ?? randomUUID()
				});
			} catch (err) {
				deps.logger?.warn?.(`question pager park failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		return true;
	};
	return {
		async open(chatId, header, questions, thread) {
			const token = `qc${(seq = seq + 1).toString(36)}${Date.now().toString(36)}`;
			const g = {
				token,
				chatId,
				thread,
				header: String(header ?? ""),
				index: 0,
				cardId: void 0,
				sequence: 0,
				items: (Array.isArray(questions) ? questions : []).filter(Boolean).map((q) => ({
					id: String(q?.id ?? ""),
					title: String(q?.title ?? ""),
					elements: q?.elements ?? [],
					staticElements: q?.staticElements ?? [{ tag: "markdown", content: String(q?.title ?? "") }],
					answer: ""
				}))
			};
			groups.set(token, g);
			while (groups.size > 20) {
				const oldest = groups.keys().next().value;
				if (oldest === void 0 || oldest === token) break;
				groups.delete(oldest);
			}
			// 1.0.20: 首建独立提问卡时带上 open() 收到的话题落点，避免首次建卡掉到主窗口顶层。
			const entry = await deps.api.createCard(chatId, render(g), g.thread);
			g.cardId = entry?.cardId;
			g.sequence = entry?.sequence ?? 0;
			g.anchorSeq = seqOf(chatId);
			return { token, cardId: g.cardId };
		},
		navigate(token, index) {
			const g = groups.get(String(token ?? ""));
			if (!g) return false;
			const idx = Number(index);
			if (!Number.isFinite(idx)) return false;
			g.index = Math.min(Math.max(Math.floor(idx), 0), Math.max(0, g.items.length - 1));
			void put(g);
			return true;
		},
		answered(token, questionId, note) {
			const g = groups.get(String(token ?? ""));
			if (!g) return false;
			const i = g.items.findIndex((it) => it.id === String(questionId ?? ""));
			if (i >= 0) {
				g.items[i].answer = String(note ?? "");
				const openIdx = nextUnansweredIndex(g.items, i);
				g.index = openIdx < 0 ? i : openIdx;
			}
			// 1.0.10: 卡已被顶上去时，剩余题目不能被埋在聊天上面——底部重开一张，失败的退回原地更新。
			const settle = async () => {
				let ok;
				if (pushedUp(g)) {
					ok = await moveDown(g);
					if (!ok) ok = await put(g);
				} else ok = await put(g);
				const answered = g.items.filter((it) => Boolean(it.answer)).length;
				deps.logger?.info?.(`question pager settled: token=${g.token} card=${g.cardId ?? ""} answered=${answered}/${g.items.length} ok=${ok}`);
			};
			void settle();
			return true;
		},
		has: (token) => groups.has(String(token ?? "")),
		inspect: (token) => {
			const g = groups.get(String(token ?? ""));
			if (!g) return void 0;
			return {
				token: g.token,
				cardId: g.cardId,
				sequence: g.sequence,
				index: g.index,
				items: g.items.map((it) => ({ id: it.id, answered: Boolean(it.answer) }))
			};
		}
	};
}
/**
* 1.0.6: 一张卡里可能并排挂多道题的独立表单，飞书回传的 formValue 既可能是扁平 map
* （key 是表单项 name），也可能按表单名分组。这里取出当前这一题自己的字段。
*/
function questionFormValues(raw, questionId) {
	const fv = raw?.action?.formValue ?? raw?.action?.form_value;
	const flat = fv && typeof fv === "object" ? fv : {};
	const grouped = questionId ? flat[`qform_${questionId}`] : void 0;
	const src = grouped && typeof grouped === "object" ? grouped : flat;
	const pick = (key) => {
		const v = src[key];
		if (v !== void 0) return v;
		return questionId ? src[`${key}_${questionId}`] : void 0;
	};
	return { answer: pick("answer"), custom: pick("custom") };
}
/**
* 1.0.5: 从网页侧返回的答案里取第 index 条的摘要（结构不明时返回空串）。
*/
function summarizeAnswers(value, index) {
	try {
		const list = value?.answers ?? value?.value?.answers ?? (Array.isArray(value) ? value : []);
		const a = (Array.isArray(list) ? list[index] : void 0) ?? {};
		const sel = Array.isArray(a.selected) ? a.selected.filter(Boolean).join("、") : a.selected ? String(a.selected) : "";
		const custom = a.custom ? `自定义：${String(a.custom).slice(0, 40)}` : "";
		const text = [sel, custom].filter(Boolean).join("；");
		return text ? `：${text.slice(0, 80)}` : "";
	} catch {
		return "";
	}
}
/** Single-select mode picker card — tap a button to switch (no typing). */
function modeCard(current, presets) {
	return markdownCard([
		"**Agent 模式**（单选，点按钮即切换，下条消息生效）",
		"",
		...(presets && presets.length > 0 ? presets : AGENT_PRESETS).map((p) => `- ${p.label}${p.trust === "user" ? "（自定义）" : ""}${current === p.id ? " ← 当前" : ""}：${p.desc ?? p.id}${p.broken ? `（不可用：${p.broken}）` : ""}`)
	].join("\n"), {
		header: "切换模式",
		accent: true
	});
}
/** Model picker card grouped by provider: provider header + one button per model. */
function modelCard(current, groups) {
	const elements = [{
		tag: "markdown",
		content: `**当前模型**: ${current?.provider ?? "?"}/${current?.model ?? "未设置"}`
	}, {
		tag: "markdown",
		content: "**按供应商选择模型**（点按钮即切换，下条消息生效）"
	}];
	let first = true;
	for (const g of groups) {
		if (g.models.length === 0) continue;
		if (!first) elements.push({ tag: "hr" });
		first = false;
		elements.push({
			tag: "markdown",
			content: `**${g.label ?? g.provider}**`
		});
		for (const m of g.models) elements.push({
			tag: "button",
			width: "fill",
			text: {
				tag: "plain_text",
				content: m.name ?? m.id
			},
			behaviors: [{
				type: "callback",
				value: { op: `model:${g.provider}/${m.id}` }
			}]
		});
	}
	if (first) elements.push({
		tag: "markdown",
		content: "（无可用模型列表）"
	});
	return {
		schema: "2.0",
		header: {
			title: {
				tag: "plain_text",
				content: "切换模型"
			},
		},
		body: { elements }
	};
}
/** Single-select permission picker card. */
function permissionCard(current) {
	return markdownCard([
		"**权限模式**（单选，点按钮即切换）",
		"",
		...PERMISSION_PRESETS.map((p) => `- ${p.label}${current === p.id ? " ← 当前" : ""}：${p.desc}`)
	].join("\n"), {
		header: "切换权限",
		accent: true
	});
}
/**
* Workspace history picker card (/resume): one button per historical session
* of the CURRENT workspace (newest first).
*
* User-friendliness decisions:
* - Relative times (5 分钟前 / 3 天前) instead of raw timestamps.
* - Stored preset badge per row; the CURRENT session is listed too but its
*   button is disabled (users see where they are).
* - Button op carries the session id URI-ENCODED — the card-action dispatcher
*   splits op at the FIRST ":" and lark-link session ids are full of colons
*   (`lark-link:dm:oc_x:nonce:0`); an unencoded id would lose its prefix and
*   the click would resolve to 未找到会话.
*/
function resumeCard(sessions, currentSessionId, opts = {}) {
	const now = opts.now ?? Date.now;
	const rel = (ts) => {
		const d = Math.max(0, now() - ts);
		const m = Math.floor(d / 6e4);
		if (m < 1) return "刚刚";
		if (m < 60) return `${m} 分钟前`;
		const h = Math.floor(m / 60);
		if (h < 24) return `${h} 小时前`;
		const day = Math.floor(h / 24);
		if (day < 30) return `${day} 天前`;
		return new Date(ts).toLocaleDateString("zh-CN");
	};
	const elements = [{
		tag: "markdown",
		content: "**恢复历史会话**（点按钮即恢复；或直接回复 `/resume <序号>`）"
	}];
	let n = 0;
	sessions.forEach((s) => {
		const isCurrent = s.id === currentSessionId;
		const titlePart = s.title ? s.title.slice(0, 32) : "会话";
		const btn = button(isCurrent ? `当前会话: ${titlePart}（${rel(s.createdAt)}）` : `#${++n} ${titlePart}（${rel(s.createdAt)}）`, { op: `resume:${encodeURIComponent(s.id)}` });
		if (isCurrent) btn.disabled = true;
		elements.push(btn);
	});
	if (currentSessionId && !sessions.some((s) => s.id === currentSessionId)) elements.push({
		tag: "markdown",
		content: `- 当前会话：刚刚开始（发消息即在此会话继续）`
	});
	if (sessions.length === 0) elements.push({
		tag: "markdown",
		content: "（该工作区暂无历史会话日志）"
	});
	elements.push({
		tag: "markdown",
		content: [
			"———",
			"💡 恢复后**下一条消息接续历史上下文**；此前的会话仍然保留，随时可再 `/resume` 切回。",
			"新起会话用 `/new`；换工作区用 `/workspace <路径>`。"
		].join("\n")
	});
	return {
		schema: "2.0",
		header: {
			title: {
				tag: "plain_text",
				content: "恢复历史会话"
			},
		},
		body: { elements }
	};
}
function sessionStatusLabel(st, lastError) {
	if (lastError) return "🔴 上次出错";
	if (st?.pendingInput?.includes?.("approval")) return "⏳ 等审批";
	if (st?.pendingInput?.includes?.("question")) return "❓ 等回答";
	if (st?.running) return "🟢 在跑";
	if (st?.active) return "⚪ 空闲";
	return "💤 休眠";
}
function sessionMdWidth(text) {
	let w = 0;
	for (const ch of String(text ?? "")) {
		const cp = ch.codePointAt(0) ?? 0;
		const wide = cp >= 0x1100 && (cp <= 0x115f || cp === 0x2329 || cp === 0x232a || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe19) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6));
		w += wide ? 2 : 1;
	}
	return w;
}
function truncateSessionTitle(text, max = 36) {
	const s = String(text ?? "");
	if (sessionMdWidth(s) <= max) return s;
	const chars = Array.from(s);
	const budget = max - 2;
	let width = 0;
	let cut = 0;
	let lastBreak = 0;
	for (let i = 0; i < chars.length; i++) {
		const w = sessionMdWidth(chars[i]);
		if (width + w > budget) break;
		width += w;
		cut = i + 1;
		if (chars[i] === " " || chars[i] === "-" || chars[i] === "_") lastBreak = cut;
	}
	let end = cut;
	if (lastBreak > 0 && sessionMdWidth(chars.slice(0, lastBreak).join("")) >= Math.floor(budget * 0.6)) end = lastBreak;
	const head = chars.slice(0, end).join("").replace(/\s+$/, "");
	return `${head}…`;
}
function shortSid(id) {
	const s = String(id ?? "");
	return (s.startsWith("session-") ? s.slice(8) : s).slice(0, 8);
}
/**
* 1.0.5 轮次卡：一轮一张卡、原地更新。运行中 → 等你回答 → 运行中 → 已完成/出错/已中止。
* 不设置 header 模板与颜色，状态只用 emoji 与文本表达。
*/
function elapsedText(ms) {
	const d = typeof ms === "number" && ms >= 0 ? ms : 0;
	const total = Math.max(1, Math.round(d / 1e3));
	if (total < 60) return `${total} 秒`;
	const minutes = Math.floor(total / 60);
	const rest = total % 60;
	return rest ? `${minutes} 分 ${rest} 秒` : `${minutes} 分`;
}
function turnStateLine(state, opts = {}) {
	if (state === "running") return `⏳ 运行中（已跑 ${elapsedText(opts.elapsedMs)}）`;
	if (state === "waiting") return `❓ 等你回答（已跑 ${elapsedText(opts.elapsedMs)}）`;
	const icon = state === "done" ? "✅" : state === "aborted" ? "⏹️" : "⚠️";
	const label = opts.label ?? (state === "done" ? "完成" : state === "aborted" ? "已中止" : "出错");
	const dur = typeof opts.elapsedMs === "number" ? ` · 耗时 ${elapsedText(opts.elapsedMs)}` : "";
	return `${icon} **${label}**${dur}`;
}
/**
* 一轮一张卡的 schema 2.0 结构（同一张卡原地更新）。
*/
/**
* 1.0.10: 旧轮次卡被顶到聊天上面之后收成一张只剩标题和一行提示的卡，按钮、表单一律不再出现。
*/
function parkedTurnCard(sid, title) {
	const t = String(title ?? "").trim();
	return {
		schema: "2.0",
		config: { update_multi: true },
		body: { elements: [
			{ tag: "markdown", content: `**${t || "会话"}** · \`${shortSid(sid)}\`` },
			{ tag: "markdown", content: "已移到下方 ↓" }
		] }
	};
}
/**
* 1.0.12: /fulltext on 时完成卡正文的上限。飞书卡片/富文本请求体上限 30KB，中文 UTF-8 3 字节/字，
* 8000 字能到 24KB，所以再加一道「正文 UTF-8 ≤ 20000 字节」；两者取更严者截断，
* 给标题、结果行、表单、按钮和 JSON 转义留出余量。
*/
function fitCardText(raw) {
	const text = String(raw ?? "").trim();
	if (!text) return { text: "（这一轮没有文字回复）", truncated: false };
	const maxChars = 8e3;
	const maxBytes = 2e4;
	const note = "…（后面还有，点「看全文」）";
	const bytesOf = (ch) => {
		const cp = ch.codePointAt(0);
		return cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
	};
	let reserve = 6;
	for (const ch of note) reserve += bytesOf(ch);
	const budget = maxBytes - reserve;
	const chars = Array.from(text);
	let bytes = 0;
	let cut = 0;
	while (cut < chars.length && cut < maxChars) {
		const b = bytesOf(chars[cut]);
		if (bytes + b > budget) break;
		bytes += b;
		cut++;
	}
	if (cut >= chars.length) return { text, truncated: false };
	const kept = chars.slice(0, cut).join("");
	// 截断点落在未闭合的 ``` 代码块内就补一个闭合标记，别让后面的内容被吞进代码块。
	const tail = (kept.split("```").length - 1) % 2 === 1 ? "\n```\n" : "";
	return { text: kept + tail + note, truncated: true };
}
function turnCardState(opts = {}) {
	const sid = String(opts.sessionId ?? "");
	const turn = opts.turn === void 0 || opts.turn === null ? "" : String(opts.turn);
	const title = String(opts.title ?? "").trim();
	const state = opts.state ?? "running";
	const elements = [
		{ tag: "markdown", content: `**${title || "会话"}** · \`${shortSid(sid)}\`` },
		{ tag: "markdown", content: turnStateLine(state, opts) }
	];
	let shownAnswer = "";
	// 1.0.12: 默认是否显示全文（/fulltext）；只有正文真被截断时才留「看全文」。
	let showFull = true;
	if (state === "waiting") {
		const list = Array.isArray(opts.questions) ? opts.questions.filter(Boolean) : [];
		const rawIndex = Number(opts.questionIndex);
		const at = list.length ? Math.min(Math.max(Number.isFinite(rawIndex) ? Math.floor(rawIndex) : 0, 0), list.length - 1) : -1;
		shownAnswer = at >= 0 ? String(list[at]?.answer ?? "") : "";
		elements.push({ tag: "hr" });
		for (const el of questionPagerElements(opts.questions, opts.questionIndex, (i) => `uqnav:${encodeURIComponent(sid)}:${i}`)) elements.push(el);
	} else if (state !== "running") {
		const raw = String(opts.text ?? "").trim();
		// 1.0.12: /fulltext on 时正文按上限多放，只有真被截断才留「看全文」。
		const fitted = opts.fullText ? fitCardText(raw) : { text: raw ? raw.length > 300 ? `${raw.slice(0, 300)}…` : raw : "（这一轮没有文字回复）", truncated: false };
		elements.push({ tag: "markdown", content: fitted.text });
		showFull = !opts.fullText || fitted.truncated;
	}
	// 1.0.6: 当前页已答题的答复记录渲染在题目下面，notes 里就不再重复这一条（其他题的答复照常在下面列出）。
	for (const note of opts.notes ?? []) if (note && note !== shownAnswer) elements.push({ tag: "markdown", content: note });
	// 还没绑话题的单聊轮次卡带「新建话题」入口（见 threadEntryButton 的渲染条件）。
	const topicEntry = threadEntryButton({
		chatId: opts.chatId,
		threadMessageId: opts.threadMessageId,
		chatType: opts.chatType,
		sid
	});
	// 1.0.8: 运行中 / 等你回答都停得掉；终态卡不显示停止。
	if (state === "running" || state === "waiting") {
		elements.push(button("停止", { op: `tstop:${encodeURIComponent(sid)}` }, "danger"));
		if (topicEntry) elements.push(topicEntry);
	}
	if (state === "done" || state === "error" || state === "aborted") {
		const formName = `tform_${sid.replace(/[^a-zA-Z0-9]/g, "").slice(-10) || "s"}`;
		elements.push({
			tag: "form",
			name: formName,
			elements: [
				{
					tag: "input",
					name: "reply",
					width: "fill",
					placeholder: {
						tag: "plain_text",
						content: "继续这一轮，直接输入…"
					},
					max_length: 1000
				},
				{
					tag: "button",
					name: `${formName}_go`,
					text: {
						tag: "plain_text",
						content: "继续"
					},
					type: "primary",
					width: "fill",
					form_action_type: "submit",
					behaviors: [{
						type: "callback",
						value: { op: `sreply:${encodeURIComponent(sid)}` }
					}]
				}
			]
		});
		if (showFull) elements.push(button("看全文", { op: `turnfull:${encodeURIComponent(sid)}${turn ? `#${turn}` : ""}` }, "primary"));
		if (topicEntry) elements.push(topicEntry);
		elements.push(button("会话列表", { op: "sessions" }));
	}
	return {
		schema: "2.0",
		config: { update_multi: true },
		body: { elements }
	};
}
/**
 * 1.0.8 插话回执：steer 成功后在飞书回一条短文字（不建卡、不改轮次卡）。
 */
const STEER_NOTICE = "已插入当前轮，模型做完手头这一步就会看到";
/**
 * 1.0.8 会话忙闲 → DSH 投递模式：在跑就 steer（插进当前轮的下一个 step），空闲就 queue（排下一轮）。
 */
/**
 * 1.0.8 会话是否正在跑（决定入站消息走 steer 还是 followup）：
 * 后端句柄的 isIdle() 只是 `agent.status === "idle"`，而 DSH 的 agent.status 是 phase 对象
 * （{ kind: "idle" | "running" | ... }），字符串比较可能永远为 false；因此这里同时看 kind。
 * 任一信号说空闲就算空闲；没有任何信号时按不忙处理（走 followup，保住 inbound 计数）。
 */
function agentLooksBusy(agent) {
	if (!agent) return false;
	try {
		if (agent.isIdle?.() === true) return false;
	} catch {}
	const st = agent.rawAgent?.status ?? agent.status;
	const kind = typeof st === "string" ? st : st?.kind;
	if (kind) return kind !== "idle";
	return agent.isIdle?.() === false;
}
function promptModeFor(before) {
	return before?.running ? "steer" : "queue";
}
/**
 * 1.0.8 飞书入站分流：
 * - 忙：steer 复用同一套 content 组装，插进当前轮下一个 step（同一 turn，不产生 turn/start），成功后回一条短文字；
 *   steer 失败（老 DSH 没有 steer / 会话刚结束）回落 followup。
 * - 空闲：原 followup 路径（排下一轮），照旧 noteInbound。
 * 忙判定：handle.isIdle() 取反（agent.status !== "idle"），与 1.0.7 空闲回收同一依据。
 * steer 绝不能 noteInbound：它不产生 turn/start，计数没人消费，会把后续网页轮次误判成飞书入站。
 */
async function deliverInbound(agent, text, attachments, opts = {}) {
	const label = opts.label ?? "session";
	// 1.0.12: 忙判定只算一次，后续分支与诊断日志复用同一个值。
	const busy = agentLooksBusy(agent);
	const steerable = typeof agent.steer === "function";
	let steered = false;
	if (busy && steerable) {
		try {
			await agent.steer(text, attachments);
			steered = true;
		} catch (err) {
			opts.logger?.warn?.(`steer failed for ${label}, falling back to followup: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	if (steered) {
		let notice = "none";
		if (opts.notice && opts.notify) {
			try {
				await opts.notify(opts.notice);
				notice = "sent";
			} catch (err) {
				notice = "failed";
				opts.logger?.warn?.(`steer notice failed for ${label}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		opts.logger?.info?.(`inbound delivered: mode=steer busy=true notice=${notice} label=${label}`);
		return "steer";
	}
	const undo = opts.noteInbound?.(opts.sessionId);
	try {
		await agent.followup(text, attachments);
		opts.logger?.info?.(`inbound delivered: mode=followup busy=${busy} steerable=${steerable} label=${label}`);
		return "followup";
	} catch (err) {
		undo?.();
		opts.logger?.warn?.(`followup failed for ${label}: ${String(err)}`);
		return "failed";
	}
}
/**
* 1.0.5 轮次卡状态机：按 sessionId 追踪一轮，建卡一次之后只做串行原地更新。
* deps: { api:{createCard,deliverCard,updateCard}, chatFor(sid), titleFor(sid), onFallback(opts), logger, thresholdMs, tickMs, now, uuid }
*/
function createTurnCardSync(deps = {}) {
	const now = deps.now ?? Date.now;
	const thresholdMs = deps.thresholdMs ?? 12e4;
	const tickMs = deps.tickMs ?? 6e4;
	const tracked = /* @__PURE__ */ new Map();
	const inboundAt = /* @__PURE__ */ new Map();
	const promptAt = /* @__PURE__ */ new Map();
	const chains = /* @__PURE__ */ new Map();
	const warned = /* @__PURE__ */ new Set();
	const warn = (what, err) => {
		const key = String(what);
		if (warned.has(key)) return;
		warned.add(key);
		deps.logger?.warn?.(`turn card ${key}: ${err instanceof Error ? err.message : String(err)}`);
	};
	const activitySeq = (chatId) => {
		try {
			return Number(deps.activity?.seq?.(chatId) ?? 0) || 0;
		} catch {
			return 0;
		}
	};
	/** 1.0.10: 建卡之后这个 chat 又冒出新消息 → 这张卡已被顶到上面，不能再在「原地」更新里等结果。 */
	const pushedUp = (st) => Boolean(st.cardId && st.anchorSeq !== void 0 && activitySeq(st.chatId) > st.anchorSeq);
	const reasonState = (reason) => {
		const kind = String(typeof reason === "string" ? reason : reason?.kind ?? "completed");
		if (kind === "error" || reason && typeof reason === "object" && reason.error) return { state: "error", label: "出错" };
		if (kind === "aborted" || kind === "interrupted") return { state: "aborted", label: "已中止" };
		if (kind === "blocked") return { state: "aborted", label: "已中止（阻塞）" };
		if (kind === "max-tokens") return { state: "done", label: "完成（达到 token 上限）" };
		return { state: "done", label: "完成" };
	};
	const clearThreshold = (st) => {
		if (st.thresholdTimer) {
			clearTimeout(st.thresholdTimer);
			st.thresholdTimer = void 0;
		}
	};
	const stopTick = (st) => {
		if (st.ticker) {
			clearInterval(st.ticker);
			st.ticker = void 0;
		}
	};
	// 1.0.12: 轮次号（turn）进卡片状态，看全文按钮才能定位到具体一轮。
	const turnOf = (event) => {
		const t = event?.data?.turn ?? event?.turn;
		return t === void 0 || t === null ? "" : String(t);
	};
	const prune = () => {
		if (tracked.size <= 50) return;
		for (const [sid, st] of tracked) {
			if (tracked.size <= 40) break;
			if (st.endedAt) {
				tracked.delete(sid);
				chains.delete(sid);
			}
		}
	};
	const present = (st, state, extra = {}) => turnCardState({
		sessionId: st.sid,
		turn: st.turn,
		title: st.title ?? "",
		state,
		label: extra.label ?? st.label,
		elapsedMs: extra.elapsedMs ?? (state === "running" || state === "waiting" ? now() - st.startedAt : st.elapsedMs ?? now() - st.startedAt),
		text: extra.text ?? st.text,
		fullText: deps.fullText?.() === true,
		notes: extra.notes ?? st.notes,
		questions: state === "waiting" ? extra.questions ?? st.questionItems : void 0,
		questionIndex: extra.questionIndex ?? st.questionIndex,
		// 「新建话题」入口：只有调用方给了话题上下文（deps.threadRootFor）才按空串渲染，
		// 老调用点没给 threadRootFor 就传 undefined，不凭空多按钮。
		chatId: st.chatId || deps.chatFor?.(st.sid),
		threadMessageId: deps.threadRootFor ? deps.threadRootFor(st.sid) ?? "" : void 0,
		chatType: deps.chatTypeFor?.(st.sid)
	});
	const putCard = async (st, card, state) => {
		if (!st.cardId) return false;
		const body = () => ({
			card: {
				type: "card_json",
				data: JSON.stringify(card)
			},
			sequence: st.sequence = (st.sequence ?? 0) + 1,
			uuid: deps.uuid?.() ?? randomUUID()
		});
		// 1.0.11: 成功只在状态或题目数变化时记一行，ticker / 流式刷新不刷屏。
		const markUpdated = () => {
			const questions = state === "waiting" ? st.questionItems?.length ?? 0 : 0;
			if (st.logCard === st.cardId && st.logState === state && st.logQuestions === questions) return;
			st.logCard = st.cardId;
			st.logState = state;
			st.logQuestions = questions;
			deps.logger?.info?.(`turn card updated: sid=${st.sid} card=${st.cardId} state=${state} questions=${questions}`);
		};
		const markFailed = (err, phase) => {
			if (st.failCard === st.cardId && st.failState === state) return;
			st.failCard = st.cardId;
			st.failState = state;
			deps.logger?.warn?.(`turn card update failed: sid=${st.sid} card=${st.cardId} state=${state} phase=${phase} error=${err instanceof Error ? err.message : String(err)}`);
		};
		const markOk = () => {
			st.failCard = void 0;
			st.failState = void 0;
			markUpdated();
		};
		try {
			await deps.api.updateCard(st.cardId, body());
			markOk();
			return true;
		} catch (err) {
			const str = String(err);
			if (!(str.includes("230020") || str.includes("rate limit") || str.includes("429"))) {
				markFailed(err, "update");
				return false;
			}
			await new Promise((r) => setTimeout(r, 600));
			try {
				await deps.api.updateCard(st.cardId, body());
				markOk();
				return true;
			} catch (retryErr) {
				markFailed(retryErr, "update-retry");
				return false;
			}
		}
	};
	const startTick = (st) => {
		if (st.ticker) return;
		const t = setInterval(() => {
			if (st.endedAt || st.status !== "running") return;
			void flush(st, "running");
		}, tickMs);
		t.unref?.();
		st.ticker = t;
	};
	const push = async (st, state, extra = {}, opts = {}) => {
		const chatId = extra.chatId || st.chatId || deps.chatFor?.(st.sid);
		if (!chatId) return false;
		st.chatId = chatId;
		if (!st.title) st.title = deps.titleFor?.(st.sid) ?? "";
		const card = present(st, state, extra);
		if (!st.cardId || opts.fresh) {
			try {
				// 1.0.15: 单聊按会话键打 sk，卡片进话题建，按钮回调据此还原会话。
				const created = await deps.api.createCard({
					type: "card_json",
					data: JSON.stringify(withSessionKey(card, deps.keyFor?.(st.sid)))
				});
				const cardId = created?.card_id ?? created?.data?.card_id;
				if (!cardId) throw new Error("CardKit create returned no card_id");
				await deps.api.deliverCard({
					chatId,
					cardId,
					threadMessageId: deps.threadRootFor?.(st.sid) ?? ""
				});
				deps.logger?.info?.(`turn card created: sid=${st.sid} chat=${chatId} card=${cardId}`);
				st.cardId = cardId;
				st.sequence = 0;
				st.anchorSeq = activitySeq(chatId);
				startTick(st);
				return true;
			} catch (err) {
				warn("create", err);
				return false;
			}
		}
		return putCard(st, card, state);
	};
	const chain = (st, run) => {
		const prev = chains.get(st.sid) ?? Promise.resolve();
		const p = prev.then(run, run);
		chains.set(st.sid, p.then(() => void 0, () => void 0));
		return p.then((ok) => Boolean(ok), () => false);
	};
	const flush = (st, state, extra = {}) => chain(st, () => push(st, state, extra));
	const parkOldCard = async (st, cardId, sequence) => {
		try {
			await deps.api.updateCard(cardId, {
				card: {
					type: "card_json",
					data: JSON.stringify(parkedTurnCard(st.sid, st.title))
				},
				sequence,
				uuid: deps.uuid?.() ?? randomUUID()
			});
			return true;
		} catch (err) {
			deps.logger?.warn?.(`turn card park failed: sid=${st.sid} card=${cardId} error=${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
	};
	/**
	* 1.0.10: 这张卡已被顶上去 —— 在聊天底部新建一张完整状态的卡（后续 updateCard 都指向新卡），
	* 旧卡原地收成一行「已移到下方 ↓」。新建失败就退回原地更新，不让用户看不到结果。
	*/
	const moveDown = (st, state, extra = {}) => {
		const oldCardId = st.cardId;
		const oldSequence = st.sequence ?? 0;
		const reason = state === "waiting" ? "question-raised" : "turn-end";
		return chain(st, async () => {
			const ok = await push(st, state, extra, { fresh: true });
			if (!ok) return false;
			if (oldCardId && oldCardId !== st.cardId) await parkOldCard(st, oldCardId, oldSequence + 1);
			deps.logger?.info?.(`turn card moved down: sid=${st.sid} old=${oldCardId || "-"} new=${st.cardId} reason=${reason}`);
			return true;
		});
	};
	return {
		noteInbound(sid) {
			if (!sid) return void 0;
			inboundAt.set(sid, (inboundAt.get(sid) ?? 0) + 1);
			return () => {
				const left = (inboundAt.get(sid) ?? 1) - 1;
				if (left > 0) inboundAt.set(sid, left);
				else inboundAt.delete(sid);
			};
		},
		notePrompt(sid, chatId) {
			if (!sid) return;
			promptAt.set(sid, { chatId });
		},
		isTurnActive: (sid) => {
			const st = tracked.get(sid);
			return Boolean(st && !st.endedAt);
		},
		hasCard: (sid) => Boolean(tracked.get(sid)?.cardId),
		owns: (sid) => {
			const st = tracked.get(sid);
			return Boolean(st && st.origin !== "inbound");
		},
		inspect: (sid) => {
			const st = tracked.get(sid);
			if (!st) return void 0;
			return {
				sid: st.sid,
				turn: st.turn,
				origin: st.origin,
				status: st.status,
				cardId: st.cardId,
				sequence: st.sequence,
				startedAt: st.startedAt,
				elapsedMs: st.elapsedMs,
				endedAt: st.endedAt,
				text: st.text,
				notes: [...st.notes],
				questionIndex: st.questionIndex,
				questions: (st.questionItems ?? []).map((it) => ({ id: it.id, answered: Boolean(it.answer) }))
			};
		},
		onTurnStart(sid, event) {
			if (!sid) return;
			const pm = promptAt.get(sid);
			const inbound = (inboundAt.get(sid) ?? 0) > 0;
			const origin = pm ? "prompt" : inbound ? "inbound" : "web";
			const prev = tracked.get(sid);
			if (prev) {
				stopTick(prev);
				clearThreshold(prev);
			}
			const st = {
				sid,
				turn: turnOf(event),
				origin,
				startedAt: typeof event?.time === "number" ? event.time : now(),
				status: "running",
				title: "",
				chatId: pm?.chatId,
				text: "",
				notes: [],
				questionItems: [],
				questionIndex: 0,
				sequence: 0
			};
			if (pm) promptAt.delete(sid);
			else if (inbound) {
				const left = (inboundAt.get(sid) ?? 1) - 1;
				if (left > 0) inboundAt.set(sid, left);
				else inboundAt.delete(sid);
			}
			tracked.delete(sid);
			tracked.set(sid, st);
			prune();
			if (origin === "inbound") return;
			if (origin === "prompt") {
				void flush(st, "running");
				return;
			}
			if (!deps.chatFor?.(sid)) return;
			const timer = setTimeout(() => {
				st.thresholdTimer = void 0;
				if (st.endedAt || st.status !== "running" || st.cardId) return;
				deps.logger?.info?.(`turn card threshold: building sid=${st.sid}`);
				void flush(st, "running");
			}, thresholdMs);
			timer.unref?.();
			st.thresholdTimer = timer;
		},
		onAssistantMessage(sid, text, turn) {
			const st = tracked.get(sid);
			if (!st || st.endedAt) return;
			const t = String(text ?? "").trim();
			if (t) st.text = t;
			const tv = turn === void 0 || turn === null ? "" : String(turn);
			if (tv) st.turn = tv;
		},
		onTurnEnd(sid, event) {
			const st = tracked.get(sid);
			if (!st || st.endedAt) return;
			clearThreshold(st);
			stopTick(st);
			const reason = event?.data?.reason ?? event?.reason ?? {};
			const st2 = reasonState(reason);
			st.endedAt = now();
			st.elapsedMs = st.endedAt - st.startedAt;
			st.status = st2.state;
			st.turn = turnOf(event) || st.turn;
			st.label = st2.label;
			st.questionItems = [];
			st.questionIndex = 0;
			if (st.origin === "inbound") return;
			const shouldPush = Boolean(st.cardId) || st.origin === "prompt" || st2.state !== "done";
			if (!shouldPush) return;
			// 1.0.10: 卡已被顶上去的话，终态不能再原地更新——在底部新建，旧卡收成一行提示。
			const finished = pushedUp(st) ? moveDown(st, st2.state).then((ok) => ok || flush(st, st2.state)) : flush(st, st2.state);
			void finished.then((ok) => {
				if (ok || st.cardId || !deps.onFallback) return;
				try {
					deps.onFallback({
						sid: st.sid,
						chatId: st.chatId,
						title: st.title,
						label: st2.label,
						durationMs: st.elapsedMs,
						text: st.text,
						turn: st.turn
					});
				} catch (err) {
					warn("fallback", err);
				}
			});
		},
		async questionRaised(sid, chatId, question) {
			// 1.0.6: 一次提问可带多道题（数组），按顺序追加到本轮待答题；卡片一次只显示当前一题。
			const st = tracked.get(sid);
			if (!st || st.endedAt || st.origin === "inbound") return false;
			clearThreshold(st);
			const beforeCardId = st.cardId;
			const list = (Array.isArray(question) ? question : [question]).filter(Boolean);
			st.status = "waiting";
			const added = [];
			for (const q of list) {
				const id = String(q?.id ?? "");
				if (!id || st.questionItems.some((it) => it.id === id)) continue;
				const item = {
					id,
					title: String(q?.title ?? ""),
					elements: q?.elements ?? [],
					staticElements: q?.staticElements ?? [{ tag: "markdown", content: String(q?.title ?? "") }],
					answer: ""
				};
				st.questionItems.push(item);
				added.push(item);
			}
			const firstOpen = st.questionItems.findIndex((it) => !it.answer);
			st.questionIndex = firstOpen >= 0 ? firstOpen : 0;
			const target = { chatId: st.chatId || chatId };
			// 1.0.10: 卡已被顶上去时，新提问不能埋在上面——底部新建，旧卡收成一行提示。
			let ok;
			if (pushedUp(st)) {
				ok = await moveDown(st, "waiting", target);
				if (!ok) ok = await flush(st, "waiting", target);
			} else ok = await flush(st, "waiting", target);
			if (!ok) {
				// 建卡/更新失败：撤销这次加入的题，调用方改为发独立提问卡。
				st.questionItems = st.questionItems.filter((it) => !added.includes(it));
				st.questionIndex = 0;
				if (!st.questionItems.length) st.status = "running";
			}
			if (!ok) return { ok: false };
			return { ok: true, cardId: st.cardId, target: beforeCardId && beforeCardId === st.cardId ? "update" : "new" };
		},
		async questionAnswered(sid, note, questionId) {
			// 1.0.6: 只把这一题标记为已答并跳到下一道未答题；全部答完才回到「运行中」。
			const st = tracked.get(sid);
			if (!st) return;
			if (note && !st.notes.includes(note)) st.notes.push(note);
			const id = questionId == null ? "" : String(questionId);
			if (id) {
				const item = st.questionItems.find((it) => it.id === id);
				if (item) item.answer = String(note ?? "");
			} else {
				for (const it of st.questionItems) if (!it.answer) it.answer = String(note ?? "");
			}
			const from = st.questionItems.findIndex((it) => it.id === id);
			const openIdx = from >= 0 ? nextUnansweredIndex(st.questionItems, from) : st.questionItems.findIndex((it) => !it.answer);
			if (st.endedAt) {
				void flush(st, st.status, { notes: st.notes });
				return;
			}
			if (openIdx >= 0) {
				st.status = "waiting";
				st.questionIndex = openIdx;
				await flush(st, "waiting", { notes: st.notes });
				return;
			}
			st.status = "running";
			st.questionItems = [];
			st.questionIndex = 0;
			await flush(st, "running", { notes: st.notes });
		},
		navigate(sid, index) {
			// 1.0.6: 翻页只改当前题下标并原地更新，不做任何等待（卡片回调 3 秒内必须返回）。
			const st = tracked.get(sid);
			if (!st || st.endedAt || st.status !== "waiting" || !st.questionItems.length) return false;
			const idx = Number(index);
			if (!Number.isFinite(idx)) return false;
			st.questionIndex = Math.min(Math.max(Math.floor(idx), 0), st.questionItems.length - 1);
			void flush(st, "waiting");
			return true;
		}
	};
}
function smallSessionButton(text, value) {
	return {
		tag: "button",
		text: { tag: "plain_text", content: text },
		behaviors: [{ type: "callback", value }],
		size: "small"
	};
}
/**
* 1.0.18: /sessions 会话卡改版。
*
* 顶部单独一块「当前会话」（标题 / 状态 / 模型 / 工作区 / 权限 / 短 id，running 时给「停止」，
* 另给「新会话」）；模型与权限改成 select_static，选中即对当前会话生效（选项值就是命令的参数，
* 回调统一落到 bridgeHandler 的 model / permission 分支，切换逻辑只有一份）。
* 下方只列「其他会话」：标题 · 状态 · 相对时间 · 模型 · 短 id，行末「切换」（running 再加「停止」）。
* 原来的 sessions_form（选会话 + 发消息）已删；`sessions:send` 回调仍保留以兼容旧卡片。
* 1.0.20（方案③）：列表行加「在话题中打开」（点了才建固定话题并绑定）；
* 话题内（opts.inThread）不提供切换：当前块标题改「本话题固定连接：X」，列表与切换提示全部隐藏。
*/
function sessionsCard(items, currentSessionId, now = Date.now, all = false, opts = {}) {
	const rel = (ts) => { const d = Math.max(0, now() - (ts ?? now())); const m = Math.floor(d / 6e4); if (m < 1) return "刚刚"; if (m < 60) return `${m} 分钟前`; const h = Math.floor(m / 60); if (h < 24) return `${h} 小时前`; const day = Math.floor(h / 24); if (day < 30) return `${day} 天前`; return new Date(ts).toLocaleDateString("zh-CN"); };
	const ck = typeof opts.ck === "string" ? opts.ck : "";
	const withCk = (v) => ck ? { ...v, ck } : v;
	const inThread = opts.inThread === true;
	const others = items.filter((it) => it.sessionId !== currentSessionId);
	const shown = all ? others : others.filter((it) => it.title);
	const hidden = others.length - shown.length;
	const curItem = items.find((it) => it.sessionId === currentSessionId);
	const curStatus = curItem ? curItem.status || "⚪ 空闲" : "未知";
	const curModel = String(curItem?.model || [opts.current?.provider, opts.current?.model].filter(Boolean).join("/") || "").trim();
	const curPerm = String(curItem?.permission || opts.permission || "").trim();
	const curCwd = String(curItem?.cwd || opts.current?.cwd || "").trim();
	const elements = [];
	if (opts.resultLine) elements.push({ tag: "markdown", content: String(opts.resultLine) });
	elements.push({
		tag: "column_set",
		flex_mode: "flow",
		columns: [
			{ tag: "column", width: "auto", elements: [smallSessionButton("刷新", withCk({ op: "sessions:refresh" }))] },
			{ tag: "column", width: "auto", elements: [smallSessionButton("截图", withCk({ op: "sshot" }))] }
		]
	});
	// 当前会话：单独一块，不进下方列表；1.0.20 话题内标题改「本话题固定连接」
	if (currentSessionId) {
		const lines = [`**${inThread ? "本话题固定连接" : "当前会话"}**：${curItem?.title ? truncateSessionTitle(curItem.title) : "（无标题）"} · ${curStatus} · \`${shortSid(currentSessionId)}\``];
		const meta = [];
		if (curModel) meta.push(`模型：${curModel}`);
		if (curPerm) meta.push(`权限：${curPerm}`);
		if (meta.length) lines.push(meta.join(" · "));
		if (curCwd) lines.push(`工作区：${curCwd}`);
		elements.push({ tag: "markdown", content: lines.join("\n") });
		const curActions = [];
		if (curItem?.running) curActions.push(smallSessionButton("停止", withCk({ op: `sstop:${encodeURIComponent(currentSessionId)}` })));
		// 1.0.20: 话题内不提供「新会话」——本话题已固定，换会话要去主窗口
		if (!inThread) curActions.push(smallSessionButton("新会话", withCk({ op: "new" })));
		if (curActions.length) elements.push({ tag: "column_set", flex_mode: "flow", columns: curActions.map((b) => ({ tag: "column", width: "auto", elements: [b] })) });
	} else elements.push({ tag: "markdown", content: "当前没有绑定会话，发消息会新建一个。" });
	// 模型 / 权限下拉：选项值直接是命令参数，选中后由卡片回调转给命令分支，不用提交按钮
	const pickers = [];
	const modelOptions = [];
	for (const g of Array.isArray(opts.modelGroups) ? opts.modelGroups : []) for (const m of g?.models ?? []) modelOptions.push({
		text: { tag: "plain_text", content: `${g.label ?? g.provider} · ${m.name ?? m.id}` },
		value: `model:${g.provider}/${m.id}`
	});
	if (modelOptions.length) {
		const initial = curModel && modelOptions.some((o) => o.value === `model:${curModel}`) ? `model:${curModel}` : void 0;
		pickers.push({
			tag: "select_static",
			name: "model_pick",
			placeholder: { tag: "plain_text", content: "选择模型（选中即生效）" },
			options: modelOptions,
			...initial ? { initial_option: initial } : {},
			behaviors: [{ type: "callback", value: withCk({ op: "pick:model" }) }]
		});
	}
	const permOptions = (opts.permissions ?? PERMISSION_PRESETS).map((p) => ({ text: { tag: "plain_text", content: p.label }, value: `permission:${p.id}` }));
	const permInitial = curPerm && permOptions.some((o) => o.value === `permission:${curPerm}`) ? `permission:${curPerm}` : void 0;
	pickers.push({
		tag: "select_static",
		name: "permission_pick",
		placeholder: { tag: "plain_text", content: "选择权限（选中即生效）" },
		options: permOptions,
		...permInitial ? { initial_option: permInitial } : {},
		behaviors: [{ type: "callback", value: withCk({ op: "pick:permission" }) }]
	});
	if (pickers.length) elements.push({ tag: "column_set", flex_mode: "none", columns: pickers.map((el) => ({ tag: "column", width: "weighted", weight: 1, elements: [el] })) });
	// 1.0.20: 话题内不列其他会话、不给切换入口——固定连接就是「一个话题一个会话」
	if (inThread) {
		elements.push({ tag: "markdown", content: `本话题只连这一个会话；要换会话回主窗口点「在话题中打开」，或直接在主窗口发消息。` });
		return { schema: "2.0", config: { update_multi: true, streaming_mode: false }, header: { title: { tag: "plain_text", content: `DSH 会话（本话题固定连接）` } }, body: { elements } };
	}
	elements.push({ tag: "hr" });
	shown.forEach((it) => {
		const title = it.title ? truncateSessionTitle(it.title) : "（无标题）";
		const parts = [`**${title}**`, it.status || "⚪ 空闲", rel(it.updatedAt), it.model ? String(it.model).split("/").pop() : "未知", shortSid(it.sessionId)];
		if (it.cwd && it.cwd !== curCwd) parts.push(it.cwd);
		if (it.permission && it.permission !== curPerm) parts.push(it.permission);
		const columns = [{ tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [{ tag: "markdown", content: parts.join(" · ") }] }];
		const rowActions = [smallSessionButton("切换", withCk({ op: `sessions:${encodeURIComponent(it.sessionId)}` }))];
		// 1.0.20: 点「在话题中打开」才新建固定话题并把它绑到这个会话
		rowActions.push(smallSessionButton("在话题中打开", withCk({ op: `sthread:${encodeURIComponent(it.sessionId)}` })));
		if (it.running) rowActions.push(smallSessionButton("停止", withCk({ op: `sstop:${encodeURIComponent(it.sessionId)}` })));
		for (const btn of rowActions) columns.push({ tag: "column", width: "auto", vertical_align: "center", elements: [btn] });
		elements.push({ tag: "column_set", flex_mode: "none", columns });
	});
	if (!shown.length) elements.push({ tag: "markdown", content: "（没有可切换的会话；发 `/sessions all` 看最近 10 个）" });
	elements.push({ tag: "markdown", content: "切换 = 这个单聊之后的消息都进所选会话；在话题中打开 = 新建一个只连该会话的固定话题（不合并、不删除会话）" });
	const notes = [all ? "最近 10 个会话" : "最近活跃的 8 个会话 · 发 /sessions all 看最近 10 个"];
	if (!all && hidden > 0) notes.push(`另有 ${hidden} 个无标题会话未显示，发 /sessions all 查看`);
	elements.push({ tag: "markdown", content: `${notes.join(" · ")}` });
	return { schema: "2.0", config: { update_multi: true, streaming_mode: false }, header: { title: { tag: "plain_text", content: `DSH 会话（其他 ${shown.length} 个）` } }, body: { elements } };
}
/**
* 飞书 schema 2.0 下拉回调里取选中值：普通回调在 action.option，多选在 action.options[0]，
* 旧格式偶尔把值放进 action.value.option。值为字符串时直接用，为对象时取 .value。
*/
function selectStaticValue(raw) {
	const a = raw?.action ?? raw ?? {};
	const pick = (v) => typeof v === "string" ? v : v && typeof v === "object" ? v.value : void 0;
	const one = a.option ?? (Array.isArray(a.options) ? a.options[0] : a.options) ?? a.value?.option;
	const v = pick(one);
	return typeof v === "string" ? v : "";
}
function statusCard(bridgeText, cur) {
	const sid = cur?.sessionId;
	const elements = [{ tag: "markdown", content: bridgeText }];
	const stamp = new Date();
	const hhmm = `${String(stamp.getHours()).padStart(2, "0")}:${String(stamp.getMinutes()).padStart(2, "0")}`;
	elements.push({ tag: "markdown", content: `本卡生成于 ${hhmm}；之后桥接状态变化不会自动更新这张卡，以点「刷新」的结果为准。` });
	if (sid) {
		const lines = [
			`**当前会话**: ${cur.title || "（无标题）"} · \`${shortSid(sid)}\``,
			`**状态**: ${cur.status ?? "未知"}`
		];
		if (cur.cwd) lines.push(`**工作区**: \`${cur.cwd}\``);
		elements.push({ tag: "markdown", content: lines.join("\n") });
	} else elements.push({ tag: "markdown", content: "当前没有绑定会话，发消息会新建一个。" });
	elements.push(
		button("刷新", { op: "status" }),
		button("停止", { op: "stop" }, "danger"),
		button("切换会话", { op: "sessions" }),
		button("截图", { op: "shot" }),
		button("切换模型", { op: "model" }),
		button("切换权限", { op: "permission" })
	);
	return {
		schema: "2.0",
		config: { update_multi: true },
		header: {
			title: {
				tag: "plain_text",
				content: "📡 状态"
			},
		},
		body: { elements }
	};
}
function helpCard() {
	const card = markdownCard([
		"**可用命令**（点按钮或直接输入）",
		"",
		"- `/status` 桥接状态",
		"- `/sessions` 会话列表：看当前会话、切换会话、改模型和权限",
		"- `/mode` 切换 Agent 模式（标准/PTC/极简/创造）",
		"- `/permission` 切换权限（只读/工作区写/Full access）",
		"- `/new` 当前工作区新起会话",
		"- `/resume` 恢复当前工作区的历史会话",
		"- `/workspace <路径>` 切换工作区（`~` 可用）",
		"- `/stop` 停止当前会话任务",
		"- `/shot` 截 DSH 窗口发回",
		"- `/doctor` 生成诊断包（含 session log）",
		"- `/log [天数]` 发回插件日志（默认今天，最多 14 天）",
		"- `/fulltext on|off` 完成卡片是否默认显示全文",
		"- `/model` 查看/切换模型",
		"- `/lark-config k=v` 热改配置（嵌套键如 `streaming.enabled=true`）",
		"- `/lark setup|start|stop|status` 桥接管理",
		"- `/goal` 等 DSH 命令原样执行",
		"- skill 无需前缀：直接说任务（如「用 X skill 做 Y」）"
	].join("\n"), {
		header: "Lark Link 帮助",
		accent: true
	});
	card.body.elements.unshift(
		button("会话列表", { op: "sessions" }),
		button("当前状态", { op: "status" }, "primary"),
		button("停止", { op: "stop" }, "danger"),
		button("截图", { op: "shot" }),
		button("新会话", { op: "new" }),
		button("恢复历史", { op: "resume" }),
		button("切换模型", { op: "model" }),
		button("切换权限", { op: "permission" })
	);
	return card;
}
export { AGENT_PRESETS, PERMISSION_PRESETS, fitCardText, STEER_NOTICE, button, threadEntryButton, createQuestionPager, createTurnCardSync, deliverInbound, helpCard, looksLikeMarkdown, markdownCard, modeCard, modelCard, permissionCard, promptModeFor, questionAnsweredCard, questionCard, questionCardElements, questionFormValues, questionStaticElements, resumeCard, selectStaticValue, sessionStatusLabel, sessionsCard, shortSid, statusCard, summarizeAnswers, withButtons, withSessionKey };
