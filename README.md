# Agent Runtime

从零实现的本地终端 Coding Agent 运行时（Node.js + TypeScript），**不依赖 LangGraph / OpenHands / OpenClaw / PI 等任何现成 Agent 框架**。提供全屏 Ink TUI 与 CLI 双入口、可注册工具与 JSON Schema 校验、多会话隔离与 JSONL 重放恢复、失败自愈与熔断、L1–L4 分层上下文压缩、跨会话避坑经验库，以及完整轨迹观测日志。

- **代码仓库**：<https://github.com/chenliang2023/agent-runtime>
- **AI Prompt 与问题解决记录**：[docs/ai-prompts-and-troubleshooting.md](docs/ai-prompts-and-troubleshooting.md)
- **架构与配置细则**：[docs/architecture.md](docs/architecture.md) · [docs/configuration.md](docs/configuration.md) · [CONTEXT.md](CONTEXT.md) · [docs/adr/](docs/adr/)

---

## 安全提示（API Key 不入库）

**代码仓库中不包含任何真实 LLM API Key。** 密钥仅通过以下两种隔离方式在本地提供：

1. **环境变量 / `.env` 文件**（`.env` 已在 `.gitignore` 中忽略）：`DEEPSEEK_API_KEY`、`DEEPSEEK_BASE_URL`、`DEEPSEEK_MODEL`。
2. **用户级全局配置目录**（与项目仓库物理隔离，位于 `~/.agent-runtime/`）：
   - `endpoints.json`：多中转站端点配置（`baseURL`、模型列表、默认模型、思考参数开关、主题与思考强度默认偏好）。
   - `credentials.json`：按端点 ID 单独保存 API Key（支持 `${ENV_VAR}` 引用，POSIX 权限 `0600`，界面与 `/status` 全程脱敏展示）。

---

## 运行方式

### 1. 环境要求与安装构建

需要 **Node.js ≥ 22** 与 **pnpm 9**（可用内置 `corepack`）。

```bash
corepack enable
pnpm install
pnpm build
```

### 2. 配置模型与端点

**方式 A：环境变量（开箱即用）**

```bash
# PowerShell
$env:DEEPSEEK_API_KEY = "你的密钥"
# 可选：覆盖模型或 OpenAI 兼容中转站地址
# $env:DEEPSEEK_MODEL = "deepseek-chat"
# $env:DEEPSEEK_BASE_URL = "https://api.deepseek.com"
```

```bash
# macOS / Linux
export DEEPSEEK_API_KEY="你的密钥"
```

**方式 B：在 TUI 内配置多中转站端点（推荐）**

启动 TUI 后输入 `/endpoint`（或 `/connect`），按 `a` 进入 4 步向导录入端点名称、`baseURL`、API Key（掩码不回显）与默认模型，支持 `t` 测试连通性并自动同步 `/models` 列表；修改端点、模型、思考强度与主题均自动持久化为全局默认。

### 3. 启动 TUI 与 CLI 子命令

```bash
# 启动全屏交互式 TUI（需要在交互式终端 TTY 中运行）
pnpm start
# 或开发模式直接跑 TypeScript 源码
pnpm dev

# 单回合非交互执行（审批弹窗在非交互下默认拒绝，需显式放行）
node dist/cli/index.js run "计算 (12 + 34) * 5"
node dist/cli/index.js run --approval auto-edit "在当前目录生成 hello.html"
node dist/cli/index.js run --yes "列出当前目录并添加一条待办"

# 会话、轨迹与避坑经验管理
node dist/cli/index.js sessions
node dist/cli/index.js resume <sessionId>
node dist/cli/index.js trace <sessionId>
node dist/cli/index.js trace tail -n 20 -f
node dist/cli/index.js experience list
node dist/cli/index.js experience clear
```

### 4. TUI 常用斜杠命令与快捷键

输入 `/` 即时弹出实时过滤命令菜单（`↑↓` 选择、`Tab` 补全、`Enter` 执行、`Esc` 关闭；`//` 转义普通文本，`/etc/hosts` 类路径直通模型）：

