# 迭代计划

三期迭代（ADR-0008）。每个迭代结束时系统可演示、可验证；迭代内不拆阶段。

## R1 可运行闭环

**交付**

- pnpm + TypeScript 工程骨架；`.env` 读取 `DEEPSEEK_API_KEY`；`RuntimePolicy` 默认值。
- 模型接口薄层（DeepSeek / OpenAI 兼容，function calling，流式）。
- 工具注册机制（名称 + 描述 + 参数 Schema + `kind` + `risk`）；`ajv` 校验。
- 工具：`calculator`、`search`（mock）、`read_docs`、`todo`、`weather`（mock）。
- 四步执行循环（装配 → 决策 → 执行 → 评估）+ `toolHistory` 摘要。
- 基本异常处理：工具异常捕获为结构化错误；模型 API 失败重试一次。
- 轨迹日志骨架：`traces/<sessionId>.trace.jsonl`（耗时、状态、错误）。
- Ink TUI 最小版：输入框、消息流、spinner、状态行（模型、水位、当前工具）。
- Markdown 渲染（标题/列表/代码块/表格）、代码高亮、KaTeX → Unicode 公式渲染。
- `agent run` 纯 CLI 入口（非交互模式，`--approval` / `--yes` 标志）。

**验收**：TUI 里输入“3*(4+5) 等于多少”能调 `calculator` 并回答；回答含代码块与数学公式可读；传错参数不崩溃、错误可读；`trace` 文件有尝试记录；`agent run` 可脚本化调用。

## R2 自愈、长上下文与审批

**交付**

- 失败三档分类；越界错误计入自愈；`ToolResult.error` 带 `hint`/`validRange`。
- 独立修复调用；额度（回合 × 指纹 3 次、会话总 20）；熔断。
- Token 估算与水位计算。
- L1 外溢（工具返回边界，落盘 `spill/`，返回路径）。
- L2 微压缩（中水位，只折叠保留窗口之外的大 tool 结果）。
- L3 压缩（高水位，固定模板摘要，保留最近 3 回合原文，产出 `compaction` 事件）。
- L4 锚点（`todo.json`、`plan.md`、`decisions.md` + git 状态，压缩后与恢复时重注）。
- 审批阶梯（ADR-0012）：四级档位、TUI 确认弹窗（允许一次 / 本会话总是允许 / 拒绝）、`/approval` 切换、拒绝 → `permission_denied`。
- 流式输出渲染。

**验收**：故意传错参数触发一次自愈并成功；构造超长工具输出，模型只看到摘要与路径且水位下降；长对话在 75% 水位触发 L3，摘要含目标/已完成/待办；压缩后重注锚点与 git 状态；`ask` 档下调用 `todo` 弹确认并可选择“总是允许”，拒绝后模型收到 `permission_denied` 且不计额度。

## R3 经验、多会话与健壮性

**交付**

- 经验库：写入、规则检索、注入上限、晋升（跨两个会话）、降级、`experience` 子命令（list / clear）。
- 会话日志：只追加 JSONL；重放恢复；`agent sessions` 列出、`agent resume <id>` 打开。
- Ctrl+C 中断处理：当前尝试标记 `interrupted`，会话可恢复。
- 完整 trace/执行日志：`agent trace <sessionId>` / `tail`，按尝试列出耗时、状态、错误、修复次数；日志轮转策略。
- 异常注入测试集（错误参数、越界、超时、API 失败、进程中断、审批拒绝与挂起审批重放）。
- 水位与阈值可在配置里调；`RuntimePolicy` 默认值写入文档。

**验收**：同一失败模式在两个会话出现后晋升并在下一会话被注入；退出后 `resume` 恢复会话，历史与 `toolHistory` 一致；`trace` 能定位每次尝试；异常注入测试全部通过；中断后会话可恢复。
