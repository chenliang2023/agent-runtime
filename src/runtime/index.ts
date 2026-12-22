import { randomUUID } from 'node:crypto';
import { defaultPolicy } from '../domain.js';
import type {
  ApprovalDecision, ApprovalLevel, ApprovalRequest, AttemptRef, Checkpoint, RuntimePolicy,
  ToolCallSummary, ToolError, ToolResult, ToolSchema,
} from '../domain.js';
import type { Message, ModelClient, ToolCall } from '../model/index.js';
import { appendTrace, type Attempt } from '../store/trace.js';
import { SessionLog } from '../store/session-log.js';
import { failure, type ToolRegistry } from '../tools/registry.js';
import { approvalOutcome, dangerousCommand } from './approval.js';

export type RuntimeEvent =
  | { type: 'turn.start'; turn: number }
  | { type: 'model.delta'; delta: string }
  | { type: 'model.retry' }
  | ({ type: 'approval.requested' } & ApprovalRequest)
  | ({ type: 'approval.decided'; decision: ApprovalDecision } & ApprovalRequest)
  | ({ type: 'circuit.open' } & AttemptRef)
  | ({ type: 'repair.start' } & AttemptRef)
  | ({ type: 'repair.end'; ok: boolean } & AttemptRef)
  | ({ type: 'attempt.start'; requestId?: string } & AttemptRef)
  | ({ type: 'attempt.end' } & Attempt)
  | { type: 'turn.end'; turn: number; error?: string };

interface SessionState {
  sessionId: string;
  recentMessages: Message[];
  toolHistory: ToolCallSummary[];
  checkpoints: Checkpoint[];
  retry: { turn: number; perFingerprint: Record<string, number>; sessionTotal: number };
}

export interface RuntimeOptions {
  policy?: Partial<RuntimePolicy>;
  requestApproval?: (request: ApprovalRequest) => Promise<ApprovalDecision>;
  workspace: string;
  model: ModelClient;
  tools: ToolRegistry;
  onEvent: (event: RuntimeEvent) => void;
}

const system: Message = {
  role: 'system',
  content: '使用工具完成任务。算术题必须调用 calculator 并根据结果回答。用用户的语言回复，公式用 $ 或 $$ 包裹。',
};

const repairableErrorCodes = new Set(['invalid_arguments', 'invalid_range', 'out_of_bounds']);
const retryableErrorCodes = new Set(['tool_error', 'timeout', 'io_error', 'transient']);

function recovery(error: ToolError, kind: ToolSchema['kind'], executed: boolean) {
  const { code, hint, validRange, retryable } = error;
  if (code === 'invalid_path' || code === 'permission_denied') return 'stop';
  if (!executed) return 'repair';
  if (kind === 'mutating') return 'stop';
  if (hint || validRange || repairableErrorCodes.has(code)) return 'repair';
  if (retryable || retryableErrorCodes.has(code)) return 'retry';
  return 'stop';
}

function fingerprint(call: ToolCall) {
  let args = call.arguments.trim();
  try {
    args = JSON.stringify(JSON.parse(args), (_, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    });
  } catch {
    // Malformed JSON shares a budget by trimmed input.
  }
  return JSON.stringify([call.name, args]);
}

export class Runtime {
  readonly state: SessionState = {
    sessionId: randomUUID(), recentMessages: [], toolHistory: [], checkpoints: [],
    retry: { turn: 0, perFingerprint: {}, sessionTotal: 0 },
  };
  private readonly policy: RuntimePolicy;
  private readonly log: SessionLog;
  private readonly grants = new Set<string>();

  constructor(private readonly options: RuntimeOptions) {
    this.policy = { ...defaultPolicy, ...options.policy };
    this.log = new SessionLog(options.workspace, this.state.sessionId);
  }

  getApprovalLevel() {
    return this.policy.approvalLevel;
  }

  setApprovalLevel(level: ApprovalLevel) {
    this.policy.approvalLevel = level;
  }

  private async evaluateApproval(
    request: ApprovalRequest,
    argsValid: boolean,
  ): Promise<'allow' | 'deny' | 'defer'> {
    const { onEvent, requestApproval } = this.options;
    const outcome = approvalOutcome(request, this.grants.has(request.toolName));
    if (outcome === 'auto') return 'allow';
    // Defer interactive prompts until arguments validate; definitive denials still short-circuit repair.
    if (!argsValid && outcome === 'ask' && requestApproval) return 'defer';
    const requested = { type: 'approval.requested' as const, ...request };
    this.log.append(requested);
    onEvent(requested);
    const decision: ApprovalDecision = outcome === 'ask' ? await requestApproval?.(request) ?? 'deny' : 'deny';
    const decided = { type: 'approval.decided' as const, ...request, decision };
    this.log.append(decided);
    if (decision === 'allow_session' && !request.dangerous) this.grants.add(request.toolName);
    onEvent(decided);
    return decision === 'deny' ? 'deny' : 'allow';
  }

  async turn(prompt: string): Promise<{ answer: string } | { error: string }> {
    const turn = ++this.state.retry.turn;
    this.state.retry.perFingerprint = {};
    const { onEvent } = this.options;
    const savedLength = this.state.recentMessages.length;
    try {
      onEvent({ type: 'turn.start', turn });
      this.state.recentMessages.push({ role: 'user', content: prompt });
      const answer = await this.run(turn);
      onEvent({ type: 'turn.end', turn });
      return { answer };
    } catch (cause) {
      this.state.recentMessages.length = savedLength;
      const error = cause instanceof Error ? cause.message : String(cause);
      onEvent({ type: 'turn.end', turn, error });
      return { error };
    }
  }