| 命令 | 说明 |
| --- | --- |
| `/endpoint` (`/connect`) | 管理中转站端点（新增/切换/改 URL/改 Key/改模型列表/测连通/删除） |
| `/model` (`/models`) | 切换预置或自定义模型 ID（支持 `模型ID#思考档位` 快捷写法） |
| `/thinking` (`/effort`) | 设置思考强度（`auto / off / low / medium / high / xhigh`） |
| `/theme` | 切换主题（默认 `christmas` 圣诞主题 / `classic` 经典深色） |
| `/compact` | 手动触发 L3 上下文压缩并更新背景摘要 |
| `/status` | 一屏查看当前端点、脱敏 Key、模型、思考强度、水位、审批级别与配置来源 |
| `/tools` | 列出已注册工具及风险等级（`read` / `write` / `exec`） |
| `/clear` | 清空当前视口显示（保留会话上下文记忆） |
| `/approval` | 查看或切换审批级别（`read-only / ask / auto-edit / full-auto`） |
| `/sessions` / `/resume` / `/new` / `/rename` | 列出、恢复、新建或重命名独立会话 |
| `/trace [n]` / `/exp [list\|clear]` | 查看当前会话最近工具尝试或管理避坑经验库 |

快捷键：`Ctrl+T` 循环切换思考强度 · `Ctrl+O` 展开/收起思考块 · `Ctrl+E` 展开/收起工具与长代码块 · `Ctrl+B` 开关右侧信息栏 · `PgUp/PgDn` 与鼠标滚轮翻页 · 鼠标左键点击折叠块展开/收起 · `Ctrl+C` 中断当前回合或退出。

### 5. 运行测试与类型检查

```bash
pnpm typecheck   # TypeScript 严格类型检查
pnpm test        # 运行全量 Vitest 单元测试与集成测试（19 个测试文件，217 项测试）
pnpm build       # 编译生成 dist/
```

---

## 系统设计

### 1. 分层架构

依赖严格单向向下。`Runtime` 通过注入的 `onEvent` 向外发射语义事件，不依赖任何具体 UI；TUI、CLI 与轨迹日志都是独立消费者。

```text
+-------------------------------------------------------------------+
|  TUI / CLI 层 (src/tui/, src/cli/, src/render/)                   |
|  Ink 全屏工作台 · 实时 / 菜单 · Bracketed Paste · 折叠块 · 子命令  |
+-------------------------------------------------------------------+
                                 | 事件 / 用户输入
                                 v
+-------------------------------------------------------------------+
|  运行时核心层 (src/runtime/, src/config.ts, src/user-config.ts)    |
|  Context 装配 → 模型决策 → 审批/执行 → 失败自愈与熔断 → 状态演进   |
|  L1 外溢 · L2 微压缩 · L3 摘要压缩 · L4 状态锚点 · 重复读取保护     |
+-------------------------------------------------------------------+
         |                       |                       |
         v                       v                       v
+-----------------+     +-----------------+     +-------------------+
| 工具层 (tools/)  |     | 经验层 (exp/)    |     | 持久化 (store/)    |
| ToolRegistry    |     | 规则归一化键     |     | 会话日志 JSONL     |
| ajv Schema 校验 |     | 跨两会话晋升     |     | 轨迹日志 & 轮转    |
| 10 个内置工具    |     | 命中失败降级     |     | 外溢文件 & L4 锚点 |
+-----------------+     +-----------------+     +-------------------+
```

### 2. 四步主循环与输出解析

每次用户消息触发一个回合（`Runtime.turn`，见 [src/runtime/index.ts](src/runtime/index.ts)）：

1. **接收输入并装配 Context**：写入 `message.user` 到会话日志，注入匹配的可注入避坑经验，按水位执行 L2 微压缩或 L3 压缩，必要时刷新 L4 状态锚点，拼装最终 `messages[]`。
2. **模型决策与流式解析**：[src/model/deepseek.ts](src/model/deepseek.ts) 解析 OpenAI 兼容流式响应，分离提取：
   - **思考过程**（`delta.reasoning_content` / `delta.reasoning` → `model.thinking` 事件）
   - **正式回复增量**（`content.delta` → `model.delta` 事件）
   - **工具调用请求**（`tool_calls` → `{ id, name, arguments }[]`）
