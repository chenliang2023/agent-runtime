# Agent Runtime 架构设计（重构版 v2）

> 替换原《Agent Runtime 自愈与动态路由架构设计文档》与 v1 的 MVP 版本。术语见 `CONTEXT.md`，决策依据见 `docs/adr/0001`–`0012`，迭代计划见 `docs/iterations.md`。

## 1. 形态与范围

**形态**：本地运行的终端程序（TUI），单进程。用户在一个终端会话里与运行时对话；运行时驱动模型循环、执行工具、把过程渲染成 Markdown 与公式，直到模型给出最终回复或用户退出。

**模型**：DeepSeek，OpenAI 兼容接口（`deepseek-chat`，function calling + 流式输出，128K 上下文）。模型访问收在一层薄接口后，换模型只改实现。

**技术栈**

| 关注点 | 选型 | 理由 |
| --- | --- | --- |
| 运行时 | Node.js + TypeScript | 类型即契约，与原文档 TS 状态模型一致 |
| 包管理 | pnpm | 快、省磁盘 |
| 参数校验 | `ajv`（JSON Schema） | 与喂给模型的 schema 同一份 |
| 模型调用 | `openai` SDK，baseURL 指向 DeepSeek | OpenAI 兼容，少写适配 |
| TUI | `ink`（React for CLI）+ `ink-text-input`/`ink-spinner` | Claude Code、Copilot CLI 同款；组件化，含流式渲染 |
| Markdown | `marked` 解析 + 终端 ANSI 渲染（如 `markdansi`） | 标题、列表、代码块、表格 |
| 代码高亮 | `shiki` 或 `cli-highlight` | 代码块可读 |
| 数学公式 | `KaTeX` 解析 + Unicode 近似排版 | 纯终端可显示，不依赖 Kitty/iTerm2 图形协议；不追求像素级排版 |
| CLI 子命令 | `commander` | 与 TUI 共存的第二入口 |
| 经验库 / 状态锚点 | 本地 JSON 文件 | 条目少，不引数据库 |
| 会话日志 / 轨迹日志 | 只追加 JSONL 文件 | 见第 7 节 |
| 配置与密钥 | `DEEPSEEK_API_KEY` 环境变量 | 不把密钥写进仓库 |

**范围**

- 第一阶段不做：WebSocket 遥测、多窗口服务形态、动态 Prompt 路由（ADR-0006）。
- 必须做：分层压缩 L1–L4、多会话管理（JSONL）、异常处理与 trace/执行日志、至少 3 个工具 + 注册机制、TUI 渲染。

## 2. 分层

```text
+-------------------------------------------------------------+
|  TUI / CLI 层 (tui/, cli/)                                  |
|  Ink 渲染（Markdown / 代码 / 公式）· 输入 · 子命令           |
+-------------------------------------------------------------+
                              |  事件 / 用户输入
                              v
+-------------------------------------------------------------+
|  运行时层 (runtime/)                                        |
|  Prompt 装配 → 决策调用 → 工具分发 → 结果评估 → 状态演进      |
|            ^                            |                   |
|            +---- 自愈：修复调用 + 额度 ---+                   |
|  上下文管理：L1 外溢 · L2 微压缩 · L3 压缩 · L4 锚点          |
+-------------------------------------------------------------+
        |                       |                   |
        v                       v                   v
+-----------------+   +-----------------+   +--------------------+
| 工具层 (tools/)  |   | 经验层 (exp/)    |   | 持久化 (store/)     |
| Registry · ajv  |   | 经验库 · 晋升    |   | 会话日志 JSONL      |
| 只读/变更 · 检查点 |   | 降级 · 注入      |   | 轨迹日志 · 外溢文件   |
+-----------------+   +-----------------+   +--------------------+
```

依赖只向下。运行时通过注入的 `onEvent` 发事件，不知道谁在消费；TUI 和轨迹日志都是订阅者。

## 3. 执行循环

每次用户消息一个回合（Turn），每回合：

