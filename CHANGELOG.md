# Antigravity Standby 版本记录

## 0.1.3 · 2026-12-03

- 设置页可为后续轮次选择 Antigravity CLI 的 Default、Accept Edits、Auto 或 Plan 执行模式。
- 原生子会话默认继承主会话的 DSH 权限。子会话输入栏左下角可改权限，右下角可选 Antigravity 模型。
- 主、子会话共享待审批请求。保留 CLI 提供的全部选项名称、标识和顺序，第一笔选择生效。
- 审批被拒并导致空回报时，在原会话最多补问一次已有结论。仍无正文时回报 `AGY_PERMISSION_DENIED`。

## 0.1.2 · 2026-12-03（未单独发布，修复随 0.1.3 交付）

- 修复 agy 续问只返回 `⚠ NOT_FOUND (code 404): Requested entity was not found.` 时误报完成的问题。此时回报 `failed` 和 `AGY_UPSTREAM_NOT_FOUND`，保留会话和已有用量。
- 区分工具失败与整轮失败。工具失败后继续接收轮次事件，agy 后续成功交付的回答仍可正常回报。
- 区分 ACP 的正常结束、token 上限、请求次数上限、拒绝和取消。整轮失败时保留已收到的部分正文。
- 对正常结束但无正文的轮次，最多补问一次已有信息的总结。仍无正文时回报 `EMPTY_FINAL_OUTPUT`。

## 0.1.1 · 2026-11-30

- 修复 Standby 桥接在异常结束后可能持续等待的问题，更新中英文使用说明。

## 0.1.0 · 2026-11-29

- 发布首个正式版本，支持原生子会话、同一 agy 会话续接、按轮回报和隔离 Web Profile 安装。
