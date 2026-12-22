import { randomUUID } from 'node:crypto';
import { abortable } from '../abort.js';
import { computeWatermark, loadRuntimePolicy } from '../config.js';
import type {
  ApprovalDecision, ApprovalLevel, ApprovalRequest, AttemptRef, ExperienceUpdate, RuntimePolicy,
  ToolCallSummary, ToolError, ToolResult, ToolSchema,
} from '../domain.js';
import { recordFailure, selectExperiences } from '../exp/index.js';
import type { Message, ModelClient, ToolCall } from '../model/index.js';
import { readAnchors } from '../store/anchors.js';
import { replaySession, startSession, type CompactionEvent } from '../store/session.js';
import { spillOutput } from '../store/spill.js';
import { appendTrace, type Attempt } from '../store/trace.js';
import { failure, type ToolRegistry } from '../tools/registry.js';
import { approvalOutcome, dangerousCommand } from './approval.js';
import { compact, estimateTokens, prunePlaceholder } from './context.js';

export type { ApprovalDecision, ApprovalRequest } from '../domain.js';
export { clearExperiences, listExperiences } from '../exp/index.js';
export { listSessions } from '../store/session.js';

export type RuntimeEvent =
  | ExperienceUpdate
  | { type: 'experience.injected'; turn: number; ids: string[] }
  | { type: 'turn.start'; turn: number }
  | { type: 'model.delta'; delta: string }
  | { type: 'model.retry' }
  | ({ type: 'approval.requested' } & ApprovalRequest)
  | ({ type: 'approval.decided'; decision: ApprovalDecision } & ApprovalRequest)
  | ({ type: 'circuit.open' } & AttemptRef)
  | ({ type: 'repair.start' } & AttemptRef)
  | ({ type: 'repair.end'; ok: boolean } & AttemptRef)
  | ({ type: 'attempt.start'; requestId?: string } & AttemptRef)
  | { type: 'spill'; attemptId: string; toolName: string; spillPath: string; originalChars: number; budget: number }
  | { type: 'prune'; attemptIds: string[] }
  | CompactionEvent
  | { type: 'anchor'; key: string; value: string }
  | ({ type: 'attempt.end' } & Attempt)
  | { type: 'turn.end'; turn: number; error?: string };

export interface RuntimeOptions {
  requestApproval?: (request: ApprovalRequest, signal?: AbortSignal) => Promise<ApprovalDecision>;
  workspace: string;
  sessionId?: string;
  projectId?: string;
  modelName?: string;
  policy?: Partial<RuntimePolicy>;
  model: ModelClient;
  tools: ToolRegistry;
  onEvent: (event: RuntimeEvent) => void;
}

const system = '使用工具完成任务。算术题必须调用 calculator 并根据结果回答。用用户的语言回复，公式用 $ 或 $$ 包裹。';

const resumedSession = Symbol('resumedSession');

