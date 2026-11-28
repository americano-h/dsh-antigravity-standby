# DSH Antigravity Standby

[English](README.md) · 版本 `0.1.0-dev.1`（仅限 DSH `web` Profile 安装与测试）

在 DSH 主会话输入 `@` 并选择 **Antigravity standby**，将任务委派给本机官方 Antigravity CLI（`agy`）。原生可续接子会话负责整理并交接上下文：主代理发起的任务完成后自动回报一次；用户在子会话内直接续问时，答复留在子会话；主会话需要背景时再通过 `@` 只读引用已有问答。

> - 当前版本为 **`0.1.0-dev.1`**，已完成 M0 协议实测、前后端实现、自动化测试，并安装至本机隔离 DSH `web` Profile（`~/.dsh/profiles/web/`）完成与 `agy 1.5.18` 及 `dsh-codex-standby` 的共存联调。
> - 带 `-dev` 后缀的开发构建由安装脚本强制保护，**仅允许安装到 `web` Profile**，绝不写入 Desktop Profile。

## 安装

- **平台与宿主**：macOS，DSH `0.2.3-alpha.2`（隔离 Web Profile `~/.dsh/profiles/web/`），Node `^24.22.3 || >=25.0.0`。
- **后端 CLI**：本机已安装并完成登录的官方 `agy` CLI，已验证最低版本 **`1.5.18`**（若未登录可在终端运行 `agy acp --login`）。

在隔离的 Web Profile 中安装开发版：

```sh
dsh plugin --profile web add dsh-antigravity-standby@0.1.0-dev.1 --registry=https://registry.npmjs.org
```

也可以在源码目录中构建并安装：

```sh
pnpm install --frozen-lockfile
npm run check
npm run install:web
```

`npm run check` 会生成 Typert 绑定、检查类型并构建宿主端和 Web 客户端。存在本地测试文件时，它还会运行自动化测试。

## 使用与配置体验

- **委派与续接**：
  - 在主会话输入 `@` 选择 **Antigravity standby**（发送时序列化为 `[Delegate to Antigravity Standby]`），由原生可续接子会话（UUID 前缀 `a97164a7-a971-8`）桥接至本机 `agy acp --sandbox`，并在同一 `conversationId` 上持续续接。
  - 在子会话中直接追问时，结果保留在子会话，不唤醒主会话；主会话可通过 `@` 从“对话”分组顶部只读查询该子会话（标题右侧灰字标注 `Antigravity`），不产生新的 CLI 轮次。
- **模型与设置页**：
  - 在 **设置 → Antigravity Standby** 管理启用开关、模型目录（唯一模型 ID 与显示名称，支持排序与删除）、默认模型、默认推理强度（`low` / `medium` / `high` / `xhigh` / `max`）、`agy` CLI 路径、最大并发进程数（1–5）与自动唤醒预算。
  - 目录为空时，默认模型下拉框与子会话输入栏选择器均仅显示“沿用 CLI 配置”；子会话可单独覆盖模型，并在同一 Antigravity 会话内即时切换。

## 关键技术选型与 Codex Standby 差异

- **官方 ACP 协议替代 `stream-json`**：M0 实测表明 `agy --print --input-format stream-json` 在无头模式下存在 `--mode plan` 失效、受限工具自动拒权且返回空响应、`--model` 与 `--effort` 参数冲突及无效会话静默新建等问题。因此本插件调用官方子命令 `agy acp --sandbox`（JSON-RPC 2.0 over stdio），直接支持 `session/new`、`session/resume`、进程内 `session/set_model` / `session/set_config_option` / `session/set_mode`、双向 `session/request_permission` 审批、`session/cancel` 无损取消与真实 `usage` 用量统计。
- **沙箱安全与进程树回收**：严禁默认开启 `--dangerously-skip-permissions`；只读轮次同时启用 ACP `plan` 模式与 `ApprovalBroker` 无条件拒批双重防护；释放连接时先关闭 `stdin` 触发内置 Language Server 优雅退出，再执行进程回收（实测残留进程 `delta = 0`）。
- **与 `dsh-codex-standby` 同 Profile 无缝并存**：独立配置（`antigravity-standby.config.json`）、独立存储（`plugin-data/antigravity-standby/`）、独立工具前缀（`outsiders_standby_antigravity_`）、独立 Remote 域（`antigravityStandby`）、按 `provider` 过滤的链式 `notifySettlement` 路由，以及 `@` 对话菜单与 Better Sidebar 树卡协同去重。

源码、构建脚本与问题反馈入口见 [GitHub 仓库](https://github.com/americano-h/dsh-antigravity-standby)。