1. **装配上下文**：静态底座（全局提示词 + 项目提示词）+ 可注入经验 + 背景摘要 + 状态锚点 + 保留窗口原文 + 近期工具结果。
2. **决策调用**：模型返回工具调用或最终回复；流式输出经事件推给 TUI。
3. **工具执行**：`ajv` 校验 → 分类（只读 / 变更）→ 变更工具先记检查点 → 执行 → 结果过 L1 外溢 → 记为一次尝试 → 摘要进 `toolHistory`。
4. **失败处理**：见第 4 节；处理结果交回模型评估，继续下一轮。
5. **每次装配前检查水位**：L2 / L3 的触发点（见第 6 节）。

事件：`turn.start`、`model.delta`、`attempt.start`、`attempt.end`、`repair.start`、`approval.requested`、`approval.decided`、`spill`、`prune`、`compaction`、`anchor`、`experience.injected`、`experience.updated`、`circuit.open`、`turn.end`。

## 4. 失败处理与自愈（ADR-0002 / 0003 / 0004 / 0011）

| 失败位置 | 处理 |
| --- | --- |
| 执行前：Schema 校验失败、参数类型/必填错误 | 不执行；进入自愈 |
| 参数合法但取值越界（行号超长、日期不存在、索引超界） | 计入自愈；工具错误必须带可重写的建议（有效范围、候选） |
| 只读工具执行失败（超时、IO、临时错误） | 允许带唯一请求标识重试；计入额度 |
| 变更工具执行失败 | 不自动重试、不自动回滚；保留检查点，把结构化错误交回模型，或转交用户 |

**额度**：作用域 回合 × 参数指纹，同指纹每回合最多自愈 3 次；会话总上限 20。`maxRetries` 在策略配置里，不在会话状态里。

**自愈流程**：发起一次独立修复调用（只输出新参数，不写进主消息历史）；成功则重新执行（新尝试），失败计一次额度；额度用尽熔断，保留现场，回到模型或用户；本次失败模式写入或更新经验库。

**结构化工具错误**：`{ code, message, retryable, hint?, validRange? }`，是自愈与经验提炼共同输入。

## 5. 经验库（ADR-0005）

- **键**：`projectId` + 工具名 + 归一化失败模式；规则匹配，不用 embedding。
- **生成**：校验类失败由代码模板生成；语义类失败才让模型提炼一句规避规则。
- **状态**：`recorded` → 同一失败模式出现在至少 2 个不同会话 → `injectable`；带着该经验仍命中同一失败模式 → 退回 `recorded`。
- **注入**：每回合装配上下文时按项目与工具取 `injectable` 条目，附在系统提示词末尾，条数设上限。
- **存储**：`.agent/experience.json`，字段 `id / projectId / toolName / errorPattern / avoidanceRule / status / hitCount / seenSessions / lastSeen`。

## 6. 上下文压缩 L1–L4（ADR-0009）

```text
水位：0 ─── 正常 ─── 50% ─── L2 微压缩 ─── ~75% ─── L3 压缩 ─── 100%
              L1：每次工具返回（与水位无关）
              L4：L3 压缩之后 / 恢复会话时
              window = 128K，outputReserve = 8K，可用 = window - outputReserve
```

| 级别 | 触发 | 调 LLM | 做什么 |
| --- | --- | --- | --- |
| L1 外溢 | 每次工具返回 | 否 | 输出超预算时保留头部 + 尾部关键报错，完整内容落盘，返回路径 |
| L2 微压缩 | 中水位（可用量 55%–75%） | 否 | 把保留窗口之外的大 `tool_result` 换成一行占位符 |
| L3 压缩 | 高水位（可用量 ≥ 75%，且已留输出预留） | 是 | 把保留窗口之外的历史按固定模板压成背景摘要 |
| L4 锚点 | L3 之后、恢复会话时 | 否 | 重注磁盘状态：待办、计划、关键决定、`git status` |

**L1 细节**：在工具返回边界统一处理，与具体工具无关；默认预算 4000 字符（可按工具配置），超出后写 `.agent/spill/<sessionId>/<attemptId>.txt`，模型看到 `spillPath` 与头尾摘录。

**L2 细节**：只动保留窗口之前的 tool 消息，占位符形如 `[已读取 src/a.ts，480 行；内容已折叠，如需请重读]`；只读工具的结果可按 `spillPath`/重读恢复，变更工具的结果不折叠。

**L3 细节**：压缩输入 = 当前背景摘要 + 待压缩区间消息（含 `toolHistory` 摘要），按固定模板产出新摘要（保留“目标、已完成、关键决定、待办、涉及文件、未决问题”）；产出作为 `compaction` 事件追加到会话日志；保留最近 K=3 个回合原文。

