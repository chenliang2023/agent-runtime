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

当前版本会读取并校验全部字段。审批、工具超时、轨迹轮转和状态行水位已生效。自愈额度、保留窗口、输出预算和经验条数供相应功能接入时使用。

## 校验与运行行为

- 配置文件须为 JSON 对象。未知字段和无效 JSON 会报错。数值字段在 JSON 中使用数字，环境变量中的数值由加载器转换。
- 除水位和审批级别外，所有字段均须为正的安全整数。`toolTimeoutMs` 最大为 2147483647 毫秒。超时会触发工具的 `AbortSignal`，并返回 `timeout`。只有只读工具的超时会标记为可重试。
- `outputReserveTokens < windowTokens`，且 `0 < pruneWatermark < compactionWatermark <= 1`。状态行水位为估算的输入 token 数除以 `windowTokens - outputReserveTokens`。按默认配置，可用窗口为 120000 个 token，66000 和 90000 分别达到微压缩和压缩阈值。
- 新记录会让非空轨迹文件超过字节上限时，先轮转再写入。单条超大记录会完整写入空文件。`traceMaxFiles` 为 1 时仅保留当前文件。

## 审批级别

运行时先查找工具并校验 JSON 参数和工具的 Schema，再按风险等级决定是否询问。未知工具返回 `unknown_tool`，参数格式或内容不符合要求时返回 `invalid_arguments`，两种情况都跳过审批。

| `approvalLevel` | 读取 `read` | 写入 `write` | 执行 `exec` |
| --- | --- | --- | --- |
| `read-only` | 自动 | 拒绝 | 拒绝 |
| `ask` | 自动 | 询问 | 询问 |
| `auto-edit` | 自动 | 自动 | 询问 |
| `full-auto` | 自动 | 自动 | 自动 |

询问由 `requestApproval` 回调处理。`allow_once` 仅对当前尝试生效，`allow_session` 在当前会话内按工具名生效，恢复会话时仍有效。`deny` 返回 `permission_denied`。

非交互的 `agent run` 对需要询问的操作一律拒绝。直接调用 Runtime 时，若省略 `requestApproval`，`ask` 和 `auto-edit` 都会自动允许 `write`、拒绝 `exec`。当前 TUI 也采用这套规则。