  private async run(turn: number) {
    const { model, tools, onEvent } = this.options;
    const history = this.state.recentMessages;
    for (let step = 0; step < 12; step++) {
      const decide = () => model.decide({
        messages: [system, ...history],
        tools: tools.definitions(),
        onDelta: delta => onEvent({ type: 'model.delta', delta }),
      });
      let decision;
      try {
        decision = await decide();
      } catch {
        onEvent({ type: 'model.retry' });
        try {
          decision = await decide();
        } catch (cause) {
          throw new Error('模型请求重试后仍失败：' + (cause instanceof Error ? cause.message : cause));
        }
      }
      if (!decision.toolCalls?.length) {
        history.push({ role: 'assistant', ...decision });
        return decision.content;
      }
      // Publish the assistant call and its final results together, after any repairs.
      const toolCalls = decision.toolCalls.map(call => ({ ...call }));
      const replies: Message[] = [];
      for (const call of toolCalls) {
        const result = await this.execute(turn, call);
        replies.push({ role: 'tool', toolCallId: call.id, content: JSON.stringify(result) });
      }
      history.push({ role: 'assistant', content: decision.content, toolCalls }, ...replies);
    }
    throw new Error('本回合已达到模型调用上限');
  }

  private reserveRetry(key: string) {
    const retry = this.state.retry;
    const count = retry.perFingerprint[key] ?? 0;
    if (count >= this.policy.maxRetriesPerFingerprint || retry.sessionTotal >= this.policy.maxRetriesPerSession) {
      return false;
    }
    retry.perFingerprint[key] = count + 1;
    retry.sessionTotal++;
    return true;
  }

  private async execute(turn: number, call: ToolCall): Promise<ToolResult> {
    const { model, tools, onEvent } = this.options;
    const schema = tools.definitions().find(tool => tool.name === call.name);
    const key = fingerprint(call);
    let raw = call.arguments;
    while (true) {
      const { result, attemptId, executed } = await this.attempt(turn, { ...call, arguments: raw }, schema);
      if (result.ok || !schema) return result;
      const action = recovery(result.error, schema.kind, executed);
      if (action === 'stop' || (action === 'repair' && !model.repair)) return result;

      // Keep the tool-call envelope required by the model, excluding repair inputs and outputs.
      if (action === 'repair') call.arguments = '{}';
      const { name, description, parameters } = schema;
      const event = { turn, attemptId, toolName: name };
      if (!this.reserveRetry(key)) {
        const circuit = failure('circuit_open', '重试额度已用尽');
        this.state.toolHistory.push({
          toolName: name, status: 'circuit_open', abstractResult: circuit.summary, timestamp: Date.now(),
        });
        onEvent({ type: 'circuit.open', ...event });
        return circuit;
      }
      if (action === 'retry' || !model.repair) continue;
      const { code, message, hint, validRange } = result.error;
      onEvent({ type: 'repair.start', ...event });
      try {
        raw = await model.repair({
          tool: { name, description, parameters }, arguments: raw, error: { code, message, hint, validRange },
        });
      } catch {
        onEvent({ type: 'repair.end', ...event, ok: false });
        return failure('repair_failed', '参数修复请求失败');
      }
      onEvent({ type: 'repair.end', ...event, ok: true });
    }
  }

  private async attempt(turn: number, call: ToolCall, schema?: ToolSchema) {
    const { tools, workspace, onEvent } = this.options;
    const attemptId = randomUUID();
    const requestId = attemptId;
    onEvent({ type: 'attempt.start', turn, attemptId, requestId, toolName: call.name });
    const start = performance.now();
    const prepared = tools.prepareCall(call.name, call.arguments);
    const approval = schema
      ? await this.evaluateApproval({
        turn, attemptId, toolName: call.name, level: this.getApprovalLevel(), risk: schema.risk,
        dangerous: schema.risk === 'exec' && prepared.ok && dangerousCommand(prepared.args),
        args: prepared.ok ? structuredClone(prepared.args) : call.arguments,
      }, prepared.ok)
      : 'allow';
    let result: ToolResult;
    if (approval === 'deny') {
      result = failure('permission_denied', '已拒绝执行 ' + call.name);
    } else if (!prepared.ok) {
      result = prepared;
    } else {
      if (schema?.kind === 'mutating') {
        this.state.checkpoints.push({ turn, toolName: call.name, args: structuredClone(prepared.args) });
      }
      result = await prepared.execute({ requestId });
    }
    const summary: ToolCallSummary = {
      toolName: call.name, status: result.ok ? 'success' : 'failed',
      abstractResult: result.summary, timestamp: Date.now(),
    };
    this.state.toolHistory.push(summary);
    const attempt: Attempt = {
      ...summary, attemptId, requestId, turn, sessionId: this.state.sessionId,
      durationMs: Math.round(performance.now() - start),
      error: result.ok ? undefined : result.error,
    };
    await appendTrace(workspace, attempt);
    onEvent({ type: 'attempt.end', ...attempt });
    return { result, attemptId, executed: approval === 'allow' && prepared.ok };
  }
}
