# 保留 CLI 子命令作为 TUI 之外的第二入口

Phase 1 用纯 CLI 验证循环，Phase 3 TUI 接管交互；但 `experience`、`trace`、会话列表等子命令保留为普通命令，供脚本与调试使用，且与 TUI 共用同一个运行时。这避免 TUI 成为唯一入口、做自动化时无处下手，也避免两套入口各写一套运行时逻辑。

_Status_: accepted
