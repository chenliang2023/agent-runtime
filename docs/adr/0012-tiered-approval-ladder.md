# 审批采用四级阶梯，按工具风险等级映射为自动/询问/拒绝

参考 Codex CLI（suggest / auto-edit / full-auto）与 Claude Code（default / acceptEdits / plan / bypassPermissions）的阶梯式确认，定义四档审批级别，工具在注册表里声明风险等级（`read` / `write` / `exec`），运行时按 级别 × 等级 决定 自动执行 / 询问 / 拒绝：

| 级别 | read | write | exec |
| --- | --- | --- | --- |
| `read-only` | 自动 | 拒绝 | 拒绝 |
| `ask`（默认） | 自动 | 询问 | 询问 |
| `auto-edit` | 自动 | 自动 | 询问 |
| `full-auto` | 自动 | 自动 | 自动（命中危险命令模式仍询问） |

`ask` 时 TUI 弹确认（允许一次 / 本次会话总是允许 / 拒绝），非交互的 `run` 模式无确认渠道，默认拒绝除非显式 `--approval` 或 `--yes`。拒绝作为结构化错误 `permission_denied`（`retryable: false`）交回模型，不计入重试额度，也不触发自愈。审批决定写入会话日志（`approval.requested` / `approval.decided`），重放时直接读取、不再询问；缺失决定的挂起审批在重放时标记 `interrupted`。默认档位取 `ask`，由用户显式提升；`full-auto` 没有沙箱时仍对 `rm -rf`、`git push --force` 一类危险模式询问。

_Status_: accepted
_Considered Options_: 每条变更工具都询问（体验重、无阶梯）；全自动无审批（危险）；外部服务端审批（第一阶段无服务端）。
