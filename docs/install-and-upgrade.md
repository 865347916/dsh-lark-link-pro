# 安装与升级

## 前置

- Node.js ≥ 24
- 已安装 DeepSeek Harness：`npm i -g @deepseek-ai/dsh`

## 安装

> 当前版本 **1.0.0**，尚未发布到 npm registry。推荐从 GitHub 源码安装，或使用本地 tarball。

### 方式 A：从 GitHub 源码（推荐）

```bash
git clone https://github.com/865347916/dsh-lark-link-pro.git
cd dsh-lark-link-pro
npm install
npm run build
dsh plugin --profile web add ./ --ignore-scripts
```

### 方式 B：本地 tarball

```bash
npm pack
dsh plugin --profile web add ./dsh-lark-link-pro-1.0.0.tgz --ignore-scripts
```

### 方式 C：npm（发布到 registry 后可用）

```bash
dsh plugin --profile web add dsh-lark-link-pro@latest --ignore-scripts
```

`--profile web` 指定安装到 web profile；想让飞书与 GUI 共用同一个 profile 就保持 `web`。

## 启动

```bash
dsh web
```

在 GUI 输入框或终端执行：

```bash
/lark setup   # 扫码创建飞书应用
/lark start   # 启动桥接
```

随后在飞书里搜索机器人并发消息即可。

## 升级

源码安装的，重新拉取并构建：

```bash
git pull
npm install
npm run build
```

覆盖安装同一个 profile 后重启 `dsh web` 生效。将来发布到 npm 后，可用：

```bash
dsh plugin --profile web update dsh-lark-link-pro --latest --ignore-scripts
```

## 常见问题

**为什么加 `--ignore-scripts`？**
飞书 SDK 的传递依赖 protobufjs 带一个可忽略的 postinstall，pnpm 11 安全策略会拦截并返回非零退出码。跳过它不影响功能。

**安装时找不到包？**
1.0.0 尚未发布到 npm registry，请用源码或 tarball 方式安装。

**如何卸载？**
```bash
/lark uninstall-clean   # 清除凭据与状态目录
dsh plugin --profile web remove dsh-lark-link-pro
```
