# TUI 单进程运行时，第一版不做遥测传输

系统以终端界面程序运行：一个 Node 进程驱动执行循环，用 Ink（React for CLI）渲染，支持 Markdown 与代码高亮；数学公式用 KaTeX 转 Unicode 近似排版，不采用需要图形协议（Kitty/iTerm2）的图片方案。原始文档里的会话接入层与 WebSocket 遥测流在第一阶段不做——没有常驻服务，就没有可被订阅的遥测通道。遥测退化为进程内事件（`runtime.on('attempt')` 之类），由 TUI 与轨迹日志消费。多会话管理由会话日志承担，不在同一进程里开多个窗口。

_Status_: accepted
_Considered Options_: 本地 HTTP/WS 服务 + 前端面板（第一阶段不做）；纯 CLI（无法渲染 Markdown 与 LaTeX）；OpenTUI（依赖 Zig 构建，尚不稳定）。