export function prepareResume(workspace: string, sessionId: string) {
  const session = replaySession(workspace, sessionId);
  const model = session.state.model;
  return {
    model,
    open(options: Omit<RuntimeOptions, 'workspace' | 'sessionId' | 'modelName'>) {
      const prepared = { ...options, workspace, sessionId, modelName: model, [resumedSession]: session };
      return new Runtime(prepared);
    },
  };
}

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
  readonly state;
  readonly policy: RuntimePolicy;
  private active?: AbortController;
  private readonly log;
  private readonly grants;
  private readonly turns;
  private readonly pruneCandidates;
  private refreshOnResume: boolean;
  private closed = false;

  constructor(options: RuntimeOptions);
  constructor(private readonly options: RuntimeOptions & { [resumedSession]?: ReturnType<typeof replaySession> }) {
    this.policy = loadRuntimePolicy(options.workspace, { overrides: options.policy });
    const session = options[resumedSession] ?? startSession(options);
    this.state = session.state;
    this.log = session.log;
    this.grants = session.grants;
    this.turns = session.turns;
    this.pruneCandidates = session.pruneCandidates;
    this.refreshOnResume = !!options[resumedSession];
  }

  static resume(options: RuntimeOptions & { sessionId: string }) {
    return prepareResume(options.workspace, options.sessionId).open(options);
  }

  close() {
    if (this.closed) return;
    this.log.append({ type: 'session.end' });
    this.closed = true;
  }

  renameSession(name: string) {
    if (this.closed) throw new Error('会话已关闭');
    this.log.rename(name);
  }

  getApprovalLevel() {
    return this.policy.approvalLevel;
  }

  setApprovalLevel(level: ApprovalLevel) {
    this.policy.approvalLevel = level;
  }

  private messages(): Message[] {
    const { globalSummary, anchors, recentMessages } = this.state;
    const content = [system, ...this.state.injectedExperiences.map(entry => '避坑经验：' + entry.avoidanceRule)].join('\n');
    const messages: Message[] = [{ role: 'system', content }];
    if (globalSummary) messages.push({ role: 'system', content: '背景摘要：\n' + globalSummary });
    const entries = Object.entries(anchors).map(([key, value]) => key + '：\n' + value);
    if (entries.length) messages.push({ role: 'system', content: '状态锚点：\n' + entries.join('\n') });
    return messages.concat(recentMessages);
  }

  private async refreshAnchors() {
    const anchors = await readAnchors(this.options.workspace);
    for (const key of Object.keys(this.state.anchors)) {
      if (!(key in anchors)) this.log.append({ type: 'anchor', key, value: '' });
    }
    this.state.anchors = anchors;
    this.refreshOnResume = false;
    for (const [key, value] of Object.entries(anchors)) {
      const event = { type: 'anchor', key, value } as const;
      this.log.append(event);
      this.options.onEvent(event);
    }
  }

  watermarkStatus(tokens?: number) {
    const used = tokens ?? this.messages().reduce((sum, message) => sum + estimateTokens(message), 0);
    return computeWatermark(used, this.policy);
  }

  watermark() {
    return this.watermarkStatus().ratio;
  }

  private prune(boundary: number) {
    const history = this.state.recentMessages;
    const placeholders: Record<string, string> = {};
    for (let i = 0; i < boundary; i++) {
      const candidate = this.pruneCandidates.get(history[i]);
      if (!candidate) continue;
      const placeholder = prunePlaceholder(this.options.tools.getSchema(candidate.toolName), candidate.result);
      this.pruneCandidates.delete(history[i]);
      if (!placeholder) continue;
      history[i] = { ...history[i], content: placeholder };
      placeholders[candidate.attemptId] = placeholder;
    }
    const attemptIds = Object.keys(placeholders);
    if (attemptIds.length) {
      this.log.append({ type: 'prune', attemptIds, placeholders });
      this.options.onEvent({ type: 'prune', attemptIds });
    }
  }

  private async compress(signal: AbortSignal) {
    const count = this.turns.length - Math.max(1, this.policy.keepTurns);
    if (count <= 0) return;
    const { level } = this.watermarkStatus();
    const firstKept = this.turns[count];
    const history = this.state.recentMessages;
    const boundary = history.indexOf(firstKept.user);
    if (level === 'compaction') {
      const summaries = this.turns.slice(0, count).flatMap(turn => turn.summaries);
      const baseSummary = await abortable(signal, () =>
        compact(this.options.model, this.state.globalSummary, history.slice(0, boundary), summaries, signal));
      signal.throwIfAborted();
      const event = this.log.append({ type: 'compaction', baseSummary, replayFromSeq: firstKept.seq });
      this.state.globalSummary = baseSummary;
      this.state.lastCompactionSeq = event.seq;
      this.turns.splice(0, count);
      history.splice(0, boundary);
      this.options.onEvent(event);
      await this.refreshAnchors();
    } else if (level === 'prune') {
      this.prune(boundary);
    }
  }

  private async evaluateApproval(
    request: ApprovalRequest,
    argsValid: boolean,
    signal: AbortSignal,
  ): Promise<'allow' | 'deny' | 'defer'> {
    const { onEvent, requestApproval } = this.options;
    if (signal.aborted) return 'deny';
    const outcome = approvalOutcome(request, this.grants.has(request.toolName));
    if (outcome === 'auto') return 'allow';
    // Defer interactive prompts until arguments validate; definitive denials still short-circuit repair.
    if (!argsValid && outcome === 'ask' && requestApproval) return 'defer';
    const requested = { type: 'approval.requested' as const, ...request };
    this.log.append(requested);
    onEvent(requested);
    const decision = outcome === 'ask' && requestApproval
      ? await abortable(signal, () => requestApproval(request, signal)).catch(() => 'deny' as const)
      : 'deny';
    if (signal.aborted) return 'deny';
    const decided = { type: 'approval.decided' as const, ...request, decision };
    this.log.append(decided);
    if (decision === 'allow_session' && !request.dangerous) this.grants.add(request.toolName);
    onEvent(decided);
    return decision === 'deny' ? 'deny' : 'allow';
  }

  interrupt() {
    this.active?.abort();
  }

  async turn(prompt: string, options: { signal?: AbortSignal } = {}): Promise<{ answer: string } | { error: string }> {
    if (this.closed) return { error: '会话已关闭' };
    if (this.active) return { error: '已有回合正在执行' };
    this.active = new AbortController();
    const signal = options.signal ? AbortSignal.any([this.active.signal, options.signal]) : this.active.signal;
    const turn = ++this.state.retry.turn;
    this.state.retry.perFingerprint = {};
    const { onEvent } = this.options;
    const user: Message = { role: 'user', content: prompt };
    const history = this.state.recentMessages;
    try {
      const event = { type: 'turn.start', turn } as const;
      const { seq } = this.log.append(event);
      onEvent(event);
      signal.throwIfAborted();
      this.injectExperiences(turn);
      this.log.append({ type: 'message.user', turn, content: prompt });
      history.push(user);
      this.turns.push({ user, seq, summaries: [] });
      const answer = await this.run(turn, signal);
      signal.throwIfAborted();
      this.log.append({ type: 'turn.end', turn });
      onEvent({ type: 'turn.end', turn });
      return { answer };
    } catch (cause) {
      const index = history.indexOf(user);
      if (index >= 0) history.splice(index);
      if (this.turns.at(-1)?.user === user) this.turns.pop();
      const error = signal.aborted ? '回合已中断' : cause instanceof Error ? cause.message : String(cause);
      this.log.append({ type: 'turn.end', turn, error });
      onEvent({ type: 'turn.end', turn, error });
      return { error };
    } finally {
      this.active = undefined;
    }
  }

  private injectExperiences(turn: number) {
    const { workspace, tools, onEvent } = this.options;
    this.state.injectedExperiences = selectExperiences(
      workspace, this.state.projectId, tools.definitions(), this.policy.maxInjectedExperiences,
    );
    const ids = this.state.injectedExperiences.map(entry => entry.id);
    if (!ids.length) return;
    this.log.append({ type: 'experience.injection', turn, ids });
    onEvent({ type: 'experience.injected', turn, ids });
  }

  private async decide(signal: AbortSignal) {
    const { model, tools, onEvent } = this.options;
    for (let retry = 0; ; retry++) {
      let streaming = true;
      try {
        return await abortable(signal, () => model.decide({
          signal, messages: this.messages(), tools: tools.definitions(),
          onDelta: delta => {
            if (streaming && !signal.aborted) onEvent({ type: 'model.delta', delta });
          },
        }));
      } catch (cause) {
        signal.throwIfAborted();
        if (retry) throw new Error('模型请求重试后仍失败：' + (cause instanceof Error ? cause.message : cause));
        onEvent({ type: 'model.retry' });
      } finally {
        streaming = false;
      }
    }
  }

  private async run(turn: number, signal: AbortSignal) {
    const history = this.state.recentMessages;
    for (let step = 0; step < 12; step++) {
      signal.throwIfAborted();
      await this.compress(signal);
      if (this.refreshOnResume) await this.refreshAnchors();
      const decision = await this.decide(signal);
      signal.throwIfAborted();
      this.log.append({ type: 'message.assistant', turn, content: decision.content, toolCalls: decision.toolCalls });
      if (!decision.toolCalls?.length) {
        history.push({ role: 'assistant', content: decision.content, toolCalls: decision.toolCalls });
        return decision.content;
      }
      // Publish the assistant call and its final results together, after any repairs.
      const toolCalls = decision.toolCalls.map(call => ({ ...call }));
      const replies: Message[] = [];
      for (const call of toolCalls) {
        const { result, attemptId } = await this.execute(turn, call, signal);
        const message: Message = { role: 'tool', toolCallId: call.id, content: JSON.stringify(result) };
        this.pruneCandidates.set(message, { attemptId, toolName: call.name, result });
        replies.push(message);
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

  private async execute(turn: number, call: ToolCall, signal: AbortSignal): Promise<{ result: ToolResult; attemptId: string }> {
    const { model, tools, onEvent } = this.options;
    const schema = tools.getSchema(call.name);
    const key = fingerprint(call);
    let raw = call.arguments;
    let repairCount = 0;
    while (true) {
      signal.throwIfAborted();
      const { result, attemptId, executed } = await this.attempt(turn, { ...call, arguments: raw }, schema, repairCount, signal);
      signal.throwIfAborted();
      if (result.ok || !schema) return { result, attemptId };
      const action = recovery(result.error, schema.kind, executed);
      if (action === 'stop' || (action === 'repair' && !model.repair)) return { result, attemptId };

      // Keep the tool-call envelope required by the model, excluding repair inputs and outputs.
      if (action === 'repair') call.arguments = '{}';
      const { name, description, parameters } = schema;
      const event = { turn, attemptId, toolName: name };
      if (!this.reserveRetry(key)) {
        const circuit = failure('circuit_open', '重试额度已用尽');
        const summary: ToolCallSummary = {
          toolName: name, status: 'circuit_open', abstractResult: circuit.summary, timestamp: Date.now(),
        };
        this.state.toolHistory.push(summary);
        this.turns.at(-1)?.summaries.push(summary);
        this.log.append({
          type: 'circuit.open', ...event, timestamp: summary.timestamp, result: circuit, scrubArgs: action === 'repair',
        });
        onEvent({ type: 'circuit.open', ...event });
        return { result: circuit, attemptId };
      }
      if (action === 'retry' || !model.repair) continue;
      const { code, message, hint, validRange } = result.error;
      this.log.append({ type: 'repair.start', ...event });
      onEvent({ type: 'repair.start', ...event });
      try {
        raw = await abortable(signal, () => model.repair!({
          tool: { name, description, parameters }, arguments: raw, error: { code, message, hint, validRange },
        }, signal));
        signal.throwIfAborted();
        repairCount++;
      } catch {
        const result = signal.aborted
          ? failure('interrupted', '参数修复已中断')
          : failure('repair_failed', '参数修复请求失败');
        this.log.append({ type: 'repair.end', ...event, ok: false, result });
        onEvent({ type: 'repair.end', ...event, ok: false });
        signal.throwIfAborted();
        return { result, attemptId };
      }
      this.log.append({ type: 'repair.end', ...event, ok: true });
      onEvent({ type: 'repair.end', ...event, ok: true });
    }
  }

  private async attempt(
    turn: number, call: ToolCall, schema: ToolSchema | undefined, repairCount: number, signal: AbortSignal,
  ) {
    const { tools, workspace, onEvent } = this.options;
    const attemptId = randomUUID();
    const requestId = attemptId;
    const info = { attemptId, turn, toolName: call.name, toolCallId: call.id };
    this.log.append({ type: 'attempt.start', ...info, args: call.arguments });
    onEvent({ type: 'attempt.start', turn, attemptId, requestId, toolName: call.name });
    const start = performance.now();
    const prepared = tools.prepareCall(call.name, call.arguments);
    const approval = schema
      ? await this.evaluateApproval({
        turn, attemptId, toolName: call.name, level: this.getApprovalLevel(), risk: schema.risk,
        dangerous: schema.risk === 'exec' && prepared.ok && dangerousCommand(prepared.args),
        args: prepared.ok ? structuredClone(prepared.args) : call.arguments,
      }, prepared.ok, signal)
      : 'allow';
    let result: ToolResult;
    if (signal.aborted || approval === 'deny') {
      result = failure('permission_denied', '已拒绝执行 ' + call.name);
    } else if (!prepared.ok) {
      result = prepared;
    } else {
      if (schema?.kind === 'mutating') {
        this.state.checkpoints.push({ turn, toolName: call.name, args: structuredClone(prepared.args) });
      }
      result = await prepared.execute({ requestId, signal, timeoutMs: this.policy.toolTimeoutMs });
    }
    const budget = schema?.outputBudget ?? this.policy.defaultOutputBudget;
    const output = result.ok ? result.content : result.error.message;
    if (!signal.aborted && output.length > budget) {
      const { content, spillPath } = await spillOutput({
        workspace, sessionId: this.state.sessionId, attemptId, output, budget,
      });
      if (result.ok) {
        result = { ...result, content, spillPath };
      } else {
        result = {
          ...result, spillPath,
          error: { ...result.error, message: content },
          summary: result.summary.length > budget ? content : result.summary,
        };
      }
      onEvent({ type: 'spill', attemptId, toolName: call.name, spillPath, originalChars: output.length, budget });
    }
    if (signal.aborted) result = failure('interrupted', '工具执行已中断');
    const summary: ToolCallSummary = {
      toolName: call.name, status: signal.aborted ? 'interrupted' : result.ok ? 'success' : 'failed',
      abstractResult: result.summary, timestamp: Date.now(),
    };
    const attempt: Attempt = {
      ...summary, attemptId, requestId, repairCount, turn, sessionId: this.state.sessionId,
      durationMs: Math.round(performance.now() - start),
      spillPath: result.spillPath,
      error: result.ok ? undefined : result.error,
    };
    this.log.append({
      type: 'attempt.end', ...info, repairCount, status: summary.status, summary: result.summary,
      timestamp: summary.timestamp, durationMs: attempt.durationMs, result, spillPath: result.spillPath, error: attempt.error,
    });
    this.state.toolHistory.push(summary);
    this.turns.at(-1)?.summaries.push(summary);
    await appendTrace(workspace, attempt, this.policy);
    onEvent({ type: 'attempt.end', ...attempt });
    signal.throwIfAborted();
    if (!result.ok && result.error.code !== 'permission_denied') {
      const updates = await recordFailure(workspace, this.state, call.name, result.error, this.options.model, signal);
      const demoted = new Set(updates.filter(update => update.reason === 'demoted').map(update => update.id));
      if (demoted.size) {
        this.state.injectedExperiences = this.state.injectedExperiences.filter(entry => !demoted.has(entry.id));
      }
      for (const update of updates) {
        this.log.append(update);
        onEvent(update);
      }
    }
    return { result, attemptId, executed: approval === 'allow' && prepared.ok };
  }
}
