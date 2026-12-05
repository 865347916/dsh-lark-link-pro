# 安装与升级

## 前置

- Node.js ≥ 24
- 已安装 DeepSeek Harness：`npm i -g @deepseek-ai/dsh`

## 安装

### 方式 A：npm

```bash
dsh plugin --profile web add dsh-lark-link-pro@latest --ignore-scripts
```

### 方式 B：本地 tarball

```bash
npm pack
dsh plugin --profile web add ./dsh-lark-link-pro-<version>.tgz --ignore-scripts
```

### 方式 C：源码

```bash
git clone https://github.com/865347916/dsh-lark-link-pro.git
cd dsh-lark-link-pro
npm install
npm run build
dsh plugin --profile web add ./ --ignore-scripts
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

```bash
dsh plugin --profile web update dsh-lark-link-pro --latest --ignore-scripts
```

若提示 *Already up to date* 但怀疑有新版本：

```bash
# 查看真实版本列表
npm view dsh-lark-link-pro versions

# 显式版本安装，绕开镜像标签缓存
dsh plugin --profile web add dsh-lark-link-pro@<新版本号> --ignore-scripts
```

升级后重启 `dsh web` 生效。

## 常见问题

**为什么加 `--ignore-scripts`？**
飞书 SDK 的传递依赖 protobufjs 带一个可忽略的 postinstall，pnpm 11 安全策略会拦截并返回非零退出码。跳过它不影响功能。

**安装时找不到包？**
确认 npm registry 指向公开源：`https://registry.npmjs.org/`，或使用本地 tarball。

**如何卸载？**
```bash
/lark uninstall-clean   # 清除凭据与状态目录
dsh plugin --profile web remove dsh-lark-link-pro
```
