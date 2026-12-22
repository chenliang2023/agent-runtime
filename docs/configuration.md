# 运行时配置

在工作区根目录创建 `.agent/config.json`。CLI 和 TUI 在创建或恢复会话时读取配置。每个字段单独覆盖，优先级从低到高依次为内置默认值、工作区配置、`AGENT_*` 环境变量、程序传入的覆盖值。

只需填写要调整的字段。例如，以下配置允许自动写入，工具执行超过 10 秒会超时，轨迹日志最多保留 3 个文件。

```json
{
  "approvalLevel": "auto-edit",
  "toolTimeoutMs": 10000,
  "traceMaxBytes": 524288,
  "traceMaxFiles": 3,
  "pruneWatermark": 0.6,
  "compactionWatermark": 0.8
}
```

调用 `loadRuntimePolicy(workspace, { overrides })` 可读取合并后的策略。创建 `Runtime` 时可传入 `policy` 覆盖个别字段，并通过 `runtime.policy` 查看实际值。

## 字段与默认值

| 配置键 | 默认值 | 环境变量 | 含义 |
| --- | ---: | --- | --- |
| `maxStepsPerTurn` | 0 | `AGENT_MAX_STEPS_PER_TURN` | 每回合的模型决策步数上限，0 表示不限制 |
| `maxRetriesPerFingerprint` | 3 | `AGENT_MAX_RETRIES_PER_FINGERPRINT` | 同一回合同一参数指纹的自愈次数上限 |
| `maxRetriesPerSession` | 20 | `AGENT_MAX_RETRIES_PER_SESSION` | 会话自愈次数上限 |
| `windowTokens` | 128000 | `AGENT_WINDOW_TOKENS` | 模型上下文窗口的 token 数 |
| `outputReserveTokens` | 8000 | `AGENT_OUTPUT_RESERVE_TOKENS` | 为下一次回复预留的 token 数 |
| `pruneWatermark` | 0.55 | `AGENT_PRUNE_WATERMARK` | 微压缩水位 |
| `compactionWatermark` | 0.75 | `AGENT_COMPACTION_WATERMARK` | 压缩水位 |
| `keepTurns` | 3 | `AGENT_KEEP_TURNS` | 保留原文的最近回合数 |
| `defaultOutputBudget` | 4000 | `AGENT_DEFAULT_OUTPUT_BUDGET` | 工具输出的默认字符预算 |
| `maxInjectedExperiences` | 5 | `AGENT_MAX_INJECTED_EXPERIENCES` | 每次注入的经验条数上限 |
| `approvalLevel` | `ask` | `AGENT_APPROVAL_LEVEL` | 会话审批级别 |
| `toolTimeoutMs` | 30000 | `AGENT_TOOL_TIMEOUT_MS` | 单次工具执行时限，单位为毫秒，从开始执行时计时 |
| `traceMaxBytes` | 1048576 | `AGENT_TRACE_MAX_BYTES` | 单个轨迹文件的轮转阈值，单位为字节 |
| `traceMaxFiles` | 5 | `AGENT_TRACE_MAX_FILES` | 每个会话保留的轨迹文件总数，含当前文件 |

运行时在每次模型决策前检查水位。达到微压缩阈值时，折叠保留窗口之外较长的只读工具结果。达到压缩阈值时，把早期回合压缩成摘要，再从磁盘刷新状态锚点。工具单独声明的 `outputBudget` 优先于 `defaultOutputBudget`。每回合最多注入 `maxInjectedExperiences` 条匹配的经验。

## 校验与运行行为

- 配置文件须为 JSON 对象。未知字段和无效 JSON 会报错。数值字段在 JSON 中使用数字，环境变量中的数值由加载器转换，空字符串或纯空白会报错。
- `maxStepsPerTurn` 须为非负安全整数。一次决策调用多个工具也只算一步。设置正数后，若最后一步仍有工具调用，运行时会执行完这批工具，保留结果，再让模型用一次无工具回复给出阶段总结。模型直接作答时，回合正常结束。
- 同一回合内，连续 3 次用相同参数成功调用同一只读工具时，运行时会提醒模型更换参数或直接作答。第 4 次仍重复时，运行时保留进度并请求一次无工具阶段总结。重复读取不消耗自愈额度。
- 配置文件和环境变量中，除 `maxStepsPerTurn`、水位和审批级别外，所有字段均须为正的安全整数。`toolTimeoutMs` 最大为 2147483647 毫秒。超时会触发工具的 `AbortSignal`，并返回 `timeout`。只读工具超时后会在指纹和会话额度内重试，额度耗尽时返回 `circuit_open`。变更工具超时后直接返回错误。
- `outputReserveTokens < windowTokens`，且 `0 < pruneWatermark < compactionWatermark <= 1`。状态行水位为估算的输入 token 数除以 `windowTokens - outputReserveTokens`。按默认配置，可用窗口为 120000 个 token，66000 和 90000 分别达到微压缩和压缩阈值。
- 通过程序传入 `policy` 时，`pruneWatermark` 或 `compactionWatermark` 可设为 `0`，让保留窗口之外的历史立即参与对应压缩。`maxInjectedExperiences: 0` 可关闭经验注入。
- 新记录会让非空轨迹文件超过字节上限时，先轮转再写入。单条超大记录会完整写入空文件。`traceMaxFiles` 为 1 时仅保留当前文件。

## 审批级别

未知工具返回 `unknown_tool`。参数校验失败时，运行时会先处理策略明确拒绝的操作，返回 `permission_denied`。其余调用返回 `invalid_arguments`，有修复模型时可在额度内修复参数。交互式审批只展示校验通过的参数。

| `approvalLevel` | 读取 `read` | 写入 `write` | 执行 `exec` |
| --- | --- | --- | --- |
| `read-only` | 自动 | 拒绝 | 拒绝 |
| `ask` | 自动 | 询问 | 询问 |
| `auto-edit` | 自动 | 自动 | 询问 |
| `full-auto` | 自动 | 自动 | 自动 |

询问由 `requestApproval` 回调处理。`allow_once` 仅对当前尝试生效，`allow_session` 在当前会话内按工具名生效，恢复会话时仍有效。`deny` 返回 `permission_denied`。

危险命令在 `read-only` 下直接拒绝，在其他级别下每次都要确认。运行时会记录询问和直接拒绝的决定。审批期间按 Ctrl+C 会中断本次尝试，恢复会话时会把挂起的审批标记为 `interrupted`。

TUI 会弹出审批选项，输入 `/approval` 可查看或切换级别。`agent run --approval <level>` 会覆盖本次运行的审批级别。需要询问时，`agent run` 默认拒绝，传入 `--yes` 可逐次自动允许。程序调用省略 `requestApproval` 时，运行时也会拒绝需要询问的操作。
