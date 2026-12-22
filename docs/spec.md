## Problem Statement

想在一个本地终端里使用自己可控的 Coding Agent 运行时，但现有方案要么不能从失败中学习（同样的参数错误反复犯），要么上下文一长就丢目标，要么把整个对话窗口当作唯一记忆、重启即失忆。用户需要一个能演示、可验证、分三期交付的 TUI Coding Agent 运行时：工具调用失败能受控自愈，失败经验能沉淀并跨会话复用，长任务用分层压缩保持连贯，会话可恢复，工具确认有清晰的审批阶梯。

## Solution

一个本地运行的单进程 Node.js + TypeScript TUI 程序：用 Ink 渲染 Markdown 与 KaTeX→Unicode 公式；DeepSeek（OpenAI 兼容接口）驱动四步执行循环；工具通过注册机制声明名称、描述、参数 Schema、只读/变更类别与风险等级；失败按三档处理并进入独立修复调用；上下文按水位做 L1 外溢、L2 微压缩、L3 压缩、L4 状态锚点；会话事件以只追加 JSONL 落盘并可重放恢复；失败经验以规则键存库、跨两个会话才晋升注入、命中失败即降级；审批按四级阶梯决定工具的自动 / 询问 / 拒绝。三个迭代（R1–R3）交付，每期有可演示出口。

## User Stories

1. 作为终端用户，我想在 TUI 里输入问题并看到流式回答，以便交互自然。
2. 作为终端用户，我想看到 Markdown 标题、列表、代码块和表格渲染出来，以便阅读回答。
3. 作为终端用户，我想数学公式以 Unicode 近似排版显示，以便在纯终端里看懂公式。
4. 作为终端用户，我想看到 spinner 和状态行（模型、上下文水位、当前工具），以便知道运行状态。
5. 作为终端用户，我想模型能自主决定调用工具，以便完成计算、检索、查文档、记待办、查天气。
6. 作为开发者，我想用 `agent run` 非交互地跑一次任务，以便脚本化和自动化。
7. 作为开发者，我想工具调用参数先经 JSON Schema 校验，以便错误在调用前被拦截。
8. 作为终端用户，我想工具出错时不要崩溃，而是得到可读的结构化错误，以便继续对话。
9. 作为终端用户，我想传错参数时系统自动修复并重试成功，以便少手动纠正。
10. 作为终端用户，我想重试有次数上限并且会熔断，以便不会无限循环烧钱。
11. 作为终端用户，我想只读工具失败可重试、变更工具失败不自动重试，以便副作用可控。
12. 作为终端用户，我想参数合法但越界的错误（行号超长、日期不存在）也能被自愈，以便不只覆盖类型错误。
13. 作为终端用户，我想超长工具输出只保留头尾并落盘路径，以便窗口不被日志撑爆。
14. 作为终端用户，我想旧的大工具结果被折叠成占位符，以便保留主线并省 token。
15. 作为终端用户，我想上下文到高水位时较早历史被压成背景摘要并保留最近几回合原文，以便长任务不丢目标。
16. 作为终端用户，我想压缩后重新注入待办、计划、关键决定和 git 状态，以便压完不忘记改过哪。
17. 作为终端用户，我想压缩后摘要包含目标、已完成、关键决定、待办、涉及文件、未决问题，以便背景可读。
18. 作为审查者，我想会话事件以只追加 JSONL 落盘，以便可审计、可回放。
19. 作为终端用户，我想退出后能列出会话并恢复某个会话继续聊，以便不丢历史。
20. 作为终端用户，我想恢复会话时从最后一次压缩之后重放，以便状态与压缩边界一致。
21. 作为终端用户，我想同一失败模式跨两个会话才晋升为可注入经验，以便不把偶然错误长期钉进 Prompt。
22. 作为终端用户，我想带着某条经验仍失败时该经验被降级，以便错误规则不会一直误导。
23. 作为终端用户，我想经验注入有条数上限，以便经验本身不挤占上下文。
24. 作为终端用户，我想用 `experience list/clear` 查看和清理经验库，以便可控。
25. 作为终端用户，我想用 `sessions` 列出会话、`resume <id>` 恢复、`trace <id>` 查看每次尝试，以便排障。
26. 作为终端用户，我想会话内用 `/approval` 切换审批档位，以便随信任度调整。
27. 作为终端用户，我想 ask 档下调用变更工具时弹出“允许一次 / 本次会话总是允许 / 拒绝”，以便把危险操作握在手里。
28. 作为终端用户，我想拒绝后模型收到 `permission_denied` 且不计额、不触发自愈，以便拒绝不被当作待修复错误。
29. 作为终端用户，我想审批决定写入会话日志、恢复时复用，以便重开不再重复问。
30. 作为终端用户，我想 Ctrl+C 中断的尝试标记为 `interrupted` 且会话仍可恢复，以便中断安全。
31. 作为开发者，我想每次尝试的耗时、状态、错误、修复次数写入轨迹日志，以便定位问题。
32. 作为开发者，我想阈值与 `RuntimePolicy` 默认值可配置，以便按环境调整。
33. 作为开发者，我想异常注入测试集覆盖错误参数、越界、超时、API 失败、中断、审批拒绝与挂起重放，以便回归有底。

