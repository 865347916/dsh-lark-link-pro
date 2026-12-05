/* 1.0.8 mock tests — 从 dist/index.js 抽出纯函数与轮次卡状态机，零依赖直接驱动。
   运行：node test/mock.test.cjs（或 npm test）；失败则 exitCode=1。 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const srcPath = path.join(__dirname, "..", "dist", "index.js");
const pluginRoot = path.join(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(pluginRoot, "package.json"), "utf8"));
const src = fs.readFileSync(srcPath, "utf8");
const pkgAny = (p) => require(path.join(pluginRoot, p));

function extractFunction(name) {
  const lines = src.split("\n");
  const tag = "function " + name + "(";
  const a = lines.findIndex((l) => l.startsWith(tag) || l.startsWith("async " + tag));
  if (a < 0) throw new Error("missing function " + name);
  let b = a + 1;
  while (b < lines.length && lines[b] !== "}") b++;
  if (lines[b] !== "}") throw new Error("unbalanced " + name);
  return lines.slice(a, b + 1).join("\n");
}

function extractSet(name) {
  const lines = src.split("\n");
  const head = "const " + name + " = ";
  const a = lines.findIndex((l) => l.startsWith(head));
  if (a < 0) throw new Error("missing const " + name);
  let b = a;
  while (b < lines.length && !lines[b].endsWith("]);")) b++;
  if (b >= lines.length) throw new Error("unbalanced " + name);
  return lines.slice(a, b + 1).join("\n");
}

function extractObj(name) {
  const lines = src.split("\n");
  const head = "const " + name + " = ";
  const a = lines.findIndex((l) => l.startsWith(head));
  if (a < 0) throw new Error("missing const " + name);
  let b = a;
  while (b < lines.length && lines[b].trimEnd() !== "};") b++;
  if (b >= lines.length) throw new Error("unbalanced " + name);
  return lines.slice(a, b + 1).join("\n");
}
function extractArray(name) {
  const lines = src.split("\n");
  const head = "const " + name + " = [";
  const a = lines.findIndex((l) => l.startsWith(head));
  if (a < 0) throw new Error("missing array " + name);
  let b = a;
  while (b < lines.length && lines[b].trimEnd() !== "];") b++;
  if (b >= lines.length) throw new Error("unbalanced " + name);
  return lines.slice(a, b + 1).join("\n");
}

const names = [
  "shortSid", "button", "questionCard", "questionCardElements", "questionAnsweredCard",
  "summarizeAnswers", "questionStaticElements", "nextUnansweredIndex", "pagerButton",
  "questionPagerElements", "createQuestionPager", "questionFormValues",
  "elapsedText", "turnStateLine", "turnCardState", "fitCardText", "createTurnCardSync",
  "redactSecrets", "redactLogLine", "logDayKey", "pruneLogFiles",
  "pickLatestRouteChatId", "isSubagentSession", "logStamp",
  "pickTopicKeyForSession", "resolveThreadRoute",
  "promptModeFor", "deliverInbound", "agentLooksBusy", "markdownCard",
  "bridgeCommandName", "inboundAnswerPlan", "trackChatOutbound", "createChatActivity", "parkedTurnCard", "turnEndCard", "threadEntryButton", "credentialsFromEnv",
  "parseLogArg", "parseModelArg", "parseFullTextArg", "parseTurnFullOp", "resolveTurnFull",
  "stripLeadingMentions",
  "parseSemver", "compareSemver", "isNewerVersion", "rewriteDependencyPin", "pickUpdateMeta",
  "locateProfileDir", "locateDshRuntime", "createUpdateService", "createConfigStore", "readJsonFileLoose", "deepMerge",
  "normalizeAgentPreset", "resolveAgentPresetId", "dshDefaultAgentPreset",
  "ownKeyForMsg", "routeIsThreadRoot", "threadSessionKey", "threadRootOfKey", "chatIdOfKey", "isThreadKey", "withSessionKey", "sendToChat", "buildLarkClient",
  "sessionIdentityLabel", "modelSwitchReceipt", "sessionsCard", "truncateSessionTitle", "sessionMdWidth", "smallSessionButton", "createConversationConfigStore", "selectStaticValue", "helpCard",
  "threadOpenUrl", "buildRootSummaryCard", "createRootSummarySender", "createRouteStore", "collectThreadTodos", "buildThreadTodoCard",
  "shouldOfferRoutePick", "buildRoutePickCard", "createRoutePickStore",
  "relativeTimeText", "sidTail", "routeCandidateLabel", "routeCandidateUsable", "pickRouteCandidates", "fillRoutePickLabels",
  "buildSessionPickCandidates",
  "extractFirstPromptFromEvents", "readFirstPromptFromDisk", "withTimeout"
];
const parts = [extractSet("BRIDGE_COMMANDS"), extractObj("DEFAULT_CONFIG"), extractArray("PERMISSION_PRESETS"), extractObj("ROUTE_PICK_TIMEOUT_MS")].concat(names.map(extractFunction));
const exportLine = "\nreturn { " + names.join(", ") + " };";
const M = new Function("randomUUID", "readFileSync", "join", "dirname", "mkdirSync", "writeFileSync", "access", "readFile", "readdir", "zstdDecompressSync", parts.join("\n") + exportLine)(() => "uuid-fixed", fs.readFileSync, path.join, path.dirname, fs.mkdirSync, fs.writeFileSync, fs.promises.access, fs.promises.readFile, fs.promises.readdir, zlib.zstdDecompressSync);

const results = [];
const check = (name, ok, extra) => {
  results.push({ name, ok: Boolean(ok), extra });
  console.log((ok ? "PASS " : "FAIL ") + name + (extra === void 0 ? "" : "  <- " + JSON.stringify(extra).slice(0, 600)));
};

function makeSync(opts) {
  const calls = { create: 0, deliver: 0, update: 0, fallback: [] };
  const cards = [];
  const delivered = [];
  const updates = [];
  const failCreate = opts?.failCreate ?? false;
  const failUpdate = opts?.failUpdate ?? false;
  const logs = [];
  const clock = { t: 1e6 };
  const chatFor = opts?.chatFor === null
    ? () => void 0
    : opts?.chatForLatest !== void 0
      ? () => M.pickLatestRouteChatId(opts.chatForLatest)
      : () => opts?.chatFor ?? "oc_test";
  const sync = M.createTurnCardSync({
    thresholdMs: opts?.thresholdMs ?? 20,
    activity: opts?.activity,
    tickMs: 5,
    now: () => clock.t,
    uuid: () => "uuid-fixed",
    logger: opts?.logger ?? { warn: (m) => logs.push("warn " + m), info: (m) => logs.push("info " + m) },
    chatFor,
    titleFor: () => "测试会话",
    api: {
      createCard: async (payload) => {
        calls.create++;
        if (failCreate) throw new Error("boom");
        cards.push(JSON.parse(payload.data));
        return { card_id: "card_" + calls.create, sequence: 0 };
      },
      deliverCard: async (args) => { calls.deliver++; delivered.push(args?.chatId); },
      updateCard: async (cardId, body) => {
        calls.update++;
        if (failUpdate) throw new Error("boom-update");
        updates.push({ cardId, sequence: body.sequence, card: JSON.parse(body.card.data) });
        cards.push(JSON.parse(body.card.data));
        return {};
      }
    },
    onFallback: (o) => calls.fallback.push(o)
  });
  return { sync, calls, cards, delivered, updates, clock, logs };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const flat = (card) => JSON.stringify(card);
const last = (cards) => cards[cards.length - 1];
const findForm = (card) => (card?.body?.elements || []).find((e) => e.tag === "form");
const mkQ = (i) => ({
  id: "gq" + i,
  title: "题目" + i,
  elements: M.questionCardElements({ id: "gq" + i, question: "题目" + i, options: [{ label: "A" + i }, { label: "B" + i }] }),
  staticElements: M.questionStaticElements({ question: "题目" + i })
});

// 1.0.36 上游 0.6.3 移植：agent error notice（额度/限流透传）
function extractConst(name) {
  const lines = src.split("\n");
  const head = "const " + name + " = ";
  const a = lines.findIndex((l) => l.startsWith(head));
  if (a < 0) throw new Error("missing const " + name);
  let b = a;
  while (b < lines.length && !lines[b].trimEnd().endsWith(";")) b++;
  return lines.slice(a, b + 1).join("\n");
}
const AE = (() => {
  const consts = ["IMAGE_REJECTION", "QUOTA_HINT", "RATE_LIMIT_HINT", "RESET_ABSOLUTE", "RESET_RELATIVE_EN", "RESET_RELATIVE_ZH", "UNIT_ZH"];
  const fns = ["unitKey", "extractResetAt", "extractCode", "extractStatus", "classifyAgentError", "formatAgentErrorNotice", "createAgentErrorNotifier"];
  const code = consts.map(extractConst).join("\n") + "\n" + fns.map(extractFunction).join("\n");
  return new Function(code + "\nreturn { classifyAgentError, formatAgentErrorNotice, createAgentErrorNotifier };")();
})();

(async () => {
  // ---------- 1.0.5 既有 25 个场景 ----------
  {
    const { sync, calls, clock } = makeSync({ thresholdMs: 1e4 });
    sync.onTurnStart("s-a", { time: clock.t });
    clock.t += 3e4;
    sync.onAssistantMessage("s-a", "短回复");
    sync.onTurnEnd("s-a", { data: { reason: { kind: "completed" } } });
    await wait(60);
    check("a) 30s 内正常结束 -> 0 建卡/0 更新", calls.create === 0 && calls.update === 0 && calls.deliver === 0, calls);
  }
  {
    const { sync, calls, cards, clock } = makeSync({});
    sync.onTurnStart("s-b", { time: clock.t });
    clock.t += 12e4;
    await wait(60);
    check("b1) 跑满门槛 -> 建卡一次", calls.create === 1 && calls.deliver === 1, calls);
    const running = flat(cards[0] ?? {});
    check("b2) 运行中卡含「运行中」且无表单", running.includes("运行中") && !running.includes("\"form\""), cards[0]);
    sync.onAssistantMessage("s-b", "最终回复正文");
    clock.t += 5e3;
    sync.onTurnEnd("s-b", { data: { reason: { kind: "completed" } } });
    await wait(20);
    const done = last(cards);
    const form = findForm(done);
    check("b3) 结束时原地 update，未二次建卡", calls.create === 1 && calls.update >= 1, calls);
    check("b4) 完成态含耗时 / 正文 / 继续表单", flat(done).includes("完成") && flat(done).includes("最终回复正文") && flat(done).includes("2 分 5 秒") && Boolean(form) && flat(form).includes("reply") && flat(form).includes("sreply:s-b"), done);
    check("b5) sequence 自增", cards.length >= 2 && calls.update >= 1, { cards: cards.length });
  }
  {
    const { sync, calls, cards, clock } = makeSync({ thresholdMs: 1e4 });
    sync.onTurnStart("s-c", { time: clock.t });
    clock.t += 5e3;
    const raised = await sync.questionRaised("s-c", "oc_test", mkQ(1));
    check("c1) 单题提问立即建卡并返回 ok", raised?.ok === true && raised?.target === "new" && calls.create === 1, { raised, calls });
    const card = last(cards);
    check("c2) 卡内嵌提问按钮 op=uqa", flat(card).includes("等你回答") && flat(card).includes("uqa:gq1:0"), card);
    await sync.questionAnswered("s-c", "✅ 已在飞书回答：A1", "gq1");
    const after = last(cards);
    check("c3) 回答后回到运行中并留答复记录", flat(after).includes("运行中") && flat(after).includes("已在飞书回答：A1") && !flat(after).includes("uqa:gq1:0"), after);
    check("c4) 全程只建一张卡", calls.create === 1, calls);
  }
  {
    const { sync, calls, clock } = makeSync({ thresholdMs: 1 });
    const undo = sync.noteInbound("s-d");
    sync.onTurnStart("s-d", { time: clock.t });
    check("d1) inbound 轮次 owns=false", sync.owns("s-d") === false);
    clock.t += 10e4;
    await wait(40);
    sync.onAssistantMessage("s-d", "飞书轮次回复");
    sync.onTurnEnd("s-d", { data: { reason: { kind: "completed" } } });
    await wait(40);
    undo();
    check("d2) inbound 轮次 -> 0 建卡/0 更新", calls.create === 0 && calls.update === 0 && calls.deliver === 0, calls);
  }
  {
    const { sync, calls, cards, clock } = makeSync({ thresholdMs: 12e4 });
    sync.onTurnStart("s-e", { time: clock.t });
    clock.t += 1e4;
    sync.onTurnEnd("s-e", { data: { reason: { kind: "error", error: { message: "boom" } } } });
    await wait(20);
    const card = last(cards);
    check("e1) 出错 <2 分钟 -> 建终态卡一次", calls.create === 1, calls);
    check("e2) 终态卡为出错 + 含继续表单", flat(card).includes("出错") && Boolean(findForm(card)) && flat(card).includes("sreply:s-e"), card);
  }
  {
    const { sync, cards, clock } = makeSync({ thresholdMs: 12e4 });
    sync.onTurnStart("s-f", { time: clock.t });
    clock.t += 1e4;
    sync.onTurnEnd("s-f", { data: { reason: { kind: "aborted" } } });
    await wait(20);
    check("f) 中止轮次 -> 已中止终态卡", flat(last(cards)).includes("已中止"), last(cards));
  }
  {
    const { sync, calls, clock } = makeSync({ thresholdMs: 12e4 });
    sync.notePrompt("s-g", "oc_test");
    sync.onTurnStart("s-g", { time: clock.t });
    await wait(20);
    check("g1) prompt 轮次立即建卡", calls.create === 1, calls);
    check("g2) owns=true（旧结束卡被抑制）", sync.owns("s-g") === true);
    clock.t += 3e4;
    sync.onTurnEnd("s-g", { data: { reason: { kind: "completed" } } });
    await wait(20);
    check("g3) 结束时只 update 不二次建卡", calls.create === 1 && calls.update >= 1, calls);
  }
  {
    const { sync, calls, clock } = makeSync({ thresholdMs: 1, chatFor: null });
    sync.onTurnStart("s-h", { time: clock.t });
    clock.t += 5e3;
    await wait(40);
    check("h) 会话完全无任何 route -> 0 建卡", calls.create === 0, calls);
  }
  {
    const { sync, calls, clock } = makeSync({ thresholdMs: 12e4, failCreate: true });
    sync.onTurnStart("s-i", { time: clock.t });
    clock.t += 6e5;
    sync.onTurnEnd("s-i", { data: { reason: { kind: "error", error: { message: "boom" } } } });
    await wait(20);
    check("i) 建卡失败 + 出错轮次 -> 走 onFallback 终态卡", calls.fallback.length === 1 && calls.fallback[0].durationMs === 6e5 && calls.fallback[0].label === "出错", calls.fallback);
  }
  {
    const card = M.turnCardState({ sessionId: "session-abc", title: "T", state: "done", elapsedMs: 61000, text: "x" });
    const s = flat(card);
    check("j1) 无 header 颜色模板", card.header === void 0 && !s.includes("\"template\""));
    check("j2) 不设置 background/color 样式", !/background|"color"|backgroundColor/.test(s));
    check("j3) 耗时文本", s.includes("1 分 1 秒"));
  }
  {
    check("k) createTurnSupervisor 已删除", !src.includes("createTurnSupervisor") && !src.includes("turnSupervisor") && !src.includes("turn-supervisor"));
    check("k2) 诊断包版本行与 package.json 一致", src.includes("- dsh-lark-link-pro: " + pkg.version) && !src.includes("- dsh-lark-link-pro: 1.0.5"), pkg.version);
  }

  // ---------- 1.0.6 多题：一张卡、一次一题、左右切换 ----------
  {
    const { sync, calls, cards, clock } = makeSync({ thresholdMs: 1e4 });
    sync.onTurnStart("m1", { time: clock.t });
    const raised = await sync.questionRaised("m1", "oc_test", [mkQ(1), mkQ(2), mkQ(3), mkQ(4)]);
    const card = last(cards);
    const s = flat(card);
    check("n1) 4 题一次提出 -> 1 张卡", raised?.ok === true && calls.create === 1 && cards.length === 1, { raised, calls });
    check("n2) 只显示第 1 题 + 自己的按钮/表单 + 翻页", s.includes("第 1/4 题") && s.includes("uqa:gq1:0") && s.includes("uqac:gq1") && s.includes("uqnav:m1:1") && !s.includes("uqa:gq2:0") && !s.includes("uqa:gq3:0") && !s.includes("uqa:gq4:0") && !s.includes("上一题"), card);
    const nav = sync.navigate("m1", 3);
    await wait(10);
    const c4 = last(cards);
    const s4 = flat(c4);
    check("n3) 翻到第 4 题：原地更新、末题无「下一题」", nav === true && calls.create === 1 && calls.update === 1 && s4.includes("第 4/4 题") && s4.includes("uqa:gq4:0") && s4.includes("上一题") && !s4.includes("下一题") && !s4.includes("uqa:gq1:0"), c4);
    await sync.questionAnswered("m1", "✅ 已在飞书回答：A1", "gq1");
    const c2 = last(cards);
    const ins2 = sync.inspect("m1");
    check("n4) 答 q1 -> 仍等你回答、自动跳到 q2、留答复记录", flat(c2).includes("等你回答") && flat(c2).includes("第 2/4 题") && flat(c2).includes("uqa:gq2:0") && !flat(c2).includes("uqa:gq1:0") && flat(c2).includes("已在飞书回答：A1") && ins2.questions.filter((q) => q.answered).length === 1, ins2);
    await sync.questionAnswered("m1", "✅ 已在飞书回答：A3", "gq3");
    const c3 = last(cards);
    check("n5) 答 q1/q3 -> 只剩 q4 当前、q2 可翻回、状态仍等你回答", flat(c3).includes("等你回答") && flat(c3).includes("第 4/4 题") && flat(c3).includes("uqa:gq4:0") && !flat(c3).includes("uqa:gq1:0") && !flat(c3).includes("uqa:gq3:0") && sync.inspect("m1").questions.filter((q) => !q.answered).map((q) => q.id).join(",") === "gq2,gq4", sync.inspect("m1"));
    sync.navigate("m1", 1);
    await wait(10);
    check("n6) 翻到 q2 -> 卡上出现 q2 的按钮（剩余题可切换）", flat(last(cards)).includes("uqa:gq2:0") && flat(last(cards)).includes("第 2/4 题"), last(cards));
    await sync.questionAnswered("m1", "✅ 已在飞书回答：A2", "gq2");
    await sync.questionAnswered("m1", "✅ 已在飞书回答：A4", "gq4");
    const fin = last(cards);
    const ins = sync.inspect("m1");
    check("n7) 全部答完 -> 回运行中、无提问控件、4 条 notes", flat(fin).includes("运行中") && !flat(fin).includes("等你回答") && !flat(fin).includes("uqa:") && ins.questions.length === 0 && ins.status === "running" && ["A1", "A2", "A3", "A4"].every((a) => flat(fin).includes("已在飞书回答：" + a)), { ins, notes: ins.notes, calls });
    check("n8) 全程只建一张轮次卡", calls.create === 1, calls);
  }

  // ---------- 1.0.6 网页先答：该轮全部清除 ----------
  {
    const { sync, calls, cards, clock } = makeSync({ thresholdMs: 1e4 });
    sync.onTurnStart("w1", { time: clock.t });
    await sync.questionRaised("w1", "oc_test", [mkQ(1), mkQ(2), mkQ(3), mkQ(4)]);
    for (let i = 1; i <= 4; i++) await sync.questionAnswered("w1", "✅ 已在网页回答：Q" + i, "gq" + i);
    const fin = last(cards);
    const ins = sync.inspect("w1");
    check("o1) 网页先答 4 题 -> 全部清除回运行中", ins.questions.length === 0 && ins.status === "running" && !flat(fin).includes("等你回答") && !flat(fin).includes("uqa:"), ins);
    check("o2) 4 条「已在网页回答」记录", ["Q1", "Q2", "Q3", "Q4"].every((x) => flat(fin).includes("已在网页回答：" + x)), flat(fin).slice(0, 400));
    check("o3) 网页先答不二次建卡", calls.create === 1, calls);
  }

  // ---------- 1.0.6 同一轮第二次提问追加 ----------
  {
    const { sync, calls, cards, clock } = makeSync({ thresholdMs: 1e4 });
    sync.onTurnStart("r1", { time: clock.t });
    await sync.questionRaised("r1", "oc_test", [mkQ(1), mkQ(2)]);
    await sync.questionAnswered("r1", "✅ 已在飞书回答：A1", "gq1");
    await sync.questionAnswered("r1", "✅ 已在飞书回答：A2", "gq2");
    check("p1) 第一轮提问答完回运行中", flat(last(cards)).includes("运行中") && sync.inspect("r1").questions.length === 0, sync.inspect("r1"));
    await sync.questionRaised("r1", "oc_test", [mkQ(5), mkQ(6)]);
    const s = flat(last(cards));
    check("p2) 同轮再次提问正常追加（第 1/2 题）", s.includes("等你回答") && s.includes("第 1/2 题") && s.includes("uqa:gq5:0") && !s.includes("uqa:gq6:0") && sync.inspect("r1").questions.map((q) => q.id).join(",") === "gq5,gq6", last(cards));
    check("p3) 追加不二次建卡", calls.create === 1, calls);
  }

  // ---------- 1.0.6 表单值按题取 ----------
  {
    const flatFv = { action: { formValue: { custom: "写了点东西", answer: ["1"] } } };
    const grouped = { action: { formValue: { qform_gq1: { answer: ["0"], custom: "一组" }, qform_gq2: { answer: ["1"] } } } };
    const suffixed = { action: { formValue: { custom_gq2: "后缀值", answer_gq2: ["1"] } } };
    check("q1) 扁平 formValue 可读", M.questionFormValues(flatFv, "gq1").custom === "写了点东西" && M.questionFormValues(flatFv, "gq1").answer[0] === "1");
    check("q2) 按表单名分组可读且不串题", M.questionFormValues(grouped, "gq1").custom === "一组" && M.questionFormValues(grouped, "gq2").custom === void 0 && M.questionFormValues(grouped, "gq2").answer[0] === "1");
    check("q3) 后缀名兼容", M.questionFormValues(suffixed, "gq2").custom === "后缀值" && M.questionFormValues(suffixed, "gq2").answer[0] === "1");
  }

  // ---------- 1.0.6 独立提问卡：一次提问只发一张可切换的卡 ----------
  {
    const calls = { create: 0, update: 0 };
    const cards = [];
    const pager = M.createQuestionPager({
      logger: { warn: () => void 0 },
      uuid: () => "uuid-fixed",
      api: {
        createCard: async (chatId, card) => { calls.create++; cards.push(card); return { cardId: "qcard_1", sequence: 0 }; },
        updateCard: async (cardId, body) => { calls.update++; cards.push(JSON.parse(body.card.data)); return {}; }
      }
    });
    const opened = await pager.open("oc_test", "❓ 在等你回答", [mkQ(1), mkQ(2), mkQ(3)]);
    await wait(10);
    const c1 = last(cards);
    const s1 = flat(c1);
    check("r1) 独立卡只发一张、含第 1/3 题与自己 op", calls.create === 1 && s1.includes("第 1/3 题") && s1.includes("uqa:gq1:0") && !s1.includes("uqa:gq2:0"), { calls, s1: s1.slice(0, 300) });
    pager.navigate(opened.token, 2);
    await wait(10);
    check("r2) 切换原地更新同一张卡", flat(last(cards)).includes("第 3/3 题") && calls.create === 1 && calls.update === 1, calls);
    pager.answered(opened.token, "gq2", "✅ 已在飞书回答：A2");
    await wait(10);
    check("r3) 答中间一题 -> 跳到下一个未答（第 3 题）", flat(last(cards)).includes("第 3/3 题") && pager.inspect(opened.token).items.filter((it) => !it.answered).length === 2, pager.inspect(opened.token));
    pager.answered(opened.token, "gq1", "✅ 已在飞书回答：A1");
    pager.answered(opened.token, "gq3", "✅ 已在飞书回答：A3");
    await wait(20);
    check("r4) 全答完 -> 出现结束提示、不再有按钮 op", flat(last(cards)).includes("这条提问已结束") && !flat(last(cards)).includes("uqa:gq1:0"), flat(last(cards)).slice(0, 300));
    check("r5) 全程只发一张卡", calls.create === 1, calls);
  }

  // ---------- 1.0.6 源码级约束 ----------
  {
    const openUses = (src.match(/questionPager\.open\(/g) || []).length;
    const raisedArray = src.includes("turnCardSync.questionRaised(sid, chatId, questionItems.map((it) => it.question))");
    const perQuestionCards = /for \(const q of questions\)[\s\S]{0,200}sendCardUpdatable/.test(src);
    check("s1) 独立卡分支只开一张卡（questionPager.open 调用 1 次）", openUses === 1, { openUses });
    check("s2) 一次提问整体交给 questionRaised（数组）", raisedArray);
    check("s3) 不再每题发一张独立卡", perQuestionCards === false);
    check("s4) 无 questionElements 残留", !src.includes("questionElements"));
    check("s5) 切换回调不 await 长操作（navigate 同步返回）", src.includes("if (op.startsWith(\"uqnav:\"))") && /(?:void )?turnCardSync\.navigate\(/.test(src) && src.includes("questionPager.navigate(token,"));
  }

  // ---------- 1.0.6 已答题可切回看、单题不显示切换按钮 ----------
  {
    const { sync, calls, cards, clock } = makeSync({ thresholdMs: 1e4 });
    sync.onTurnStart("v1", { time: clock.t });
    await sync.questionRaised("v1", "oc_test", [mkQ(1), mkQ(2)]);
    await sync.questionAnswered("v1", "✅ 已在飞书回答：A1", "gq1");
    sync.navigate("v1", 0);
    await wait(10);
    const sBack = flat(last(cards));
    check("t1) 切回已答的 q1 -> 显示答复记录（只一次）、不再有按钮/表单", sBack.split("已在飞书回答：A1").length - 1 === 1 && !sBack.includes("uqa:gq1:0") && !sBack.includes("uqac:gq1") && !sBack.includes("qform_gq1") && sBack.includes("第 1/2 题"), last(cards));
    const one = makeSync({ thresholdMs: 1e4 });
    one.sync.onTurnStart("v2", { time: one.clock.t });
    await one.sync.questionRaised("v2", "oc_test", [mkQ(1)]);
    const sOne = flat(last(one.cards));
    check("t2) 单题不显示「第 i/n 题」与切换按钮", !sOne.includes("第 1/1 题") && !sOne.includes("uqnav:") && !sOne.includes("上一题") && !sOne.includes("下一题"), last(one.cards));
    check("t3) 单题卡不新增颜色/模板", sOne.indexOf("等你回答") >= 0 && !/template|background|backgroundColor|"color"/.test(sOne), last(one.cards));
  }

  // ---------- 1.0.7 日志落盘：文件名按本地日期、脱敏、14 天清理 ----------
  {
    const at = new Date(2026, 10, 20, 13, 5, 0).getTime();
    check("u1) 日志日期键按本地日期（原 logFileNameFor 死代码已删，文件名由 createLogFile 用 logDayKey 拼）", M.logDayKey(at) === "2026-11-20" && /lark-link-\$\{key\}\.log/.test(src), M.logDayKey(at));
    const masked = M.redactLogLine("appSecret=abcd1234efgh5678 tenant_access_token=t-1234567890abcdefghijklmn Authorization: Bearer eyJhbGciOiJIUzI1NiJ9abc");
    check("u2) appSecret / token / Bearer 打码", !masked.includes("abcd1234efgh5678") && !masked.includes("1234567890abcdefghijklmn") && !masked.includes("eyJhbGciOiJIUzI1NiJ9abc") && masked.includes("***"), masked);
    check("u3) 普通内容不被改写", M.redactLogLine("turn card created: sid=s-1 chat=oc_test") === "turn card created: sid=s-1 chat=oc_test");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lark-log-"));
    try {
      const days = ["2026-11-01", "2026-11-06", "2026-11-10", "2026-11-19", "2026-11-20"];
      for (const d of days) fs.writeFileSync(path.join(dir, "lark-link-" + d + ".log"), "x");
      fs.writeFileSync(path.join(dir, "notes.txt"), "x");
      const removed = M.pruneLogFiles(dir, {
        now: new Date(2026, 10, 20, 12, 0, 0).getTime(),
        keepDays: 14,
        readdirSync: fs.readdirSync,
        unlinkSync: fs.unlinkSync
      });
      const left = fs.readdirSync(dir).sort().join(",");
      check("u4) 只删超过 14 天的日志（保留正好 14 天与无关文件）",
        removed === 1 && left === "lark-link-2026-11-06.log,lark-link-2026-11-10.log,lark-link-2026-11-19.log,lark-link-2026-11-20.log,notes.txt",
        { removed, left });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---------- 1.0.7 未绑定会话：回落到最近活跃 route 建卡 ----------
  {
    check("v1) 最新 route 由 updatedAt 决定", M.pickLatestRouteChatId([{ chatId: "oc_a", updatedAt: 1 }, { chatId: "oc_b", updatedAt: 9 }, { chatId: "oc_c", updatedAt: 5 }]) === "oc_b");
    check("v2) 空 / 非法 routes -> 空 chatId", M.pickLatestRouteChatId([]) === "" && M.pickLatestRouteChatId(void 0) === "" && M.pickLatestRouteChatId([{}, { chatId: "" }]) === "");
  }
  {
    const routes = [{ chatId: "oc_old", updatedAt: 1 }, { chatId: "oc_new", updatedAt: 2 }];
    const { sync, calls, delivered, clock } = makeSync({ chatForLatest: routes });
    sync.onTurnStart("top-1", { time: clock.t });
    await wait(60);
    check("v3) 未绑定会话跑满门槛 -> 回落到最新 route 建卡", calls.create === 1 && calls.deliver === 1 && delivered[0] === "oc_new", { calls, delivered });
  }
  {
    const { sync, calls, clock } = makeSync({ chatForLatest: [] });
    sync.onTurnStart("top-2", { time: clock.t });
    await wait(60);
    check("v4) routes 为空 -> 不建卡", calls.create === 0, calls);
  }

  // ---------- 1.0.7 子代理会话不推卡 ----------
  {
    check("w1) 子代理会话可识别（header.origin=subagent）", M.isSubagentSession({ id: "s1", header: { origin: "subagent" } }) === true);
    check("w2) 顶层会话 / 无 header 不算子代理", M.isSubagentSession({ id: "s2", header: { cwd: "C:/x" } }) === false && M.isSubagentSession({ id: "s3" }) === false && M.isSubagentSession(null) === false);
    check("w3) session/event 订阅先过滤子代理再建卡", /ctx\.on\?\.\("session\/event", \(session, event\) => \{[\s\S]{0,200}if \(isSubagentSession\(session\)\) return;/.test(src));
  }

  // ---------- 1.0.7 日志时间戳（本地时区偏移 ISO，与文件名日期一致） ----------
  {
    const ms = new Date(2026, 10, 21, 0, 0, 30, 7).getTime();
    const stamp = M.logStamp(ms);
    check("y1) 日志行时间戳为本地时区偏移 ISO", /^2026-11-21T00:00:30\.007[+-]\d{2}:\d{2}$/.test(stamp), stamp);
    check("y2) 时间戳日期与日志日期键一致", stamp.slice(0, 10) === M.logDayKey(ms), stamp);
  }
  // ---------- 1.0.7 源码级接入约束 ----------
  {
    check("x1) 日志落盘接入 createLogger", src.includes("createLogger(\"lark-link\", \"info\", createLogFile(logDir))") && src.includes("sink?.write(level, msg, meta)"));
    check("x2) 诊断包含日志目录", src.includes("日志目录: "));
    check("x3) 轮次卡回落与提问 hook 共用 pickLatestRouteChatId", (src.match(/pickLatestRouteChatId\(/g) || []).length >= 3);
    check("x4) 日志用 WriteStream 异步追加 + 启动时清理过期日志", src.includes("createWriteStream(") && src.includes("unlinkSync") && (src.match(/prune\(dir, \{ now: now\(\) \}\)/g) || []).length >= 2);
  }

  // ---------- 1.0.8 忙时插话 / 闲时排队（deliverInbound） ----------
  {
    const calls = { steer: 0, followup: 0, note: 0, notices: [], warns: [] };
    const noteInbound = () => { calls.note++; return () => { calls.note--; }; };
    const opts = { sessionId: "s-108", label: "oc_test", noteInbound, notice: "已插入当前轮，模型做完手头这一步就会看到", notify: async (t) => calls.notices.push(t), logger: { warn: (m) => calls.warns.push(m) } };

    const busy = { isIdle: () => false, steer: async () => { calls.steer++; }, followup: async () => { calls.followup++; } };
    const r1 = await M.deliverInbound(busy, "hi", [], opts);
    check("z1) 忙时入站走 steer、不调 noteInbound", r1 === "steer" && calls.steer === 1 && calls.followup === 0 && calls.note === 0, { r1, calls });
    check("z2) steer 成功回一条插话回执", calls.notices.length === 1 && calls.notices[0] === "已插入当前轮，模型做完手头这一步就会看到", calls.notices);

    calls.steer = 0; calls.followup = 0; calls.note = 0; calls.notices.length = 0;
    const idle = { isIdle: () => true, steer: async () => { calls.steer++; }, followup: async () => { calls.followup++; } };
    const r2 = await M.deliverInbound(idle, "hi", [], opts);
    check("z3) 空闲走 followup 并记 inbound 计数", r2 === "followup" && calls.followup === 1 && calls.steer === 0 && calls.note === 1, { r2, calls });

    calls.steer = 0; calls.followup = 0; calls.note = 0; calls.notices.length = 0;
    const broken = { isIdle: () => false, steer: async () => { throw new Error("no steer"); }, followup: async () => { calls.followup++; } };
    const r3 = await M.deliverInbound(broken, "hi", [], opts);
    check("z4) steer 失败回落 followup（记 noteInbound + warn）", r3 === "followup" && calls.steer === 0 && calls.followup === 1 && calls.note === 1 && calls.warns.length === 1, { r3, calls });

    calls.followup = 0; calls.note = 0;
    const legacy = { isIdle: () => false, followup: async () => { calls.followup++; } };
    const r4 = await M.deliverInbound(legacy, "hi", [], opts);
    check("z5) 后端没有 steer 能力时仍走 followup", r4 === "followup" && calls.followup === 1 && calls.note === 1, { r4, calls });

    calls.followup = 0; calls.note = 0;
    const failing = { isIdle: () => true, followup: async () => { throw new Error("boom"); } };
    const r5 = await M.deliverInbound(failing, "hi", [], opts);
    check("z6) followup 失败时回滚 inbound 计数", r5 === "failed" && calls.note === 0, { r5, calls });
  }

  // ---------- 1.0.8 忙闲判定（isIdle 字符串比较 vs DSH 的 phase 对象） ----------
  {
    check("z7a) isIdle()=false -> 忙", M.agentLooksBusy({ isIdle: () => false }) === true);
    check("z7b) isIdle()=true -> 闲", M.agentLooksBusy({ isIdle: () => true }) === false);
    check("z7c) rawAgent.status 是 phase 对象时按 kind 判", M.agentLooksBusy({ isIdle: () => false, rawAgent: { status: { kind: "idle" } } }) === false && M.agentLooksBusy({ isIdle: () => false, rawAgent: { status: { kind: "running" } } }) === true);
    check("z7d) status 为字符串 / 无任何信号", M.agentLooksBusy({ status: "idle" }) === false && M.agentLooksBusy({ status: "running" }) === true && M.agentLooksBusy({}) === false && M.agentLooksBusy(null) === false);
  }

  // ---------- 1.0.8 网页发起：忙 steer / 闲 queue ----------
  {
    check("z7) running -> steer，空闲/未定义 -> queue", M.promptModeFor({ running: true }) === "steer" && M.promptModeFor({ running: false }) === "queue" && M.promptModeFor(void 0) === "queue" && M.promptModeFor(null) === "queue");
    check("z8) promptSessionInto 用 before.running 选模式", /const mode = promptModeFor\(before\);/.test(src) && /await sc\.prompt\(\{\s*requestId: randomUUID\(\),\s*sessionId: sid,\s*mode,\s*content: \[\{\s*type: "text",\s*text\s*\}\]\s*\},\s*new AbortController\(\)\.signal\);/.test(src));
    check("z9) 忙时不 notePrompt，改回插话回执", /if \(mode === "steer"\) sender\.sendText\(chatId, STEER_NOTICE, threadForKey\([\s\S]{0,90}\)?\.catch\(\(\) => void 0\);[\s\S]{0,40}else turnCardSync\.notePrompt\(sid, chatId\);/.test(src));
  }

  // ---------- 1.0.8 轮次卡停止按钮 / 统一停止语义 ----------
  {
    const running = flat(M.turnCardState({ sessionId: "s-1", title: "t", state: "running" }));
    const waiting = flat(M.turnCardState({ sessionId: "s-1", title: "t", state: "waiting", questions: [mkQ(0)] }));
    const done = flat(M.turnCardState({ sessionId: "s-1", title: "t", state: "done", text: "ok" }));
    check("z10) 运行中 / 等你回答都有停止按钮", running.includes("tstop:" + encodeURIComponent("s-1")) && waiting.includes("tstop:"), { running: running.slice(0, 120), waiting: waiting.slice(0, 120) });
    check("z11) 终态卡不含停止按钮", !done.includes("tstop:"));
    check("z12) 停止按钮是 danger 样式", running.includes("\"danger\""));
    check("z13) handle.cancel 带 keepInbox:true", /async cancel\(\) \{\n\t+agent\.cancel\(\{ kind: "user" \}, \{ keepInbox: true \}\);/.test(src));
    check("z14) 停止回退分支也带 keepInbox:true", (src.match(/cancel\(\{ kind: "user" \}, \{ keepInbox: true \}\)/g) || []).length === 2);
    check("z15) tstop 回调走 cancelSessionTurn", /op\.startsWith\("tstop:"\)/.test(src) && /const result = await cancelSessionTurn\(sid\);/.test(src));
    check("z16) /stop 文案不再声称清空", !src.includes("已停止当前会话任务") && src.includes("已停止当前轮任务（排队的消息保留"));
  }

  // ---------- 1.0.8 卡片不再带颜色 ----------
  {
    check("z17) 全文没有 template 颜色字段", !src.includes("template"), (src.match(/template[^\n]{0,40}/) || [])[0]);
    check("z18) 全文没有 background_style / font color", !src.includes("background_style") && !src.includes("font color"));
    const cards = [
      M.turnCardState({ sessionId: "s-1", state: "done", text: "x" }),
      M.questionCard(mkQ(0)),
      M.questionAnsweredCard(mkQ(0), "a"),
      M.markdownCard("正文", { header: "标题", accent: true })
    ];
    check("z19) 各类卡片 JSON 里没有 template / 背景色", cards.every((c) => !flat(c).includes("template") && !flat(c).includes("background_style")), cards.map((c) => flat(c).slice(0, 60)));
  }

  // ---------- 没绑话题的单聊卡片带「新建话题」入口（复用 sthread 回调） ----------
  {
    const base = { sessionId: "s-1", title: "t", state: "done", text: "ok" };
    const op = "sthread:" + encodeURIComponent("s-1");
    const p2p = flat(M.turnCardState({ ...base, chatId: "c1", threadMessageId: "", chatType: "p2p" }));
    const running = flat(M.turnCardState({ ...base, state: "running", chatId: "c1", threadMessageId: "", chatType: "p2p" }));
    check("z20) 单聊无话题：轮次卡（终态/运行中）带「新建话题」，op=sthread:<sid>", p2p.includes("新建话题") && p2p.includes(op) && running.includes("新建话题") && running.includes(op), { p2p: p2p.slice(0, 200) });
    check("z21) 群聊轮次卡不带「新建话题」", !flat(M.turnCardState({ ...base, chatId: "c1", threadMessageId: "", chatType: "group" })).includes("新建话题"));
    check("z22) 已绑话题（threadMessageId 非空）的轮次卡不带「新建话题」", !flat(M.turnCardState({ ...base, chatId: "c1", threadMessageId: "om_x", chatType: "p2p" })).includes("新建话题"));
    check("z23) 未传 chatId/threadMessageId（老调用形态）的轮次卡不带「新建话题」", !flat(M.turnCardState(base)).includes("新建话题") && !flat(M.turnCardState({ ...base, chatId: "c1", chatType: "p2p" })).includes("新建话题"));
  }
  {
    const base = { sessionId: "s-1", label: "完成", text: "ok" };
    const op = "sthread:" + encodeURIComponent("s-1");
    const p2p = flat(M.turnEndCard({ ...base, chatId: "c1", threadMessageId: "", chatType: "p2p" }));
    check("z24) 单聊无话题：结束通知卡带「新建话题」，op=sthread:<sid>", p2p.includes("新建话题") && p2p.includes(op), { p2p: p2p.slice(0, 200) });
    check("z25) 群聊结束通知卡不带「新建话题」", !flat(M.turnEndCard({ ...base, chatId: "c1", threadMessageId: "", chatType: "group" })).includes("新建话题"));
    check("z26) 已绑话题（threadMessageId 非空）的结束通知卡不带「新建话题」", !flat(M.turnEndCard({ ...base, chatId: "c1", threadMessageId: "om_x", chatType: "p2p" })).includes("新建话题"));
    check("z27) 未传 chatId/threadMessageId（老调用形态）的结束通知卡不带「新建话题」", !flat(M.turnEndCard(base)).includes("新建话题") && !flat(M.turnEndCard({ ...base, chatId: "c1", chatType: "p2p" })).includes("新建话题"));
  }
  // ---------- 1.0.21 /model 参数：第一个斜杠前是 provider，斜杠后全部是 model ----------
  {
    const repo = M.parseModelArg("vendor/gateway/pro-as-5.5", "");
    const two = M.parseModelArg("gateway/pro-as-5.5", "");
    const bare = M.parseModelArg("pro-as-5.5", "vendor");
    const deep = M.parseModelArg("a/b/c/d", "");
    const empty = M.parseModelArg("", "vendor");
    check("z28) 三段式：provider=vendor、model 保留 gateway/pro-as-5.5（回归 pi-ai 丢模型名）",
      repo.provider === "vendor" && repo.model === "gateway/pro-as-5.5", repo);
    check("z29) 两段式：provider=gateway、model=pro-as-5.5",
      two.provider === "gateway" && two.model === "pro-as-5.5", two);
    check("z30) 无斜杠：沿用当前 provider，model 原样",
      bare.provider === "vendor" && bare.model === "pro-as-5.5", bare);
    check("z31) 多段斜杠：只切第一个，model=b/c/d",
      deep.provider === "a" && deep.model === "b/c/d", deep);
    check("z32) 空串：provider 回落、model 为空",
      empty.provider === "vendor" && empty.model === "", empty);
  }

  // ---------- 1.0.10 命令不被当答案 / 文字当答案有回执 ----------
  {
    const cmd = (t) => M.bridgeCommandName(t);
    check("h1) 表内命令带斜杠时被识别（含大小写/前导空格/多重斜杠）",
      cmd("/sessions") === "sessions" && cmd("/SESSIONS") === "sessions" && cmd("   /stop   ") === "stop" && cmd("//help") === "help" && cmd("/lark setup") === "lark",
      [cmd("/sessions"), cmd("/SESSIONS"), cmd("   /stop   "), cmd("//help"), cmd("/lark setup")]);
    check("h2) 普通文字 / 未知命令不算命令",
      cmd("随便一句") === "" && cmd("/nope") === "" && cmd("") === "" && cmd("/ ") === "",
      [cmd("随便一句"), cmd("/nope"), cmd("/ ")]);
    const pending = { questionId: "q-1", chatId: "oc_x", q: { question: "要叫什么名字" } };
    const pCmd = M.inboundAnswerPlan(pending, "/sessions");
    const pText = M.inboundAnswerPlan(pending, "  张三  ");
    const pBlank = M.inboundAnswerPlan(pending, "   ");
    check("h3) 有挂起提问时：命令走命令、文字走答案、空白走 agent",
      pCmd.kind === "command" && pCmd.command === "sessions" && pText.kind === "answer" && pText.text === "张三" && pBlank.kind === "pass",
      { cmd: pCmd.kind, text: pText.kind, blank: pBlank.kind });
    check("h4) 回执带题干与答案",
      pText.receipt === "已作为「要叫什么名字」的答案提交：张三",
      pText.receipt);
    const longPlan = M.inboundAnswerPlan({ questionId: "q-2", q: { question: "题".repeat(40) } }, "答".repeat(80));
    check("h5) 题干 30 字、答案 60 字截断",
      longPlan.receipt === "已作为「" + "题".repeat(30) + "」的答案提交：" + "答".repeat(60),
      longPlan.receipt.length);
    check("h6) 没有题干时省略引号部分",
      M.inboundAnswerPlan({ questionId: "q-3", q: {} }, "好的").receipt === "已作为提问的答案提交：好的",
      M.inboundAnswerPlan({ questionId: "q-3", q: {} }, "好的").receipt);
    check("h7) 日志只带 qid、不含答案原文",
      pText.log === "inbound taken as answer: qid=q-1" && !pText.log.includes("张三") && !longPlan.log.includes("答"),
      pText.log);
    check("h8) 无挂起提问时任何文字都原样放过",
      M.inboundAnswerPlan(void 0, "/sessions").kind === "pass" && M.inboundAnswerPlan(void 0, "文字").kind === "pass");
    const bumpAt = src.indexOf("chatActivity.bump(msg.chatId);");
    const planAt = src.indexOf("const plan = inboundAnswerPlan(pendingForChat, msg.text);");
    const answerAt = src.indexOf('if (plan.kind === "answer" && pendingForChat) {');
    const inboundAt = src.indexOf("await messageHandler.handleInbound(msg);", answerAt);
    const logAt = src.indexOf("logger.info(plan.log);");
    const receiptAt = src.indexOf("sender.sendText(msg.chatId, plan.receipt, replyThreadFor(bridge.conversationKeyFor(msg), msg)).catch(() => void 0);");
    check("h9) onMessage 先记消息、再按 plan 分流（命令落 handleInbound）",
      bumpAt > 0 && planAt > bumpAt && answerAt > planAt && inboundAt > answerAt,
      { bumpAt, planAt, answerAt, inboundAt });
    check("h10) 被当答案时记日志 + 发回执且失败静默",
      logAt > answerAt && receiptAt > answerAt, { logAt, receiptAt });
  }

  // ---------- 1.0.10 出站消息统一标记 ----------
  {
    const bumps = [];
    const fake = {
      sendMessage: async (args) => ({ ok: true, args }),
      cardkitDeliverCard: async (args) => ({ ok: true, args }),
      cardkitCreateCard: async () => ({ ok: true })
    };
    const wrapped = M.trackChatOutbound(fake, (chatId) => bumps.push(chatId));
    await wrapped.sendMessage({ params: { receive_id: "oc_a" } });
    await wrapped.cardkitDeliverCard({ chatId: "oc_b", cardId: "c" });
    check("i1) 出站成功才记 chat（sendMessage + cardkitDeliverCard 各一条）",
      JSON.stringify(bumps) === JSON.stringify(["oc_a", "oc_b"]), bumps);
    const boom = { sendMessage: async () => { throw new Error("boom"); }, cardkitDeliverCard: async () => ({}) };
    const wrappedBoom = M.trackChatOutbound(boom, (chatId) => bumps.push(chatId));
    let failed = false;
    try { await wrappedBoom.sendMessage({ params: { receive_id: "oc_c" } }); } catch { failed = true; }
    check("i2) 发送失败不记、错误照旧抛出", failed && bumps.length === 2, bumps);
    check("i3) 其它方法原样保留、空 client 直接返回",
      wrapped.cardkitCreateCard === fake.cardkitCreateCard && M.trackChatOutbound(null, () => {}) === null);
    const trackUses = (src.match(/trackChatOutbound\(/g) || []).length;
    check("i4) 只在 lark client 出口包一层（定义 1 次 + 调用 1 次）",
      trackUses === 2 && src.includes("larkClient = trackChatOutbound(await buildLarkClient({"), { trackUses });
  }

  // ---------- 1.0.10 轮次卡被顶上去后沉底 ----------
  {
    const activity = M.createChatActivity();
    const t1 = makeSync({ activity });
    t1.sync.notePrompt("s-tick", "oc_test");
    t1.sync.onTurnStart("s-tick", { time: 1e6 });
    await wait(10);
    activity.bump("oc_test");
    await wait(40);
    check("l1) ticker 刷新（已跑 X 分钟）不触发重建", t1.calls.create === 1 && t1.calls.update >= 1, t1.calls);
    t1.sync.onTurnEnd("s-tick", { data: { reason: { kind: "completed" } } });
    await wait(30);

    const activity2 = M.createChatActivity();
    const t2 = makeSync({ activity: activity2 });
    t2.sync.notePrompt("s-end", "oc_test");
    t2.sync.onTurnStart("s-end", { time: 1e6 });
    await wait(10);
    activity2.bump("oc_test");
    t2.sync.onTurnEnd("s-end", { data: { reason: { kind: "completed" } } });
    await wait(40);
    const parked = t2.updates.filter((u) => u.cardId === "card_1").pop();
    check("l2) 终态被顶上去 → 在底部新建一张轮次卡", t2.calls.create === 2 && t2.calls.deliver === 2, t2.calls);
    check("l3) 旧卡被改成只剩标题和「已移到下方 ↓」（无按钮无表单）",
      Boolean(parked) && flat(parked.card).includes("已移到下方 ↓") && !flat(parked.card).includes("button") && !flat(parked.card).includes('"form"'),
      parked && flat(parked.card).slice(0, 200));
    const card1Updates = t2.updates.filter((u) => u.cardId === "card_1");
    check("l4) 旧卡每次更新 sequence 递增（旧卡收尾也算一次）",
      Boolean(parked) && card1Updates.every((u, i) => u.sequence === i + 1), card1Updates.map((u) => u.sequence));
    const newest = t2.cards[t2.cards.length - 2];
    check("l5) 新卡承载终态（完成）而不是只剩提示",
      Boolean(newest) && flat(newest).includes("完成") && flat(newest).includes("测试会话"),
      newest && flat(newest).slice(0, 200));

    const activity3 = M.createChatActivity();
    const t3 = makeSync({ activity: activity3 });
    t3.sync.notePrompt("s-q", "oc_test");
    t3.sync.onTurnStart("s-q", { time: 1e6 });
    await wait(10);
    activity3.bump("oc_test");
    const okQ = await t3.sync.questionRaised("s-q", "oc_test", [mkQ(1)]);
    await wait(20);
    const parkedQ = t3.updates.filter((u) => u.cardId === "card_1").pop();
    check("l6) 新提问被顶上去 → 底部新建 waiting 卡、旧卡收成提示",
      okQ?.ok === true && t3.calls.create === 2 && Boolean(parkedQ) && flat(parkedQ.card).includes("已移到下方 ↓") && t3.cards.some((c) => flat(c).includes("题目1")),
      { okQ, calls: t3.calls, parked: parkedQ ? flat(parkedQ.card).slice(0, 120) : null });
    t3.sync.onTurnEnd("s-q", { data: { reason: { kind: "completed" } } });
    await wait(30);

    const t4 = makeSync({ activity: M.createChatActivity() });
    t4.sync.notePrompt("s-plain", "oc_test");
    t4.sync.onTurnStart("s-plain", { time: 1e6 });
    await wait(10);
    t4.sync.onTurnEnd("s-plain", { data: { reason: { kind: "completed" } } });
    await wait(30);
    check("l7) 没被顶上去时仍原地更新（不新建、无提示卡）",
      t4.calls.create === 1 && t4.calls.update >= 1 && t4.updates.every((u) => !flat(u.card).includes("已移到下方")),
      t4.calls);
    check("l8) 源码：只在新提问嵌入与终态触发重建，ticker 不含 moveDown",
      src.includes("pushedUp(st) ? moveDown(st, st2.state)") && src.includes("if (pushedUp(st)) {") && !/startTick[\s\S]{0,400}moveDown\(st/.test(src),
      { finished: src.includes("pushedUp(st) ? moveDown(st, st2.state)"), raised: src.includes("if (pushedUp(st)) {") });
  }

  // ---------- 1.0.10 提问分页卡被顶上去后沉底 ----------
  {
    const mkPager = (activity) => {
      const createdCards = [];
      const updates = [];
      const pager = M.createQuestionPager({
        activity,
        logger: { warn: () => void 0, info: () => void 0 },
        uuid: () => "uuid-fixed",
        api: {
          createCard: async (chatId, card) => {
            createdCards.push(card);
            return { cardId: "qcard_" + createdCards.length, sequence: 0 };
          },
          updateCard: async (cardId, body) => {
            updates.push({ cardId, sequence: body.sequence, card: JSON.parse(body.card.data) });
            return {};
          }
        }
      });
      return { pager, createdCards, updates };
    };
    const activity = M.createChatActivity();
    const a = mkPager(activity);
    const openedA = await a.pager.open("oc_p", "❓ 在等你回答", [mkQ(1), mkQ(2)]);
    activity.bump("oc_p");
    a.pager.answered(openedA.token, "gq1", "✅ 已在飞书回答：A1");
    await wait(20);
    const parkedA = a.updates.find((u) => u.cardId === "qcard_1");
    check("m1) 提问卡被顶上去 → 底部重开一张", a.createdCards.length === 2, a.createdCards.length);
    check("m2) 旧提问卡收成一行提示",
      Boolean(parkedA) && flat(parkedA.card).includes("已移到下方 ↓") && flat(parkedA.card).includes("❓ 在等你回答"),
      parkedA && flat(parkedA.card).slice(0, 160));
    check("m3) 新卡接着显示剩余那一题",
      Boolean(a.createdCards[1]) && flat(a.createdCards[1]).includes("题目2") && !flat(a.createdCards[1]).includes("已移到下方"),
      a.createdCards[1] && flat(a.createdCards[1]).slice(0, 200));

    const b = mkPager(M.createChatActivity());
    const openedB = await b.pager.open("oc_p2", "❓ 在等你回答", [mkQ(1), mkQ(2)]);
    b.pager.answered(openedB.token, "gq1", "✅ 已在飞书回答：A1");
    await wait(20);
    check("m4) 没被顶上去时仍原地更新（不新建）",
      b.createdCards.length === 1 && b.updates.length === 1 && b.updates.every((u) => u.cardId === "qcard_1" && !flat(u.card).includes("已移到下方")),
      { created: b.createdCards.length, updates: b.updates.length });
    check("m5) 源码：提问分页卡同样有 pushedUp / moveDown",
      src.includes("const moveDown = async (g)") && src.includes("if (pushedUp(g)) {") && src.includes("ok = await moveDown(g);"),
      { moveDown: src.includes("const moveDown = async (g)"), answered: src.includes("ok = await moveDown(g);") });
  }

  // ---------- 1.0.11 诊断日志 ----------
  {
    const t = makeSync({});
    t.sync.notePrompt("s-log", "oc_test");
    t.sync.onTurnStart("s-log", { time: t.clock.t });
    await wait(40);
    const runningLines = t.logs.filter((l) => l.includes("turn card updated:") && l.includes("state=running"));
    check("o1) ticker 多次原地刷新只记一行 running", runningLines.length === 1 && t.calls.update >= 2, { runningLines, calls: t.calls });
    await t.sync.questionRaised("s-log", "oc_test", [mkQ(1)]);
    await t.sync.questionRaised("s-log", "oc_test", [mkQ(2)]);
    const waitingLines = t.logs.filter((l) => l.includes("turn card updated:") && l.includes("state=waiting"));
    check("o2) waiting 只在题目数变化时各记一行", waitingLines.length === 2 && waitingLines[0].includes("questions=1") && waitingLines[1].includes("questions=2"), waitingLines);
    t.sync.navigate("s-log", 0);
    await wait(20);
    check("o3) 翻页（题目数不变）不刷日志", t.logs.filter((l) => l.includes("state=waiting")).length === 2, t.logs.filter((l) => l.includes("state=waiting")));
    t.sync.onTurnEnd("s-log", { data: { reason: { kind: "completed" } } });
    await wait(30);
    check("o4) 终态变化记一行", t.logs.some((l) => l.includes("turn card updated:") && l.includes("state=done")), t.logs.filter((l) => l.includes("turn card updated:")));
    check("o5) 成功日志带 sid/card/state/questions", /turn card updated: sid=s-log card=card_\d+ state=done questions=0/.test(t.logs.join("\n")), t.logs.join("\n").slice(0, 300));
  }
  {
    const t = makeSync({ failUpdate: true });
    t.sync.notePrompt("s-fail", "oc_test");
    t.sync.onTurnStart("s-fail", { time: t.clock.t });
    await wait(40);
    const failLines = t.logs.filter((l) => l.includes("turn card update failed:"));
    check("o6) 更新失败 warn 带 sid/card/state/错误且同一卡同一状态只记一次", failLines.length === 1 && failLines[0].includes("sid=s-fail") && failLines[0].includes("card=card_1") && failLines[0].includes("state=running") && failLines[0].includes("boom-update"), failLines);
  }
  {
    const warnLine = src.match(/logger\.warn\(`question card send failed:[^`]*`/);
    check("o7) 提问卡发送失败分支记 warn（sid/qid/mode/错误）", Boolean(warnLine) && warnLine[0].includes("sid=${sid}") && warnLine[0].includes("qid=${localIds.join(\",\")}") && warnLine[0].includes("mode=${mode}") && warnLine[0].includes("error=${message}"), warnLine && warnLine[0]);
    check("o8) question card sent 补 target 与 card", /question card sent: chat=\$\{chatId\} questions=\$\{questionItems\.length\} mode=\$\{mode\} target=\$\{target\} card=\$\{cardId\}/.test(src));
  }

  // ---------- 1.0.12 插话投递诊断日志 ----------
  {
    const lines = [];
    const logger = { info: (m) => lines.push(m), warn: (m) => lines.push("warn " + m) };
    const busyAgent = { isIdle: () => false, steer: async () => void 0, followup: async () => void 0 };
    const r1 = await M.deliverInbound(busyAgent, "hi", [], { sessionId: "s-1126", label: "dm:oc_1126", notice: "n", notify: async () => void 0, logger });
    check("p1) busy→steer 成功记一行 mode=steer notice=sent", r1 === "steer" && lines.length === 1 && lines[0] === "inbound delivered: mode=steer busy=true notice=sent label=dm:oc_1126", lines);
    lines.length = 0;
    const idleAgent = { isIdle: () => true, steer: async () => void 0, followup: async () => void 0 };
    const r2 = await M.deliverInbound(idleAgent, "hi", [], { sessionId: "s-1126", label: "dm:oc_1126", logger });
    check("p2) idle→followup 记一行 mode=followup busy=false steerable=true", r2 === "followup" && lines.length === 1 && lines[0] === "inbound delivered: mode=followup busy=false steerable=true label=dm:oc_1126", lines);
    lines.length = 0;
    const broken = { isIdle: () => false, steer: async () => void 0, followup: async () => void 0 };
    const r3 = await M.deliverInbound(broken, "hi", [], { sessionId: "s-1126", label: "dm:oc_9", notice: "n", notify: async () => { throw new Error("send down"); }, logger });
    check("p3) 回执发送失败仍记 notice=failed 并保留 warn", r3 === "steer" && lines.some((l) => l === "inbound delivered: mode=steer busy=true notice=failed label=dm:oc_9") && lines.some((l) => l.includes("warn steer notice failed for dm:oc_9")), lines);
    lines.length = 0;
    const steerFail = { isIdle: () => false, steer: async () => { throw new Error("no steer"); }, followup: async () => void 0 };
    const r4 = await M.deliverInbound(steerFail, "hi", [], { sessionId: "s-1126", label: "dm:oc_7", logger });
    check("p4) steer 失败回落 followup 时 busy 仍为 true", r4 === "followup" && lines.some((l) => l === "inbound delivered: mode=followup busy=true steerable=true label=dm:oc_7") && lines.some((l) => l.includes("warn steer failed for dm:oc_7")), lines);
  }

  {
    const a0 = M.parseLogArg("");
    check("q1) /log 空参 → 发今天（days=0）", a0.ok === true && a0.days === 0, a0);
    const a3 = M.parseLogArg("3");
    check("q2) /log 3 → days=3", a3.ok === true && a3.days === 3, a3);
    const a0b = M.parseLogArg("0");
    check("q3) /log 0 → 非法（回用法说明）", a0b.ok === false, a0b);
    const a15 = M.parseLogArg("15");
    check("q4) /log 15 → 非法（上限 14）", a15.ok === false, a15);
    const aabc = M.parseLogArg("abc");
    check("q5) /log abc → 非法（回用法说明）", aabc.ok === false, aabc);
    const a14 = M.parseLogArg(" 14 ");
    check("q6) /log 14（带空格）→ days=14", a14.ok === true && a14.days === 14, a14);
    const sid = "session-abc";
    const n1 = M.parseTurnFullOp("turnfull:" + encodeURIComponent(sid) + "#7");
    check("q7) 新 op turnfull:<sid>#7 → sid 解码、turn=7", n1.sid === sid && n1.turn === "7", n1);
    const n2 = M.parseTurnFullOp("turnfull:" + encodeURIComponent(sid));
    check("q8) 旧 op（无 #turn）→ turn 为空、sid 照旧", n2.sid === sid && n2.turn === "", n2);
    const cache = new Map([[sid + "#7", "full-turn-7"], [sid, "latest-text"]]);
    const h1 = M.resolveTurnFull(cache, "turnfull:" + encodeURIComponent(sid) + "#7");
    check("q9) 按 sid#turn 命中 → hit=sid#turn 拿到那一轮全文", h1.hit === "sid#turn" && h1.text === "full-turn-7", h1);
    const h2 = M.resolveTurnFull(cache, "turnfull:" + encodeURIComponent(sid) + "#9");
    check("q10) 那一轮已不在缓存 → 退回 sid 兜底", h2.hit === "sid" && h2.text === "latest-text", h2);
    const h3 = M.resolveTurnFull(new Map(), "turnfull:" + encodeURIComponent(sid) + "#7");
    check("q11) 新旧都取不到 → hit=miss（才回原提示文案）", h3.hit === "miss" && h3.text === void 0, h3);
    check("q12) 源码：turn/start 不再删全文缓存、按 sid#turn 存、上限 200", !/lastTextBySession\.delete\(sid\)/.test(src) && src.includes("lastTextBySession.set(`${sid}#${turn}`, t)") && src.includes("lastTextBySession.size > 200"), null);
    check("q13) 源码：全文缓存监听器先跳过子代理会话", /if \(isSubagentSession\(session\)\) return;/.test(src), null);
    check("q14) 源码：看全文记 info（sid/turn/hit/size）", src.includes("turnfull: sid=${full.sid} turn=") && src.includes("hit=${full.hit} size="), null);
    check("q15) 截图脚本按传入的 hostPid（不是 $PID）先找窗口", src.includes('param([int]$hostPid = ${Number.isFinite(n) && n > 0 ? String(Math.trunc(n)) : "0"}, [switch]$ForceEnumWindows)') && src.includes("Get-Process -Id $hostPid -ErrorAction SilentlyContinue"), null);
    check("q16) 截图脚本整体 try/catch → 输出 ERR 前缀", src.includes("Write-Output ('ERR ' + $_.Exception.Message)") && src.includes("} catch {"), null);
    check("q17) 找不到窗口时输出候选数、ppid 与 handles0", src.includes("Write-Output ('NOWINDOW candidates=' + $candidates.Count + ' ppid=' + $hostPid + ' handles0=' + $handles0)"), null);
    check("q18) 脚本不用 PowerShell 自带的 $PID，退回按进程名找", !/\$PID\b/.test(src) && src.includes("-Name 'DeepSeek Harness'"), null);
    check("q19) 空输出 warn 带 exe 与 stderr", src.includes("shot: powershell exit=0 stdout empty exe=${exe} stderr="), null);
    check("q20) 空输出回复说明安全软件/被替换", src.includes("PowerShell 没有任何输出") && src.includes("PATH 上的 powershell.exe 被替换"), null);
    check("q21) NOWINDOW/MINIMIZED/BADRECT/未生成文件各补一行 warn", ["shot: NOWINDOW ${note}", "shot: MINIMIZED ${note}", "shot: BADRECT ${note}", "shot: no file ${note}"].every((x) => src.includes(x)), null);
    check("q22) catch 保留 code/killed/stderr 进日志与回复", src.includes("shot failed: code=${code} killed=${killed}") && src.includes("code=${code} killed=${killed} stderr=${tail}）"), null);
    check("q23) help 卡片有 /log 用法行", src.includes("/log [天数]") && src.includes("发回插件日志（默认今天，最多 14 天）"), null);
    check("q24) 结束卡「看全文」op 带 #turn", src.includes('turnfull:${encodeURIComponent(String(opts.sessionId ?? ""))}') && src.includes('${turn ? `#${turn}` : ""}'), null);
    check("q25) 没 turn 时 op 保持旧格式（三元 else 为空，不追加 #）", src.includes('${turn ? `#${turn}` : ""}'), null);
    check("q26) 源码：轮次卡 op 同样带 turn", src.includes("turnfull:${encodeURIComponent(sid)}${turn ? `#${turn}` : \"\"}"), null);
    check("q27) 截图脚本 C# 段含 EnumWindows 兜底（可见/非最小化/面积最大）", ["EnumWindows(", "GetWindowThreadProcessId", "IsWindowVisible", "GetWindowRect", "FindLargestWindow", "bestArea = w * ht"].every((x) => src.includes(x)), null);
    check("q28) Add-Type 单独 try/catch → 输出 ERR addtype 后 exit 0", /ERR addtype[\s\S]{0,160}exit 0/.test(src), null);
    check("q29) NOWINDOW 输出补 handles0", src.includes("' handles0=' + $handles0"), null);
    check("q30) 主窗口句柄全 0 才走枚举兜底（ForceEnumWindows 仅供测试）", src.includes("$hwnd = [DshShot]::FindLargestWindow($ids.ToArray())") && src.includes("if (-not $p) {") && src.includes("[switch]$ForceEnumWindows"), null);
    check("q31) addtype 失败文案带原始消息", src.includes('startsWith("addtype ")') && src.includes("截图脚本初始化失败（"), null);
    check("q32) OK 行带 via/hwnd 供诊断", src.includes("' via=' + $how + ' hwnd=' + $hwnd.ToInt64()"), null);
  }
  // ---------- 1.0.12 /fulltext：完成卡默认显示全文 ----------
  {
    const long = "甲".repeat(9000);
    const off = flat(M.turnCardState({ sessionId: "s-full", state: "done", text: long }));
    check("v1) 关闭时维持现状：300 字摘要 + 看全文按钮",
      off.includes("甲".repeat(300) + "…") && !off.includes("甲".repeat(301)) && off.includes("turnfull:"), off.length);
    const shortOn = flat(M.turnCardState({ sessionId: "s-full", state: "done", text: "短文回复", fullText: true }));
    check("v2) 打开且短文：全文显示、不显示看全文按钮",
      shortOn.includes("短文回复") && !shortOn.includes("turnfull:"), shortOn);
    const longOn = flat(M.turnCardState({ sessionId: "s-full", state: "done", text: long, fullText: true }));
    check("v3) 打开且超长：截断并保留看全文按钮",
      longOn.includes("后面还有") && longOn.includes("turnfull:") && !longOn.includes("甲".repeat(9000)), longOn.length);
    const ascii = M.fitCardText("a".repeat(9000));
    check("v4) 字符上限 8000：ASCII 9000 字截到 8000 字",
      ascii.truncated && ascii.text.startsWith("a".repeat(8000)) && !ascii.text.startsWith("a".repeat(8001)), ascii.text.length);
    const cjk = M.fitCardText("甲".repeat(9000));
    check("v5) 字节上限 20000：中文按 3 字节/字截断",
      cjk.truncated && Buffer.byteLength(cjk.text, "utf8") <= 2e4 && cjk.text.includes("后面还有"), Buffer.byteLength(cjk.text, "utf8"));
    const small = M.fitCardText("甲".repeat(100));
    check("v6) 短文不截断、不加提示", !small.truncated && small.text === "甲".repeat(100), small.text.length);
    const fenced = M.fitCardText("正文\n```js\n" + "x".repeat(9000) + "\n```");
    check("v7) 截断落在代码块内时补闭合 ```",
      fenced.truncated && (fenced.text.split("```").length - 1) % 2 === 0 && fenced.text.includes("后面还有"),
      fenced.text.split("```").length - 1);
    const closed = M.fitCardText("```js\ncode\n```\n" + "a".repeat(9000));
    check("v8) 代码块已闭合时不重复补 ```", closed.truncated && (closed.text.split("```").length - 1) === 2, closed.text.split("```").length - 1);
    const endOff = flat(M.turnEndCard({ sessionId: "s-end", label: "完成", text: long }));
    const endOn = flat(M.turnEndCard({ sessionId: "s-end", label: "完成", text: "短文", fullText: true }));
    const endLong = flat(M.turnEndCard({ sessionId: "s-end", label: "完成", text: long, fullText: true }));
    check("v9) 结束通知卡同样受开关控制",
      endOff.includes("turnfull:") && endOn.includes("短文") && !endOn.includes("turnfull:") && endLong.includes("后面还有") && endLong.includes("turnfull:"), endOn.length);
    const st = M.parseFullTextArg("");
    const on = M.parseFullTextArg(" ON ");
    const of = M.parseFullTextArg("off");
    const badArg = M.parseFullTextArg("maybe");
    check("v10) /fulltext 参数：空=状态、on/off=切换（忽略大小写与空格）、其它=用法",
      st.kind === "status" && on.kind === "set" && on.enabled === true && of.kind === "set" && of.enabled === false && badArg.kind === "usage", [st, on, of, badArg]);
    check("v11) /fulltext 在桥命令表里（有待答提问时不会被当成答案）",
      M.bridgeCommandName("/fulltext on") === "fulltext" && M.inboundAnswerPlan({ questionId: "q-f", q: { question: "题" } }, "/fulltext off").kind === "command", null);
    check("v12) 源码：fullText 可热改、切换走 update+saveOverrides、help 补一行",
      src.includes("\"fullText\",") && src.includes("buildHotReloadPatch(\"fullText\", enabled)") && src.includes("/fulltext on|off") && src.includes("完成卡片是否默认显示全文"), null);
  }
  // ==== model selection suite 1.0.12 ====
  {
    const adapterParts = ["resolveAgentPreset", "textOf", "toSessionEventOut", "isImageUnsupportedError", "dshService", "dshFiberState", "dshErrorChain", "noteInactiveCtx", "createInactiveCtxError", "isInactiveCtxError", "createDshAdapter"].map(extractFunction);
    const imsCalls = [];
    const A = new Function("normalizeAgentPreset", "resolveAgentPresetId", "basename", "createUserMessage", "defineTool", "installModelSelection", adapterParts.join("\n") + "\nreturn { createDshAdapter };")(
      M.normalizeAgentPreset,
      M.resolveAgentPresetId,
      path.basename,
      (x) => x,
      (x) => x,
      (...args) => { imsCalls.push(args); return () => {}; }
    );
    const makeAgent = (model) => ({
      id: "agent-m", session: { id: "sess-m" }, status: "idle",
      followup() {}, cancel() {},
      ctx: { on: () => () => {} },
      model
    });
    const makeAdapter = (sel, model, logger) => A.createDshAdapter({
      ctx: {
        on: () => () => {},
        get: (name) => name === "agents" ? {
          create: async (opts) => {
            if (opts && opts.setup) await opts.setup({ tools: { register: () => {} }, on: () => () => {} });
            return { agent: makeAgent(model), dispose: async () => {} };
          }
        } : void 0
      },
      sessionPrefix: "lark-link",
      runNonce: "nonce",
      logger: { info: (m) => logger.info.push(String(m)), warn: (m) => logger.warn.push(String(m)) },
      cwd: () => process.cwd(),
      preset: () => "ptc",
      modelSelection: { currentFor: () => sel },
      activeSessionId: () => void 0,
      setActiveSessionId: () => {},
      permissionMode: () => void 0
    });

    const log1 = { info: [], warn: [] };
    const calls1 = [];
    const a1 = makeAdapter({ provider: "prov-x", model: "model-y" }, {
      current: () => ({ provider: "oldp", model: "oldm" }),
      select: (s2) => { calls1.push(s2); }
    }, log1);
    let threw1 = false;
    try { await a1.ensureAgent("chat:1"); } catch { threw1 = true; }
    check("ms1) 有 select：不抛且按配置值调用一次", threw1 === false && calls1.length === 1 && calls1[0].provider === "prov-x" && calls1[0].model === "model-y", calls1);
    check("ms2) info 行含 provider/model/prev", log1.info.some((l) => l.includes("model selected:") && l.includes("provider=prov-x") && l.includes("model=model-y") && l.includes("prev=oldp/oldm")), log1.info);

    const log3 = { info: [], warn: [] };
    const a3 = makeAdapter({ provider: "prov-x", model: "model-y" }, void 0, log3);
    let threw3 = false;
    try { await a3.ensureAgent("chat:3"); } catch { threw3 = true; }
    check("ms3) 旧框架无 model/select：静默跳过不抛", threw3 === false && log3.warn.every((l) => !l.includes("model select failed")), { threw3, warn: log3.warn });

    const log4 = { info: [], warn: [] };
    const a4 = makeAdapter({ provider: "prov-x", model: "model-y" }, {
      current: () => void 0,
      select: () => { throw new Error("boom"); }
    }, log4);
    let threw4 = false;
    let handle4;
    try { handle4 = await a4.ensureAgent("chat:4"); } catch { threw4 = true; }
    check("ms4) select 抛错：只 warn 不中断轮次", threw4 === false && handle4 !== void 0 && log4.warn.some((l) => l.includes("model select failed") && l.includes("prov-x/model-y") && l.includes("boom")), { threw4, warn: log4.warn });

    const log5 = { info: [], warn: [] };
    const calls5 = [];
    const a5 = makeAdapter({ provider: "pp", model: "mm" }, {
      current: () => ({ provider: "pp", model: "mm" }),
      select: (s2) => { calls5.push(s2); return Promise.resolve(); }
    }, log5);
    let threw5 = false;
    try { await a5.ensureAgent("chat:5"); } catch { threw5 = true; }
    check("ms5) select 返回 thenable 时 await 后正常记录", threw5 === false && calls5.length === 1 && log5.info.some((l) => l.includes("prev=pp/mm")), log5.info);

    check("ms6) installModelSelection 只传一个参数（每次调用）", imsCalls.length === 4 && imsCalls.every((a) => a.length === 1), imsCalls.map((a) => a.length));
    check("ms7) 源码断言：installModelSelection(agentCtx) 单参数", src.includes("installModelSelection(agentCtx)") && !src.includes("installModelSelection(agentCtx,"), null);
  }
  // ==== 1.0.17 inactive context：一级自愈 / 结构化降级 / 现场记录 ====
  {
    const icParts = ["resolveAgentPreset", "textOf", "toSessionEventOut", "isImageUnsupportedError", "dshService", "dshFiberState", "dshErrorChain", "noteInactiveCtx", "createInactiveCtxError", "isInactiveCtxError", "inactiveCtxNotice", "createDshAdapter"].map(extractFunction);
    const I = new Function("normalizeAgentPreset", "resolveAgentPresetId", "basename", "createUserMessage", "defineTool", "installModelSelection", icParts.join("\n") + "\nreturn { createDshAdapter, dshService, isInactiveCtxError, inactiveCtxNotice, createInactiveCtxError };")(
      M.normalizeAgentPreset,
      M.resolveAgentPresetId,
      path.basename,
      (x) => x,
      (x) => x,
      () => () => {}
    );
    const icAgent = (id, sid) => ({
      id, session: { id: sid }, status: "idle",
      followup() {}, cancel() {},
      ctx: { on: () => () => {} },
      model: { current: () => void 0 }
    });
    const icAdapter = (ctx, log) => I.createDshAdapter({
      ctx,
      sessionPrefix: "lark-link",
      runNonce: "n",
      logger: { info: (m) => log.info.push(String(m)), warn: (m) => log.warn.push(String(m)) },
      cwd: () => process.cwd(),
      preset: () => "ptc",
      modelSelection: { currentFor: () => void 0 },
      activeSessionId: () => void 0,
      setActiveSessionId: () => {},
      permissionMode: () => void 0
    });
    // 场景 a：fiber 侧与 root 侧都拿不到 agents → 结构化错误 + 现场记录，绝不走 Proxy 属性访问。
    const logA = { info: [], warn: [] };
    let proxyHitsA = 0;
    const ctxA = {
      on: () => () => {},
      get: () => void 0,
      root: { get: () => void 0 },
      fiber: { state: "disposed" }
    };
    Object.defineProperty(ctxA, "agents", { get: () => { proxyHitsA++; throw new Error("cannot get required service \"agents\" in inactive context"); } });
    let errA = null;
    try { await icAdapter(ctxA, logA).resumeAgent("chat:a", "sess-a"); } catch (err) { errA = err; }
    check("ic1) 场景 a：两级都拿不到 → 抛结构化错误 code=E_INACTIVE_CTX（不冒原始 inactive 异常，全程未访问 Proxy 属性）",
      errA instanceof Error && errA.code === "E_INACTIVE_CTX" && errA.name === "InactiveContextError" && errA.service === "agents" && proxyHitsA === 0,
      { code: errA ? errA.code : null, proxyHits: proxyHitsA });
    check("ic2) 场景 c：失败现场日志被记录（时间 + fiber.state + 服务名 + 错误链，事件驱动一次）",
      logA.warn.length === 1 && logA.warn[0].includes("inactive ctx: cannot resolve DSH service \"agents\"") && /at=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(logA.warn[0]) && logA.warn[0].includes("fiber.state=disposed") && logA.warn[0].includes("cause=") &&
      errA.detail.fiberState === "disposed" && /T/.test(errA.detail.at),
      logA.warn);
    check("ic3) 1.0.18 降级回执：直接请完全重启 DSH（不再有「停用再启用」），无颜色样式",
      I.inactiveCtxNotice("会话切换").indexOf("❌ 会话切换暂不可用") === 0 &&
      I.inactiveCtxNotice("会话切换").includes("完全退出 DSH 桌面端再重新打开") &&
      !I.inactiveCtxNotice("会话切换").includes("停用") &&
      !I.inactiveCtxNotice("会话切换").includes("HMR transactions cannot be nested") &&
      !/(background|color)\s*:/.test(I.inactiveCtxNotice("会话切换")), I.inactiveCtxNotice("会话切换"));
    // 场景 b：fiber 侧拿不到，root.get('agents') 可用 → 切换成功（自愈）。
    const logB = { info: [], warn: [] };
    let proxyHitsB = 0;
    const resumeCalls = [];
    const rootAgents = {
      get: () => void 0,
      list: () => [],
      resume: async (opts) => { resumeCalls.push(opts); return { agent: icAgent("agent-b", opts.resumeSessionId), dispose: async () => {} }; }
    };
    const ctxB = {
      on: () => () => {},
      get: () => void 0,
      root: { get: (name) => name === "agents" ? rootAgents : void 0 },
      fiber: { state: "inactive" }
    };
    Object.defineProperty(ctxB, "agents", { get: () => { proxyHitsB++; throw new Error("cannot get required service \"agents\" in inactive context"); } });
    let handleB = null;
    let errB = null;
    try { handleB = await icAdapter(ctxB, logB).resumeAgent("chat:b", "sess-b"); } catch (err) { errB = err; }
    check("ic4) 场景 b：fiber 侧拿不到但 root.get('agents') 可用 → 切换成功自愈（走 root 的 resume，无降级日志）",
      errB === null && handleB !== null && handleB.sessionId === "sess-b" && resumeCalls.length === 1 && resumeCalls[0].resumeSessionId === "sess-b" && proxyHitsB === 0 && logB.warn.every((l) => !l.includes("inactive ctx")),
      { err: errB ? String(errB) : null, sessionId: handleB ? handleB.sessionId : null, resume: resumeCalls.length, warn: logB.warn });
    // 取服务抛错被吞（不冒泡）+ 错误链进现场记录；结构化错误保留原 message。
    const swallowed = new Error("boom from get()");
    const ctxC = { get: () => { throw swallowed; }, root: { get: () => void 0 } };
    const collect = [];
    const gotC = I.dshService(ctxC, "agents", collect);
    const errC = I.createInactiveCtxError("agents", ctxC, collect[0], { info: () => {}, warn: () => {} });
    check("ic5) ctx.get() 抛错被吞成 undefined（不冒泡），错误链进入结构化错误现场；code 仍可识别",
      gotC === void 0 && collect[0] === swallowed && errC.code === "E_INACTIVE_CTX" && errC.cause === swallowed && errC.message === "boom from get()" &&
      I.isInactiveCtxError(errC) === true &&
      I.isInactiveCtxError(new Error("cannot get required service \"agents\" in inactive context")) === true &&
      I.isInactiveCtxError(new Error("unrelated")) === false,
      { message: errC.message, detail: errC.detail });
    // 源码/产物断言：切会话、/resume、会话卡都改走统一降级回执；message-handler 判定收敛。
    const handlerSrc = fs.readFileSync(path.join(pluginRoot, "src", "application", "message-handler.ts"), "utf8");
    check("ic6) 切换路径接住结构化错误：/sessions、/resume、会话卡按钮都走 switchFailureText；入站消息判定走 isInactiveCtxError",
      src.includes("switchFailureText(\"切换失败: \", err, \"会话切换\")") &&
      src.includes("switchFailureText(\"恢复失败: \", err, \"会话恢复\")") &&
      src.includes("resultLine = switchFailureText(\"❌ 切换失败：\", err, \"会话切换\")") &&
      handlerSrc.includes("if (isInactiveCtxError(err) && !inactiveNotified.has(msg.chatId))") && !handlerSrc.includes("/inactive context/.test(String(err))"),
      null);
    check("ic7) 源码无定时器/轮询/弹窗：降级只走日志与回执文本",
      !/setInterval|setTimeout/.test(icParts.join("\n").replace(/setTimeout\(resolve, 0\)/g, "")) &&
      !/alert\(|confirm\(|prompt\(/.test(icParts.join("\n")), null);
  }
  // ---- 1.0.12 自更新：semver / 依赖改写 / 元数据 / 路径 / 服务 ----
  const uFs = fs;
  const uPath = path;
  const uTmp = (tag) => uFs.mkdtempSync(uPath.join(os.tmpdir(), "lark-upd-" + tag + "-"));
  const uClock = { t: 1e6 };
  const uPinUrl = "https://registry.example/npm-host/dsh-lark-link-pro/-/dsh-lark-link-pro-1.0.13.tgz";

  check("upd1) semver 比较：1.0.9<1.0.12、1.1.0>1.0.12、预发布低于同版正式", M.compareSemver("1.0.9", "1.0.12") === -1 && M.compareSemver("1.1.0", "1.0.12") === 1 && M.compareSemver("1.0.13-beta.1", "1.0.13") === -1 && M.compareSemver("1.0.13-beta.2", "1.0.13-beta.10") === -1 && M.compareSemver("1.0.12", "1.0.12") === 0, null);
  check("upd2) isNewerVersion：相同 / 更旧 / 预发布 / 非法都算没有新版", M.isNewerVersion("1.0.12", "1.0.12") === false && M.isNewerVersion("1.0.12", "1.0.11") === false && M.isNewerVersion("1.0.12", "1.0.12-rc.1") === false && M.isNewerVersion("1.0.12", "1.0.13") === true && M.isNewerVersion("", "1.0.13") === false && M.isNewerVersion("1.0.12", "abc") === false, null);
  check("upd3) parseSemver 兼容 v 前缀与 build 元数据", M.parseSemver("v1.0.12+build.7")?.major === 1 && M.parseSemver("1.2.3-rc.1")?.pre.join(".") === "rc.1" && M.parseSemver("nope") === void 0, null);

  const uPinText = '{\r\n  "name": "desktop",\r\n  "dependencies": {\r\n    "dsh-lark-link-pro": "file:C:/pack/dsh-lark-link-pro-1.0.12.tgz",\r\n    "other-lib": "1.2.3"\r\n  },\r\n  "private": true\r\n}\r\n';
  const uPinExpected = uPinText.replace('"file:C:/pack/dsh-lark-link-pro-1.0.12.tgz"', '"' + uPinUrl + '"');
  const uPin = M.rewriteDependencyPin(uPinText, "dsh-lark-link-pro", uPinUrl);
  check("upd4) 依赖改写只动这一个键，其余字节（缩进/换行/顺序/尾随换行）原样", uPin.ok === true && uPin.text === uPinExpected && uPin.previous === "file:C:/pack/dsh-lark-link-pro-1.0.12.tgz", uPin.ok ? null : uPin.error);
  const uPinMiss = M.rewriteDependencyPin('{"dependencies":{"a":"1"}}', "dsh-lark-link-pro", uPinUrl);
  const uPinDup = M.rewriteDependencyPin('{"dependencies":{"dsh-lark-link-pro":"1"},"devDependencies":{"dsh-lark-link-pro":"2"}}', "dsh-lark-link-pro", uPinUrl);
  check("upd5) 依赖改写：缺键 / 重复键都拒绝并说明原因", uPinMiss.ok === false && /没有 dsh-lark-link-pro/.test(uPinMiss.error) && uPinDup.ok === false && /2 处/.test(uPinDup.error), [uPinMiss.error, uPinDup.error]);

  const uMetaA = M.pickUpdateMeta({ "dist-tags": { latest: "1.0.13" }, versions: { "1.0.13": { dist: { tarball: "https://r/x/-/x-1.0.13.tgz" } } } }, "https://registry.example/npm-host/", "dsh-lark-link-pro");
  const uMetaB = M.pickUpdateMeta({ distTags: { latest: "1.0.13" } }, "https://registry.example/npm-host", "dsh-lark-link-pro");
  check("upd6) 元数据：优先 dist.tarball，缺失时按 registry 拼 tgz", uMetaA.ok === true && uMetaA.tarball === "https://r/x/-/x-1.0.13.tgz" && uMetaB.ok === true && uMetaB.tarball === "https://registry.example/npm-host/dsh-lark-link-pro/-/dsh-lark-link-pro-1.0.13.tgz", [uMetaA.tarball, uMetaB.tarball]);
  check("upd7) 元数据异常：无 latest / 非 semver / 非 http 都报错", M.pickUpdateMeta({}, "https://r/", "p").ok === false && M.pickUpdateMeta({ "dist-tags": { latest: "next" } }, "https://r/", "p").ok === false && M.pickUpdateMeta({ "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { dist: { tarball: "file:/tmp/x.tgz" } } } }, "https://r/", "p").ok === false, null);

  const uExists = (candidate) => /node\.exe$/.test(candidate) || /pnpm\.cjs$/.test(candidate);
  const uRuntimeHit = M.locateDshRuntime({ fs: { existsSync: uExists }, path: { join: uPath.join }, home: "C:\\Users\\User", resourcesPath: "E:\\DSH\\resources" });
  const uRuntimeMiss = M.locateDshRuntime({ fs: { existsSync: () => false }, path: { join: uPath.join }, home: "C:\\Users\\User", resourcesPath: void 0 });
  check("upd8) 运行时定位：命中 ~/.dsh/dsh-runtimes 下的 node.exe + pnpm.cjs", uRuntimeHit.nodePath?.includes("dsh-primary-runtime") === true && uRuntimeHit.pnpmPath?.endsWith("pnpm.cjs") === true, [uRuntimeHit.base]);
  check("upd9) 找不到运行时：返回 error 并列出已尝试路径（不静默）", uRuntimeHit.error === void 0 && uRuntimeMiss.nodePath === void 0 && /找不到 DSH 内置 node\/pnpm/.test(uRuntimeMiss.error) && uRuntimeMiss.error.includes(".dsh\\dsh-runtimes"), uRuntimeMiss.error?.slice(0, 160));

  const uMakeProfile = (tag, version) => {
    const root = uTmp(tag);
    const manifest = '{\r\n  "name": "desktop",\r\n  "dependencies": {\r\n    "dsh-lark-link-pro": "file:C:/pack/dsh-lark-link-pro-1.0.12.tgz"\r\n  }\r\n}\r\n';
    uFs.writeFileSync(uPath.join(root, "package.json"), manifest);
    const pluginDir = uPath.join(root, "node_modules", "dsh-lark-link-pro");
    uFs.mkdirSync(uPath.join(pluginDir, "dist"), { recursive: true });
    uFs.writeFileSync(uPath.join(pluginDir, "package.json"), JSON.stringify({ name: "dsh-lark-link-pro", version }));
    const runtimeBase = uPath.join(root, "runtime", "primary-runtime", "dependencies");
    uFs.mkdirSync(uPath.join(runtimeBase, "node", "bin"), { recursive: true });
    uFs.mkdirSync(uPath.join(runtimeBase, "pnpm", "bin"), { recursive: true });
    uFs.writeFileSync(uPath.join(runtimeBase, "node", "bin", "node.exe"), "");
    uFs.writeFileSync(uPath.join(runtimeBase, "pnpm", "bin", "pnpm.cjs"), "");
    return { root, pluginDir, runtimeBase, manifest };
  };
  const uMakeService = (ctx, opts) => {
    const urls = [];
    const log = { info: [], warn: [] };
    const svc = M.createUpdateService({
      packageName: "dsh-lark-link-pro",
      pluginDir: ctx.pluginDir,
      stateDir: uPath.join(ctx.root, ".state"),
      currentVersion: opts?.current ?? "1.0.12",
      getRegistry: () => opts?.registryRef ? opts.registryRef.url : opts?.registry ?? "https://registry.example/npm-host/",
      fs: uFs,
      path: uPath,
      home: "C:\\Users\\User",
      resourcesPath: void 0,
      env: { DSH_RUNTIME_DIR: ctx.runtimeBase },
      fetchJson: async (url) => {
        urls.push(url);
        if (opts?.metaError) throw new Error(opts.metaError);
        if (opts?.metaFor) return opts.metaFor(url);
        return opts?.meta ?? { "dist-tags": { latest: "1.0.13" }, versions: { "1.0.13": { dist: { tarball: uPinUrl } } } };
      },
      runPnpm: opts?.runPnpm ?? (async () => ({ code: 0, stdout: "" })),
      logger: { info: (m) => log.info.push(m), warn: (m) => log.warn.push(m) },
      now: () => uClock.t
    });
    return { svc, urls, log };
  };
  const uFindProfile = (root) => uPath.resolve(root);

  const uProfA = uMakeProfile("ok", "1.0.12");
  const uSeenA = [];
  const uInstA = uMakeService(uProfA, {
    runPnpm: async (args) => {
      uSeenA.push(args);
      uFs.writeFileSync(uPath.join(uProfA.root, "node_modules", "dsh-lark-link-pro", "package.json"), JSON.stringify({ name: "dsh-lark-link-pro", version: "1.0.13" }));
      return { code: 0, stdout: "added 1 package" };
    }
  });
  const uSt0 = uInstA.svc.getState();
  const uChecked = await uInstA.svc.check(true);
  const uInstalled = await uInstA.svc.install();
  const uPinAfter = uFs.readFileSync(uPath.join(uProfA.root, "package.json"), "utf8");
  const uBackupDir = uPath.join(uProfA.root, ".state", "updates");
  const uBackups = uFs.existsSync(uBackupDir) ? uFs.readdirSync(uBackupDir) : [];
  check("upd10) profile 定位：从插件目录向上找到含本包依赖的 package.json", M.locateProfileDir(uProfA.pluginDir, "dsh-lark-link-pro", uFs, uPath) === uFindProfile(uProfA.root), null);
  check("upd11) 检查更新：current=1.0.12 latest=1.0.13 → 有新版", uSt0.status === "idle" && uChecked.available === true && uChecked.status === "available" && uChecked.latest === "1.0.13", [uChecked.status]);
  check("upd12) 安装成功：pin 换成新 tgz、走内置 node/pnpm、版本校验通过", uInstalled.ok !== false && uInstalled.status === "installed" && /已装好 1\.0\.13，重启 DSH 生效/.test(uInstalled.message) && uPinAfter === uProfA.manifest.replace('"file:C:/pack/dsh-lark-link-pro-1.0.12.tgz"', '"' + uPinUrl + '"') && uSeenA.length === 1 && uSeenA[0].profileDir === uFindProfile(uProfA.root) && uSeenA[0].pnpmPath.endsWith("pnpm.cjs"), [uInstalled.status, uInstalled.error]);
  check("upd13) 安装成功：备份原 manifest 到 stateDir + 日志三行齐全", uBackups.length === 1 && uFs.readFileSync(uPath.join(uBackupDir, uBackups[0]), "utf8") === uProfA.manifest && uInstA.log.info.some((l) => l.includes("update check: current=1.0.12 latest=1.0.13")) && uInstA.log.info.some((l) => l.includes("update start: target=1.0.13")) && uInstA.log.info.some((l) => l.includes("update done: version=1.0.13")), uBackups);

  const uProfB = uMakeProfile("fail", "1.0.12");
  let uCallsB = 0;
  const uInstB = uMakeService(uProfB, {
    runPnpm: async () => {
      uCallsB += 1;
      return { code: 1, stderr: "ERR_PNPM_FETCH_404" };
    }
  });
  await uInstB.svc.check(true);
  const uFailB = await uInstB.svc.install();
  const uAfterB = uFs.readFileSync(uPath.join(uProfB.root, "package.json"), "utf8");
  check("upd14) 安装失败：package.json 逐字节还原、状态 failed 带原因", uFailB.ok === false && uFailB.status === "failed" && /退出码 1/.test(uFailB.error) && uAfterB === uProfB.manifest && uCallsB === 2, [uFailB.error, uCallsB]);
  check("upd15) 安装失败：日志写 update failed，且不写 update done", uInstB.log.warn.some((l) => l.includes("update failed:")) && !uInstB.log.info.some((l) => l.includes("update done:")), uInstB.log.warn.slice(-1));

  const uProfC = uMakeProfile("mismatch", "1.0.12");
  const uInstC = uMakeService(uProfC, { runPnpm: async () => ({ code: 0, stdout: "up to date" }) });
  await uInstC.svc.check(true);
  const uMisC = await uInstC.svc.install();
  check("upd16) 装完版本对不上：按失败处理并还原 manifest", uMisC.ok === false && /不是 1\.0\.13/.test(uMisC.error) && uFs.readFileSync(uPath.join(uProfC.root, "package.json"), "utf8") === uProfC.manifest, uMisC.error);

  const uProfD = uMakeProfile("lock", "1.0.12");
  let uReleaseD;
  const uGate = new Promise((resolveGate) => { uReleaseD = resolveGate; });
  const uInstD = uMakeService(uProfD, {
    runPnpm: async () => {
      await uGate;
      uFs.writeFileSync(uPath.join(uProfD.root, "node_modules", "dsh-lark-link-pro", "package.json"), JSON.stringify({ name: "dsh-lark-link-pro", version: "1.0.13" }));
      return { code: 0, stdout: "" };
    }
  });
  await uInstD.svc.check(true);
  const uFirstD = uInstD.svc.install();
  await new Promise((r) => setTimeout(r, 5));
  const uSecondD = await uInstD.svc.install();
  const uDuringD = uInstD.svc.getState();
  uReleaseD();
  const uFirstDoneD = await uFirstD;
  check("upd17) 防重入：更新中再次点安装被拒，状态显示 installing", uSecondD.ok === false && /更新正在进行中/.test(uSecondD.error) && uDuringD.installing === true && uDuringD.status === "installing" && uFirstDoneD.ok !== false, [uSecondD.error, uDuringD.status]);

  const uProfE = uMakeProfile("current", "1.0.12");
  const uInstE = uMakeService(uProfE, { meta: { "dist-tags": { latest: "1.0.12" } } });
  const uCurE = await uInstE.svc.check(true);
  const uCurE2 = await uInstE.svc.check(false);
  check("upd18) latest ≤ 当前：不提示更新；10 分钟缓存命中不再拉元数据", uCurE.available === false && uCurE.status === "current" && /已是最新 1\.0\.12/.test(uCurE.message) && uInstE.urls.length === 1 && uCurE2.available === false && uCurE2.status === "current", [uInstE.urls.length]);

  const uProfF = uMakeProfile("registry", "1.0.12");
  const uInstF = uMakeService(uProfF, { registry: "http://127.0.0.1:4999/fake-repo/", meta: { "dist-tags": { latest: "1.0.13" } } });
  const uRegF = await uInstF.svc.check(true);
  check("upd19) registry 可配：元数据 URL 跟着配置走（测试可指向本地假仓库）", uInstF.urls[0] === "http://127.0.0.1:4999/fake-repo/dsh-lark-link-pro" && uRegF.registry === "http://127.0.0.1:4999/fake-repo/" && uRegF.available === true, uInstF.urls[0]);

  const uProfG = uMakeProfile("noreg", "1.0.12");
  const uInstG = uMakeService(uProfG, { registry: "" });
  const uNoRegG = await uInstG.svc.check(true);
  check("upd20) 未配置 registry：直接报错，不当成「已是最新」", uNoRegG.status === "failed" && /未配置更新 registry/.test(uNoRegG.error) && uInstG.urls.length === 0, uNoRegG.error);
  const uProfH = uMakeProfile("h", "1.0.12");
  const uRegH = { url: "https://a.example/npm-host/" };
  const uMetaForH = (url) => url.startsWith("https://b.example/") ? { "dist-tags": { latest: "1.0.14" }, versions: { "1.0.14": { dist: { tarball: "https://b.example/npm-host/dsh-lark-link-pro-1.0.14.tgz" } } } } : { "dist-tags": { latest: "1.0.13" }, versions: { "1.0.13": { dist: { tarball: uPinUrl } } } };
  const uInstH = uMakeService(uProfH, { registryRef: uRegH, metaFor: uMetaForH });
  const uA_H = await uInstH.svc.check(false);
  uRegH.url = "https://b.example/npm-host/";
  const uB_H = await uInstH.svc.check(false);
  const uC_H = await uInstH.svc.check(false);
  check("upd21) 切换 registry 后缓存立即失效：latest 跟当前 registry 走", uA_H.latest === "1.0.13" && uB_H.latest === "1.0.14" && uInstH.urls.length === 2 && uInstH.urls[1].indexOf("https://b.example/npm-host") === 0, JSON.stringify({ ua: uA_H.latest, ub: uB_H.latest, urls: uInstH.urls.length }));

  const uProfI = uMakeProfile("i", "1.0.12");
  const uRegI = { url: "https://a.example/npm-host/" };
  const uMetaForI = (url) => url.startsWith("https://b.example/") ? { "dist-tags": { latest: "1.0.13" }, versions: { "1.0.13": { dist: { tarball: "https://b.example/npm-host/dsh-lark-link-pro-1.0.13.tgz" } } } } : { "dist-tags": { latest: "1.0.13" }, versions: { "1.0.13": { dist: { tarball: uPinUrl } } } };
  const uRunI = async () => { uFs.writeFileSync(uPath.join(uProfI.root, "node_modules", "dsh-lark-link-pro", "package.json"), JSON.stringify({ name: "dsh-lark-link-pro", version: "1.0.13" })); return { code: 0, stdout: "added 1 package" }; };
  const uInstI = uMakeService(uProfI, { registryRef: uRegI, metaFor: uMetaForI, runPnpm: uRunI });
  const uA_I = await uInstI.svc.check(false);
  uRegI.url = "https://b.example/npm-host/";
  const uB_I = await uInstI.svc.install();
  const uManifestI = fs.readFileSync(uPath.join(uProfI.root, "package.json"), "utf8");
  check("upd22) 切 registry 后直接 install：不复用旧 registry 的 tarball", uA_I.latest === "1.0.13" && uB_I.installing === false && uInstI.urls.length === 2 && uInstI.urls[1].indexOf("https://b.example/npm-host") === 0 && uManifestI.indexOf("https://b.example/npm-host/dsh-lark-link-pro-1.0.13.tgz") !== -1, JSON.stringify({ urls: uInstI.urls, installing: uB_I.installing }));

  const uProfJ = uMakeProfile("j", "1.0.12");
  const uInstJ = uMakeService(uProfJ, {});
  await uInstJ.svc.check(false);
  await uInstJ.svc.check(false);
  await uInstJ.svc.check(true);
  const uRepoJ = fs.readFileSync(path.join(__dirname, "..", "src", "index.ts"), "utf8");
  check("upd23) refresh 强制查询：check(true) 必重查；GET ?refresh=1 传 true", uInstJ.urls.length === 2 && uRepoJ.indexOf("refresh ? await updateService.check(true)") !== -1, "urls=" + uInstJ.urls.length + " hasTrue=" + (uRepoJ.indexOf("refresh ? await updateService.check(true)") !== -1));

  const uClientSrc = fs.readFileSync(path.join(__dirname, "..", "dist", "client.js"), "utf8");
  const uFsCount = uClientSrc.split("fetchState(true)").length - 1;
  check("upd24) 客户端初载只查一次：fetchState(true) 出现 1 次且在 [isMine] effect 里", uFsCount === 1 && uClientSrc.indexOf("}, [isMine]);") !== -1, "fetchState(true)x" + uFsCount);

  const uProfK = uMakeProfile("k", "1.0.12");
  const uLineK = "dsh-lark-link-pro@1.0.13 install done";
  const uInstK = uMakeService(uProfK, { runPnpm: async (args) => { args.onOutput(uLineK + "\n"); uFs.writeFileSync(uPath.join(uProfK.root, "node_modules", "dsh-lark-link-pro", "package.json"), JSON.stringify({ name: "dsh-lark-link-pro", version: "1.0.13" })); return { code: 0, stdout: uLineK + "\n", stderr: "" }; } });
  await uInstK.svc.check(false);
  const uInstKRes = await uInstK.svc.install();
  const uTailK = uInstK.svc.getState().logTail || "";
  const uOccurK = uTailK.split(uLineK).length - 1;
  check("upd25) logTail 不重复：流式输出 + stdout/stderr 只保留一份", uInstKRes.installing === false && uOccurK === 1, "occurrences=" + uOccurK);

  const uProfL = uMakeProfile("bom", "1.0.12");
  const uBomDir = uPath.join(uProfL.root, ".state");
  const uBomPath = uPath.join(uBomDir, "runtime-overrides.json");
  const uBomWarn = [];
  uFs.mkdirSync(uBomDir, { recursive: true });
  uFs.writeFileSync(uBomPath, "\uFEFF" + JSON.stringify({ updateRegistry: "https://bom.example/npm-host/" }), "utf8");
  const uBomStore = M.createConfigStore(uBomDir, void 0, { warn: (m) => uBomWarn.push(String(m)) });
  const uSrcBom = fs.readFileSync(path.join(__dirname, "..", "src", "common", "config.ts"), "utf8");
  check("upd26) runtime-overrides.json 带 BOM 也能读", uBomStore.get().updateRegistry === "https://bom.example/npm-host/" && uBomWarn.length === 0, "registry=" + uBomStore.get().updateRegistry);
  const uBadCalled = [];
  uFs.writeFileSync(uBomPath, "{ 这不是 JSON ", "utf8");
  const uBadStore = M.createConfigStore(uBomDir, void 0, { warn: (m) => { uBadCalled.push(String(m)); } });
  const uBadWarnHit = uBadCalled.length === 1 && uBadCalled[0].indexOf("runtime-overrides.json") !== -1 && uBadCalled[0].indexOf("JSON") !== -1 && uBadCalled[0].indexOf("这不是") === -1 && uBadStore.get().updateRegistry !== "https://bom.example/npm-host/";
  check("upd27) 坏 JSON 会 warn（路径 + 错误，不含内容）", uBadWarnHit && uSrcBom.indexOf("readJsonFileLoose") !== -1, uBadCalled.join(" | "));

  const uProfM = uMakeProfile("rb", "1.0.12");
  const uInstM = uMakeService(uProfM, { runPnpm: async () => { throw new Error("pnpm 不见了"); } });
  await uInstM.svc.check(false);
  const uInstMRes = await uInstM.svc.install();
  const uWarnM = uInstM.log.warn.join(" | ");
  check("upd28) 安装失败且自动还原也失败：warn 一行 + message 提示手动 pnpm install", uInstMRes.ok === false && uInstMRes.installing === false && /update rollback failed/.test(uWarnM) && /自动还原也失败/.test(uInstMRes.message) && /请手动运行 pnpm install/.test(uInstMRes.message), uInstMRes.message + " ；warn=" + uWarnM);
  // ==== agent preset：跟随桌面端默认 suite 1.0.14 ====
  {
    const regDefault = (id) => ({ defaultId: id });
    check("ap1) 预设解析优先级：单会话覆盖 > 插件配置 > DSH 默认 > ptc",
      M.resolveAgentPresetId(regDefault("dsh-def"), "conv-override", "cfg-value") === "conv-override" &&
      M.resolveAgentPresetId(regDefault("dsh-def"), "", "cfg-value") === "cfg-value" &&
      M.resolveAgentPresetId(regDefault("dsh-def"), void 0, "") === "dsh-def" &&
      M.resolveAgentPresetId(regDefault(""), "", void 0) === "ptc", null);
    check("ap2) DSH 默认读取容错：getter 函数 / 服务缺失 / 抛错 / 非字符串 → 退到 ptc",
      M.resolveAgentPresetId({ defaultId: () => "fn-def" }, void 0, "") === "fn-def" &&
      M.resolveAgentPresetId(void 0, void 0, "") === "ptc" &&
      M.resolveAgentPresetId({ defaultId: 42 }, null, "  ") === "ptc" &&
      M.resolveAgentPresetId({ get defaultId() { throw new Error("boom"); } }, void 0, "") === "ptc", null);
    check("ap3) 别名 code→ptc、creator→cordis，空串原样保留",
      M.normalizeAgentPreset("code") === "ptc" && M.normalizeAgentPreset("creator") === "cordis" &&
      M.normalizeAgentPreset("") === "" && M.normalizeAgentPreset("cordis") === "cordis", null);
    const apDir = uTmp("ap");
    const apStore = M.createConfigStore(apDir, void 0);
    check("ap4) 默认配置 agentPreset 为空串（=跟随桌面端），无 overrides 时 get() 也是空串",
      apStore.get().agentPreset === "" && src.includes("agentPreset: \"\","), apStore.get().agentPreset);
    check("ap5) 别名在解析链上生效：配置 code → ptc、会话覆盖 creator → cordis",
      M.resolveAgentPresetId(regDefault("dsh-def"), "creator", "") === "cordis" &&
      M.resolveAgentPresetId(regDefault("dsh-def"), void 0, "code") === "ptc", null);
    check("ap6) 状态接口：实时预设列表（过滤 broken，拿不到服务回退静态）+ 当前 DSH 默认 id",
      src.includes("const presetRoster = (livePresets.length > 0 ? livePresets : AGENT_PRESETS).filter((p) => !p.broken).map((p) =>") &&
      src.includes("agentPresets: presetRoster,") &&
      src.includes("agentPresetDefault: presetDefault,") &&
      src.includes("const presetDefault = normalizeAgentPreset(dshDefaultAgentPreset(ctx.get?.(\"agentPresets\")));"), null);
    check("ap7) 新建会话/挂载都用解析结果（显式传 meta.agentPreset，不靠省略参数）",
      src.split("agentPreset: resolveAgentPreset(key, deps, presetOverrides, svc(\"agentPresets\"))").length - 1 === 2 &&
      src.includes("await presets.mount(agentCtx, resolvedPreset);"), null);
    const clientSrc = fs.readFileSync(path.join(pluginRoot, "dist", "client.js"), "utf8");
    check("ap8) 设置页下拉：首项跟随默认（含当前默认名）+ 实时列表 + 不在列表标「不可用」+ 旧 creator 项已删",
      clientSrc.includes("跟随桌面端默认（当前：") && clientSrc.includes("（不可用）") &&
      clientSrc.includes("setAgentPresets(data.config.agentPresets.filter") &&
      clientSrc.indexOf("value: \"creator\"") === -1 &&
      clientSrc.includes("新建飞书会话使用的 DSH Agent 预设"), null);
    check("ap9) 命令行：agentPreset=default|follow 设回空串；/mode 用解析后的有效预设（空配置不误报）",
      src.includes("val === \"default\" || val === \"follow\"") &&
      src.includes("（已清空：跟随 DSH 桌面端默认预设）") &&
      src.includes("const current = resolveAgentPresetId(ctx.get?.(\"agentPresets\"), void 0, getCfg().agentPreset);"), null);
  }
  // ==== 1.0.15/1.0.20 单聊固定话题 suite（方案③：登记即话题，其余留主窗口） ====
  {
    // th1) 1.0.20: 主窗口普通消息（无 root）→ dm:<chatId>，不再按自身 messageId 起话题键
    const mainMsg = { chatId: "oc_p2p", chatType: "p2p", messageId: "om_new", rootId: "" };
    check("th1) 主窗口消息 → dm:<chatId>（不再自建 :r: 话题键）",
      M.ownKeyForMsg(mainMsg, false) === "dm:oc_p2p" &&
      !M.isThreadKey(M.ownKeyForMsg(mainMsg, false)) &&
      M.chatIdOfKey(M.ownKeyForMsg(mainMsg, false)) === "oc_p2p",
      M.ownKeyForMsg(mainMsg, false));

    // th2) 话题内消息：rootId 命中本地登记 → 同一话题键；未登记（用户手动引用回复）→ 主窗口键
    const inThreadA = { chatId: "oc_p2p", chatType: "p2p", messageId: "om_a", rootId: "om_root", threadId: "omt_1" };
    const inThreadB = { chatId: "oc_p2p", chatType: "p2p", messageId: "om_b", rootId: "om_root", threadId: "omt_1" };
    const isRegistered = (chatId, rootId) => chatId === "oc_p2p" && rootId === "om_root";
    check("th2) 已登记的 root → dm:<chat>:r:<root>（同话题同一键）；未登记的 root（手动引用回复）→ dm:<chat>",
      M.ownKeyForMsg(inThreadA, false, isRegistered) === "dm:oc_p2p:r:om_root" &&
      M.ownKeyForMsg(inThreadA, false, isRegistered) === M.ownKeyForMsg(inThreadB, false, isRegistered) &&
      M.ownKeyForMsg({ ...inThreadA, rootId: "om_quote" }, false, isRegistered) === "dm:oc_p2p" &&
      M.threadRootOfKey(M.ownKeyForMsg(inThreadA, false, isRegistered)) === "om_root",
      M.ownKeyForMsg(inThreadA, false, isRegistered));

    // th2b) 1.0.20 老话题兼容：登记记录没有 threadMessageId 时，按会话键里的根认回
    check("th2b) routeIsThreadRoot：threadMessageId 命中 / 老记录按 dm:<chat>:r:<root> 键名认回 / 不命中为 false",
      M.routeIsThreadRoot({ sessionKey: "dm:oc_p2p:r:om_root", threadMessageId: "om_root" }, "om_root") === true &&
      M.routeIsThreadRoot({ sessionKey: "dm:oc_p2p:r:om_root" }, "om_root") === true &&
      M.routeIsThreadRoot({ sessionKey: "dm:oc_p2p:r:om_root", threadMessageId: "" }, "om_other") === false &&
      M.routeIsThreadRoot({ sessionKey: "dm:oc_p2p", threadMessageId: "" }, "om_root") === false &&
      M.routeIsThreadRoot(void 0, "om_root") === false,
      null);

    // th3) 群聊 / 开关关闭：键完全不变（回 1.0.14 行为）
    const groupMsg = { chatId: "oc_group", chatType: "group", messageId: "om_g", rootId: "om_groot" };
    check("th3) 群聊键不变（含话题内 group 消息）",
      M.ownKeyForMsg(groupMsg, true) === "group:oc_group" && M.ownKeyForMsg({ ...groupMsg, chatType: "group", rootId: "" }, true) === "group:oc_group",
      M.ownKeyForMsg(groupMsg, true));
    check("th4) 兼容开关 p2pThreads=false（默认）：未登记的 root 也回 dm:<chatId>；置 true 才恢复 1.0.15「任意 root 都当话题」",
      M.ownKeyForMsg(mainMsg, false) === "dm:oc_p2p" && M.ownKeyForMsg(inThreadA, false) === "dm:oc_p2p" &&
      !M.isThreadKey(M.ownKeyForMsg(mainMsg, false)) &&
      M.ownKeyForMsg(inThreadA, true) === "dm:oc_p2p:r:om_root" &&
      M.ownKeyForMsg(mainMsg, true) === "dm:oc_p2p",
      { off: M.ownKeyForMsg(inThreadA, false), on: M.ownKeyForMsg(inThreadA, true) });

    // th5) 出站：有话题根 → reply + reply_in_thread；无根（群聊/关开关）→ 顶层 create
    const mkClient = (opts) => {
      const calls = { reply: [], create: [], warn: [] };
      return {
        calls,
        sendMessage: async (args) => { calls.create.push(args); return { data: { message_id: "om_sent" } }; },
        replyMessage: async (args) => {
          calls.reply.push(args);
          if (opts?.replyFails) throw new Error("230011 message recalled");
          return { data: { message_id: "om_reply" } };
        }
      };
    };
    const clientA = mkClient();
    const loggerA = { warn: (m) => clientA.calls.warn.push(String(m)) };
    await M.sendToChat(clientA, { chatId: "oc_p2p", msgType: "text", content: JSON.stringify({ text: "hi" }), threadMessageId: "om_root", logger: loggerA });
    check("th5) 有话题根：走 reply + reply_in_thread=true，目标为话题根消息",
      clientA.calls.reply.length === 1 && clientA.calls.create.length === 0 &&
      clientA.calls.reply[0].message_id === "om_root" && clientA.calls.reply[0].replyInThread === true &&
      clientA.calls.reply[0].msg_type === "text" && clientA.calls.reply[0].chatId === "oc_p2p",
      clientA.calls.reply[0]);
    const clientB = mkClient();
    await M.sendToChat(clientB, { chatId: "oc_group", msgType: "text", content: JSON.stringify({ text: "hi" }), threadMessageId: "", logger: { warn: () => {} } });
    check("th6) 群聊/关开关/无根：维持顶层 im.message.create（receive_id_type 不变）",
      clientB.calls.reply.length === 0 && clientB.calls.create.length === 1 &&
      clientB.calls.create[0].receive_id_type === "chat_id" && clientB.calls.create[0].params.receive_id === "oc_group",
      clientB.calls.create[0]);
    const clientC = mkClient({ replyFails: true });
    const loggerC = { warn: (m) => clientC.calls.warn.push(String(m)) };
    await M.sendToChat(clientC, { chatId: "oc_p2p", msgType: "text", content: JSON.stringify({ text: "hi" }), threadMessageId: "om_root", logger: loggerC });
    check("th7) reply 失败（230011）降级顶层发送 + 打一条 warn（不丢消息）",
      clientC.calls.reply.length === 1 && clientC.calls.create.length === 1 &&
      clientC.calls.create[0].params.receive_id === "oc_p2p" && clientC.calls.warn.length === 1 && /fallback to top-level/.test(clientC.calls.warn[0]),
      clientC.calls.warn[0]);

    // th7b) 1.0.20 引用回复：只带 quoteMessageId（未登记 root）→ reply 但不进话题（replyInThread=false），落回被引用那条
    const clientD = mkClient();
    await M.sendToChat(clientD, { chatId: "oc_p2p", msgType: "text", content: JSON.stringify({ text: "hi" }), quoteMessageId: "om_user_msg", logger: { warn: () => {} } });
    check("th7b) 未登记 root（手动引用回复）：reply 到被引用消息、replyInThread=false、不新建话题",
      clientD.calls.reply.length === 1 && clientD.calls.create.length === 0 &&
      clientD.calls.reply[0].message_id === "om_user_msg" && clientD.calls.reply[0].replyInThread === false &&
      clientD.calls.reply[0].chatId === "oc_p2p",
      clientD.calls.reply[0]);

    // th8) 卡片载体：cardkitDeliverCard 有根 → im.message.reply(interactive, card_id)；无根 → 原 create（群聊不变）
    const fakeSdk = () => {
      const calls = { reply: [], create: [] };
      const sdkFake = {
        Domain: { Feishu: 1, Lark: 2 },
        AppType: { SelfBuild: 1 },
        LoggerLevel: { error: 0 },
        defaultHttpInstance: {},
        Client: class {
          constructor() {
            this.request = async () => ({ data: {} });
            this.im = {
              message: {
                create: async (args) => { calls.create.push(args); return { data: { message_id: "om_card" } }; },
                reply: async (args) => { calls.reply.push(args); return { data: { message_id: "om_card_reply" } }; }
              }
            };
          }
        },
        EventDispatcher: class { register() {} },
        WSClient: class { start() {} stop() {} }
      };
      return { sdkFake, calls };
    };
    const { sdkFake: sdkT, calls: cardCalls } = fakeSdk();
    const larkT = await M.buildLarkClient({ appId: "a", appSecret: "s", domain: "feishu", sdkLoader: async () => sdkT });
    await larkT.cardkitDeliverCard({ chatId: "oc_p2p", cardId: "card_1", threadMessageId: "om_root" });
    check("th8) 卡片进话题：cardkitDeliverCard 走 reply（msg_type=interactive, reply_in_thread=true, content=card_id）",
      cardCalls.reply.length === 1 && cardCalls.create.length === 0 &&
      cardCalls.reply[0].data.msg_type === "interactive" && cardCalls.reply[0].data.reply_in_thread === true &&
      cardCalls.reply[0].path.message_id === "om_root" && JSON.parse(cardCalls.reply[0].data.content).data.card_id === "card_1",
      cardCalls.reply[0]?.data?.content);
    await larkT.cardkitDeliverCard({ chatId: "oc_group", cardId: "card_2", threadMessageId: "" });
    check("th9) 群聊卡片路径不变：cardkitDeliverCard 仍走 im.message.create",
      cardCalls.create.length === 1 && cardCalls.create[0].data.receive_id === "oc_group" &&
      cardCalls.create[0].data.msg_type === "interactive" && cardCalls.create[0].params.receive_id_type === "chat_id",
      cardCalls.create[0]?.data);
    await larkT.replyMessage({ message_id: "om_root", msg_type: "text", content: JSON.stringify({ text: "x" }), replyInThread: true, chatId: "oc_p2p" });
    check("th10) replyMessage 封装：path.message_id + reply_in_thread 透传",
      cardCalls.reply.length === 2 && cardCalls.reply[1].path.message_id === "om_root" && cardCalls.reply[1].data.reply_in_thread === true,
      cardCalls.reply[1]?.data);

    // th11) 卡片按钮带会话键：withSessionKey 给所有 callback value 补 sk（已有 sk 不覆盖，嵌套表单内也补）
    const cardForTag = { schema: "2.0", body: { elements: [
      { tag: "button", behaviors: [{ type: "callback", value: { op: "sessions:pick", sid: "s-1" } }] },
      { tag: "form", elements: [{ tag: "button", behaviors: [{ type: "callback", value: { op: "uqnavc:t:1" } }] }] },
      { tag: "button", behaviors: [{ type: "callback", value: { op: "keep", sk: "dm:oc_x" } }] },
      { tag: "button", behaviors: [{ type: "callback", value: "uqnav:t:0" }] }
    ] } };
    const tagged = M.withSessionKey(cardForTag, "dm:oc_p2p:r:om_root");
    const tEls = tagged.body.elements;
    check("th11) withSessionKey 给按钮 value 补 sk（嵌套也补、已有 sk 不覆盖、字符串 value 原样）",
      tEls[0].behaviors[0].value.sk === "dm:oc_p2p:r:om_root" &&
      tEls[1].elements[0].behaviors[0].value.sk === "dm:oc_p2p:r:om_root" &&
      tEls[2].behaviors[0].value.sk === "dm:oc_x" &&
      tEls[3].behaviors[0].value === "uqnav:t:0" &&
      M.withSessionKey(cardForTag, "") === cardForTag,
      tEls[0].behaviors[0].value);

    // th12) 1.0.20: 主窗口切会话不再自动建话题；「在话题中打开」（sthread 回调）才建，并登记 route + 绑定会话
    check("th12) 主窗口 /sessions 切换不再建话题；sthread 回调才建话题（根消息 + routes.json 登记 + applySessionSwitch）",
      !/【\$\{title\}】这个话题已建好/.test(src) &&
      src.includes("const openThreadForSession = async (chatId, pick) => {") &&
      src.includes("const newKey = threadSessionKey(chatId, rootId);") &&
      src.includes("threadMessageId: rootId,") &&
      src.includes("await applySessionSwitch(newKey, chatId, pick);") &&
      src.includes("const threadKey = await openThreadForSession(entryChatId, pick);") &&
      src.includes("if (op.startsWith(\"sthread:\")) {") &&
      src.includes("已在话题中打开"),
      null);
    check("th13) 话题内不提供切换：/sessions 带参与卡片切换都被拒绝（两处「本话题已固定连接，不能切换」）",
      (src.split("本话题已固定连接，不能切换").length - 1) >= 2 &&
      src.includes("const inThread = isThreadKey(key);") &&
      src.includes("inThread: isThreadKey(entry.key)"),
      (src.split("本话题已固定连接，不能切换").length - 1));
    check("th14) 卡片回调用 value.sk 还原会话键（伪消息带 sessionKey/rootId，且命令键拒绝按 chatId 猜）",
      src.includes("const cardKey = typeof value.sk === \"string\" && value.sk ? value.sk : \"\";") &&
      src.includes("sessionKey: cardKey || void 0") &&
      src.includes("rootId: threadRootOfKey(cardKey) || void 0") &&
      src.includes("if (typeof msg?.sessionKey === \"string\" && msg.sessionKey) return msg.sessionKey;"),
      null);
    check("th15) 特征：p2p 开关默认 false（1.0.17 起单聊一个会话）+ 热改白名单 + 群聊分支未动（ownKeyForMsg 里 group 立即返回旧键）",
      src.includes("p2pThreadSessions: false,") && src.includes("\"p2pThreadSessions\"") &&
      M.ownKeyForMsg({ chatId: "oc_group", chatType: "group", messageId: "om_1", rootId: "om_2" }, true) === "group:oc_group",
      null);
  }
  // ==== 1.0.17 单聊一个会话 / 回执带会话 / 📍 当前持久化 suite ====
  {
    // th16) 默认行为下，同一个单聊的两条顶层消息（不同 messageId、无话题根）算出同一个会话键
    const p2pDefault = /p2pThreadSessions:\s*(true|false),/.exec(src)?.[1];
    const topA = { chatId: "oc_p2p", chatType: "p2p", messageId: "om_first", rootId: "" };
    const topB = { chatId: "oc_p2p", chatType: "p2p", messageId: "om_second", rootId: "" };
    const topC = { chatId: "oc_p2p", chatType: "p2p", messageId: "om_third", rootId: "om_thread_root" };
    const keyA = M.ownKeyForMsg(topA, p2pDefault === "true");
    const keyB = M.ownKeyForMsg(topB, p2pDefault === "true");
    check("th16) 默认 p2pThreadSessions=false：同单聊两条顶层消息 → 同一键 dm:<chatId>，群聊键不变",
      p2pDefault === "false" && keyA === "dm:oc_p2p" && keyA === keyB && keyA === M.ownKeyForMsg(topC, p2pDefault === "true") &&
      !M.isThreadKey(keyA) && M.chatIdOfKey(keyA) === "oc_p2p" &&
      M.ownKeyForMsg({ chatId: "oc_group", chatType: "group", messageId: "om_g1", rootId: "" }, p2pDefault === "true") === "group:oc_group" &&
      M.ownKeyForMsg({ chatId: "oc_group", chatType: "group", messageId: "om_g2", rootId: "" }, p2pDefault === "true") === "group:oc_group",
      { p2pDefault, keyA, keyB });

    // th17) /model 回执文本含会话标识（会话名 + 短 id；无标题给「（无标题）」；没会话 id 说「当前单聊（新会话）」不露内部键；失败文案同样带）
    const sidT = "session-43a7d1a9-a6e4-4a2d-b16b-69020f523886";
    const labelT = M.sessionIdentityLabel("dm:oc_p2p", sidT, "修复登录");
    const okText = M.modelSwitchReceipt("pro-czh", "glm-pro", labelT, false);
    const failText = M.modelSwitchReceipt("pro-czh", "glm-pro", labelT, true);
    check("th17) /model 回执含「生效会话」+ 会话名 + 短 id（无标题/无会话 id 不露内部键）",
      okText.includes("模型已切换: pro-czh/glm-pro") && okText.includes("生效会话: 修复登录（43a7d1a9）") &&
      okText.includes("本会话下次回复生效") && !okText.includes("⚠️") &&
      failText.includes("生效会话: 修复登录（43a7d1a9）") && failText.includes("⚠️ 当前会话切换失败") &&
      M.sessionIdentityLabel("dm:oc_p2p", "", "") === "当前单聊（新会话）" &&
      M.sessionIdentityLabel("dm:oc_p2p", "session-abcdefgh1234", "  ") === "（无标题）（abcdefgh）",
      okText);

    // th18) 1.0.18 会话卡：当前会话单独成块，下方列表只放其他会话（📍 当前 标记已去掉）
    const nowT = 1e12;
    const itemsT = [
      { sessionId: "session-aaaa1111-0000", title: "会话A", status: "⚪ 空闲", updatedAt: nowT, model: "pro-czh/glm-pro" },
      { sessionId: "session-bbbb2222-0000", title: "会话B", status: "🟢 运行中", updatedAt: nowT - 6e4, model: "pro-czh/glm-pro", running: true }
    ];
    const mdOf = (card) => card.body.elements.filter((e) => e.tag === "markdown").map((e) => String(e.content));
    const curBlockOf = (card) => mdOf(card).find((t) => t.includes("**当前会话**：")) || "";
    const rowsOf = (card) => {
      const els = card.body.elements;
      return els.filter((e) => e.tag === "column_set").flatMap((e) => e.columns.map((c) => c.elements[0]?.content ?? "")).filter((t) => /会话[AB]/.test(t));
    };
    const cardB = M.sessionsCard(itemsT, "session-bbbb2222-0000", () => nowT);
    const cardA = M.sessionsCard(itemsT, "session-aaaa1111-0000", () => nowT);
    check("th18) 当前会话单独一块，列表不含当前会话（📍 当前 标记已去掉）",
      curBlockOf(cardB).includes("会话B") && curBlockOf(cardB).includes("bbbb2222") &&
      rowsOf(cardB).some((t) => t.includes("会话A")) && !rowsOf(cardB).some((t) => t.includes("会话B")) &&
      curBlockOf(cardA).includes("会话A") && !rowsOf(cardA).some((t) => t.includes("会话A")) &&
      !JSON.stringify(cardB).includes("📍 当前"),
      { cur: curBlockOf(cardB), rows: rowsOf(cardB) });

    // th19) 当前会话 id 落 conversation-overrides.json：新实例（模拟重启）仍读得到
    const tmpFile = path.join(os.tmpdir(), `lark-link-pro-sessionid-${process.pid}.json`);
    try { fs.unlinkSync(tmpFile); } catch {}
    const store1 = M.createConversationConfigStore(tmpFile);
    store1.set("dm:oc_p2p", { provider: "pro-czh", model: "glm-pro", activeSessionId: sidT });
    const store2 = M.createConversationConfigStore(tmpFile);
    const persisted = store2.get("dm:oc_p2p").activeSessionId;
    const rawSaved = JSON.parse(fs.readFileSync(tmpFile, "utf8"));
    try { fs.unlinkSync(tmpFile); } catch {}
    check("th19) 当前会话 id 持久化到 conversation-overrides.json，重启后（新实例）仍可读",
      persisted === sidT && rawSaved["dm:oc_p2p"].activeSessionId === sidT && store2.get("dm:oc_p2p").provider === "pro-czh",
      persisted);

    // th20) 源码：当前会话 id 优先读持久化；/sessions 切换与 /resume 选中都当场落盘（不再只在工作区变化时写）
    check("th20) currentSessionIdFor 优先持久化 + applySessionSwitch/resume 切换即写 activeSessionId",
      src.includes("const currentSessionIdFor = (key) => convCfg.get(key)?.activeSessionId || bridge.backend?.get?.(key)?.sessionId || \"\";") &&
      src.includes("const liveSessionId = bridge.backend?.get?.(key)?.sessionId ?? \"\";") &&
      src.includes("if (!pick.sessionId || liveSessionId !== pick.sessionId) {") &&
      src.indexOf("convCfg.set(key, { activeSessionId: pick.sessionId });") > src.indexOf("const liveSessionId = bridge.backend?.get?.(key)?.sessionId") &&
      src.includes("convCfg.set(key, { activeSessionId: pick.id });") &&
      src.includes("const currentSessionId = currentSessionIdFor(switched?.switched ? switchThread?.sessionKey : entry.key);") &&
      src.includes("modelSwitchReceipt(provider, model, modelLabel, liveSwitch === \"failed\")") &&
      !/bridge\.backend\?\.get\([^)]*\)\?\.sessionId \?\? convCfg/.test(src),
      null);

    // th40) 1.0.20 话题内会话卡：标题「本话题固定连接」，没有「切换」「在话题中打开」「新会话」，也没有其他会话列表
    const cardThread = M.sessionsCard(itemsT, "session-aaaa1111-0000", () => nowT, false, { inThread: true });
    const threadMd = mdOf(cardThread).join("\n");
    const threadOps = JSON.stringify(cardThread);
    const cardMain = M.sessionsCard(itemsT, "session-aaaa1111-0000", () => nowT);
    check("th40) 话题内：只显示「本话题固定连接：X」，隐藏其他会话/切换/在话题中打开/新会话；主窗口卡才有这些",
      threadMd.includes("**本话题固定连接**：") && threadMd.includes("会话A") && threadMd.includes("aaaa1111") &&
      !threadOps.includes("sessions:session-") && !threadOps.includes("sthread:") && !threadMd.includes("新会话") &&
      !threadMd.includes("会话B") &&
      JSON.stringify(cardMain).includes("sthread:") && threadMd.includes("要换会话回主窗口"),
      { thread: threadMd.slice(0, 200), ops: threadOps.length,
        a: threadMd.includes("**本话题固定连接**："), b: threadMd.includes("会话A"), c: threadMd.includes("aaaa1111"),
        d: !threadOps.includes("sessions:session-"), e: !threadOps.includes("sthread:"), f: !threadMd.includes("新会话"),
        g: !threadMd.includes("会话B"), h: JSON.stringify(cardMain).includes("sthread:"), i: threadMd.includes("要换会话回主窗口") });

    // th41) 1.0.20 入站判据三分支 + 诊断日志（源码结构断言；日志只打布尔与键，不打消息内容）
    check("th41) 入站三分支实现：登记 root→threadMessageId/进话题；未登记 root→quoteMessageId（reply 但不进话题）；无 root→顶层；且有一行 inbound route 诊断日志",
      src.includes("const threadMessageId = deps.ctx.threadRootFor?.(msg) || void 0;") &&
      src.includes("const quoteMessageId = threadMessageId ? void 0 : deps.ctx.quoteRootFor?.(msg) || void 0;") &&
      /logger\.info\(`inbound route: root=\$\{Boolean\(msg\.rootId\)\} thread=\$\{Boolean\(msg\.threadId\)\} parent=\$\{Boolean\(msg\.parentId\)\} sk=\$\{sessionKey\}`\)/.test(src) &&
      src.includes("rootId: msg.rootId || \"\",") &&
      src.includes("quoteMessageId: quoteMessageId || \"\"") &&
      !/inbound route:[\s\S]{0,200}(msg\.text|msg\.content)/.test(src),
      null);

    // th42) 1.0.20 群聊完全不受影响：群聊消息键不变、群聊不许开固定话题
    check("th42) 群聊：键恒为 group:<chatId>（含 rootId/引用回复），开固定话题被拒",
      M.ownKeyForMsg({ chatId: "oc_g", chatType: "group", messageId: "om_g", rootId: "om_x" }, false, () => true) === "group:oc_g" &&
      M.ownKeyForMsg({ chatId: "oc_g", chatType: "group", messageId: "om_g", rootId: "" }, true, () => true) === "group:oc_g" &&
      src.includes("群聊不支持固定话题"),
      null);

    // ==== 1.0.18 /sessions 卡改版 / 失联提示 / 回执标识 ====
    const cardS = M.sessionsCard(itemsT, "session-bbbb2222-0000", () => nowT, false, {
      current: { provider: "pro-czh", model: "glm-pro", cwd: "E:/DSHplugin" },
      permission: "workspace-write",
      modelGroups: [{ provider: "pro-czh", label: "私有", models: [{ id: "glm-pro", name: "GLM Pro" }] }]
    });
    const cellsOf = (card) => card.body.elements.filter((e) => e.tag === "column_set").flatMap((e) => e.columns.map((c) => c.elements[0]));
    const pickOf = (card, name) => cellsOf(card).find((e) => e && e.tag === "select_static" && e.name === name) || {};
    const btnTextsOf = (card) => cellsOf(card).filter((e) => e && e.tag === "button").map((b) => b.text.content);
    const curBtnsOf = (card) => {
      const sets = card.body.elements.filter((e) => e.tag === "column_set");
      const hit = sets.find((e) => e.columns.some((c) => c.elements[0]?.text?.content === "新会话"));
      return hit ? hit.columns.map((c) => c.elements[0].text.content) : [];
    };
    const pickModel = pickOf(cardS, "model_pick");
    const pickPerm = pickOf(cardS, "permission_pick");
    const cardJsonS = JSON.stringify(cardS);
    check("th21) 会话卡没有 sessions_form，整卡 JSON 不含 color / background",
      !cardJsonS.includes("sessions_form") && !/"color"/.test(cardJsonS) && !/background/i.test(cardJsonS),
      cardJsonS.length);
    check("th22) 模型、权限各一个 select_static，选项值与回调 op 走命令格式（model:<p>/<m>、permission:<id>）",
      pickModel.tag === "select_static" && pickPerm.tag === "select_static" &&
      pickModel.options[0].value === "model:pro-czh/glm-pro" && pickModel.behaviors[0].value.op === "pick:model" &&
      pickPerm.options.some((o) => o.value === "permission:workspace-write") && pickPerm.behaviors[0].value.op === "pick:permission" &&
      pickModel.initial_option === "model:pro-czh/glm-pro" && pickPerm.initial_option === "permission:workspace-write",
      { model: pickModel.options.map((o) => o.value), perm: pickPerm.options.map((o) => o.value) });
    check("th23) selectStaticValue 兼容 action.option / options[0] / 对象形式，取不到返回空串",
      M.selectStaticValue({ action: { option: "model:a/b" } }) === "model:a/b" &&
      M.selectStaticValue({ action: { option: { value: "permission:read-only" } } }) === "permission:read-only" &&
      M.selectStaticValue({ action: { options: ["model:a/c"] } }) === "model:a/c" &&
      M.selectStaticValue({ action: {} }) === "",
      null);
    check("th24) 下拉回调走共用切换实现：pick:model / pick:permission → bridgeHandler(命令, 参数)；模型、权限切换各只有一份",
      src.includes("if (op === \"pick:model\" || op === \"pick:permission\")") &&
      src.includes("const picked = selectStaticValue(raw);") &&
      src.includes("await bridgeHandler(picked.slice(0, idx), picked.slice(idx + 1), pseudo);") &&
      (src.match(/const applyModelSwitch =/g) || []).length === 1 &&
      (src.match(/const applyPermissionSwitch =/g) || []).length === 1 &&
      src.includes("return applyModelSwitch(msg, arg);") && src.includes("return applyPermissionSwitch(msg, arg);"),
      null);
    check("th25) 按钮行只剩「刷新」「截图」，切换模型/切换权限 由下拉框替代；每个会话行多「在话题中打开」（1.0.20）",
      btnTextsOf(cardS).includes("刷新") && btnTextsOf(cardS).includes("截图") &&
      !btnTextsOf(cardS).includes("切换模型") && !btnTextsOf(cardS).includes("切换权限") &&
      btnTextsOf(cardS).includes("在话题中打开") &&
      mdOf(cardS).some((t) => t.includes("切换 = 这个单聊之后的消息都进所选会话；在话题中打开 = 新建一个只连该会话的固定话题")) &&
      mdOf(cardS).some((t) => t.includes("发 /sessions all 看最近 10 个")),
      btnTextsOf(cardS));
    const cardNone = M.sessionsCard(itemsT, "", () => nowT);
    check("th26) 无当前会话时给「当前没有绑定会话，发消息会新建一个」，运行中的当前会话给「停止」「新会话」",
      mdOf(cardNone).some((t) => t === "当前没有绑定会话，发消息会新建一个。") &&
      curBtnsOf(cardS).includes("停止") && curBtnsOf(cardS).includes("新会话") && !curBtnsOf(cardNone).includes("停止"),
      { none: mdOf(cardNone).filter((t) => t.includes("当前")), buttons: curBtnsOf(cardS) });
    const mhSrc = fs.readFileSync(path.join(pluginRoot, "src", "application", "message-handler.ts"), "utf8");
    check("th27) 入站失联提示：不再提「停用再启用」，改为完全重启 + /lark replay；同一 chatId 只提示一次",
      mhSrc.includes("请完全退出并重启 DSH 桌面端") && mhSrc.includes("/lark replay") &&
      !mhSrc.includes("停用再启用") && !mhSrc.includes("HMR transactions cannot be nested") &&
      mhSrc.includes("const inactiveNotified = new Set();") && mhSrc.includes("!inactiveNotified.has(msg.chatId)") &&
      mhSrc.includes("inactiveNotified.add(msg.chatId)") && mhSrc.includes("inactiveNotified.delete(msg.chatId)") &&
      !/setTimeout|setInterval/.test(mhSrc),
      null);
    // th27b) 行为：同一 chatId 连续两次失联只发一条提示；中间有一条正常处理后，再失联会重新提示
    {
      const mhParts = ["createReactionPicker", "sniffImageType", "resolveOneImage", "resolveInboundAttachments", "isInactiveCtxError", "createMessageHandler"].map(extractFunction);
      const MH = new Function("randomUUID", "readFileSync", "join", "dirname", "mkdirSync", "writeFileSync", "Buffer", mhParts.join("\n") + "\nreturn { createMessageHandler };")("uuid", fs.readFileSync, path.join, path.dirname, fs.mkdirSync, fs.writeFileSync, Buffer);
      const notices = [];
      let failNow = true;
      const handlerMH = MH.createMessageHandler({
        ctx: {
          logger: { info: () => {}, warn: () => {}, error: () => {} },
          cfg: () => ({ reactions: { enabled: false } }),
          sender: { sendText: async (chat, text) => { notices.push(text); }, addReaction: async () => {} },
          conversations: {
            keyFor: () => "dm:oc_x",
            handleMessage: async () => { if (failNow) throw Object.assign(new Error("inactive context"), { code: "E_INACTIVE_CTX" }); }
          },
          conversationKeyFor: () => "dm:oc_x",
          threadRootFor: () => ""
        },
        dedupe: { add: () => true },
        allowlist: () => [],
        groupTrigger: { shouldTrigger: () => true },
        commands: { route: async () => "agent" },
        wal: { accept: () => {} },
        inboundDir: os.tmpdir()
      });
      const mkMsg = (id) => ({ messageId: id, chatId: "oc_x", chatType: "p2p", senderOpenId: "ou_x", msgType: "text", text: "hi" });
      const r1 = await handlerMH.handleInbound(mkMsg("m1"));
      const r2 = await handlerMH.handleInbound(mkMsg("m2"));
      const lenAfterTwo = notices.length;
      failNow = false;
      const r3 = await handlerMH.handleInbound(mkMsg("m3"));
      failNow = true;
      await handlerMH.handleInbound(mkMsg("m4"));
      check("th27b) 同一 chatId 连续失联只提示一次；中间成功一条后再失联会重新提示",
        r1 === "dropped" && r2 === "dropped" && lenAfterTwo === 1 && r3 === "processed" && notices.length === 2 &&
        notices[0].includes("请完全退出并重启 DSH 桌面端"),
        { lenAfterTwo, total: notices.length });
    }
    check("th28) helpCard 命令列表含 /sessions 说明",
      JSON.stringify(M.helpCard()).includes("/sessions` 会话列表：看当前会话、切换会话、改模型和权限"), null);
    check("th29) sessionIdentityLabel 无 sessionId 不露内部键：单聊/群/话题分别标注，有标题保持不变",
      M.sessionIdentityLabel("dm:oc_p2p", "", "") === "当前单聊（新会话）" &&
      M.sessionIdentityLabel("group:oc_g", "", "") === "当前群（新会话）" &&
      M.sessionIdentityLabel("dm:oc_p2p:r:om_x", "", "") === "当前话题（新会话）" &&
      !M.sessionIdentityLabel("dm:oc_p2p", "", "").includes("dm:") &&
      M.sessionIdentityLabel("dm:oc_p2p", "session-abcdefgh1234", "有标题") === "有标题（abcdefgh）" &&
      M.sessionIdentityLabel("dm:oc_p2p", "session-abcdefgh1234", "") === "（无标题）（abcdefgh）",
      null);
    check("th30) 下拉选模型的回执与命令同一份：含「生效会话」且用会话标识做 label",
      M.modelSwitchReceipt("pro-czh", "glm-pro", M.sessionIdentityLabel("dm:oc_p2p", sidT, "修复登录"), false).includes("生效会话: 修复登录（43a7d1a9）") &&
      src.includes("const modelLabel = sessionIdentityLabel(modelKey, modelSid, modelSid ? quickSessionTitle(modelSid) : \"\");") &&
      src.includes("await durableReply(\"model\", msg, modelSwitchReceipt(provider, model, modelLabel, liveSwitch === \"failed\"));"),
      null);

    // ==== 1.0.19 切换会话键一致性（同一个飞书聊天只能走 dm: 键） ====
    function extractArrowLocal(name) {
      const lines = src.split("\n");
      const a = lines.findIndex((l) => l.trimStart().startsWith("const " + name + " = "));
      if (a < 0) throw new Error("missing arrow " + name);
      let depth = 0, started = false;
      for (let b = a; b < lines.length; b++) {
        for (const ch of lines[b]) {
          if (ch === "{") { depth++; started = true; }
          else if (ch === "}") depth--;
        }
        if (started && depth === 0) return lines.slice(a, b + 1).join("\n");
      }
      throw new Error("unbalanced arrow " + name);
    }
    const cardRoutes = [
      { sessionKey: "group:oc_x", chatId: "oc_x", chatType: "group", updatedAt: 9e9 },
      { sessionKey: "dm:oc_x", chatId: "oc_x", chatType: "p2p", updatedAt: 1 }
    ];
    const ckMap = new Map([["ck_dm", { ck: "ck_dm", key: "dm:oc_x" }]]);
    const CCT = new Function("sessionsCardByCk", "routeStore", extractArrowLocal("cardChatTypeFor") + "\nreturn cardChatTypeFor;")(ckMap, { all: () => cardRoutes });
    check("th31) 卡片回调 chatType 只按 sk 判：dm→p2p、group→group（chatId 是 oc_ 开头也不影响）",
      CCT("dm:oc_x", "oc_x", "") === "p2p" && CCT("dm:oc_x:r:om_root", "oc_x", "") === "p2p" && CCT("group:oc_x", "oc_x", "") === "group",
      { ocDm: CCT("dm:oc_x", "oc_x", "") });
    check("th32) 没有 sk 时用 ck 查刷新卡记录判 dm→p2p（更新的 group 路由不干扰）；两者都没有才取同 chatId 最新路由",
      CCT("", "oc_x", "ck_dm") === "p2p" && CCT("", "oc_x", "") === "group",
      null);
    const defCount = (src.match(/const cardChatTypeFor =/g) || []).length;
    const callCount = (src.match(/cardChatTypeFor\(/g) || []).length;
    check("th33) 卡片 chatType 判定只有一份实现，pseudo / sthread 群聊拦截 / 切换按钮三处调用点都复用它",
      defCount === 1 && callCount === 3 &&
      src.includes("cardChatTypeFor(cardKey, chatId, typeof value.ck === \"string\"") &&
      src.includes("cardChatTypeFor(cardKey, entryChatId, ck) === \"group\"") &&
      src.includes("cardChatTypeFor(cardKey, entryChatId || chatId, typeof value.ck === \"string\"") &&
      !src.includes("|| chatId.startsWith(\"oc_\")"),
      { defCount, callCount });

    // updateSessionsCard 刷新后卡片上的按钮/下拉都必须带 sk
    let updatedCard = null;
    const UPD = new Function("getLarkClient", "sessionsCardData", "withSessionKey", "sessionsCard", "logger", "randomUUID", "isThreadKey",
      extractArrowLocal("updateSessionsCard") + "\nreturn updateSessionsCard;")(
      () => ({ cardkitUpdateCard: async (id, body) => { updatedCard = JSON.parse(body.card.data); } }),
      async () => ({}), M.withSessionKey, M.sessionsCard,
      { warn: () => {}, info: () => {} }, () => "uuid-1", M.isThreadKey
    );
    const updOk = await UPD({ cardId: "card_1", ck: "ck_dm", key: "dm:oc_x", all: false, sequence: 0 }, itemsT, "session-aaaa1111-0000", "🔄 test");
    const skListOf = (card) => {
      const out = [];
      const walk = (n) => {
        if (!n || typeof n !== "object") return;
        if (Array.isArray(n)) return n.forEach(walk);
        if (Array.isArray(n.behaviors)) for (const b of n.behaviors) if (b?.type === "callback") out.push(b.value?.sk);
        for (const v of Object.values(n)) walk(v);
      };
      walk(card);
      return out;
    };
    const sks = skListOf(updatedCard);
    check("th34) updateSessionsCard 刷新后的卡片所有按钮/下拉 callback value 都带 sk=dm:oc_x",
      updOk === true && sks.length > 0 && sks.every((k) => k === "dm:oc_x"),
      { count: sks.length, sks: sks.slice(0, 3) });

    function mkSwitchAgent(liveId, beforeActiveId) {
      const sets = [];
      const logs = [];
      const fn = new Function("convCfg", "getCfg", "bridge", "resolveRawAgent", "ctx", "sessionLastError", "watchTurnEnd", "logger", "shortSid", "sessionStatusLabel", "isThreadKey",
        extractArrowLocal("applySessionSwitch") + "\nreturn applySessionSwitch;")(
        { get: () => ({ workspaceRoot: "E:/ws", activeSessionId: beforeActiveId }), set: (k, v) => sets.push([k, v]) },
        () => ({ workspaceRoot: "E:/ws" }),
        { backend: { resumeAgent: async () => {}, get: () => (liveId ? { sessionId: liveId } : void 0) } },
        () => void 0,
        { get: () => ({ state: async () => ({ running: false }) }) },
        new Map(), new Map(),
        { info: (m) => logs.push(m), warn: (m) => logs.push("warn " + m) },
        (s) => String(s).replace(/^session-/, "").slice(0, 8),
        () => "空闲",
        (k) => /^dm:[^:]+:r:/.test(String(k))
      );
      return { fn, sets, logs };
    }
    const targetSid = "session-43a7d1a9-a6e4-4a2d-b16b-69020f523886";
    const pickT = { sessionId: targetSid, title: "目标会话", cwd: "E:/ws" };
    const badSw = mkSwitchAgent("session-other-0000");
    const badRes = await badSw.fn("dm:oc_x", "oc_x", pickT);
    const noneSw = mkSwitchAgent("");
    const noneRes = await noneSw.fn("dm:oc_x", "oc_x", pickT);
    check("th35) resume 后 backend.get 的 sessionId 与目标不一致（或为空）：不写 activeSessionId、返回失败标记与原因",
      badRes.switched === false && badRes.switchError.includes("不是") && !badSw.sets.some(([, v]) => "activeSessionId" in v) &&
      noneRes.switched === false && noneRes.switchError.includes("没有拿到会话 id") && !noneSw.sets.some(([, v]) => "activeSessionId" in v),
      { bad: badRes.switchError, none: noneRes.switchError, badSets: badSw.sets.length, noneSets: noneSw.sets.length });
    const okSw = mkSwitchAgent(targetSid, "session-old-0000");
    const okRes = await okSw.fn("dm:oc_x", "oc_x", pickT);
    check("th36) resume 后 sessionId 一致：写 activeSessionId 并返回 switched=true，日志给 keyKind/afterLive=match",
      okRes.switched === true && okRes.switchError === "" &&
      okSw.sets.some(([k, v]) => k === "dm:oc_x" && v.activeSessionId === targetSid) &&
      okSw.logs.some((m) => m.includes("keyKind=dm") && m.includes("beforeSet=yes")) &&
      okSw.logs.some((m) => m.includes("afterLive=match")),
      { switched: okRes.switched, logs: okSw.logs });
  }
  // 1.0.20 未发布：env 凭据解析——旧名兼容、新名优先、缺一项不生效。
  const ENV_KEYS = ["DSH_LARK_APP_ID", "DSH_LARK_APP_SECRET", "DSH_LARK_LINK_APP_ID", "DSH_LARK_LINK_APP_SECRET", "DSH_LARK_DOMAIN"];
  const envSaved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const envSet = (k, v) => { if (v === void 0) delete process.env[k]; else process.env[k] = v; };
  const envClear = () => ENV_KEYS.forEach((k) => envSet(k, void 0));
  envClear();
  envSet("DSH_LARK_LINK_APP_ID", "cli_legacy");
  envSet("DSH_LARK_LINK_APP_SECRET", "sec_legacy");
  const envLegacy = M.credentialsFromEnv();
  envSet("DSH_LARK_APP_ID", "cli_new");
  envSet("DSH_LARK_APP_SECRET", "sec_new");
  envSet("DSH_LARK_DOMAIN", "lark");
  const envBoth = M.credentialsFromEnv();
  envClear();
  envSet("DSH_LARK_APP_ID", "cli_only");
  const envPartial = M.credentialsFromEnv();
  ENV_KEYS.forEach((k) => envSet(k, envSaved[k]));
  check("th37) credentialsFromEnv：旧名兼容、新名优先、domain=lark、缺 secret 不生效",
    envLegacy?.appId === "cli_legacy" && envLegacy?.appSecret === "sec_legacy" && envLegacy?.domain === "feishu" &&
    envBoth?.appId === "cli_new" && envBoth?.appSecret === "sec_new" && envBoth?.domain === "lark" &&
    envPartial === void 0,
    { legacy: envLegacy, both: envBoth, partial: envPartial });
  // ---------- 1.0.20 出站落点兜底：会话键反查为空时按会话 id 反查已登记话题 ----------
  {
    const topicRoute = { key: "dm:oc_x:r:om_root", chatId: "oc_x", chatType: "p2p", updatedAt: 200, threadMessageId: "om_root" };
    const plainRoute = { key: "dm:oc_x", chatId: "oc_x", chatType: "p2p", updatedAt: 100 };
    const store = { "dm:oc_x": plainRoute, "dm:oc_x:r:om_root": topicRoute };
    const routeOf = (k) => store[k];
    const keys = ["dm:oc_x", "dm:oc_x:r:om_root"];
    const activeOf = () => "sid-1";
    const topicOf = (sid) => M.pickTopicKeyForSession(sid, keys, activeOf, routeOf);

    const picked = topicOf("sid-1");
    check("rt1) 会话配置里 activeSessionId 命中且有话题根 -> 选中该话题键", picked?.key === "dm:oc_x:r:om_root" && picked?.threadMessageId === "om_root", picked);

    const noKey = M.resolveThreadRoute("sid-1", () => "", routeOf, topicOf);
    check("rt2) 会话键反查为空但会话配置绑定了带话题根的键 -> thread 有值（出站走 reply）", noKey.threadMessageId === "om_root" && noKey.key === "dm:oc_x:r:om_root" && noKey.chatId === "oc_x", noKey);

    const empty = M.resolveThreadRoute("sid-none", () => "", routeOf, () => void 0);
    check("rt3) 两者都为空 -> 空落点（出站走顶层 create，不回归）", empty.threadMessageId === "" && empty.key === "" && empty.chatId === "", empty);

    const mainHeld = M.resolveThreadRoute("sid-1", () => "dm:oc_x", routeOf, topicOf);
    check("rt4) 会话键命中主窗口键 -> 按 1.0.20 设计留顶层，thread 为空", mainHeld.key === "dm:oc_x" && mainHeld.threadMessageId === "" && mainHeld.chatId === "oc_x", mainHeld);

    const direct = M.resolveThreadRoute("sid-1", () => "dm:oc_x:r:om_root", routeOf, () => void 0);
    check("rt5) 会话键本身是话题键 -> 直接用它的根", direct.threadMessageId === "om_root" && direct.key === "dm:oc_x:r:om_root", direct);

    const store2 = {
      "dm:oc_y:r:om_old": { key: "dm:oc_y:r:om_old", chatId: "oc_y", updatedAt: 10, threadMessageId: "om_old" },
      "dm:oc_y:r:om_new": { key: "dm:oc_y:r:om_new", chatId: "oc_y", updatedAt: 50, threadMessageId: "om_new" }
    };
    const picked2 = M.pickTopicKeyForSession("sid-2", ["dm:oc_y:r:om_old", "dm:oc_y:r:om_new"], () => "sid-2", (k) => store2[k]);
    check("rt6) 同一会话命中多个话题键 -> 取 route.updatedAt 最新者", picked2?.key === "dm:oc_y:r:om_new", picked2);

    const mkClient = () => {
      const calls = { reply: 0, send: 0, last: void 0 };
      return { calls, client: {
        replyMessage: async (p) => { calls.reply++; calls.last = p; return {}; },
        sendMessage: async (p) => { calls.send++; calls.last = p; return {}; }
      } };
    };
    const withThread = mkClient();
    await M.sendToChat(withThread.client, { chatId: "oc_x", msgType: "interactive", content: "{}", threadMessageId: noKey.threadMessageId, quoteMessageId: noKey.quoteMessageId, sessionKey: noKey.key, logger: { warn: () => void 0 } });
    check("rt7) 兜底拿到的话题根 -> reply_in_thread", withThread.calls.reply === 1 && withThread.calls.send === 0 && withThread.calls.last.replyInThread === true && withThread.calls.last.message_id === "om_root", withThread.calls.last);

    const topOnly = mkClient();
    await M.sendToChat(topOnly.client, { chatId: "oc_x", msgType: "interactive", content: "{}", threadMessageId: empty.threadMessageId, sessionKey: empty.key, logger: { warn: () => void 0 } });
    check("rt8) 空落点 -> 顶层 sendMessage（不回归）", topOnly.calls.send === 1 && topOnly.calls.reply === 0 && topOnly.calls.last.params.receive_id === "oc_x", topOnly.calls.last);

    const logClient = mkClient();
    const logs = [];
    await M.sendToChat(logClient.client, { chatId: "oc_x", msgType: "interactive", content: "{\"text\":\"正文不该进日志\"}", threadMessageId: "om_root", sessionKey: "dm:oc_x:r:om_root", logger: { info: (m) => logs.push(m), warn: () => void 0 } });
    check("rt9) 出站落点日志含 sk=/thread=/mode=reply，且不含消息正文", logs[0] === "outbound route: sk=dm:oc_x:r:om_root thread=om_root mode=reply" && !logs.join("|").includes("正文不该进日志"), logs);

    const logs2 = [];
    await M.sendToChat(logClient.client, { chatId: "oc_x", msgType: "interactive", content: "{}", threadMessageId: "", sessionKey: "", logger: { info: (m) => logs2.push(m), warn: () => void 0 } });
    check("rt10) 顶层发送日志 mode=create、sk/thread 用 - 占位", logs2[0] === "outbound route: sk=- thread=- mode=create", logs2);
  }
  // ---------- 1.0.20 pager 首建卡带话题落点 ----------
  {
    const seen = [];
    const pager = M.createQuestionPager({
      logger: { warn: () => void 0 },
      uuid: () => "uuid-fixed",
      api: {
        createCard: async (chatId, card, thread) => { seen.push({ chatId, thread }); return { cardId: "qc_thread", sequence: 0 }; },
        updateCard: async () => ({})
      }
    });
    const thread = { sessionKey: "dm:oc_x:r:om_root", threadMessageId: "om_root" };
    const opened = await pager.open("oc_x", "❓ 在等你回答", [mkQ(1)], thread);
    check("rt11) pager 首建卡把话题落点传给 createCard", seen.length === 1 && seen[0].thread?.threadMessageId === "om_root" && seen[0].thread?.sessionKey === "dm:oc_x:r:om_root" && opened.cardId === "qc_thread", seen);
    check("rt12) 源码层：出站落点入口只有一处 outbound route 日志、threadRootFor 走 resolveThreadFor", src.includes("outbound route: sk=") && /threadRootFor: \(sid\) => threadsOn\(\) \? resolveThreadFor\(sid\)\.threadMessageId : ""/.test(src));
  }
  // ---------- 1.0.26 双发：话题有进展时根会话收到摘要卡 ----------
  {
    const url = M.threadOpenUrl("oc_p2p", "omt_abc");
    check("rsum1) 跳转 url 格式：open_chat_id/open_thread_id/thread_position=-1",
      url === "https://applink.feishu.cn/client/thread/open?open_chat_id=oc_p2p&open_thread_id=omt_abc&thread_position=-1", url);

    const card = M.buildRootSummaryCard("会话 A · s-1", url);
    const btn = card.body.elements.find((e) => e.tag === "button");
    check("rsum2) 摘要卡：header 带话题名、正文有话题名文字、按钮 open_url 指向话题",
      card.header.title.content.includes("会话 A · s-1") && String(card.body.elements[0].content).includes("话题：会话 A · s-1") &&
      btn && btn.behaviors[0].type === "open_url" && btn.behaviors[0].default_url === url,
      card);

    const plain = M.buildRootSummaryCard("会话 B", "");
    check("rsum3) 拿不到 thread_id 时不给坏按钮（只发文字兜底）",
      !plain.body.elements.some((e) => e.tag === "button") && plain.header.title.content.includes("会话 B"),
      plain);

    const apiCalls = [];
    const sent = [];
    const logs = [];
    const route = { sessionKey: "dm:oc_p2p:r:om_root", chatId: "oc_p2p", chatType: "p2p", threadMessageId: "om_root" };
    const sender = M.createRootSummarySender({
      logger: { info: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)) },
      routeFor: (k) => k === route.sessionKey ? route : void 0,
      setThreadId: (k, id) => { route.threadId = id; },
      client: () => ({ getMessageThreadId: async (mid) => { apiCalls.push(mid); return "omt_abc"; } }),
      isThreadKey: (k) => /^dm:[^:]+:r:/.test(String(k ?? "")),
      chatIdOfKey: (k) => k.split(":")[1],
      threadRootOfKey: (k) => k.split(":r:")[1] ?? "",
      labelFor: () => "会话 A · s-1",
      sendCard: async (chatId, c) => { sent.push({ chatId, card: c }); }
    });
    await sender.notify("dm:oc_p2p:r:om_root");
    check("rsum4) 话题有新进展：摘要发到根会话 chat、thread_id 只取一次并写回 route",
      sent.length === 1 && sent[0].chatId === "oc_p2p" && apiCalls.length === 1 && apiCalls[0] === "om_root" &&
      route.threadId === "omt_abc" && sent[0].card.body.elements[1].behaviors[0].default_url.includes("open_thread_id=omt_abc"),
      { sent: sent.length, apiCalls, threadId: route.threadId, url: sent[0]?.card?.body?.elements?.[1]?.behaviors?.[0]?.default_url });
    await sender.notify("dm:oc_p2p:r:om_root");
    check("rsum5) 第二次摘要复用 route.threadId（不再调 API）", apiCalls.length === 1 && sent.length === 2, apiCalls);

    await sender.notify("dm:oc_p2p");
    await sender.notify("group:oc_g");
    check("rsum6) 主窗口/群聊键不发摘要（只有话题键双发）", sent.length === 2, sent.length);

    const groupSent = [];
    const groupSender = M.createRootSummarySender({
      logger: { warn: () => {} },
      routeFor: (k) => k === "dm:oc_g:r:om_g" ? { key: "dm:oc_g:r:om_g", chatId: "oc_g", chatType: "group", threadMessageId: "om_g" } : void 0,
      setThreadId: () => {},
      client: () => ({ getMessageThreadId: async () => "omt_g" }),
      isThreadKey: (k) => /^dm:[^:]+:r:/.test(String(k ?? "")),
      chatIdOfKey: (k) => k.split(":")[1],
      threadRootOfKey: (k) => k.split(":r:")[1] ?? "",
      labelFor: () => "群聊话题",
      sendCard: async (chatId, c) => { groupSent.push({ chatId, c }); }
    });
    await groupSender.notify("dm:oc_g:r:om_g");
    check("rsum12) 群聊话题不双发（群聊没有 dm:<chatId> 根会话，避免顶层噪音）", groupSent.length === 0, groupSent.length);

    const warns = [];
    const failing = M.createRootSummarySender({
      logger: { warn: (m) => warns.push(String(m)) },
      routeFor: () => ({ chatId: "oc_p2p", chatType: "p2p", threadMessageId: "om_root" }),
      setThreadId: () => {},
      client: () => ({ getMessageThreadId: async () => { throw new Error("api down"); } }),
      isThreadKey: () => true,
      chatIdOfKey: () => "oc_p2p",
      threadRootOfKey: () => "om_root",
      labelFor: () => "x",
      sendCard: async () => {}
    });
    let threw = false;
    try { await failing.notify("dm:oc_p2p:r:om_root"); } catch { threw = true; }
    check("rsum7) 取 thread_id 失败只打 warn、不抛（话题投递不受影响）", !threw && warns.length === 1 && warns[0].includes("root summary failed"), warns);

    check("rsum8) 源码层：forwarder 在 turn/end 接 notifyRootSummary；index 把它包成「发完才记 route 摘要标记」的版本",
      src.includes("await deps.notifyRootSummary?.(sessionKey);") &&
      src.includes("notifyRootSummary: (key) => notifyRootSummary(key, false)") &&
      /const notifyRootSummary = async \(key, waiting\) => \{[\s\S]*?rootSummary\.notify\(key, waiting\)/.test(src) &&
      /rootSummaryAt: Date\.now\(\)/.test(src),
      (src.split("notifyRootSummary").length - 1));

    // 1.0.27 双发：提问卡等待回复场景
    const waitingCard = M.buildRootSummaryCard("会话 C · s-2", url, true);
    check("rsum13) 提问摘要与进展摘要文案不同：header ❓/在等你回答 vs 🔔/有新进展，正文各说各事",
      waitingCard.header.title.content.includes("❓") && waitingCard.header.title.content.includes("在等你回答") &&
      card.header.title.content.includes("🔔") && card.header.title.content.includes("有新进展") &&
      waitingCard.body.elements[0].content.includes("有问题在等你回复") &&
      !card.body.elements[0].content.includes("等你回复") &&
      waitingCard.header.title.content !== card.header.title.content &&
      waitingCard.body.elements[1].behaviors[0].default_url === url,
      { waiting: waitingCard.header.title.content, progress: card.header.title.content });

    const qSent = [];
    const qSender = M.createRootSummarySender({
      logger: { info: () => void 0, warn: () => void 0 },
      routeFor: (k) => k === route.sessionKey ? route : void 0,
      setThreadId: (k, id) => { route.threadId = id; },
      client: () => ({ getMessageThreadId: async (mid) => { apiCalls.push(mid); return "omt_abc"; } }),
      isThreadKey: (k) => /^dm:[^:]+:r:/.test(String(k ?? "")),
      chatIdOfKey: (k) => k.split(":")[1],
      threadRootOfKey: (k) => k.split(":r:")[1] ?? "",
      labelFor: () => "会话 C · s-2",
      sendCard: async (chatId, c) => { qSent.push({ chatId, card: c }); }
    });
    await qSender.notify("dm:oc_p2p:r:om_root", true);
    check("rsum14) 提问卡发出时根会话收到「等你回复」摘要卡（复用 route.threadId，不重复调 API，按钮仍可跳转）",
      qSent.length === 1 && qSent[0].chatId === "oc_p2p" &&
      qSent[0].card.header.title.content.includes("在等你回答") &&
      String(qSent[0].card.body.elements[0].content).includes("有问题在等你回复") &&
      qSent[0].card.body.elements[1].behaviors[0].default_url.includes("open_thread_id=omt_abc") &&
      apiCalls.length === 1,
      { sent: qSent.length, header: qSent[0]?.card?.header?.title?.content, apiCalls });

    check("rsum15) 源码层：提问卡两条发送路径（user-questions 事件 / ask_user_question 工具）都走 notifyRootSummary(…, true)",
      src.includes("notifyRootSummary(questionThread.sessionKey, true);") &&
      src.includes("notifyRootSummary(thread.sessionKey, true);") &&
      (src.match(/notifyRootSummary\([^)]*true\)/g) || []).length === 2,
      (src.match(/notifyRootSummary\([^)]*true\)/g) || []).length);
  }
  // ---------- 1.0.26 双发：取话题 thread_id 的 API 封装 ----------
  {
    const calls = [];
    const sdkFake = {
      Domain: { Feishu: 1, Lark: 2 },
      AppType: { SelfBuild: 1 },
      LoggerLevel: { error: 0 },
      defaultHttpInstance: {},
      Client: class {
        constructor() {
          this.request = async (opts) => { calls.push(opts); return { data: { items: [{ thread_id: "omt_xyz" }] } }; };
          this.im = { message: {
            create: async () => ({ data: { message_id: "om_x" } }),
            reply: async () => ({ data: { message_id: "om_y" } })
          } };
        }
      },
      EventDispatcher: class { register() {} },
      WSClient: class { start() {} stop() {} }
    };
    const lark = await M.buildLarkClient({ appId: "a", appSecret: "s", domain: "feishu", sdkLoader: async () => sdkFake });
    const tid = await lark.getMessageThreadId("om_root");
    check("rsum9) getMessageThreadId：GET /open-apis/im/v1/messages/:message_id，取 data.items[0].thread_id",
      tid === "omt_xyz" && calls.length === 1 && calls[0].method === "GET" && calls[0].url === "/open-apis/im/v1/messages/om_root",
      { tid, call: calls[0] });
  }
  // ---------- 1.0.26 双发：thread_id 缓存落盘 ----------
  {
    const tmp = path.join(os.tmpdir(), "dsh-route-store-" + process.pid + ".json");
    try { fs.unlinkSync(tmp); } catch {}
    const store = M.createRouteStore(tmp);
    store.upsert({ sessionKey: "dm:oc_p2p:r:om_root", chatId: "oc_p2p", threadMessageId: "om_root", updatedAt: 1 });
    store.setThreadId("dm:oc_p2p:r:om_root", "omt_abc");
    const reloaded = M.createRouteStore(tmp);
    check("rsum10) setThreadId 写回 routes.json（重载后 thread_id 仍在）",
      reloaded.get("dm:oc_p2p:r:om_root")?.threadId === "omt_abc" && reloaded.get("dm:oc_p2p:r:om_root")?.threadMessageId === "om_root",
      reloaded.get("dm:oc_p2p:r:om_root"));
    store.setThreadId("dm:oc_p2p:r:om_root", "");
    check("rsum11) setThreadId 空值不覆盖已有缓存", store.get("dm:oc_p2p:r:om_root")?.threadId === "omt_abc", store.get("dm:oc_p2p:r:om_root")?.threadId);
    try { fs.unlinkSync(tmp); } catch {}
  }
  // ---------- 1.0.27 单聊首条消息自动懒建话题（autoThreadRoot 防重复） ----------
  {
    const arrowOf = (name) => {
      const lines = src.split("\n");
      const a = lines.findIndex((l) => l.trimStart().startsWith("const " + name + " = "));
      if (a < 0) throw new Error("missing arrow " + name);
      let depth = 0, started = false;
      for (let b = a; b < lines.length; b++) {
        for (const ch of lines[b]) {
          if (ch === "{") { depth++; started = true; }
          else if (ch === "}") depth--;
        }
        if (started && depth === 0) return lines.slice(a, b + 1).join("\n");
      }
      throw new Error("unbalanced arrow " + name);
    };
    const mkAuto = (cfg, routes, live) => {
      const logs = [];
      const fn = new Function("threadsOn", "routeStore", "convCfg", "bridge", "logger", "threadSessionKey",
        arrowOf("autoThreadForPending") + "\nreturn autoThreadForPending;")(
        () => true,
        { upsert: (r) => routes.push(r) },
        cfg,
        { backend: { get: (k) => live[k] } },
        { info: (m) => logs.push(m) },
        M.threadSessionKey
      );
      return { fn, logs };
    };
    const tmpCfg = path.join(os.tmpdir(), `lark-link-pro-autothread-${process.pid}.json`);
    try { fs.unlinkSync(tmpCfg); } catch {}
    const cfg = M.createConversationConfigStore(tmpCfg);
    const routes = [];
    const live = {};
    const { fn } = mkAuto(cfg, routes, live);
    const topMsg = (chatId, id) => ({ chatId, chatType: "p2p", messageId: id, rootId: "" });

    // at1) 全新单聊：无 live agent、无 activeSessionId、无 autoThreadRoot → 首条消息自动当话题根
    const msg1 = topMsg("oc_auto", "om_first");
    const r1 = fn(msg1);
    const after1 = cfg.get("dm:oc_auto");
    check("at1) 全新单聊首条消息（无 agent / 无 activeSessionId / 无 autoThreadRoot）→ 自动懒建话题，话题根=消息 id",
      r1 === true && msg1.rootId === "om_first" &&
      routes.length === 1 && routes[0].sessionKey === "dm:oc_auto:r:om_first" && routes[0].threadMessageId === "om_first" &&
      after1.autoThreadRoot === "om_first" && !after1.pendingThread,
      { r1, rootId: msg1.rootId, routes: routes.length, after1 });

    // at2) autoThreadRoot 进 clean 白名单并落盘：新实例（模拟重启）仍读得到，判据才不会反复触发
    const reloaded = M.createConversationConfigStore(tmpCfg);
    check("at2) autoThreadRoot 在 conversation-config clean() 白名单里并持久化（重启后仍记得）",
      reloaded.get("dm:oc_auto").autoThreadRoot === "om_first",
      reloaded.get("dm:oc_auto"));

    // at3) 同一 dm 键已自动建过话题：会话被回收（又无 live agent / activeSessionId）也不重复自动建
    const msg2 = topMsg("oc_auto", "om_second");
    const r2 = fn(msg2);
    check("at3) 已自动建过话题的 dm 键，之后即使无 live agent、无 activeSessionId 也不再重复自动建",
      r2 === false && routes.length === 1 && msg2.rootId === "" && cfg.get("dm:oc_auto").autoThreadRoot === "om_first",
      { r2, routes: routes.length, rootId: msg2.rootId });

    // at4) 显式 /new：pendingThread 优先于自动判据（哪怕已有旧 autoThreadRoot / live agent），建完清标记并更新 autoThreadRoot
    cfg.set("dm:oc_pending", { pendingThread: true, autoThreadRoot: "om_old" });
    live["dm:oc_pending"] = { sessionId: "session-live" };
    const msg3 = topMsg("oc_pending", "om_new");
    const r3 = fn(msg3);
    const after3 = cfg.get("dm:oc_pending");
    check("at4) /new 的 pendingThread 路径照旧触发（显式优先于自动判据），建完清 pendingThread、记新 autoThreadRoot",
      r3 === true && msg3.rootId === "om_new" && routes.length === 2 &&
      routes[1].sessionKey === "dm:oc_pending:r:om_new" && routes[1].threadMessageId === "om_new" &&
      after3.autoThreadRoot === "om_new" && !after3.pendingThread,
      { r3, after3, routes: routes.length });

    // at5) 已有 live agent 或 activeSessionId 的 dm 键不自动建话题（不抢现有会话）
    live["dm:oc_live"] = { sessionId: "session-live" };
    cfg.set("dm:oc_active", { activeSessionId: "session-active" });
    const msgLive = topMsg("oc_live", "om_live");
    const msgActive = topMsg("oc_active", "om_active");
    const rLive = fn(msgLive);
    const rActive = fn(msgActive);
    check("at5) 有 live agent 或有 activeSessionId 的 dm 键：不自动建话题",
      rLive === false && rActive === false && routes.length === 2 && !msgLive.rootId && !msgActive.rootId,
      { rLive, rActive, routes: routes.length });
    try { fs.unlinkSync(tmpCfg); } catch {}
  }
  // ---------- 1.0.28 待办汇总（/sessions todo）：有新进展 + 有挂起提问的会话 ----------
  {
    const routes = [
      { sessionKey: "dm:oc_todo:r:om_a", chatId: "oc_todo", chatType: "p2p", threadId: "omt_a", rootSummaryAt: 300 },
      { sessionKey: "dm:oc_todo:r:om_b", chatId: "oc_todo", chatType: "p2p", rootSummaryAt: 100 },
      { sessionKey: "dm:oc_todo:r:om_c", chatId: "oc_todo", chatType: "p2p", threadId: "omt_c", rootSummaryAt: 500, rootSummaryWaiting: true },
      { sessionKey: "dm:oc_todo", chatId: "oc_todo", chatType: "p2p", rootSummaryAt: 400 },
      { sessionKey: "dm:oc_other:r:om_x", chatId: "oc_other", chatType: "p2p", threadId: "omt_x", rootSummaryAt: 600 }
    ];
    const pending = [
      { chatId: "oc_todo", sessionKey: "dm:oc_todo:r:om_c", label: "方案 C · ccc333", questionText: "选哪个方案？", at: 10 },
      { chatId: "oc_other", sessionKey: "dm:oc_other:r:om_x", label: "别的单聊", questionText: "不该出现", at: 20 }
    ];
    const labelFor = (key) => key.endsWith(":om_a") ? "方案 A · aaa111" : key.endsWith(":om_b") ? "方案 B · bbb222" : "会话 · —";
    const items = M.collectThreadTodos({ chatId: "oc_todo", routes, pending, isThreadKey: M.isThreadKey, threadOpenUrl: M.threadOpenUrl, labelFor });
    const card = M.buildThreadTodoCard(items);
    const md = card.body.elements.filter((e) => e.tag === "markdown").map((e) => e.content).join("\n");
    const btns = card.body.elements.filter((e) => e.tag === "button").map((e) => e.behaviors?.[0]?.default_url ?? "");
    check("todo1) /sessions todo 汇总：有新进展的话题 + 在等你回答的提问都在，主窗口键和别的单聊不混进来",
      items.length === 3 && items[0].kind === "waiting" && items[0].label === "方案 C · ccc333" &&
      items.filter((it) => it.kind === "progress").map((it) => it.label).join(",") === "方案 A · aaa111,方案 B · bbb222" &&
      md.includes("问题：选哪个方案？") && !md.includes("别的单聊") &&
      card.header.title.content === "📋 话题待办（3 项）",
      { header: card.header.title.content, items, md: md.slice(0, 400) });
    check("todo2) 跳转按钮复用 threadOpenUrl（open_chat_id/open_thread_id），没缓存 threadId 的项只给文字说明不给坏按钮",
      btns.length === 2 &&
      btns[0] === M.threadOpenUrl("oc_todo", "omt_c") &&
      btns[1] === M.threadOpenUrl("oc_todo", "omt_a") &&
      btns[0] === "https://applink.feishu.cn/client/thread/open?open_chat_id=oc_todo&open_thread_id=omt_c&thread_position=-1" &&
      md.includes("还没缓存话题链接"),
      { btns });
    const empty = M.buildThreadTodoCard([]);
    const emptyMd = empty.body.elements.map((e) => e.content ?? "").join("\n");
    check("todo3) 没有任何待办时也有正常回执：说明文字 + 0 项标题，不是空白也不报错",
      empty.schema === "2.0" && empty.header.title.content === "📋 话题待办（0 项）" &&
      empty.body.elements.length >= 1 && emptyMd.includes("当前没有待办"),
      { header: empty.header.title.content, emptyMd });
    const readRoutes = [{ sessionKey: "dm:oc_todo:r:om_a", chatId: "oc_todo", chatType: "p2p", threadId: "omt_a" }];
    const readItems = M.collectThreadTodos({ chatId: "oc_todo", routes: readRoutes, pending: [], isThreadKey: M.isThreadKey, threadOpenUrl: M.threadOpenUrl, labelFor: () => "方案 A" });
    check("todo4) 已读判据退化：用户在话题里说过话（route 被整体 upsert，rootSummaryAt 没了）就不再算未读",
      readItems.length === 0, readItems);
    check("todo5) 源码层：/sessions 接了 todo 分支，两条提问发送路径都走 notifyRootSummary（发完才记 route 标记）",
      /case "sessions"[^]*?arg\.toLowerCase\(\) === "todo"/.test(src) &&
      /buildThreadTodoCard\(threadTodoItems\(msg\.chatId\)\)/.test(src) &&
      (src.match(/notifyRootSummary\([^)]*true\)/g) || []).length === 2,
      (src.match(/notifyRootSummary\([^)]*true\)/g) || []).length);
  }
  // ---------- 1.0.29 兜底：已建过话题的单聊再来消息，先回「发到哪个话题」选择卡 ----------
  {
    const arrowOf = (name) => {
      const lines = src.split("\n");
      const a = lines.findIndex((l) => l.trimStart().startsWith("const " + name + " = "));
      if (a < 0) throw new Error("missing arrow " + name);
      let depth = 0, started = false;
      for (let b = a; b < lines.length; b++) {
        for (const ch of lines[b]) {
          if (ch === "{") { depth++; started = true; }
          else if (ch === "}") depth--;
        }
        if (started && depth === 0) return lines.slice(a, b + 1).join("\n");
      }
      throw new Error("unbalanced arrow " + name);
    };
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const cands = [{ sessionKey: "dm:oc_rp:r:om_a", label: "方案 A" }, { sessionKey: "dm:oc_rp:r:om_b", label: "方案 B" }];
    const base = { threadsOn: true, chatType: "p2p", messageId: "om_1", chatId: "oc_rp", key: "dm:oc_rp" };

    check("rp1) 兜底判据：只有「p2p 主窗口键 + 该键已自动建过话题 + 话题功能开着」才拦截；话题内消息/群聊/新会话/关话题都不拦",
      M.shouldOfferRoutePick({ ...base, autoThreadRoot: "om_old" }) === true &&
      M.shouldOfferRoutePick({ ...base, autoThreadRoot: "" }) === false &&
      M.shouldOfferRoutePick({ ...base, autoThreadRoot: void 0 }) === false &&
      M.shouldOfferRoutePick({ ...base, key: "dm:oc_rp:r:om_old", autoThreadRoot: "om_old" }) === false &&
      M.shouldOfferRoutePick({ ...base, chatType: "group", autoThreadRoot: "om_old" }) === false &&
      M.shouldOfferRoutePick({ ...base, threadsOn: false, autoThreadRoot: "om_old" }) === false &&
      M.shouldOfferRoutePick({ ...base, messageId: "", autoThreadRoot: "om_old" }) === false,
      base);

    const ask = M.buildRoutePickCard({ preview: "帮我看下这个报错", candidates: cands, token: "t1" });
    const askBtns = ask.body.elements.filter((e) => e.tag === "button");
    const askOps = askBtns.map((b) => b.behaviors?.[0]?.value?.op);
    check("rp2) 选择卡：每个候选话题一个按钮（op=routepick:<token>:<下标>），最后是「开一个新话题」（op=routepick:<token>:n），并带消息预览；1.0.30 按钮直接显示 label、正文精简成一行",
      ask.schema === "2.0" && askBtns.length === 3 &&
      askOps[0] === "routepick:t1:0" && askOps[1] === "routepick:t1:1" && askOps[2] === "routepick:t1:n" &&
      askBtns[0].text.content === "方案 A" && !askBtns[0].text.content.includes("发到这里：") &&
      askBtns[2].text.content === "开一个新话题" &&
      ask.body.elements[0].content.includes("帮我看下这个报错") &&
      ask.body.elements[1].content === "点哪个，就把你这条消息送进哪个会话的话题；还没话题的会话会顺手建一个（10 分钟内有效）。",
      { ops: askOps, header: ask.header.title.content, labels: askBtns.map((b) => b.text.content) });
    const pickedCard = M.buildRoutePickCard({ state: "picked", pickedLabel: "方案 A" });
    const expiredCard = M.buildRoutePickCard({ state: "expired" });
    check("rp3) 收尾态卡片：已处理/已超时/已被替代都只剩一行说明、不再有按钮，避免重复点同一张卡",
      pickedCard.body.elements.filter((e) => e.tag === "button").length === 0 &&
      pickedCard.header.title.content.includes("已按你的选择") &&
      JSON.stringify(pickedCard).includes("方案 A") &&
      expiredCard.header.title.content.includes("已超时") &&
      M.buildRoutePickCard({ state: "superseded" }).header.title.content.includes("已被新消息替代"),
      { picked: pickedCard.header.title.content, expired: expiredCard.header.title.content });

    const calls = { sent: [], patched: [], replayed: [], news: [], expired: [] };
    const store = M.createRoutePickStore({
      logger: { info: () => {}, warn: () => {} },
      ttlMs: 6e5,
      candidatesFor: () => cands,
      sendCard: async (chatId, card) => {
        const entry = { cardId: "om_card_" + calls.sent.length, sequence: 0, chatId };
        calls.sent.push({ chatId, card, entry });
        return entry;
      },
      patchCard: async (entry, card) => { calls.patched.push(card); },
      notifyExpired: (entry) => { calls.expired.push(entry); },
      replay: async (entry, sessionKey) => { calls.replayed.push({ entry, sessionKey }); return true; },
      newThread: async (entry) => { calls.news.push(entry); return true; }
    });
    const rpMsg = { messageId: "om_rp1", chatId: "oc_rp", chatType: "p2p", msgType: "text", text: "帮我看下这个报错", timestamp: 1 };
    const offered = await store.offer(rpMsg, [{ kind: "image" }]);
    const stashed = store.get("oc_rp");
    const token = stashed && stashed.token;
    check("rp4) 短路时暂存：offer 发出选择卡、按聊天暂存原消息（文本/附件）、size=1，卡上的按钮带这个 token",
      offered === true && calls.sent.length === 1 && calls.sent[0].chatId === "oc_rp" &&
      store.size() === 1 && Boolean(stashed) && stashed.msg.messageId === "om_rp1" &&
      stashed.msg.text === "帮我看下这个报错" && stashed.candidates.length === 2 &&
      Array.isArray(stashed.attachments) && stashed.attachments.length === 1 &&
      calls.sent[0].card.body.elements.some((e) => e.tag === "button" && e.behaviors[0].value.op === "routepick:" + token + ":0"),
      { token, sent: calls.sent.length });

    const pick1 = store.pick(token, "1");
    const okPick = await pick1.done;
    const patchTitles = calls.patched.map((c) => c.header.title.content);
    check("rp5) 点候选话题：暂存的那条消息被重新投递到该话题（replay 收到原 msg + 候选 sessionKey），卡片改成收尾态，暂存清空",
      Boolean(pick1) && pick1.text.includes("方案 B") && okPick === true &&
      calls.replayed.length === 1 && calls.replayed[0].sessionKey === cands[1].sessionKey &&
      calls.replayed[0].entry.msg.messageId === "om_rp1" && store.size() === 0 &&
      patchTitles.some((t) => t.includes("已按你的选择")),
      { text: pick1 && pick1.text, patchTitles });

    await store.offer({ ...rpMsg, messageId: "om_rp2", text: "第二条" }, []);
    const token2 = store.get("oc_rp").token;
    const pickNew = store.pick(token2, "n");
    const okNew = await pickNew.done;
    check("rp6) 点「开一个新话题」：走开话题分支（newThread 收到暂存的这条消息，不往候选话题里塞）",
      okNew === true && calls.news.length === 1 && calls.news[0].msg.messageId === "om_rp2" &&
      calls.replayed.length === 1 && store.size() === 0,
      { news: calls.news.length, replayed: calls.replayed.length });

    await store.offer({ ...rpMsg, messageId: "om_rp3" }, []);
    await store.offer({ ...rpMsg, messageId: "om_rp4" }, []);
    const stale = store.pick(token2, "0");
    const patchTitles2 = calls.patched.map((c) => c.header.title.content);
    check("rp7) 同一单聊又来一条消息：旧暂存被顶掉（旧卡改「已被新消息替代」），点旧卡 token 只返回空、不会重复投递",
      store.size() === 1 && store.get("oc_rp").msg.messageId === "om_rp4" &&
      stale === void 0 && calls.replayed.length === 1 &&
      patchTitles2.some((t) => t.includes("已被新消息替代")),
      { size: store.size(), stale: String(stale) });

    const tCalls = { patched: [], expired: [] };
    const tStore = M.createRoutePickStore({
      logger: { info: () => {}, warn: () => {} },
      ttlMs: 10,
      candidatesFor: () => [],
      sendCard: async (chatId) => ({ cardId: "om_t", sequence: 0, chatId }),
      patchCard: async (entry, card) => { tCalls.patched.push(card); },
      notifyExpired: (entry) => { tCalls.expired.push(entry); },
      replay: async () => true,
      newThread: async () => true
    });
    await tStore.offer({ messageId: "om_tm", chatId: "oc_tt", chatType: "p2p", text: "超时测试" }, []);
    await wait(40);
    check("rp8) 超时：过了 ttl 暂存被清掉、卡片改「已超时」、只发一次超时提示，进程不崩",
      tStore.size() === 0 && tCalls.expired.length === 1 && tCalls.expired[0].msg.messageId === "om_tm" &&
      tCalls.patched.some((c) => c.header.title.content.includes("已超时")),
      { size: tStore.size(), expired: tCalls.expired.length });

    const mhSrc = fs.readFileSync(path.join(pluginRoot, "src", "application", "message-handler.ts"), "utf8");
    const mhParts = ["createReactionPicker", "sniffImageType", "resolveOneImage", "resolveInboundAttachments", "isInactiveCtxError", "createMessageHandler"].map(extractFunction);
    const MH = new Function("randomUUID", "readFileSync", "join", "dirname", "mkdirSync", "writeFileSync", "Buffer", mhParts.join("\n") + "\nreturn { createMessageHandler };")("uuid", fs.readFileSync, path.join, path.dirname, fs.mkdirSync, fs.writeFileSync, Buffer);
    const mkHandler = (routePick, state) => MH.createMessageHandler({
      ctx: {
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        cfg: () => ({ reactions: { enabled: false } }),
        sender: { sendText: async () => {}, addReaction: async () => {} },
        conversations: {
          keyFor: () => state.key,
          handleMessage: async (msg) => { state.handled.push(msg); }
        },
        conversationKeyFor: () => state.key,
        threadRootFor: () => ""
      },
      dedupe: { add: () => true },
      allowlist: () => [],
      groupTrigger: { shouldTrigger: () => true },
      commands: { route: async () => "agent" },
      wal: { accept: () => { state.wal = (state.wal || 0) + 1; } },
      inboundDir: os.tmpdir(),
      routePick
    });
    const hitState = { key: "dm:oc_rp", handled: [], picked: [] };
    const hitHandler = mkHandler(async (msg) => { hitState.picked.push(msg); return true; }, hitState);
    const hit = await hitHandler.handleInbound({ messageId: "om_h1", chatId: "oc_rp", chatType: "p2p", msgType: "text", text: "你好" });
    check("rp9) 拦截生效：routePick 返回 true 时这条消息不建会话（handleMessage 零调用）、不进 WAL，handleInbound 返回 dropped",
      hit === "dropped" && hitState.picked.length === 1 && hitState.picked[0].messageId === "om_h1" &&
      hitState.handled.length === 0 && !hitState.wal,
      { hit, picked: hitState.picked.length, handled: hitState.handled.length, wal: String(hitState.wal) });
    const missState = { key: "dm:oc_new", handled: [] };
    const missHandler = mkHandler(async () => false, missState);
    const miss = await missHandler.handleInbound({ messageId: "om_h2", chatId: "oc_new", chatType: "p2p", msgType: "text", text: "全新会话" });
    check("rp10) 回归：全新会话（routePick 不拦）照旧走 handleMessage 并正常进 WAL，handleInbound 返回 processed",
      miss === "processed" && missState.handled.length === 1 && missState.wal === 1,
      { miss, handled: missState.handled.length, wal: missState.wal });

    const idxSrc = fs.readFileSync(path.join(pluginRoot, "src", "index.ts"), "utf8");
    check("rp11) 接线（源码层）：短路判断夹在 autoThreadFor 与 keyFor 之间且 handler 里没加定时器；index.ts 有 routepick: 回调分支并按 routePick: routePickFor 传参",
      /deps\.autoThreadFor\?\.\(msg\);[\s\S]*?deps\.routePick && await deps\.routePick\(msg[\s\S]*?const sessionKey = cm\.keyFor\(msg\);/.test(mhSrc) &&
      !/setTimeout|setInterval/.test(mhSrc) &&
      /op\.startsWith\("routepick:"\)/.test(idxSrc) &&
      /routePick: routePickFor/.test(idxSrc) &&
      /createRoutePickStore\(\{/.test(idxSrc) &&
      /convCfg\.set\(key, \{ pendingThread: true \}\)/.test(idxSrc),
      { mh: mhSrc.includes("deps.routePick && await deps.routePick(msg"), idx: idxSrc.includes("op.startsWith(\"routepick:\")") });

    const cfgNew = M.createConversationConfigStore(path.join(os.tmpdir(), `lark-link-pro-rp-new-${process.pid}.json`));
    cfgNew.set("dm:oc_new2", { pendingThread: true, autoThreadRoot: "om_old" });
    const routesNew = new Map();
    const fnNew = new Function("threadsOn", "routeStore", "convCfg", "bridge", "logger", "threadSessionKey",
      arrowOf("autoThreadForPending") + "\nreturn autoThreadForPending;")(
      () => true,
      { upsert: (r) => routesNew.set(r.sessionKey, r) },
      cfgNew,
      { backend: { get: () => void 0 } },
      { info: () => {} },
      M.threadSessionKey
    );
    const msgNew = { messageId: "om_new2", chatId: "oc_new2", chatType: "p2p", rootId: "" };
    const builtNew = fnNew(msgNew);
    const isRootNew = (chatId, rootId) => M.routeIsThreadRoot(routesNew.get(M.threadSessionKey(chatId, rootId)), rootId);
    const keyNew = M.ownKeyForMsg(msgNew, false, isRootNew);
    check("rp12) 回归：显式 /new 的键第一条消息照旧懒建话题（autoThreadRoot 已存在也不拦），键变成话题键，兜底判据对它不成立",
      builtNew === true && msgNew.rootId === "om_new2" && keyNew === "dm:oc_new2:r:om_new2" &&
      cfgNew.get("dm:oc_new2").pendingThread !== true &&
      M.shouldOfferRoutePick({ threadsOn: true, chatType: "p2p", messageId: "om_new2", chatId: "oc_new2", key: keyNew, autoThreadRoot: cfgNew.get("dm:oc_new2").autoThreadRoot }) === false,
      { builtNew, keyNew });

    // 1.0.30 选择卡候选：精简到 3 条 + 相对时间 + 死链过滤。
    const nowFix = new Date(2026, 10, 30, 14, 0, 0).getTime();
    const routesPick = [
      { sessionKey: "dm:oc_pick:r:om_1", chatId: "oc_pick", updatedAt: nowFix - 3e5 },
      { sessionKey: "dm:oc_pick:r:om_2", chatId: "oc_pick", updatedAt: nowFix - 6e4 },
      { sessionKey: "dm:oc_pick:r:om_3", chatId: "oc_pick", updatedAt: nowFix - 26 * 36e5 },
      { sessionKey: "dm:oc_pick:r:om_4", chatId: "oc_pick", updatedAt: nowFix - 6e5 },
      { sessionKey: "dm:oc_pick:r:om_5", chatId: "oc_pick", updatedAt: nowFix - 2 * 864e5 },
      { sessionKey: "dm:oc_pick", chatId: "oc_pick", updatedAt: nowFix },
      { sessionKey: "dm:oc_other:r:om_x", chatId: "oc_other", updatedAt: nowFix }
    ];
    const pickRoutes = (chatId, override) => M.pickRouteCandidates(Object.assign({
      chatId,
      routes: routesPick,
      isThreadKey: M.isThreadKey,
      now: () => nowFix,
      usable: (k) => M.routeCandidateUsable({ sessionKey: k, activeSessionId: "session-" + k }),
      titleFor: () => "",
      workspaceFor: () => "lark-link-pro",
      sessionIdFor: (k) => "lark-link:" + k.slice(3) + ":abc123:0"
    }, override));
    const top3 = pickRoutes("oc_pick");
    check("rp13) 候选超过 3 个：只返回最近活跃的 3 个（updatedAt 倒序），别的单聊键与非话题键不进列表",
      top3.length === 3 &&
      top3.map((c) => c.sessionKey).join(",") === "dm:oc_pick:r:om_2,dm:oc_pick:r:om_1,dm:oc_pick:r:om_4" &&
      !top3.some((c) => /om_3|om_5|oc_other/.test(c.sessionKey)) &&
      !top3.some((c) => c.sessionKey === "dm:oc_pick"),
      { top3: top3.map((c) => c.sessionKey) });

    const dupRoutes = [
      { sessionKey: "dm:oc_dup:r:om_a", chatId: "oc_dup", updatedAt: nowFix - 12e4 },
      { sessionKey: "dm:oc_dup:r:om_b", chatId: "oc_dup", updatedAt: nowFix - 2 * 864e5 }
    ];
    const dupPick = (override) => M.pickRouteCandidates(Object.assign({
      chatId: "oc_dup",
      routes: dupRoutes,
      isThreadKey: M.isThreadKey,
      now: () => nowFix,
      usable: () => true,
      titleFor: () => "是否会有",
      workspaceFor: () => "lark-link-pro",
      sessionIdFor: () => "lark-link:dm:oc_dup:r:om_x:abc123:0"
    }, override));
    const sameTitle = dupPick();
    const noTitle = dupPick({ titleFor: () => "" });
    const tailA = M.routeCandidateLabel({ title: "", workspace: "", sessionId: "lark-link:dm:oc:r:om:abc001:0", at: nowFix - 6e4, now: nowFix });
    const tailB = M.routeCandidateLabel({ title: "", workspace: "", sessionId: "lark-link:dm:oc:r:om:abc002:0", at: nowFix - 6e4, now: nowFix });
    check("rp14) 每个候选文案带相对时间且互不相同：同名标题 / 同工作区 / 同 lark-lin 前缀都不再撞车（用户实测场景）",
      sameTitle.length === 2 &&
      sameTitle[0].label === "lark-link-pro · 是否会有 · 2 分钟前" && sameTitle[1].label === "lark-link-pro · 是否会有 · 11-28 14:00" &&
      sameTitle[0].at === nowFix - 12e4 && sameTitle[1].at === nowFix - 2 * 864e5 &&
      new Set(sameTitle.map((c) => c.label)).size === 2 &&
      noTitle.map((c) => c.label).join("|") === "lark-link-pro · c123 · 2 分钟前|lark-link-pro · c123 · 11-28 14:00" &&
      tailA === "c001 · 1 分钟前" && tailB === "c002 · 1 分钟前" && tailA !== tailB &&
      M.relativeTimeText(nowFix - 1e3, nowFix) === "刚刚" &&
      M.relativeTimeText(nowFix - 3 * 864e5, nowFix) === "11-27 14:00",
      { sameTitle: sameTitle.map((c) => c.label), noTitle: noTitle.map((c) => c.label), tailA, tailB });

    const cfgDead = new Map([["dm:oc_dead:r:om_keep1", "session-x"]]);
    const liveDead = new Map([["dm:oc_dead:r:om_keep2", "session-y"]]);
    const deadRoutes = [
      { sessionKey: "dm:oc_dead:r:om_keep1", chatId: "oc_dead", updatedAt: nowFix - 1e4 },
      { sessionKey: "dm:oc_dead:r:om_keep2", chatId: "oc_dead", updatedAt: nowFix - 2e4 },
      { sessionKey: "dm:oc_dead:r:om_dead1", chatId: "oc_dead", updatedAt: nowFix - 3e4 },
      { sessionKey: "dm:oc_dead:r:om_dead2", chatId: "oc_dead", updatedAt: nowFix - 4e4 }
    ];
    const deadPick = M.pickRouteCandidates({
      chatId: "oc_dead",
      routes: deadRoutes,
      isThreadKey: M.isThreadKey,
      now: () => nowFix,
      usable: (k) => M.routeCandidateUsable({ sessionKey: k, activeSessionId: cfgDead.get(k), liveSessionId: liveDead.get(k) }),
      titleFor: () => "",
      workspaceFor: () => "ws",
      sessionIdFor: (k) => "sid-" + k.slice(-5)
    });
    check("rp15) 死链候选被过滤：既无持久化 activeSessionId 又无内存会话句柄的话题不列（卡片会退回「开一个新话题」）",
      deadPick.length === 2 &&
      deadPick.map((c) => c.sessionKey).join(",") === "dm:oc_dead:r:om_keep1,dm:oc_dead:r:om_keep2" &&
      M.routeCandidateUsable({ sessionKey: "dm:x:r:y" }) === false &&
      M.routeCandidateUsable({ sessionKey: "dm:x:r:y", activeSessionId: "s1" }) === true &&
      M.routeCandidateUsable({ sessionKey: "dm:x:r:y", liveSessionId: "s2" }) === true,
      { deadPick: deadPick.map((c) => c.sessionKey) });

    const emptyCalls = { sent: [] };
    const emptyStore = M.createRoutePickStore({
      logger: { info: () => {}, warn: () => {} },
      ttlMs: 6e5,
      candidatesFor: () => M.pickRouteCandidates({
        chatId: "oc_none",
        routes: deadRoutes.map((r) => Object.assign({}, r, { chatId: "oc_none" })),
        isThreadKey: M.isThreadKey,
        now: () => nowFix,
        usable: () => false
      }),
      sendCard: async (chatId, card) => {
        const e = { cardId: "om_e", sequence: 0, chatId };
        emptyCalls.sent.push(card);
        return e;
      },
      patchCard: async () => {},
      notifyExpired: () => {},
      replay: async () => true,
      newThread: async () => true
    });
    await emptyStore.offer({ messageId: "om_e1", chatId: "oc_none", chatType: "p2p", text: "再发一个" }, []);
    const emptyCard = emptyCalls.sent[0];
    const emptyBtns = emptyCard.body.elements.filter((e) => e.tag === "button");
    check("rp16) 全部候选都被过滤：卡片显示「没有可用的历史会话」且只留「开一个新话题」按钮",
      Boolean(emptyCard) &&
      emptyCard.body.elements.some((e) => e.tag === "markdown" && e.content.includes("没有可用的历史会话")) &&
      emptyBtns.length === 1 && emptyBtns[0].text.content === "开一个新话题" &&
      emptyBtns[0].behaviors[0].value.op.endsWith(":n") &&
      emptyCard.header.title.content === "📌 这条消息怎么处理？",
      { texts: emptyCard.body.elements.map((e) => e.content || (e.text && e.text.content)) });

    const capCalls = { sent: [] };
    const fiveCands = [0, 1, 2, 3, 4].map((i) => ({ sessionKey: "dm:oc_cap:r:om_" + i, label: "候选 " + i + " · 刚刚" }));
    const capStore = M.createRoutePickStore({
      logger: { info: () => {}, warn: () => {} },
      ttlMs: 6e5,
      candidatesFor: () => fiveCands,
      sendCard: async (chatId, card) => {
        const e = { cardId: "om_cap", sequence: 0, chatId };
        capCalls.sent.push(card);
        return e;
      },
      patchCard: async () => {},
      notifyExpired: () => {},
      replay: async () => true,
      newThread: async () => true
    });
    await capStore.offer({ messageId: "om_c1", chatId: "oc_cap", chatType: "p2p", text: "五条候选" }, []);
    const capBtns = capCalls.sent[0].body.elements.filter((e) => e.tag === "button");
    const capOps = capBtns.map((b) => b.behaviors[0].value.op);
    check("rp17) 卡片最多 4 个候选按钮：candidatesFor 即使给 5 条，卡上也只有 4 个会话 + 1 个「开一个新话题」",
      capBtns.length === 5 &&
      capOps.slice(0, 4).map((op) => op.split(":").pop()).join(",") === "0,1,2,3" &&
      capOps[4].endsWith(":n") && capOps.every((op) => op.startsWith("routepick:")) &&
      capBtns[0].text.content === "候选 0 · 刚刚" && capBtns[3].text.content === "候选 3 · 刚刚" &&
      capBtns[4].text.content === "开一个新话题" &&
      capStore.get("oc_cap").candidates.length === 4,
      { ops: capOps, labels: capBtns.map((b) => b.text.content) });

    // 1.0.31 候选文案改成「工作区 · 会话名 · 相对时间」：内存标题缺失时冷读 sessionQuery.readTitle 补标题。
    // 这里测的是 index.ts 里 candidatesFor 的实现体（同步候选 + 冷读补标题），candidatesFor 只是接线。
    const coldLogs = [];
    const coldPicks = [
      { sessionKey: "dm:oc_cold:r:om_a", at: nowFix - 12e4, label: "旧文案 · 2 分钟前" },
      { sessionKey: "dm:oc_cold:r:om_b", at: nowFix - 36e5, label: "旧文案 · 1 小时前" }
    ];
    const coldDeps = (override) => Object.assign({
      query: { readTitle: async (sid) => ({ title: sid.includes("om_a") ? "排查更新功能失效" : "会话B", source: "sqlite" }) },
      sessionIdFor: (k) => "lark-link:" + k.slice(3) + ":abc123:0",
      liveTitle: () => "",
      workspaceFor: () => "DSHPlugin",
      now: () => nowFix,
      logger: { info: (m) => coldLogs.push(m), warn: (m) => coldLogs.push("warn " + m) }
    }, override);
    const coldOut = await M.fillRoutePickLabels(coldPicks, coldDeps());
    check("rp18) 内存标题为空时冷读 sessionQuery.readTitle 补标题：候选文案变成「工作区 · 会话名 · 相对时间」三段",
      coldOut.length === 2 &&
      coldOut[0].label === "DSHPlugin · 排查更新功能失效 · 2 分钟前" &&
      coldOut[1].label === "DSHPlugin · 会话B · 今天 13:00" &&
      coldOut.every((c) => c.sessionKey && c.at > 0) &&
      coldLogs.some((m) => m.includes("source=title") && m.includes("title=排查更新功能失效")),
      { labels: coldOut.map((c) => c.label), logs: coldLogs });

    const errLogs = [];
    const errPicks = [{ sessionKey: "dm:oc_cold:r:om_a", at: nowFix - 12e4, label: "DSHPlugin · c123 · 2 分钟前" }];
    const errOut = await M.fillRoutePickLabels(errPicks, coldDeps({
      query: { readTitle: async () => { throw new Error("sqlite busy"); } },
      logger: { info: () => {}, warn: (m) => errLogs.push(m) }
    }));
    const emptyOut = await M.fillRoutePickLabels(errPicks, coldDeps({
      query: { readTitle: async () => ({}) },
      logger: { info: () => {}, warn: () => {} }
    }));
    const noQueryOut = await M.fillRoutePickLabels(errPicks, coldDeps({ query: void 0, logger: { info: () => {}, warn: () => {} } }));
    check("rp19) 冷读抛错 / 返回空 / 接口不存在都不影响出卡：候选保留原 label，只 warn 不抛出（重启后照常弹卡）",
      errOut.length === 1 && errOut[0].label === "DSHPlugin · c123 · 2 分钟前" &&
      emptyOut[0].label === "DSHPlugin · c123 · 2 分钟前" &&
      noQueryOut[0].label === "DSHPlugin · c123 · 2 分钟前" &&
      errLogs.length === 1 && errLogs[0].startsWith("route pick title failed: sid=") && errLogs[0].includes("sqlite busy"),
      { err: errOut.map((c) => c.label), empty: emptyOut.map((c) => c.label), noQuery: noQueryOut.map((c) => c.label), errLogs });

    const noWsOut = await M.fillRoutePickLabels([{ sessionKey: "dm:oc_cold:r:om_a", at: nowFix - 12e4, label: "" }], coldDeps({
      workspaceFor: () => "",
      logger: { info: () => {}, warn: () => {} }
    }));
    check("rp20) 工作区也取不到时省略第一段：只剩「会话名 · 时间」，不出现空分隔符 / 全缺回落「历史话题」",
      noWsOut[0].label === "排查更新功能失效 · 2 分钟前" && !/ ·  · /.test(noWsOut[0].label) &&
      M.routeCandidateLabel({ title: "", workspace: "", sessionId: "", sessionKey: "", at: nowFix - 12e4, now: nowFix }) === "历史话题 · 2 分钟前",
      { label: noWsOut[0].label });

    // 1.0.32 选择卡按钮改取「话题里的第一句话」：prompt 优先，标题只兜底。
    const fp1 = M.extractFirstPromptFromEvents([
      { type: "session/title", data: { title: "标题服务给的名字" } },
      { type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "/new 你好  世界\n第二行" }] } }
    ]);
    check("fp1) 事件里同时有 session/title 和 user/message 时取第一句用户话（prompt 优先于标题）",
      fp1 && fp1.source === "prompt" && fp1.text === "你好 世界 第二行",
      fp1);

    const fp2Clean = M.extractFirstPromptFromEvents([
      { type: "user/message", data: { content: [{ type: "text", text: "/new   你好   世界\n\n第二行\t第三段" }] } }
    ]);
    const fp2Long = M.extractFirstPromptFromEvents([
      { type: "user/message", data: { content: [{ type: "text", text: "长".repeat(50) }] } }
    ]);
    const fp2Title = M.extractFirstPromptFromEvents([
      { type: "user/message", data: { source: { kind: "user-approval" }, content: [{ type: "text", text: "The user changed the approval policy" }] } },
      { type: "session/title", data: { title: "只有标题" } }
    ]);
    check("fp2) 首句清洗：/命令 前缀去掉、换行与多空格压成一行、超 36 字截断；没有用户话时退回 session/title",
      fp2Clean.text === "你好 世界 第二行 第三段" &&
      fp2Long.text.length === 36 &&
      fp2Title.source === "title" && fp2Title.text === "只有标题",
      { clean: fp2Clean, long: fp2Long.text.length, title: fp2Title });

    const fpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-fp-"));
    const fpEsc = (sid) => sid.replace(/[^A-Za-z0-9._-]/g, (ch) => "~" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0"));
    const fpSid = "lark-link:dm:oc_fp:r:om_fp9:abc123:0";
    const fpDir = path.join(fpRoot, "--C-fake-work--", fpEsc(fpSid));
    fs.mkdirSync(fpDir, { recursive: true });
    const fpLines = [
      JSON.stringify({ type: "session/header", data: { id: fpSid } }),
      JSON.stringify({ type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "/new 从磁盘读到的第一句\n带换行" }] } }),
      JSON.stringify({ type: "session/title", data: { title: "磁盘标题" } })
    ];
    fs.writeFileSync(path.join(fpDir, "session.v4.jsonl.zstd"), Buffer.concat([
      zlib.zstdCompressSync(Buffer.from(fpLines[0] + "\n" + fpLines[1] + "\n", "utf8")),
      zlib.zstdCompressSync(Buffer.from(fpLines[2] + "\n", "utf8"))
    ]));
    const fp3 = await M.readFirstPromptFromDisk({ sessionsRoot: fpRoot, sessionId: fpSid });
    check("fp3) 磁盘读取：两帧 zstd 各含完整行，按 28B52FFD 切帧后逐帧解压，返回第一句话",
      fp3 && fp3.text === "从磁盘读到的第一句 带换行" && fp3.source === "prompt",
      fp3);

    const fp4a = await M.readFirstPromptFromDisk({ sessionsRoot: fpRoot, sessionId: "lark-link:dm:oc_nope:r:om_n:abc:0" });
    const fpBadSid = "lark-link:dm:oc_bad:r:om_b:abc:0";
    const fpBadDir = path.join(fpRoot, "--C-fake-work--", fpEsc(fpBadSid));
    fs.mkdirSync(fpBadDir, { recursive: true });
    fs.writeFileSync(path.join(fpBadDir, "session.v4.jsonl.zstd"), Buffer.from("not a zstd frame"));
    const fp4b = await M.readFirstPromptFromDisk({ sessionsRoot: fpRoot, sessionId: fpBadSid });
    check("fp4) 磁盘找不到会话目录 / 文件不是 zstd 时返回 undefined，不抛",
      fp4a === void 0 && fp4b === void 0,
      { missing: fp4a, broken: fp4b });

    const fp5Logs = [];
    const fp5Out = await M.fillRoutePickLabels([{ sessionKey: "dm:oc_fp:r:om_fp", at: nowFix, label: "原样 · 刚刚" }], {
      query: void 0,
      persistence: void 0,
      sessionsRoot: "",
      sessionIdFor: () => "lark-link:dm:oc_fp:r:om_fp:x:0",
      liveTitle: () => "",
      workspaceFor: () => "DSHPlugin",
      now: () => nowFix,
      logger: { info: (m) => fp5Logs.push(m), warn: (m) => fp5Logs.push("warn " + m) }
    });
    check("fp5) query / persistence / 磁盘都取不到时不抛，label 保持原样并记 source=none",
      fp5Out[0].label === "原样 · 刚刚" && fp5Logs.some((m) => m.includes("source=none")) && !fp5Logs.some((m) => m.startsWith("warn ")),
      { label: fp5Out[0].label, logs: fp5Logs });

    const fp6Logs = [];
    const fp6Out = await M.fillRoutePickLabels([{ sessionKey: "dm:oc_fp:r:om_a", at: nowFix - 6e4, label: "" }], {
      query: { readTitle: async () => ({ title: "查询到的标题" }) },
      persistence: { inspect: async () => ({ events: [{ type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "话题第一句" }] } }] }) },
      sessionsRoot: "",
      sessionIdFor: () => "lark-link:dm:oc_fp:r:om_a:x:0",
      liveTitle: () => "",
      workspaceFor: () => "DSHPlugin",
      now: () => nowFix,
      logger: { info: (m) => fp6Logs.push(m), warn: () => {} }
    });
    check("fp6) persistence 有事件时优先取第一句（不用 sessionQuery 标题），文案仍是「工作区 · 会话名 · 相对时间」三段",
      fp6Out[0].label === "DSHPlugin · 话题第一句 · 1 分钟前" && fp6Logs.some((m) => m.includes("source=prompt")),
      { label: fp6Out[0].label, logs: fp6Logs });

    // 1.0.29 fp7：复现旧 bug —— 三级共用同一个 3 秒 timer 时，prompt 级耗满超时后 title / disk 级被同步短路。
    const fp7Start = Date.now();
    const fp7Logs = [];
    const fp7Out = await M.fillRoutePickLabels([{ sessionKey: "dm:oc_fp:r:om_fp", at: nowFix, label: "" }], {
      query: { readTitle: async () => "" },
      persistence: { inspect: () => new Promise(() => {}) },
      sessionsRoot: fpRoot,
      sessionIdFor: () => fpSid,
      liveTitle: () => "",
      workspaceFor: () => "DSHPlugin",
      now: () => nowFix,
      logger: { info: (m) => fp7Logs.push(m), warn: (m) => fp7Logs.push("warn " + m) }
    });
    const fp7Ms = Date.now() - fp7Start;
    check("fp7) persistence.inspect 永不 resolve：prompt 级超时后仍继续走磁盘兜底拿到第一句（不再被共享 timer 短路）",
      fp7Out[0].label === "DSHPlugin · 从磁盘读到的第一句 带换行 · 刚刚" &&
      fp7Logs.some((m) => m.includes("source=disk")) && fp7Ms < 900,
      { label: fp7Out[0].label, ms: fp7Ms, logs: fp7Logs });

    // 1.0.29 fp8：超时后要清掉自己的定时器。留一根不清理的参考 timer 作对照：前后计数不变说明 withTimeout 没多留 timer。
    const activeTimeoutCount = () => typeof process.getActiveResourcesInfo === "function"
      ? process.getActiveResourcesInfo().filter((t) => t === "Timeout").length
      : process._getActiveHandles().filter((h) => h?.constructor?.name === "Timeout").length;
    const fp8Ref = setTimeout(() => {}, 800);
    const fp8Before = activeTimeoutCount();
    const fp8Start = Date.now();
    const fp8Out = await M.withTimeout(new Promise(() => {}), 30);
    const fp8Ms = Date.now() - fp8Start;
    const fp8After = activeTimeoutCount();
    clearTimeout(fp8Ref);
    check("fp8) withTimeout 超时 resolve undefined 并清掉自己的定时器：除参考 timer 外不多出 timer（进程不会被挂住）",
      fp8Out === void 0 && fp8Ms >= 25 && fp8Ms < 500 && fp8After === fp8Before,
      { out: fp8Out, ms: fp8Ms, before: fp8Before, after: fp8After });

    // 1.0.30 fp9：出站 onDelivered 刷新话题活跃时间，不碰 rootSummaryAt / threadMessageId。
    const fp9tmp = path.join(os.tmpdir(), "dsh-route-touch-" + process.pid + ".json");
    try { fs.unlinkSync(fp9tmp); } catch {}
    const fp9store = M.createRouteStore(fp9tmp);
    const fp9key = "dm:oc_fp:r:om_fp9";
    fp9store.upsert({ sessionKey: fp9key, chatId: "oc_fp", chatType: "p2p", updatedAt: 1000, rootSummaryAt: 12345, threadMessageId: "om_root_fp9", lastMessageId: "om_in_fp9" });
    const fp9Before = Date.now();
    fp9store.touch(fp9key);
    const fp9route = fp9store.get(fp9key);
    const fp9WiredAt = src.indexOf("onDelivered: (sessionKey) => {");
    const fp9Wired = fp9WiredAt >= 0 && src.slice(fp9WiredAt, fp9WiredAt + 400).includes("routeStore.touch(sessionKey)");
    check("fp9) onDelivered 走 routeStore.touch：updatedAt 刷成当前时间，rootSummaryAt / threadMessageId / lastMessageId 原样不动",
      fp9route.updatedAt >= fp9Before && fp9route.updatedAt <= Date.now() &&
      fp9route.rootSummaryAt === 12345 && fp9route.threadMessageId === "om_root_fp9" && fp9route.lastMessageId === "om_in_fp9" && fp9Wired,
      { updatedAt: fp9route.updatedAt, rootSummaryAt: fp9route.rootSummaryAt, threadMessageId: fp9route.threadMessageId, lastMessageId: fp9route.lastMessageId, wired: fp9Wired });
    fp9store.persist();
    try { fs.unlinkSync(fp9tmp); } catch {}

    // 1.0.30 fp10：同一 key 3 秒窗口内多次 touch 只挂一个 unref 定时器、只落盘一次；结构改动立即落盘。
    const fp10Timers = [];
    const fp10Writes = { n: 0 };
    const fp10SetTimeout = (fn, ms) => {
      const handle = { fn, ms, cleared: false, unrefCalled: false, unref() { this.unrefCalled = true; } };
      fp10Timers.push(handle);
      return handle;
    };
    const fp10ClearTimeout = (handle) => { if (handle) handle.cleared = true; };
    const fp10tmp = path.join(os.tmpdir(), "dsh-route-debounce-" + process.pid + ".json");
    try { fs.unlinkSync(fp10tmp); } catch {}
    const fp10Factory = new Function("readFileSync", "writeFileSync", "setTimeout", "clearTimeout",
      extractFunction("createRouteStore") + "\nreturn createRouteStore;");
    const fp10store = fp10Factory(fs.readFileSync, (p, data, opt) => { fp10Writes.n++; fs.writeFileSync(p, data, opt); }, fp10SetTimeout, fp10ClearTimeout)(fp10tmp);
    const fp10key = "dm:oc_fp:r:om_fp10";
    fp10store.upsert({ sessionKey: fp10key, chatId: "oc_fp", updatedAt: 1, rootSummaryAt: 7 });
    const fp10UpsertWrites = fp10Writes.n;
    for (let i = 0; i < 5; i++) fp10store.touch(fp10key);
    const fp10WindowWrites = fp10Writes.n - fp10UpsertWrites;
    const fp10FirstTimer = fp10Timers[0];
    if (fp10FirstTimer) fp10FirstTimer.fn();
    const fp10FlushWrites = fp10Writes.n - fp10UpsertWrites;
    fp10store.touch(fp10key);
    fp10store.upsert({ sessionKey: "dm:oc_fp:r:om_fp10b", chatId: "oc_fp", updatedAt: 2 });
    const fp10StructuralWrites = fp10Writes.n - fp10UpsertWrites - fp10FlushWrites;
    check("fp10) 同一 key 连续 touch 5 次：窗口内 0 写盘、只挂 1 个已 unref 的 3 秒定时器，到期落盘 1 次；upsert 仍立即落盘并清掉 pending 定时器",
      fp10UpsertWrites === 1 && fp10WindowWrites === 0 && fp10Timers.length === 2 &&
      fp10FirstTimer?.ms === 3e3 && fp10FirstTimer?.unrefCalled === true &&
      fp10FlushWrites === 1 && fp10StructuralWrites === 1 && fp10Timers[1]?.cleared === true &&
      fp10store.get(fp10key).updatedAt > 1,
      { upsertWrites: fp10UpsertWrites, windowWrites: fp10WindowWrites, timers: fp10Timers.length, ms: fp10FirstTimer?.ms, unref: fp10FirstTimer?.unrefCalled, flushWrites: fp10FlushWrites, structuralWrites: fp10StructuralWrites, secondTimerCleared: fp10Timers[1]?.cleared });
    try { fs.unlinkSync(fp10tmp); } catch {}

    // 1.0.31 fp11：GUI 轮次不经过 forwarder，全局 session/event 按会话反查话题键补刷活跃时间。
    const fp11tmp = path.join(os.tmpdir(), "dsh-route-gui-touch-" + process.pid + ".json");
    try { fs.unlinkSync(fp11tmp); } catch {}
    const fp11store = M.createRouteStore(fp11tmp);
    const fp11sid = "session-53c0a7ca-2e4a-46b1-a83d-91f73e27508e";
    const fp11chat = "oc_be58822c46a99cdf7f9e2f5842b86ddf";
    const fp11root = "om_x100b7f4b3f4ad4e4b4cc778e6f72207";
    const fp11key = "dm:" + fp11chat + ":r:" + fp11root;
    const fp11main = "dm:" + fp11chat;
    fp11store.upsert({ sessionKey: fp11key, chatId: fp11chat, chatType: "p2p", updatedAt: 1000, rootSummaryAt: 4321, threadMessageId: fp11root, lastMessageId: "om_in_fp11" });
    fp11store.upsert({ sessionKey: fp11main, chatId: fp11chat, chatType: "p2p", updatedAt: 2000 });
    const fp11cfg = { [fp11key]: { activeSessionId: fp11sid }, [fp11main]: { activeSessionId: fp11sid } };
    const fp11hit = M.pickTopicKeyForSession(fp11sid, Object.keys(fp11cfg), (k) => fp11cfg[k]?.activeSessionId, (k) => fp11store.get(k));
    const fp11Before = Date.now();
    if (fp11hit) fp11store.touch(fp11hit.key);
    const fp11route = fp11store.get(fp11key);
    const fp11WiredAt = src.indexOf('event.type === "assistant/message" || event.type === "turn/end"');
    const fp11Wired = fp11WiredAt >= 0 && src.slice(fp11WiredAt, fp11WiredAt + 400).includes("pickTopicKeyForSession(sid, convCfg.keys()") && src.slice(fp11WiredAt, fp11WiredAt + 400).includes("routeStore.touch(hit.key)");
    check("fp11) GUI 会话 id（activeSessionId）反查到带话题根的键（跳过无根主窗口键）；touch 后 updatedAt 变新，rootSummaryAt / threadMessageId / lastMessageId 原样不动",
      fp11hit?.key === fp11key && fp11hit?.threadMessageId === fp11root && fp11Wired &&
      fp11route.updatedAt >= fp11Before && fp11route.updatedAt <= Date.now() &&
      fp11route.rootSummaryAt === 4321 && fp11route.threadMessageId === fp11root && fp11route.lastMessageId === "om_in_fp11" &&
      fp11store.get(fp11main).updatedAt === 2000,
      { hit: fp11hit?.key, updatedAt: fp11route.updatedAt, rootSummaryAt: fp11route.rootSummaryAt, threadMessageId: fp11route.threadMessageId, lastMessageId: fp11route.lastMessageId, mainUpdatedAt: fp11store.get(fp11main).updatedAt, wired: fp11Wired });
    fp11store.persist();
    try { fs.unlinkSync(fp11tmp); } catch {}

    // 1.0.33 fp12：选择卡候选改成「最近聊过的 DSH 会话」——过滤空会话、纯按 updatedAt 倒序、
    // 有话题 hasThread=true、不再把当前会话置顶或加 ▶、上限 4 条。这是 index.ts candidatesFor 里的纯映射，不含 IO。
    const fp12now = Date.UTC(2026, 10, 30, 12, 0, 0);
    const fp12rel = (at) => M.relativeTimeText(at, fp12now);
    const fp12rows = [
      { sessionId: "session-aaaa1111", updatedAt: fp12now - 60e3, title: "改选择卡文案", workspaceRoot: "D:\\DSHPlugin", sessionKey: "" },
      { sessionId: "session-bbbb2222", updatedAt: fp12now - 90e3, title: "排查选择卡", workspaceRoot: "D:\\DSHPlugin", sessionKey: "dm:oc_fp12:r:om_b" },
      { sessionId: "session-cccc3333", updatedAt: 0, title: "刚 fork 的空会话", workspaceRoot: "", sessionKey: "" },
      { sessionId: "session-dddd4444", updatedAt: fp12now - 120e3, title: "旧会话", workspaceRoot: "D:\\DSHPlugin", sessionKey: "dm:oc_fp12:r:om_d" },
      { sessionId: "session-eeee5555", updatedAt: fp12now - 30e3, title: "", workspaceRoot: "D:\\DSHPlugin", sessionKey: "" }
    ];
    const fp12 = M.buildSessionPickCandidates({
      rows: fp12rows,
      chatId: "oc_fp12",
      now: () => fp12now,
      limit: 4
    });
    const fp12capped = M.buildSessionPickCandidates({
      rows: fp12rows,
      chatId: "oc_fp12",
      now: () => fp12now,
      limit: 2
    });
    check("fp12) 候选映射：updatedAt=0 的空会话剔除、纯按 updatedAt 倒序、命中话题 hasThread=true 未命中 false、不再置顶当前会话（label 无「▶ 」前缀）、最多 4 条",
      fp12.length === 4 &&
      fp12.map((c) => c.sessionId).join(",") === "session-eeee5555,session-aaaa1111,session-bbbb2222,session-dddd4444" &&
      !fp12.some((c) => c.sessionId === "session-cccc3333") &&
      fp12[0].label === "会话 eeee5555 · " + fp12rel(fp12now - 30e3) + "（点这里开话题）" &&
      fp12[0].hasThread === false && fp12[0].sessionKey === "" &&
      fp12[1].label === "改选择卡文案 · " + fp12rel(fp12now - 60e3) + "（点这里开话题）" && fp12[1].hasThread === false &&
      fp12[2].label === "排查选择卡 · " + fp12rel(fp12now - 90e3) && fp12[2].hasThread === true &&
      fp12[2].sessionKey === "dm:oc_fp12:r:om_b" && fp12[2].chatId === "oc_fp12" && fp12[2].chatType === "p2p" &&
      fp12[3].label === "旧会话 · " + fp12rel(fp12now - 120e3) && fp12[3].hasThread === true &&
      !fp12.some((c) => c.label.startsWith("▶ ")) &&
      fp12capped.length === 2 && fp12capped[0].sessionId === "session-eeee5555" && fp12capped[1].sessionId === "session-aaaa1111",
      { ids: fp12.map((c) => c.sessionId), labels: fp12.map((c) => c.label), threads: fp12.map((c) => c.hasThread) });

    // 1.0.32 fp13：点击分支——候选没话题先 threadFor 建话题拿新键再 replay；有话题直接 replay 原键；
    // threadFor 拿不到键只把卡改成失败态、不 replay 也不抛。
    const fp13events = [];
    let fp13newKey = "dm:oc_fp13:r:om_new";
    const fp13store = M.createRoutePickStore({
      logger: { info: () => {}, warn: () => {} },
      ttlMs: 6e5,
      candidatesFor: () => [
        { sessionId: "session-new00001", sessionKey: "", title: "没聊过的新会话", workspaceRoot: "D:\\DSHPlugin", hasThread: false, label: "没聊过的新会话 · 刚刚（点这里开话题）" },
        { sessionId: "session-old00002", sessionKey: "dm:oc_fp13:r:om_old", title: "老会话", hasThread: true, label: "老会话 · 5 分钟前" },
        { sessionId: "session-fail0003", sessionKey: "", title: "建话题会失败", workspaceRoot: "D:\\DSHPlugin", hasThread: false, label: "建话题会失败 · 刚刚（点这里开话题）" }
      ],
      sendCard: async (chatId) => ({ cardId: "om_fp13", sequence: 0, chatId }),
      patchCard: async (entry, card) => { fp13events.push("patch:" + card.header.title.content); },
      notifyExpired: () => {},
      threadFor: async (entry, target) => {
        fp13events.push("thread:" + target.sessionId + ":" + (target.workspaceRoot || "-") + ":" + target.title);
        return fp13newKey;
      },
      replay: async (entry, sessionKey) => { fp13events.push("replay:" + sessionKey); return true; },
      newThread: async () => { fp13events.push("new"); return true; }
    });
    const fp13run = async (choice, messageId) => {
      fp13events.length = 0;
      await fp13store.offer({ messageId, chatId: "oc_fp13", chatType: "p2p", text: "第三条" }, []);
      const p = fp13store.pick(fp13store.get("oc_fp13").token, choice);
      const ok = await p.done;
      return { ok, events: fp13events.slice() };
    };
    const fp13noThread = await fp13run("0", "om_fp13_a");
    const fp13hasThread = await fp13run("1", "om_fp13_b");
    fp13newKey = "";
    const fp13fail = await fp13run("2", "om_fp13_c");
    check("fp13) 点击分支：没话题先 threadFor 建话题再 replay 新键（调用顺序 thread→replay）；有话题直接 replay 原键；建话题失败只改失败卡",
      fp13noThread.ok === true &&
      fp13noThread.events.join("|") === "thread:session-new00001:D:\\DSHPlugin:没聊过的新会话|replay:dm:oc_fp13:r:om_new|patch:✅ 已按你的选择处理" &&
      fp13hasThread.ok === true &&
      fp13hasThread.events.join("|") === "replay:dm:oc_fp13:r:om_old|patch:✅ 已按你的选择处理" &&
      fp13fail.ok === false &&
      fp13fail.events.join("|") === "thread:session-fail0003:D:\\DSHPlugin:建话题会失败|patch:❌ 这条消息没发出去",
      { noThread: fp13noThread, hasThread: fp13hasThread, fail: fp13fail });
  }
  // ---------- 1.0.36 上游 0.6.3 移植：agent error notice ----------
  {
    const clock = () => 1000;
    let delivered = [];
    const notifier = AE.createAgentErrorNotifier({
      notify: (key, text) => { delivered.push(key + ": " + text); },
      logger: { info: () => {}, warn: () => {} },
      now: clock,
    });
    const quota = AE.classifyAgentError({ text: "429 quota exceeded: 额度已耗尽" });
    check("ae1) 429 额度耗尽 -> quota", Boolean(quota) && quota.kind === "quota" && quota.status === 429, quota);
    const limited = AE.classifyAgentError({ text: "rate limit exceeded, too many requests" });
    check("ae2) 限流 -> rate-limit", Boolean(limited) && limited.kind === "rate-limit", limited);
    const none = AE.classifyAgentError({ text: "some random error" });
    check("ae3) 无匹配 -> undefined", none === undefined, none);
    const image = AE.classifyAgentError({ text: "model does not support image input" });
    check("ae4) 图片拒绝优先 -> undefined", image === undefined, image);
    const notice = AE.formatAgentErrorNotice({
      kind: "quota",
      status: 429,
      code: "AccountQuotaExceeded",
      resetAt: "2026-11-23 00:00:00",
    });
    check("ae5) 额度文案含标题与重置时间", notice.includes("模型额度已耗尽") && notice.includes("重置时间"), notice);
    const first = notifier.handle("k1", { text: "429 quota exceeded" });
    check("ae6) 首投 notified", first === "notified" && delivered.length === 1, { first, delivered });
    const dup = notifier.handle("k1", { text: "429 quota exceeded" });
    check("ae7) 冷却内 duplicate", dup === "duplicate" && delivered.length === 1, { dup, delivered });
    notifier.clear("k1");
    const again = notifier.handle("k1", { text: "429 quota exceeded" });
    check("ae8) clear 后重投 notified", again === "notified" && delivered.length === 2, { again, delivered });
    const ignored = notifier.handle("k2", { text: "some random error" });
    check("ae9) 非额度 ignored", ignored === "ignored" && delivered.length === 2, { ignored, delivered });
  }
  const bad = results.filter((r) => !r.ok);
  console.log("\n=== " + (results.length - bad.length) + "/" + results.length + " passed ===");
  if (bad.length) process.exitCode = 1;
})();