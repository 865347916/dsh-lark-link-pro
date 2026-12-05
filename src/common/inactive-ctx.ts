/**
 * 1.0.17: 桥接实例失联（inactive context）的一级自愈 + 结构化错误 + 现场记录。
 *
 * 场景：DSH 热切换 / 重启时旧插件 fiber 被 _unload，committed 里的服务实现被清空；
 * 旧实例的飞书 WS、出站队列闭包还活着，再读 ctx 的 inject 服务（agents 等）会走
 * cordis Proxy 抛 `cannot get required service "agents" in inactive context`，
 * 异常冒到 conversation handling failed，切换会话 / 模型就卡死。
 *
 * 对策：把 Proxy 属性访问换成不抛错的 ctx.get(name) → ctx.root.get(name) 链式查找；
 * 两级都拿不到时抛带 code=E_INACTIVE_CTX 的结构化错误，并记一条现场日志
 * （只在失败发生时记，不挂轮询、不起定时器）。
 */
/**
 * 不抛错取 DSH 服务：先本 ctx 的 get()，再 root ctx 的 get()；都没有返回 undefined。
 * errors 可选：把被吞掉的异常收集进去，供失败现场记录还原错误链（不参与控制流）。
 */
function dshService(ctx, name, errors) {
	if (!ctx) return void 0;
	try {
		const direct = ctx.get?.(name);
		if (direct) return direct;
	} catch (err) {
		if (errors) errors.push(err);
	}
	try {
		const root = ctx.root;
		const viaRoot = root && root !== ctx ? root.get?.(name) : void 0;
		if (viaRoot) return viaRoot;
	} catch (err) {
		if (errors) errors.push(err);
	}
	return void 0;
}
/** 现场记录用：fiber 状态。取不到就给 unknown，绝不抛。 */
function dshFiberState(ctx) {
	try {
		const state = ctx?.fiber?.state;
		return state === void 0 || state === null ? "unknown" : String(state);
	} catch {
		return "unreadable";
	}
}
/** 错误链文本：最多 4 层 cause，供现场日志一行写完。 */
function dshErrorChain(err) {
	const out = [];
	let cur = err;
	for (let i = 0; cur && i < 4; i++) {
		out.push(cur instanceof Error ? `${cur.name}: ${cur.message}` : String(cur));
		cur = cur?.cause;
	}
	return out.length > 0 ? out.join(" <- ") : "(no error)";
}
/**
 * 记录「哪个服务取不到」的现场：时间、fiber.state、服务名、错误链。
 * 只由失败路径调用（事件驱动）。
 */
function noteInactiveCtx(logger, service, ctx, cause) {
	const at = new Date().toISOString();
	const fiberState = dshFiberState(ctx);
	const chain = dshErrorChain(cause);
	const detail = {
		at,
		service,
		fiberState,
		chain
	};
	try {
		logger?.warn?.(`inactive ctx: cannot resolve DSH service "${service}" — at=${at} fiber.state=${fiberState} cause=${chain}`);
	} catch {}
	return detail;
}
/**
 * 结构化错误：code=E_INACTIVE_CTX，message 保留 cordis 原文（含 "inactive context"，
 * 兼容既有文本兜底判断），detail 带现场快照，cause 保留原始错误。
 */
function createInactiveCtxError(service, ctx, cause, logger) {
	const detail = noteInactiveCtx(logger, service, ctx, cause);
	const err = new Error(cause instanceof Error && cause.message ? cause.message : `cannot get required service "${service}" in inactive context`);
	err.name = "InactiveContextError";
	err.code = "E_INACTIVE_CTX";
	err.service = service;
	err.fiberState = detail.fiberState;
	err.detail = detail;
	if (cause !== void 0) try {
		err.cause = cause;
	} catch {}
	return err;
}
/** 是否「插件实例与 DSH 服务失联」：结构化 code 优先，文本兜底（兼容旧路径与其它包装层）。 */
function isInactiveCtxError(err) {
	if (!err) return false;
	if (err.code === "E_INACTIVE_CTX") return true;
	return /inactive context/.test(String(err?.message ?? err));
}
/** 用户可操作的降级文案（纯文本，无颜色/背景）：直接请用户完全重启 DSH。
* 1.0.18: 去掉「插件管理页停用再启用」——DSH 的「HMR transactions cannot be nested」缺陷让这一步基本必失败。 */
function inactiveCtxNotice(action) {
	return [
		`❌ ${action || "会话切换"}暂不可用：桥接实例与 DSH 服务失联（inactive context）。`,
		"这是插件实例被热替换后旧实例仍在接消息导致的，会话记录和模型配置都没丢。",
		"请完全退出 DSH 桌面端再重新打开（不是关窗口，要退干净）。",
		"重启后重新发一次 /sessions（或再点一次切换）即可，之前的会话都还在。"
	].join("\n");
}
export { createInactiveCtxError, dshErrorChain, dshFiberState, dshService, inactiveCtxNotice, isInactiveCtxError, noteInactiveCtx };