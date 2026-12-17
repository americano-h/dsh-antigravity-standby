# DSH Antigravity Standby

[English](README-en.md) · 当前源码 `0.2.1` · [版本记录](CHANGELOG.md) · DSH Standby 系列

**适用版本**　DSH `0.3.0-rc.2` 或 `0.3.0-rc.3`，本机官方 `agy >= 1.5.30`。在 `rc.2` 上可与 Codex Standby `0.2.0` 同时安装。使用 DSH `0.2.3-alpha.2` 时请保留 [Antigravity Standby 0.1.3](https://github.com/americano-h/dsh-antigravity-standby/tree/v0.1.3)。下方截图拍摄于 `0.1.0`，部分控件已有调整。

DSH Antigravity Standby 把 DeepSeek Harness 的委派流接到本机官方 Antigravity CLI（`agy`）。主会话照常讨论和分工，执行交给 Antigravity，结果回到原生可续接子会话；下次打开同一子会话，继续原来的 `conversationId`。

> - 系列：DSH Standby，一套界面与工具，支持多个本机 coding agent 后端。
> - 本插件后端：Antigravity CLI（`agy`），通过官方 ACP 协议通信。
> - 运行形态：DSH 原生子会话与 Antigravity `conversationId` 一一绑定。
> - 适用环境：macOS 上的 DSH Web，本机已安装并登录 `agy`。

## 背景与动机

### 同一类问题

- DSH 已经有原生子代理，但用户可能更习惯 Antigravity 的模型、工具链和推理档位。
- 在终端与 DSH 之间来回搬运上下文成本很高，状态也容易分散。
- 一次性命令行调用无法在 DSH 会话里追问、回查和停止，协作退化为“发一条命令，再手工搬结果”。

### Standby 系列的做法

- 把本机 coding agent 视为 DSH 的一种外部后端，用原生可续接子会话承载它。
- DSH 负责会话、上下文、权限、可见性和界面；CLI 负责执行，并持久化自己的会话记录。
- 一个产品、多个后端：Codex 与 Antigravity 共用交互契约，后端差异由适配层吸收，用户不必学两套操作。

### 本插件的定位

- 适合：主线讨论在 DSH，执行交给 Antigravity；需要多轮审阅、追问和续接；希望结果自动回到主会话。
- 也适合：需要规划、读代码和多轮追问。
- 不适合：只想跑一条一次性 shell 命令，或本机没有可用的 `agy` 登录。

## 系列共性

以下行为由 DSH Standby 系列共同定义。Codex 与 Antigravity 的入口、卡片、队列和设置结构一致；本插件只替换后端协议与专有选项。

### 1. 从 `@` 菜单发起委派

在主会话输入 `@`，菜单会在“文件与文件夹”上方列出每个可用的 provider。选中 **Antigravity standby** 只写入草稿，发送后才执行；发送内容以固定前缀 `[Delegate to Antigravity Standby]` 开头，后接你的任务。原生子会话继承已结束的对话轮次，主代理另外传入本轮目标、约束、引用和路径。

![主会话 @ 菜单中的 Antigravity standby 入口](https://raw.githubusercontent.com/americano-h/dsh-antigravity-standby/main/docs/screenshots/antigravity/01-delegate-menu.png)

### 2. 原生可续接子会话

子会话使用 DSH 原生的卡片、侧栏和状态栏。一个子会话绑定一个 Antigravity `conversationId`：首次执行建立会话，之后恢复同一会话再开新轮。刷新页面、重启 DSH 或隔天回来，仍可续接原会话。可续接卡片的底栏显示“已完成 · 可续接”。

![Antigravity standby 子会话完成结果](https://raw.githubusercontent.com/americano-h/dsh-antigravity-standby/main/docs/screenshots/antigravity/02-child-result.png)

### 3. 主会话自动回报一次

主代理发起的轮次完成后，结果自动回到父会话一次，不需要点击“接收”或“交接”。回报通常控制在约 1–2k token，保留结论、改动、文件位置、验证结果和遗留问题；长输出留在子会话记录中按需查看。

![主会话收到 Antigravity standby 的自动回报](https://raw.githubusercontent.com/americano-h/dsh-antigravity-standby/main/docs/screenshots/antigravity/03-parent-report.png)

### 4. 子会话内续问，结果留在本地

直接在子会话里追问，会续接同一个 `conversationId`。答复、文件位置和错误留在子会话，不通知、不唤醒、也不静默写入主会话。忙时输入沿用原生队列；停止只影响当前轮，已完成的工作和队列保留，由你决定继续还是撤回。

从 `0.1.2` 起，单个工具失败会记入本轮执行记录。Antigravity 后续给出回答时，该轮仍可正常完成。如果 agy 只返回已知的上游 404 提示，该轮显示为失败，错误码为 `AGY_UPSTREAM_NOT_FOUND`。已收到的正文、用量和原会话可继续查看，原请求不会自动重发。

### 5. 从主会话 `@` 只读回查

主会话输入 `@`，从“对话”分组顶部选中已有的子会话，可以附带查询范围再发送。发送后只读读取该子会话已有问答和证据，不启动 `agy`、不增加轮次；查询结果此时才进入主会话上下文。

![主会话通过 @ 只读查询 Antigravity standby 子会话](https://raw.githubusercontent.com/americano-h/dsh-antigravity-standby/main/docs/screenshots/antigravity/04-mention-lookup.png)

### 6. 原生交互：卡片、侧栏、队列、停止、调用树

委派卡片、侧边子会话、输入栏、消息队列、停止和续接都沿用 DSH 自身的控件、主题、状态和尺寸。启用 Better Sidebar 后，调用树里只有绑定本插件的子卡显示独立的透明图标；节点详情提供“查看转录”和“在主窗口打开 / 在侧边栏打开”。普通子代理和工作流节点保持原样。

![Better Sidebar 中的 Antigravity standby 调用树](https://raw.githubusercontent.com/americano-h/dsh-antigravity-standby/main/docs/screenshots/antigravity/05-call-tree.png)

### 7. 权限与工作区

子会话默认继承主会话的 DSH 权限。子会话输入栏左下角可以选择「仅可查看」「工作区域内修改」「完全权限」或「自动审查权限」，也可以恢复继承。选项作用于该原生子会话，后续轮次按最新设置处理。自动审查权限取决于 DSH 是否启用了对应的权限预设。

委派权限只作用于本轮。`agy` 请求人工确认时，主会话与子会话共用一张审批卡。卡片显示 CLI 提供的操作范围、审查信息和原始选项。仅可单次允许或拒绝，先提交的有效决定生效。明确只读时强制 Plan 并拒绝非读取或搜索的请求。

当审批被拒后 agy 提前结束且没有返回正文，插件会在原会话中用 `Plan` 补问一次已有结果。补问仍空时，本轮回报 `AGY_PERMISSION_DENIED`。普通空结果继续使用 `EMPTY_FINAL_OUTPUT`。

### 8. 模型与设置页

在 **设置 → Antigravity Standby** 管理启用开关、模型目录、默认模型、默认推理强度、`agy` 可执行文件路径、最大并发进程数和自动唤醒预算。模型目录要求填写唯一的模型 ID 与显示名称，支持编辑、删除、拖动排序和键盘上下移动。子会话输入栏右下角提供 Antigravity 模型选择，左下角提供子会话权限选择。

**Antigravity CLI 执行模式**用于后续轮次，可选 `Default`、`Accept Edits`（默认）、`Auto` 和 `Plan`。`Auto` 依赖当前 CLI 会话支持，由 agy 自行审批部分操作。已验证的 ACP 模式列表没有 Turbo，插件始终以 `agy acp --sandbox` 启动。DSH 子会话权限处理的是 CLI 提交给宿主的审批请求。 [Google CLI 模式](https://antigravity.google/docs/cli/modes)

模型按“子会话显式选择 → 插件默认 → 本机 CLI 配置”解析；目录为空时，默认模型和子会话菜单都只显示“沿用 CLI 配置”。排队消息在入队时固定选择，之后改设置不会影响已排队项。

![Antigravity Standby 设置页的模型目录](https://raw.githubusercontent.com/americano-h/dsh-antigravity-standby/main/docs/screenshots/antigravity/06-settings-models.png)

### 9. 八种界面语言

界面跟随 DSH 通用语言设置，支持中文、英语、德语、西班牙语、法语、日语、葡萄牙语和俄语。模型显示名和固定委派前缀保留原文。禁用插件后暂停新投递，历史记录仍可查看。

## Antigravity Standby 的特性

### 1. 官方 ACP 通道，而不是无头 print 模式

插件调用本机未修改的官方 `agy acp --sandbox`，使用 JSON-RPC 2.0 over stdio。M0 实测显示，`agy --print --input-format stream-json` 在无头模式下存在多个问题：`--mode plan` 失效、受限工具被自动拒权并返回空响应、`--model` 与 `--effort` 参数冲突，以及无效会话被静默新建。ACP 通道直接提供 `session/new`、`session/resume`、`session/set_model`、`session/set_config_option`、`session/set_mode`、`session/request_permission`、`session/cancel` 和真实 `usage`。

### 2. 一个子会话，一个 `conversationId`

首轮建立会话并持久化 `conversationId`；后续轮次和跨重启恢复都用同一 ID 续接。模型和推理强度在同一个 ACP 会话内按轮切换。无法确认投递、会话丢失或权限改变时会明确提示，由你决定下一步，而不是擅自重发。

### 3. 只读轮次的限制

**权限边界**　`agy` 自行执行的动作可能没有审批请求。实测 `1.5.31` 的 Default 曾直接写入工作区旁的临时目录。Plan 加拒批只提供有限的只读约束，无法保证文件系统隔离。需要严格隔离时请使用独立的受限环境。权限为工作区写入时，Auto 会降为 Accept Edits。切换模型后，仅向 CLI 提交当次可用的推理档位。

- 明确只读的任务同时使用 ACP `plan` 和插件侧的审批校验。
- 写入与执行请求按轮次约束和子会话权限处理。需要用户选择的请求会出现在主、子会话。

### 4. 推理档位与并发控制

- 推理强度对齐 `agy` 的 `low`、`medium`、`high`、`xhigh`、`max`，也可选择“沿用 CLI 配置”。
- 最大并发进程数可设为 1–5，默认 3；自动唤醒预算 0–100，默认 5。
- 模型目录支持多个条目，按显示名称选择，提交给 CLI 的是模型 ID。

### 5. 进程树回收

回收时先关闭 `stdin`，再等待进程树退出。

### 6. 与家族其他后端并存

同一个 Profile 可以同时安装 Codex 与 Antigravity。两者使用独立的配置（`antigravity-standby.config.json`）、存储（`plugin-data/antigravity-standby/`）、工具前缀（`outsiders_standby_antigravity_`）、Remote 命名空间（`antigravityStandby`）、Child UUID 前缀和图标；`@` 菜单各有一项，侧栏灰色后端名和调用树图标互不干扰。

### 7. 适用与不适用

- 适合需要代码审查、进程可回收的多轮任务。
- 适合已经在使用 `agy`、希望把它的模型和推理档位带进 DSH 委派流的用户。
- 不适合把 CLI 当作无状态的一次性命令执行器。
- 不适合在 DSH 退出后仍需持续运行的后台任务。

## 安装

### 前置条件

- macOS。
- DSH `0.3.0-rc.2` 或 `0.3.0-rc.3`。
- 本机已安装官方 `agy` CLI，版本不低于 `1.5.30`，并完成登录：

```sh
agy --version
agy acp --login
```

- 从源码构建时，使用 [package.json](package.json) 要求的 Node.js 版本。

### 从 npm 安装

先确认 `dsh --version` 返回 `0.3.0-rc.2` 或 `0.3.0-rc.3`。将 [npm 上的 0.2.1](https://www.npmjs.com/package/dsh-antigravity-standby/v/0.2.1) 安装到 Web Profile，然后启动 DSH Web。

```sh
dsh plugin --profile web add dsh-antigravity-standby@0.2.1 --registry=https://registry.npmjs.org
dsh web
```

### 安装预编译包

下载 [v0.2.1 安装包](https://raw.githubusercontent.com/americano-h/dsh-antigravity-standby/v0.2.1/deploy/dsh-antigravity-standby-0.2.1.tgz) 并保存在固定目录。以下命令从安装包所在目录执行，克隆仓库后可直接在 `deploy/` 中执行。请保留安装包，升级后重启 DSH Web。

```sh
dsh plugin --profile web add "$PWD/dsh-antigravity-standby-0.2.1.tgz"
```

### 从源码构建

在仓库根目录执行。脚本生成 `release/` 安装包并校验 Web Profile 中的宿主端和客户端文件。

```sh
pnpm install --frozen-lockfile
npm run check
npm run install:web
```

### 安装后验证

在 DSH `0.3.0-rc.3` 中，请新建**标准模式**会话进行委派。[内置聊天模式](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/bundle/web-app/presets/chat.patch.yml#L23-L26)仅允许网页搜索和抓取。

1. 打开 **设置 → Antigravity Standby**，确认插件已启用；若 DSH 找不到 CLI，填写 `agy` 的绝对路径。
2. 在主会话选择 **@Antigravity standby**，发送“请只读计算 19 + 22，不修改文件”。主会话应收到 **41**。
3. 打开子会话，追问“再加 9”，应答复 **50**。回到主会话，用 `@` 引用该子会话，可以只读查询已有结果。
4. 在子会话切换权限，核对左下权限与右下模型。触发待审批请求时，确认主、子会话出现相同选项且只需答复一次。
5. 在 **模型目录** 添加模型 ID 与显示名称并保存，即可设为插件默认，或在子会话中单独选择。

### 升级与卸载

升级时把新包安装到同一个 Profile。卸载：

```sh
dsh plugin --profile web remove dsh-antigravity-standby
```

升级时保留原有 Profile 和本机 CLI 会话数据。

## DSH 版本适配

| 项目 | 要求 |
| --- | --- |
| DSH | `0.3.0-rc.2` / `0.3.0-rc.3` |
| Node.js | `^24.22.3` 或 `>=26.13.1`（源码构建与检查） |
| Antigravity CLI | 本机官方 `agy >= 1.5.30`，并已登录；可在设置页指定绝对路径 |
| 平台 | macOS；DSH Web 实测 |
| 插件版本 | `0.2.1` |

当前包只声明 DSH `0.3.0-rc.2` 或 `0.3.0-rc.3`，未列出的版本不保证可用。升级 DSH 后，先按“安装后验证”跑一遍委派、续问和 `@` 回查，再用于正式任务。

## 已知限制

- 需要本机 `agy` 保持可用并已登录；认证、额度和模型可用性由 Antigravity 侧决定。
- 自动化联调覆盖 macOS DSH Web 的部分场景，仍需真人验收。
- DSH 退出后不会继续运行 CLI 轮次；不提供托管服务、多机同步或接管 DSH 之外的 Antigravity 会话。
- `agy` 的对话历史由本机 CLI 保存；清理本地数据会导致旧子会话无法续接。
- 本版验证范围为隔离 Web Profile，未验证 Desktop。

## 反馈与链接

- [GitHub 仓库](https://github.com/americano-h/dsh-antigravity-standby)
- [问题反馈](https://github.com/americano-h/dsh-antigravity-standby/issues)
- 源码、构建脚本、宿主配置、语言文件和依赖锁文件都在仓库中。
