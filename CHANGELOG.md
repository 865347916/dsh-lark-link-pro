# Changelog

## 1.0.0 — 2026-12-05

首个公开发布版本，基于上游 [amlyczz/dsh-lark-link](https://github.com/amlyczz/dsh-lark-link) 0.6.2 的构建产物改造，按 MIT 许可分发。

### Added

- 扫码创建飞书 / Lark 应用（`/lark setup`），自动订阅消息事件、群聊全量、表情权限与用户基本信息。
- 出站零丢失：持久 Outbox（JSONL + at-least-once + 幂等键），进程重启后自动续投。
- 入站请求补发：Inbound WAL 持久化，Agent 处理中途崩溃 / 重启后自动重新触发，支持 `/lark replay` 手动补发。
- 卡片化命令：`/mode` `/permission` `/model` 单选按钮卡片，点选即切换。
- 意图确认转发：模型提问自动转为飞书意图确认卡片，支持选项、下拉多选与自定义输入。
- 入站多媒体：飞书图片直接交给视觉模型，文件有界文本提取进提示词。
- 出站多媒体：模型通过 `lark_send_local_file` 回传工作区内的图片 / 文件。
- Markdown 卡片渲染与可选 CardKit 流式输出（`streaming.enabled`）。
- `/goal` 长任务目标驱动，支持 pause / resume / clear。
- 会话管理：`/new`、`/resume`、`/workspace`，按会话独立持久化工作区 / 模型 / 模式。
- 管理控制台：DSH 设置页与插件详情页复用统一面板（监控、扫码配置、运行时策略）。
- 访问控制：`allowlist`、`groupPolicy`、`denyList`。
- `/doctor` 一键生成 ZIP 诊断包（session log + 脱敏配置 + ISSUE.md）。
- 连接自愈、配额熔断、敏感信息脱敏与 UTF-8 字节预算守护。

### Compatibility

- 需要 Node.js ≥ 24 与 DeepSeek Harness。
- 兼容上游 dsh-lark-link 的配置文件与运行时覆盖（`runtime-overrides.json`）。