**L4 细节**：锚点写盘在 `.agent/anchors/`（`todo.json`、`plan.md`、`decisions.md`），压缩后与恢复时重注；`git status --short` 与 `git diff --stat` 由运行时自动执行采集，非 git 仓库跳过。锚点作为系统消息注入，不占用户消息区。

**Token 计数**：估算函数（中英文字符系数）用于水位；后续可换 DeepSeek 的 usage 回填校正。

## 7. 会话日志与多会话管理（ADR-0010）

**只追加 JSONL**，每行一条事件，字段 `type` 与单调 `seq`：

```text
session.start   { sessionId, projectId, createdAt, model }
turn.start      { turn }
message.user    { turn, content }
message.assistant { turn, content, toolCalls? }
attempt.start   { attemptId, turn, toolName, args }
attempt.end     { attemptId, status, summary, durationMs, spillPath? }
repair.start / repair.end { attemptId, ... }
experience.injection { ids }
experience.updated   { id, status, ... }
prune           { attemptIds }
compaction      { seq, baseSummary, replayFromSeq }
anchor          { key, value }
turn.end        { turn }
session.end     {}
```

**目录布局**（项目根下 `.agent/`，加入 `.gitignore`）：

```text
.agent/
  sessions/<sessionId>.jsonl      会话日志（真相来源）
  traces/<sessionId>.trace.jsonl  轨迹日志（耗时、错误、堆栈）
  spill/<sessionId>/*.txt         L1 外溢文件
  anchors/                        L4 锚点
  experience.json                 经验库
```

**恢复（Resume）**：读会话日志，从最后一个 `compaction` 事件的 `replayFromSeq` 之后开始重放，之前的历史以 `baseSummary` 代替；旧事件不改写，原始内容仍在文件里，需要时可查。**多会话** = 磁盘上有多个 `sessions/<id>.jsonl`，TUI 一次打开一个，`agent sessions` 列出，`agent resume <id>` 打开。

**破坏性规则**：只有执行成功或明确失败的工具调用才写 `attempt.end`；进程崩溃导致缺失的 `attempt.end` 在重放时标记为 `interrupted`，不计入额度。

## 8. 状态模型

```typescript
type ToolKind = 'readonly' | 'mutating';

interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema，校验与模型共用
  kind: ToolKind;
  risk: 'read' | 'write' | 'exec';   // 审批阶梯的风险等级（ADR-0012）
  outputBudget?: number;             // L1 预算，默认 4000 字符
}

interface ToolResult {
  ok: boolean;
  summary: string;                   // 进 toolHistory 的一行摘要
  content?: string;                  // 可能已被 L1 外溢
  spillPath?: string;
  error?: { code: string; message: string; retryable: boolean; hint?: string; validRange?: string };
}

interface ToolCallSummary { toolName: string; status: 'success' | 'failed' | 'interrupted' | 'circuit_open'; abstractResult: string; timestamp: number; }

interface Checkpoint { turn: number; toolName: string; args: unknown; }

interface ExperienceEntry {
  id: string; projectId: string; toolName?: string;
  errorPattern: string; avoidanceRule: string;
  status: 'recorded' | 'injectable';
  hitCount: number; seenSessions: string[]; lastSeen: number;
}

interface SessionState {
  sessionId: string; projectId: string;
  globalPrompt: string; projectPrompt: string;
  globalSummary: string;                 // 背景摘要（L3）
  recentMessages: Array<{ role: 'user' | 'assistant' | 'tool'; content: string }>;
  toolHistory: ToolCallSummary[];
  checkpoints: Checkpoint[];
  retry: { turn: number; perFingerprint: Record<string, number>; sessionTotal: number };
  injectedExperiences: ExperienceEntry[];
  anchors: Record<string, string>;       // L4 锚点快照
  lastCompactionSeq: number;             // 重放起点
}

interface RuntimePolicy {
  maxRetriesPerFingerprint: 3;
  maxRetriesPerSession: 20;
  windowTokens: 128_000;
  outputReserveTokens: 8_000;
  pruneWatermark: 0.55;
  compactionWatermark: 0.75;
  keepTurns: 3;
  defaultOutputBudget: 4_000;
  maxInjectedExperiences: 5;
  approvalLevel: 'read-only' | 'ask' | 'auto-edit' | 'full-auto'; // 默认 ask
}
```

