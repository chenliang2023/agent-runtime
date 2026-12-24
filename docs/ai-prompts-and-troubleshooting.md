# AI Prompt 与问题解决记录

本文档记录 `agent-runtime` 从架构设计到多轮迭代（T01–T10，GitHub Issues [#1](https://github.com/chenliang2023/agent-runtime/issues/1)–[#11](https://github.com/chenliang2023/agent-runtime/issues/11)）中实际使用的 AI 协作方式、核心 Prompt 设计，以及在真实测试与双轴代码评审中定位并解决的关键工程问题。

---

## 一、AI 协作工作流与典型 Prompt

整个项目采用 **「先收敛架构与边界 → 拆分为可独立验收的 Ticket（GitHub Issues）→ TDD 红绿循环实现 → Standards / Spec 双轴并行 Code Review → 修复合入」** 的节奏推进，避免一次性让 AI 生成难以维护的大泥球代码。

### 1. 架构收敛与 ADR 决策阶段（Issue #1）

核心思路：先限定技术栈、术语表（`CONTEXT.md`）与边界决策（`docs/adr/0001`–`0013`），把“做什么”和“本期明确不做”写成文字契约再动代码。

**典型 Prompt：**
```text
我们要从零实现一个本地单进程 Coding Agent 终端运行时（Node.js + TypeScript），
不依赖 LangGraph / OpenHands / OpenClaw / PI 等框架。
请先帮我梳理架构方案、统一术语表（CONTEXT.md）和关键 ADR：
1. 工具失败如何分类？为什么变更工具不能自动重试或自动回滚？
2. 独立修复调用（Repair call）为什么要与主消息历史隔离？
3. 上下文如何按 L1 外溢 / L2 微压缩 / L3 摘要压缩 / L4 状态锚点分层？
4. 避坑经验如何防误注入（跨两会话晋升 + 命中失败降级）？
5. 如何拆分为可独立演示与验收的三期迭代（R1–R3）和 GitHub Issues？
```

### 2. 需求对齐与 Ticket 化阶段（以 T08 为例，Issue #9）

核心思路：改大功能前先查源码现状，参考成熟终端 Agent（OpenCode）的交互设计，明确取舍后再落成单个结构化 Ticket。

**典型 Prompt：**
```text
核查当前源码是否支持模型思考强度、以及中转站 baseURL 和 apiKey 配置。
参考 OpenCode 的做法给一份改造方案：
- 全屏窗口（Alternate Screen）+ 默认圣诞主题（可切换 classic）
- 输入 / 即时弹出命令菜单与说明
- 支持在 / 中管理多中转站端点（baseURL/apiKey 隔离持久化、脱敏、测连通）
- 支持模型思考强度设置，流式思考块默认折叠、可点击或快捷键展开
先列出方案与需要确认的偏好，定稿后按项目 Ticket 规范建 GitHub Issue。
```

### 3. 真实环境缺陷诊断阶段（以 T09 为例，Issue #10）

核心思路：不靠猜，先给 AI 真实测试目录和 4 个具体症状，要求读会话日志与轨迹日志并跑复现脚本拿数据，再出修复方案。

**典型 Prompt：**
```text
在真实测试目录 F:\WorkSpace\Test 运行 agent-runtime 后出现 4 个严重问题：
1. 工具和超长输出没有折叠
2. 对话内容似乎被截断了
3. 最终目录里没有生成 HTML 文件，只看到一个 DOCS 文件
4. 做完后没有明确回答让我知道已经结束
请先读取该目录下的 .agent/sessions/ 与 .agent/traces/ 日志定位真正根因，
用实测数据验证后再给修复方案并建 Issue 一次性修复。
```

### 4. 双轴并行 Code Review 阶段（T08 / T09 / T10 每次合入前）

核心思路：每次功能开发完成、单测全绿后，不直接合并，而是并行派出两个只读评审视角，分别对抗代码规范和需求 Spec：

- **Standards Axis Prompt**：对照 `AGENTS.md`、`CONTEXT.md`、`docs/adr/` 与 Fowler 坏味道基线，逐文件检查架构违规、术语漂移与重复逻辑。
- **Spec Axis Prompt**：逐条对照对应 GitHub Issue 的 What to build 与 Acceptance criteria，专找漏实现、边界 Bug（终端坐标、键位冲突、跨分片解析、路径安全、竞态等）。

---

## 二、真实问题排查与解决记录

### 问题 1：长任务被 12 步硬上限截断 + 读取外溢文件形成嵌套套娃（T06 / Issue #7）

- **现象**：早期回合写死最大 12 步，复杂多文件任务推进到一半会被报错打断并回滚本回合消息；另外当模型调用 `read_docs` 去读 `.agent/spill/` 下的超大外溢文件时，结果再次超出 `outputBudget`，会又生成一个新的外溢文件，形成套娃。
- **根因**：硬编码步数上限与任务真实步数无关；L1 外溢只看输出长度，未区分输入来源是否本身已经是外溢文件。
- **解决**（commit `d3da488`，[ADR-0013](adr/0013-unbounded-turn-loop-with-repeat-guard.md)）：
  - 将 `maxStepsPerTurn` 改为可配置策略（默认 `0` 不限步数），触顶时完成当前工具批次并请求一次无工具阶段总结，不丢进度。
  - 引入连续重复只读调用保护：同回合、同工具、归一化同参数连续成功 3 次提醒换参，第 4 次触发阶段总结收尾。
  - 在 L1 外溢边界识别 `.agent/spill/` 来源，改为原地按预算截断并附带总行数与分段读取建议，禁止二次外溢（T09 中同步扩展到新工具 `read_file`）。

---

### 问题 2：CLI 与 TUI 启动慢，纯本地查询也会加载模型 SDK（T07 / Issue #8）

- **现象**：执行 `agent sessions`、`agent trace`、`agent experience list` 等纯本地命令时，启动耗时偏高。
- **根因**：入口文件顶层静态 `import` 了 `openai` SDK 和 `cli-highlight`（语法高亮器），即使根本不发模型请求、不渲染代码块也会在启动阶段全部解析加载。
- **解决**（commit `03f6d11`）：
  - 将 `openai` 推迟到首次真正发起模型请求时动态 `import('openai')`；将 `cli-highlight` 推迟到首次渲染带语言标记的代码块时按需加载。
  - 新增 [tests/lazy-loading.test.ts](../tests/lazy-loading.test.ts)，使用 Node `registerHooks` 监控模块解析，以自动化回归测试锁死零依赖冷启动约束。

---

### 问题 3：全屏 TUI 快捷键漏字、Tab 补全光标错位与模型切换日志不一致（T08 / Issue #9）

- **现象**（在 T08 双轴评审中定位）：
  1. 在 `ink-text-input` 聚焦时按 `Ctrl+T` / `Ctrl+O` / `Ctrl+B`，终端触发快捷键的同时还把 `t` / `o` / `b` 字符写进了输入框。
  2. 斜杠菜单按 `Tab` 将 `/re` 补全为 `/resume ` 后，光标仍停留在旧偏移位 `3`，继续打字会插到单词中间。
  3. 切换模型时只改了内存 `state.model`，未追加事件到只追加会话日志，导致 `Resume` 重放时模型回退为旧值（违反 [ADR-0010](adr/0010-append-only-jsonl-session-log.md)）。
  4. 切到一个未配 API Key 的端点失败时，静默保留了上一个端点的 `ModelClient`，后续回合会误发给旧中转站。
- **解决**（commit `886b906`）：
  - 在 [src/tui/screen.ts](../src/tui/screen.ts) 的 `stdin` 过滤流层直接截获 `\x02` / `\x05` / `\x0f` / `\x14` 字节并派发快捷键事件，彻底阻断漏字。
  - 为 `<TextInput>` 增加受控 `inputKey`，程序化补全或清空时递增 `key` 复位内部光标到末尾。
  - 在 `SessionLog` 新增只追加事件 `session.model`，`replaySession` 与 `listSessions` 均读取最新模型。
  - 端点未就绪时立即替换为显式报错的占位 `ModelClient`，绝不静默复用旧端点。

---

### 问题 4：真实目录实测暴露的 4 项严重缺陷（T09 / Issue #10）

在真实空白目录 `F:\WorkSpace\Test` 测试生成 3D 鹈鹕骑车单文件 HTML 时，暴露了 4 个高影响问题，通过检查会话日志与基准复测逐一确认根因：

| 现象 | 日志与实测定位到的根因 | 解决方案（commits `722097b`, `39ad118`） |
| --- | --- | --- |
| **1. 没能直接生成 HTML 文件** | `src/tools/index.ts` 当时只有 5 个演示工具，缺少真实文件读写与命令执行工具，模型只能把 41.8KB HTML 打印在聊天回复里（目录中另见的 `.DOCS` 经核对文件头 `D0 CF 11 E0` 与时间戳确认是会话结束 26 分钟后的 WPS 空模板）。 | 新增 `list_dir`、`read_file`、`write_file`、`edit_file`、`shell` 5 个真实工具，统一路径穿越与符号链接逃逸校验、审批阶梯与危险命令检测，并引导模型直接落盘。 |
| **2. 粘贴多行长 Prompt 被截断并残留 `\r`** | 日志 Turn 2 仅收到 `"le HTML code.\r\rPrioritize..."`：`ink-text-input` 为单行组件且未开 Bracketed Paste，粘贴中的换行被当回车提前提交并吞掉前文。 | 开启终端 Bracketed Paste（`\x1b[?2004h`/`\x1b[?2004l`），跨 chunk 完整捕获 `\x1b[200~...\x1b[201~` 并归一化 `\r\n`/`\r`；长/多行粘贴转为 `[粘贴 #N · 行/字]` 占位符提交时无损还原；审批弹窗期间屏蔽粘贴防误触。 |
| **3. 41.8KB HTML 流式渲染把 TUI 卡死** | 对日志中真实 41.8KB HTML 复测：每来一个 token 就对整个未闭合代码块重跑 `marked` + `cli-highlight`，**单次 `renderMarkdown` 就同步阻塞主线程 2,881 ms**，105 次分片 `push()` 耗时 1,620 ms。 | [src/render/stream.ts](../src/render/stream.ts) 缓存已闭合块与前文、超 2KB 流式代码块跳过重高亮；[src/render/markdown.ts](../src/render/markdown.ts) 对 >8KB 单代码块跳过 `cli-highlight`；UI 流式刷新 50ms 节流。**复测结果：单次渲染从 2,881 ms 降至 1 ms。** |
| **4. 工具与超长代码未折叠、回合结束像卡住** | 只有思考块支持折叠；1,147 行 HTML 裸铺在 20 行固定视口里；`turn.end` 先清空 `draft` 再同步追加结果，造成闪烁且缺少完成标记。 | 新增默认折叠的**工具尝试组（`tool-group`）**与**超长代码块（>20 行）**卡片，支持鼠标点击与 `Ctrl+E` 同回合联切；消除 `turn.end` 闪烁并稳定追加 `✓ 回合完成 · 耗时 X.Xs · 工具 N 次`。 |

附带修复的 Windows 边界问题：新增 `shell` 超时/中断测试时，Windows 异步 `taskkill /T /F` 释放工作目录句柄存在短暂延迟，触发临时目录清理 `EBUSY`；通过在 `terminateProcessTree` 同步叠加 `child.kill()` 并在测试清理启用 `rm(..., { maxRetries: 10, retryDelay: 50 })` 彻底消除抖动。

---

### 问题 5：同工作区双独立会话的 `todo.json` 共享冲突（T10 / Issue #11）

- **现象**：虽然会话日志、轨迹、外溢文件已按 `sessionId` 隔离，但 `todo` 工具与 L4 锚点原本共同读写 `.agent/anchors/todo.json`；同一工作区开两个独立会话分别“查天气记待办”和“写周报记待办”时，待办清单会混在一起。
- **解决**（commits `5f5f805`, `a1edf5c`）：
  - 在 `ToolExecutionContext` 中注入 `sessionId`，由 [src/store/anchors.ts](../src/store/anchors.ts) 的 `todoAnchorPath(workspace, sessionId)` 统一收口路径为 `.agent/anchors/sessions/<sessionId>/todo.json`（空或非法 `sessionId` 拒绝，未传时兼容旧路径）。
  - `readAnchors(workspace, sessionId)` 仅在会话级 `todo.json` 不存在（`ENOENT`）时才回退读取工作区旧文件，避免空白会话文件误泄漏工作区待办。
  - 新增 [tests/session-isolation.test.ts](../tests/session-isolation.test.ts)，端到端验证双会话交替追问（纯对话 + 带工具）、`todo` 增改完删、L3 压缩与 L4 锚点重注、`Resume` 切回续聊、独立 Trace 与 `maxStepsPerTurn` 限制全部严格隔离。