3. **工具校验、审批与执行**：`ToolRegistry` 用同一份 JSON Schema 校验参数 → 按 `审批级别 × 风险等级` 决定自动/询问/拒绝 → 变更工具执行前记录检查点 → 执行工具（带超时与 `AbortSignal`）→ 超过 `outputBudget` 走 L1 外溢 → 追加 `attempt.end` 与轨迹日志。
4. **评估结果、自愈或结束**：
   - 无工具调用时结束回合返回最终答案。
   - 工具失败按三档策略处理（[ADR-0002](docs/adr/0002-failure-classification-determines-recovery.md) / [ADR-0011](docs/adr/0011-out-of-bound-error-triggers-repair.md)）：参数校验失败或合法值越界（`out_of_bounds` / `invalid_range`）触发**独立修复调用**；只读临时错误受控重试；变更工具失败不自动重试不回滚，交回模型决策。重试额度为「同回合 × 参数指纹最多 3 次、会话总上限 20 次」，用尽熔断（`circuit_open`）。
   - 支持 `maxStepsPerTurn` 步数上限配置（遵循 [ADR-0013](docs/adr/0013-unbounded-turn-loop-with-repeat-guard.md)，默认 `0` 不限步数，配合连续 3/4 次相同只读调用重复保护兜底；配置正整数后触顶会完成当前批次并请求一次无工具阶段总结）。

### 3. 工具注册与审批阶梯

[src/tools/registry.ts](src/tools/registry.ts) 的 `ToolRegistry.registerTool()` 统一注册名称、描述、参数 JSON Schema、`kind`（`readonly` / `mutating`）、`risk`（`read` / `write` / `exec`）与可选 `outputBudget`。内置 10 个工具（[src/tools/index.ts](src/tools/index.ts)）：

| 工具 | 类别 / 风险 | 说明 |
| --- | --- | --- |
| `calculator` | `readonly` / `read` | 算术表达式求值（支持优先级、小数与除零/语法结构化报错） |
| `search` | `readonly` / `read` | 关键词检索（内置 mock，支持注入自定义 provider） |
| `weather` | `readonly` / `read` | 城市天气查询（内置 mock，支持注入自定义 provider） |
| `read_docs` | `readonly` / `read` | 列出并按行号读取工作区及 `docs/` 下的文档，越界返回有效范围提示 |
| `list_dir` | `readonly` / `read` | 列出工作区内指定目录条目（防路径穿越与符号链接逃逸） |
| `read_file` | `readonly` / `read` | 按行号读取工作区内任意文本文件，支持外溢防嵌套与越界自愈 |
| `write_file` | `mutating` / `write` | 在工作区内原子写入/新建文件（自动建父目录，防符号链接逃逸） |
| `edit_file` | `mutating` / `write` | 精确查找替换文件片段（校验唯一性或 `replaceAll`） |
| `todo` | `mutating` / `write` | 按 `sessionId` 隔离读写待办清单，同时作为 L4 状态锚点 |
| `shell` | `mutating` / `exec` | 在工作区执行命令，支持超时/中断清理进程树与危险命令二次拦截 |

四级审批阶梯（[ADR-0012](docs/adr/0012-tiered-approval-ladder.md)）：`read-only`（只读放行、写/执行拒绝）、`ask`（默认，写/执行询问）、`auto-edit`（写放行、执行询问）、`full-auto`（全自动，但命中 `rm -rf`、`git reset --hard`、`git push --force`、`mkfs`/`dd` 等危险模式仍强制询问）。拒绝返回 `permission_denied`（`retryable: false`），不消耗重试额度。

### 4. 多会话隔离与持久化布局

每个会话拥有独立 `sessionId`，支持同一工作区同时开启多个终端或通过 `/sessions`、`/resume` 随时切换续聊，互不干扰：

