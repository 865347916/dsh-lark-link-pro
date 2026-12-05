import { redactSecrets, statusDetailLines } from "./status-formatter";
declare const __PKG_VERSION__: string;
function createDiagnosticsService(deps) {
	return { async build() {
		const s = deps.ctx.status.get();
		const cfg = deps.ctx.cfg();
		const lines = [
			"# dsh-lark-link-pro 诊断包",
			"",
			`生成时间: ${(/* @__PURE__ */ new Date()).toISOString()}`,
			`桥状态: ${deps.ctx.started() ? "运行中" : "未启动"}`,
			`日志目录: ${deps.logDir ?? "(未启用)"}`,
			...statusDetailLines(s),
			"",
			"## 配置（脱敏）",
			"```json",
			redactSecrets(JSON.stringify(cfg, null, 2), deps.secrets),
			"```"
		];
		if (deps.extra) lines.push("", "## 附加信息", "```json", JSON.stringify(deps.extra, null, 2), "```");
		const issueMd = [
			"## 问题描述",
			"",
			"（请填写：现象 / 复现步骤 / 期望结果）",
			"",
			"## 诊断信息",
			"```",
			...lines,
			"```",
			"",
			"## 环境",
			`- dsh-lark-link-pro: ${__PKG_VERSION__}`,
			"- Node: " + process.version
		].join("\n");
		return {
			text: lines.join("\n"),
			issueMd
		};
	} };
}
export { createDiagnosticsService };