## Implementation Decisions

- **形态**：本地单进程 TUI 终端程序；不引入 WebSocket 遥测、多窗口服务形态（ADR-0001）。
- **模型**：DeepSeek OpenAI 兼容接口，薄接口封装，可换实现。
- **技术栈**：Node.js + TypeScript、pnpm、ajv、openai SDK、ink 及输入/spinner 组件、marked + 终端 ANSI 渲染、shiki 或 cli-highlight、KaTeX→Unicode、commander、本地 JSON 文件与只追加 JSONL。
- **分层与依赖方向**：TUI/CLI → 运行时 →（工具层、经验层、持久化层）；运行时通过注入 `onEvent` 发事件，不知道消费者。
- **四步循环**：装配上下文 → 决策调用 → 工具执行（校验、分类、检查点、执行、L1 外溢、记尝试、摘要）→ 失败处理 → 每回合检查水位。
- **失败三档**（ADR-0002/0011）：执行前失败进入自愈；只读工具失败可带唯一请求标识重试；变更工具失败不自动重试、不回滚，保留检查点交回模型或用户；参数合法但越界也计入自愈。
- **自愈**（ADR-0003/0004）：独立修复调用，只输出新参数，不写主消息历史；额度作用域为回合 × 参数指纹 3 次、会话总上限 20；`maxRetries` 属策略配置；熔断后保留现场。
- **经验库**（ADR-0005）：键为 `projectId` + 工具名 + 归一化失败模式；规则匹配不用 embedding；校验类失败模板生成，语义类才用模型提炼；`recorded` → 跨两个会话 → `injectable`，命中失败降级；注入条数上限。
- **压缩 L1–L4**（ADR-0009）：L1 工具返回边界外溢（默认预算 4000 字符，写 `spill/<sessionId>/<attemptId>.txt` 返回路径）；L2 中水位只折叠保留窗口之外的大 tool 结果；L3 高水位按固定模板压缩并保留最近 3 回合原文；L4 压缩后与恢复时重注 `todo.json`、`plan.md`、`decisions.md` 与 git 状态。水位以 128K 窗口减 8K 输出预留，默认 55%/75% 触发。
- **会话与多会话**（ADR-0010）：只追加 JSONL，`type` + 单调 `seq`；事件含 `session.start`、`turn.start`、`message.user`、`message.assistant`、`attempt.start`、`attempt.end`、`repair.start/end`、`approval.requested/decided`、`experience.injection`、`experience.updated`、`prune`、`compaction`、`anchor`、`turn.end`、`session.end`；`.agent/` 目录布局（sessions、traces、spill、anchors、experience.json）；恢复从最后一次 `compaction` 的 `replayFromSeq` 重放。
- **审批阶梯**（ADR-0012）：工具声明 `risk: read | write | exec`；级别 `read-only` / `ask`（默认） / `auto-edit` / `full-auto` 按表决定自动、询问或拒绝；拒绝以 `permission_denied`（`retryable: false`）交回，不计额不触发自愈；`run` 子命令无确认渠道默认拒绝除非 `--approval`/`--yes`。
- **工具**（ADR-0008）：`registerTool` 注册名称、描述、参数 Schema、`kind`、`risk`、`outputBudget`；内置 `calculator`、`search`（mock）、`read_docs`、`todo`（写锚点，risk=write）、`weather`（mock）。
- **状态形状**：`SessionState` 含 `globalSummary`、`recentMessages`、`toolHistory`、`checkpoints`、`retry { turn, perFingerprint, sessionTotal }`、`injectedExperiences`、`anchors`、`lastCompactionSeq`；`RuntimePolicy` 含 `maxRetriesPerFingerprint=3`、`maxRetriesPerSession=20`、`windowTokens=128000`、`outputReserveTokens=8000`、`pruneWatermark=0.55`、`compactionWatermark=0.75`、`keepTurns=3`、`defaultOutputBudget=4000`、`maxInjectedExperiences=5`、`approvalLevel='ask'`。
- **动态 Prompt 路由**：本期不做（ADR-0006）。
- **迭代**：R1 可运行闭环、R2 自愈/长上下文/审批、R3 经验/多会话/健壮性（ADR-0008）。