```text
.agent/
├── sessions/<sessionId>.jsonl             # 只追加会话日志（唯一真相来源，支持断行容错重放）
├── traces/<sessionId>.trace.jsonl         # 工具尝试轨迹日志（耗时/状态/错误/修复次数，支持按大小轮转）
├── spill/<sessionId>/<attemptId>.txt      # L1 超长工具输出外溢原文
├── anchors/
│   ├── sessions/<sessionId>/todo.json     # 会话级隔离待办锚点
│   ├── plan.md / decisions.md             # 可选工作区共享计划/决定锚点
├── experience.json                        # 工作区级避坑经验库（原子写入）
└── config.json                            # 可选工作区策略覆盖（见 docs/configuration.md）
```

---

## Memory 的召回时机与放置方式

本项目没有把所有信息无脑堆进单一对话列表，而是按生命周期和信噪比把记忆与状态拆成 **4 层**，每层有明确的**召回时机**与 **Prompt 放置位置**（装配实现见 [src/runtime/index.ts](src/runtime/index.ts) `Runtime.messages()`）：

### 最终送给模型的 `messages[]` 放置顺序

```text
[0] system : 基础系统提示词 + 避坑经验（Experience Injection，最多 maxInjectedExperiences 条）
[1] system : 背景摘要（Global Summary，仅在发生过 L3 压缩后存在）
[2] system : 状态锚点（L4 Anchors：会话 todo.json、plan.md、decisions.md、git status/diff）
[3..N]     : 保留窗口与当前回合对话历史（user / assistant+toolCalls / tool，已过 L1 外溢与 L2 微压缩）
```

### 各层 Memory 的召回时机、更新规则与设计理由

| 记忆层 | 存储位置 | 召回 / 刷新时机 | Prompt 放置位置 | 为什么这样放 |
| --- | --- | --- | --- | --- |
| **1. 避坑经验（长期跨会话记忆）** | `.agent/experience.json` | **每个回合开始时**（`turn.start` 后、首次决策前）调用 `selectExperiences`，按 `projectId` + 当前工具名规则匹配 `status === 'injectable'` 条目（按命中次数/最近时间排序，默认上限 5 条） | 拼在 **第 0 条 `system` 消息末尾**（每条前缀 `避坑经验：`） | 属于全局行为约束，放在首条 `system` 权重稳定；必须跨 **≥2 个不同会话**命中同一归一化失败模式才从 `recorded` 晋升为 `injectable`，带着它仍失败则立即降级，防止偶然报错长期污染 Prompt（[ADR-0005](docs/adr/0005-experience-store-rule-based-key-two-session-promotion-and-demotion.md)） |
| **2. 背景摘要（L3 滚动压缩记忆）** | 会话日志 `compaction` 事件（`baseSummary` + `replayFromSeq`） | ① 每次模型决策前检查水位，估算 token 占可用窗口（`windowTokens - outputReserveTokens`，默认 120K）达 **75%** 自动触发；② 用户输入 `/compact` 手动触发；③ `Resume` 恢复会话时从最后一个 `compaction` 事件直接恢复 | 单独作为 **第 1 条 `system` 消息**（`背景摘要：\n...`），固定 6 段模板（目标、已完成、关键决定、待办、涉及文件、未决问题） | 与系统指令解耦，避免被后续回合的微压缩或裁剪误伤，压缩后只保留最近 `keepTurns`（默认 3）回合原文即可延续长任务（[ADR-0009](docs/adr/0009-tiered-compression-l1-l4.md)） |
| **3. 状态锚点（L4 实时工作状态）** | `.agent/anchors/sessions/<id>/todo.json`、工作区 `plan.md`/`decisions.md`、实时 `git status --short` / `git diff --stat` | ① **每次 L3 压缩完成后立即刷新**；② **`Resume` 恢复会话后的首次模型决策前刷新**（`refreshOnResume`），同步磁盘最新状态并追加 `anchor` 事件 | 单独作为 **第 2 条 `system` 消息**（`状态锚点：\n...`），位于背景摘要之后、对话历史之前 | 压缩摘要难免有损，把磁盘上的实时真相（待办、计划、Git 改动）作为系统上下文重注，不占用户消息区，也不会在重放时篡改历史消息 |
| **4. 短期工作记忆（保留窗口 + L1/L2）** | 会话日志 JSONL + `.agent/spill/<id>/*.txt` | **每次决策直接携带**最近保留窗口内的完整 `user`/`assistant`/`tool` 消息；单次工具输出超 4,000 字符立刻触发 **L1 外溢**（保留头尾 + 落盘路径）；水位达 **55%** 触发 **L2 微压缩**（仅把保留窗口外的只读大工具结果折叠为一行占位符，变更工具结果不折叠） | 位于 **所有 `system` 消息之后**，保持严格时间序与 `toolCallId` 对应关系 | 保留近期完整工具上下文支撑连续追问与多步推理，同时让超长输出可按需通过 `read_file`/`read_docs` 精确分段取回（且读取外溢文件不二次嵌套外溢） |

