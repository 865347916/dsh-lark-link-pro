# dsh-lark-link-pro

> DeepSeek Harness × 飞书 / Lark 双向桥接插件。当前版本 **1.0.0**。基于 [amlyczz/dsh-lark-link](https://github.com/amlyczz/dsh-lark-link) 0.6.x 的构建产物改造，按 MIT 许可分发。

<p align="center">
  <img src="assets/logo.svg" alt="dsh-lark-link-pro logo" width="360"/>
</p>

<p align="center">
  <b>把 DSH 智能体装进飞书 / Lark</b> — 扫码 30 秒上线，消息零丢失，卡片化交互，每个会话独立 Agent。
</p>

---

## 🌟 为什么选 dsh-lark-link-pro

- **话题即会话**：飞书话题根消息与会话一一绑定（`dm:<chatId>:r:<rootId>`）——同一话题内多轮对话始终落在同一个 DSH 会话；`/resume` 或「在话题中打开」按话题恢复历史，不与其他话题串线
- **多话题并行**：同一个单聊 / 群聊可开多个独立话题，各自持久化、互不串线（`threadSessionKey` 按 rootId 分键）
- **零丢失**：出站 Outbox + 入站 WAL 双持久化，进程崩溃 / 热更新 / dsh 重启后消息与回复自动补回
- **真 Agent**：不是聊天机器人——bash / 文件 / 子代理 / 工作流全套工具，飞书里运行完整 Harness
- **零门槛**：扫码即建飞书应用，不用手动配置开放平台、不用回调、不用公网服务器
- **统一控制台**：DSH 设置面板与插件详情页复用同一套管理控制台

## ✨ 特性

| 能力 | 说明 |
| ---- | ---- |
| 🧵 **话题与会话一一绑定** | `threadSessionKey` 把飞书话题根映射到唯一 DSH 会话键 `dm:<chatId>:r:<rootId>`：话题内多轮对话只进该会话，`/resume` 与「在话题中打开」按话题恢复历史 |
| 🌌 **多话题并行** | 同一 chat 可开多个话题，各自独立会话、独立上下文；话题之间互不可见、互不串线 |
| 🫖 **群聊 / 单聊分流** | `group:<chatId>` 与 `dm:<chatId>` 两套键：群聊一个会话，单聊可多话题；`p2pThreadSessions` 保留 1.0.15 兼容语义 |
| 📎 **话题内引用回复** | `threadMessageId` / `quoteMessageId` 区分「话题内回复」与「顶层引用」，回复精确落到被引用消息所在话题 |
| 🎨 **原创 Logo** | 矢量微标（`assets/icon.svg` / `assets/logo.svg`），注入设置面板与包导出 |
| 🎯 **一键认证** | `/lark setup` 扫码创建飞书应用（自动订阅消息事件 + 群聊全量 + 表情权限 + 用户基本信息），30 秒上线；也支持设 `DSH_LARK_APP_ID` / `DSH_LARK_APP_SECRET` 后直接启动 |
| 🧠 **多模式 Agent** | 标准 / PTC / 极简 / Cordis preset + 你在 GUI 自建的 preset，飞书发 `/mode` 出单选卡片即切（默认 PTC） |
| 🎛 **权限分级** | 只读 / 工作区写 / Full access 三种权限，`/permission` 卡片即切；默认 Full access |
| 🃏 **卡片化命令** | `/mode` `/permission` `/model` 全部是单选按钮卡片，点一下即切换；模型选择按供应商分组展示 |
| 💬 **意图确认转发** | 模型提问（`ask_user_question`）→ 飞书意图确认卡片（选项按钮 + 下拉多选 + 自定义输入），答完模型继续 |
| 😊 **表情回执** | 收到消息随机表情「已收到」；回复完成 / 命令完成打 DONE ✅ |
| 💾 **出站零丢失** | 持久 Outbox（JSONL + at-least-once + 幂等键 + 分航道并行 + 失败离队不阻塞 + 周期清理），kill 重启自动续投 |
| 📥 **入站请求补发** | Agent 处理到一半插件 / dsh 崩溃 / 重启，重启后自动重新触发这条用户消息；支持 `/lark replay` 手动触发与 `replay drop` 丢弃 |
| 🛡 **连接自愈** | probe 驱动受控重连 + QuotaGovernor 配额熔断 + 断连补偿；环境代理自动规避 |
| 🔒 **四级脱敏与 UTF-8 守护** | 敏感密钥（Bearer / sk- / app_secret / t-token 等）全链路自动脱敏 |
| 🚦 **命令三级分流** | 桥接特有命令桥接处理；DSH 注册命令原生执行；`/goal`、未知 `/xxx`、普通消息原样注入 Agent |
| 🖼 **入站多媒体** | 飞书图片 → 视觉模型看图；文件 → 有界文本提取进提示词 |
| 📤 **出站多媒体** | 模型经 `lark_send_local_file` 主动回传本地图片 / 文件（工作区白名单 + 大小校验 + 格式自动降级） |
| 🩺 **一键诊断** | `/doctor` → ZIP 诊断包（含当前会话完整 DSH session log + 脱敏配置 + ISSUE.md），发回飞书 |
| 🔤 **Markdown 渲染** | 回复自动检测 markdown → CardKit 卡片渲染（标题 / 列表 / 代码块 / 表格），纯文本走文本消息 |
| 🌊 **可选流式输出** | `/lark-config streaming.enabled=true` 热开 CardKit schema 2.0 流式卡片，逐字打印（默认关闭，省流量） |
| 🥅 **长任务目标驱动** | `/goal <目标>` 直接在飞书启动自主长任务闭环；支持 pause / resume / clear |
| 💬 **会话管理与恢复** | `/new` 新会话；`/resume` 极简卡片按话题恢复历史会话（`threadRootOfKey` 反查话题键）；`/workspace <路径>` 切换工作区；按会话完全独立持久化 |
| 🖥 **复用 DSH Web GUI** | 复用统一管理控制台：4 维监控卡片、一键扫码配置（QR 自动刷新）、实时运行时策略调整 |
| 🔐 **访问控制** | `allowlist` 限定可对话的 open_id 白名单；`groupPolicy` 群聊触发策略；`denyList` 命令前缀拒绝 |

## 🚀 快速开始

**前置**：Node.js ≥ 24，已安装 DeepSeek Harness（`npm i -g @deepseek-ai/dsh`）。

### 安装

> 当前版本 **1.0.0** 已发布到 npm 公共 registry（[npmjs.com/package/dsh-lark-link-pro](https://www.npmjs.com/package/dsh-lark-link-pro)）；推荐直接 npm 安装，也可从源码或本地 tarball 安装。

**方式 A：npm（推荐）**

```bash
dsh plugin --profile web add dsh-lark-link-pro@latest --ignore-scripts
```

**方式 B：从 GitHub 源码**

```bash
git clone https://github.com/865347916/dsh-lark-link-pro.git
cd dsh-lark-link-pro
npm install
npm run build
dsh plugin --profile web add ./ --ignore-scripts
```

**方式 C：本地 tarball**

```bash
# 在源码目录打包
npm pack
# 安装
dsh plugin --profile web add ./dsh-lark-link-pro-1.0.0.tgz --ignore-scripts
```

### 升级

npm 安装的，直接更新包：

```bash
dsh plugin --profile web update dsh-lark-link-pro --latest --ignore-scripts
```

源码安装的，重新拉取并构建：

```bash
git pull
npm install
npm run build
```

更新同一个 profile 后重启 `dsh web` 即生效。

> `--ignore-scripts`：飞书 SDK 的传递依赖 protobufjs 带可忽略的 postinstall，pnpm 11 安全策略会拦截并返回非零退出码；加此参数跳过。若 pnpm 已全局放行，可不加。

### 启动

```bash
# 1. 启动 DSH Web GUI
dsh web

# 2. 在 GUI 输入框（或终端 CLI）执行
/lark setup       # 扫码创建飞书应用（30 秒，面板显示二维码）
/lark start       # 启动桥接
```

然后**在飞书搜索你的机器人，发任意消息**——收到表情回执 + 完整回复即接通。群聊**免 @**，直接说话即可。

## 🧭 命令

### DSH 侧（GUI 或终端）

```
/lark setup            扫码一键建应用（或设 DSH_LARK_APP_ID/SECRET 后直接启动）
/lark start|stop|restart|status   桥接生命周期与全链路健康
/lark replay           手动补发入站请求；replay list 查看 WAL、replay drop <id> 丢弃、replay auto on|off
/lark uninstall-clean  清除凭据与状态目录
```

### 飞书侧（卡片化单选）

| 类别 | 命令 | 行为 |
| ---- | ---- | ---- |
| 选择类 | `/mode` `/permission` `/model` | 单选按钮卡片，点选即切换 |
| 目标类 | `/goal [目标\|pause\|resume\|clear]` | 启动长任务自主执行 / 暂停 / 恢复 / 清除 |
| 状态类 | `/status` `/sessions` `/help` | 全链路健康 / 会话列表 / 帮助卡片 |
| 会话类 | `/new` `/resume` `/stop` `/workspace <路径>` | 新会话 / 恢复历史 / 停当前任务 / 切工作区 |
| 诊断 | `/doctor` | ZIP 诊断包（session log + 配置 + ISSUE.md） |
| 热改 | `/lark-config key=value` | 热改配置（如 `groupPolicy=open`） |
| DSH 命令 | `/compact` 等 | 原生执行，结果回飞书 |
| 多媒体 | 发图片 / 文件 | 图片 → 视觉模型；文件 → 文本提取 |
| 意图确认 | 模型提问 | 自动转飞书意图确认卡片 |

> 命令无拦截、无门禁：一切 `/` 消息要么桥接处理，要么原样交给 DSH。

## ⚙️ 常用配置（`/lark-config` 热改，立即生效并持久化）

| 配置键 | 默认 | 说明 |
| ------ | ---- | ---- |
| `groupPolicy` | `open` | 群聊触发策略：`open`（免 @ 全触发）/ `mention` / `keywords` / `reply` |
| `groupKeywords` | `["lark","bot"]` | `keywords` 模式下的触发词 |
| `agentPreset` | `ptc` | Agent preset（standard / ptc / minimal / cordis，或 GUI 自建 id） |
| `permissionMode` | `danger-full-access` | 权限：read-only / workspace-write / danger-full-access |
| `streaming.enabled` | `false` | CardKit 流式卡片（开 = 逐字打印） |
| `reactions.enabled` | `true` | 表情回执 |
| `allowlist` | `[]` | open_id 白名单，空 = 所有人可对话 |
| `denyList` | `[]` | 命令前缀拒绝 |
| `workspaceRoot` | `` | 工作区根目录（空 = process.cwd()） |
| `attachments.retentionHours` | `168` | 入站图片 / 文件保留时长（小时，0 = 永久） |
| `installRegistry` | `https://registry.npmjs.org/` | 自更新执行安装时的 registry |

> **凭据**（appId / appSecret）存放在 DSH credentials 服务，不进配置文件；优先 `/lark setup` 扫码自动写入。也可先设 `DSH_LARK_APP_ID` / `DSH_LARK_APP_SECRET`（旧名 `DSH_LARK_LINK_APP_ID` / `DSH_LARK_LINK_APP_SECRET` 仍兼容），启动时自动写入并连接。

## 🧰 遇到问题？

1. 飞书发 `/doctor`，得到 ZIP 诊断包
2. 把诊断包贴给任意 AI（或在 GitHub Issue 发出来），即可快速定位
3. `/status` 可随时查看连接 / Outbox / 补发 / 会话全链路健康

## 🛠 开发者

```bash
npm install        # 安装依赖
npm run build      # 构建 dist/
npm test           # 运行测试
npm pack           # 产出可分发 tarball
```

`src/` 是唯一源码，`dist/` 由构建生成，请勿手改。

## 📄 许可

[MIT](LICENSE) © dsh-lark-link contributors

---

**English**: A bridge plugin that plugs DeepSeek Harness agents into Feishu / Lark: QR-code setup, zero message loss (Outbox + WAL), card-based interactions, and one independent agent per chat. Built on top of [amlyczz/dsh-lark-link](https://github.com/amlyczz/dsh-lark-link) 0.6.x, distributed under MIT.