## Testing Decisions

- **好测试只测外部行为**：经最高接缝观察输入与输出、事件流与落盘文件，不测内部函数或实现细节。
- **接缝一：运行时回合边界**。测试构造 Runtime（注入假模型、真工具注册表、自动审批应答、事件订阅），通过“输入一条用户消息 / 恢复一个会话”驱动，断言：回答内容、发了哪些事件、`.agent/` 下的会话日志与轨迹记录、经验库状态、水位与压缩产出。循环、自愈、压缩、经验、会话日志、恢复都从这一接缝测。
- **接缝二：渲染纯函数**。Markdown、公式、事件→终端文本的渲染函数直接单测（输入字符串/事件，输出文本片段），不启动 TUI。
- **不单测**：Ink 组件与 CLI 解析是薄壳，只做接线，不写组件测试。
- **测试模块**：runtime（回合循环、自愈、压缩、经验、会话与恢复）、tools（注册与校验、5 个工具行为）、render（Markdown/公式/事件渲染）。
- **先例**：仓库目前无既有测试可参考；接缝与命名在首个测试落地时定，后续沿用以保持一致。

## Out of Scope

- WebSocket 遥测与多窗口服务形态（第一阶段不做）。
- 动态 Prompt 路由。
- 真实网络检索与真实天气数据（`search`/`weather` 为 mock；接口留缝）。
- 通用状态快照回滚或自动补偿。
- 图形协议（Kitty/iTerm2）的像素级公式渲染。
- 沙箱与真实 shell 执行工具（后续版本）。
- 把 spec 拆成 tickets 与具体实现（下一阶段 `to-tickets`、`implement`）。

## Further Notes

- 术语以 `CONTEXT.md` 为准，冲突时以术语表为准。
- 决策依据见 `docs/adr/0001`–`0012`；迭代见 `docs/iterations.md`。
- 仓库当前处于设计文档阶段，尚未授权写代码；`workflow-state.md` 与 `execution_authorized` 尚未建立，实现前需走项目 gate。
- 仍待后续 grill 定的小点：L2/L3 具体阈值、L3 摘要模板字段、KaTeX→Unicode 的分式/矩阵排版精度、`todo` 在 R1 无审批界面时的行为约定（P1 用 `--yes`/非交互即拒绝，P3 换成审批阶梯）。