### 刻意**不放进**主 Context 的信息

- **模型思考过程（`reasoning_content` / `reasoning`）**：仅流式推给 TUI 渲染成可折叠思考块，**不写入 `message.assistant`、不回传给下一轮模型**，避免成千上万字的推理草稿迅速耗尽上下文窗口。
- **独立参数修复调用（Repair call）**：工具参数出错时的修复请求与输出完全隔离在主历史之外（[ADR-0003](docs/adr/0003-repair-call-isolated-from-main-history.md)），主历史只保留最终修正后的有效调用与结果摘要，不留试错垃圾。

---

## 测试覆盖

全部测试位于 `tests/`（共 **19 个测试文件、217 项测试**），采用高接缝行为验证（驱动真实 `Runtime` / `ToolRegistry` / 纯渲染函数，注入确定性假模型，不依赖外网）：

| 测试文件 | 覆盖重点 |
| --- | --- |
| [tests/runtime.test.ts](tests/runtime.test.ts) | 四步循环、多步工具、步数上限与阶段总结、自愈修复、重试额度与熔断、审批阶梯 |
| [tests/tools.test.ts](tests/tools.test.ts) / [tests/coding-tools-and-folding.test.ts](tests/coding-tools-and-folding.test.ts) | 10 个工具行为、JSON Schema 校验、路径穿越与符号链接拦截、`shell` 超时/中断/外溢防嵌套、Bracketed Paste 与折叠交互 |
| [tests/session.test.ts](tests/session.test.ts) / [tests/session-isolation.test.ts](tests/session-isolation.test.ts) | 只追加 JSONL 日志、重放恢复、双独立会话隔离（查天气记待办 vs 写周报记待办、追问、L3/L4 锚点与 Trace） |
| [tests/compression.test.ts](tests/compression.test.ts) | L1 外溢、L2 微压缩、L3 压缩与保留窗口、L4 状态锚点重注 |
| [tests/experience.test.ts](tests/experience.test.ts) | 失败模式归一化、跨两会话晋升、命中失败降级与注入条数上限 |
| [tests/faults.test.ts](tests/faults.test.ts) | 异常注入（格式错误、越界、超时、API 重试、Ctrl+C 中断、挂起审批、日志断行） |
| [tests/trace.test.ts](tests/trace.test.ts) / [tests/config.test.ts](tests/config.test.ts) | 轨迹记录与轮转、策略分层合并与校验 |
| [tests/user-config.test.ts](tests/user-config.test.ts) / [tests/thinking-and-commands.test.ts](tests/thinking-and-commands.test.ts) / [tests/commands.test.ts](tests/commands.test.ts) | 多端点与凭据隔离、Key 脱敏、连通测试、思考强度、全部斜杠命令与实时菜单过滤 |
| [tests/render.test.ts](tests/render.test.ts) / [tests/stream.test.ts](tests/stream.test.ts) / [tests/session-render.test.ts](tests/session-render.test.ts) / [tests/tui-screen-viewport.test.ts](tests/tui-screen-viewport.test.ts) / [tests/approval-input.test.ts](tests/approval-input.test.ts) / [tests/lazy-loading.test.ts](tests/lazy-loading.test.ts) | Markdown / 公式 / 代码流式渲染、主题降级、Alternate Screen 与鼠标/快捷键分流、零 SDK 启动懒加载 |