## 9. 工具与审批（ADR-0008 / ADR-0012）

注册机制：`registerTool({ name, description, parameters, kind, handler })`，同一份 Schema 喂模型并做 `ajv` 校验；启动时注册内置工具。

| 工具 | 类别 | 说明 |
| --- | --- | --- |
| `calculator` | 只读 | 算术表达式求值；risk=`read` |
| `search` | 只读 | 检索；第一版可返回 mock 结果，接口留出换真实检索的缝 |
| `read_docs` | 只读 | 读项目内文档片段 |
| `todo` | 变更（写锚点） | 读写待办清单，存 `.agent/anchors/todo.json`，同时是 L4 锚点；risk=`write` |
| `weather` | 只读 | 天气查询，mock 数据 |

只读工具失败可重试，`todo` 失败交回模型。后续真实文件/命令工具（read_file、grep、shell）走同一注册机制，L1 预算按工具配置。

### 审批阶梯（ADR-0012）

工具注册时声明风险等级 `risk`：`read`（只读）、`write`（写文件/写锚点）、`exec`（执行命令）。运行时按 **审批级别 × 风险等级** 决定 自动 / 询问 / 拒绝：

| 级别 | read | write | exec |
| --- | --- | --- | --- |
| `read-only` | 自动 | 拒绝 | 拒绝 |
| `ask`（默认） | 自动 | 询问 | 询问 |
| `auto-edit` | 自动 | 自动 | 询问 |
| `full-auto` | 自动 | 自动 | 自动（命中危险命令模式仍询问） |

- 询问在 TUI 里弹出：**允许一次** / **本次会话总是允许**（按工具名记忆）/ **拒绝**；
- 非交互的 `run` 子命令没有确认渠道，询问一律视为拒绝，除非显式传 `--approval <level>` 或 `--yes`；
- 拒绝以结构化错误 `permission_denied`（`retryable: false`）交回模型，**不计入重试额度、不触发自愈**；
- 审批决定写入会话日志（`approval.requested` / `approval.decided`），重放时直接复用，不再询问；挂起的审批在重放时标记 `interrupted`；
- 会话内可用 `/approval` 命令切换档位；`full-auto` 无沙箱时对 `rm -rf`、`git push --force` 一类危险模式仍询问。

## 10. 迭代路线（ADR-0008）

四个迭代，每个以可演示出口收尾；详见 `docs/iterations.md`。

| 迭代 | 主题 | 出口 |
| --- | --- | --- |
| P1 | 骨架 + 基础循环 | `pnpm dev` 能完成一次工具调用并回答；基本异常不崩 |
| P2 | 自愈 + 长上下文 | 错误参数被自愈；超长输出落盘；长对话触发 L3 且有摘要 |
| P3 | TUI + 经验 + 多会话 | Markdown/公式可读；经验跨会话晋升并注入；`resume` 恢复会话 |
| P4 | 健壮性 + trace + 工具补全 | 异常注入测试通过；`trace` 可查每次尝试；5 个工具齐全 |

## 11. 与原文档的差异

| 原设计 | 现设计 | ADR |
| --- | --- | --- |
| 三层含接入层、WebSocket 遥测、多窗口 | TUI 单进程，事件出口，遥测第一阶段不做 | 0001 |
| 状态快照回滚 / 补偿 | 按失败位置与工具类别三档 | 0002 |
| 错误回主历史让模型重写 | 独立修复调用，主历史只留摘要 | 0003 |
| `SessionState.retryCount` 全局 | 回合 × 参数指纹 + 会话总上限 | 0004 |
| “一次失败，长期免疫” | 跨两会话晋升，命中失败降级 | 0005 |
| 动态 Prompt 路由 | 推迟 | 0006 |
| 上下文压缩单一定义 | L1–L4 分层 | 0009 |
| 未涉及多会话持久化 | 只追加 JSONL + 重放恢复 | 0010 |
| 未涉及工具确认 | 四级审批阶梯（read-only / ask / auto-edit / full-auto），按风险等级决定自动、询问或拒绝 | 0012 |
