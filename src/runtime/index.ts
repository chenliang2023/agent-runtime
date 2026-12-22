import { randomUUID } from 'node:crypto';
import { abortable } from '../abort.js';
import { computeWatermark, loadRuntimePolicy } from '../config.js';
import type { ApprovalDecision, ApprovalEvent, ApprovalRequest, RuntimePolicy, ToolCallSummary, ToolResult } from '../domain.js';
import type { Message, ModelClient, ToolCall } from '../model/index.js';
import { SessionLog, type SessionState } from '../store/session.js';
import { appendTrace, type Attempt } from '../store/trace.js';
import { failure, type ToolRegistry } from '../tools/registry.js';

export type { ApprovalDecision, ApprovalRequest } from '../domain.js';

export type RuntimeEvent =
  | ApprovalEvent
  | { type: 'turn.start'; turn: number }
  | { type: 'model.delta'; delta: string }
  | { type: 'model.retry' }
  | { type: 'attempt.start'; turn: number; attemptId: string; toolName: string }
  | ({ type: 'attempt.end' } & Attempt)
  | { type: 'turn.end'; turn: number; error?: string };

export interface RuntimeOptions {
  workspace: string;
  policy?: Partial<RuntimePolicy>;
  requestApproval?: (request: ApprovalRequest, signal?: AbortSignal) => Promise<ApprovalDecision>;
  model: ModelClient;
  modelName?: string;
  tools: ToolRegistry;
  onEvent: (event: RuntimeEvent) => void;
}

const system: Message = {
  role: 'system',
  content: '使用工具完成任务。算术题必须调用 calculator 并根据结果回答。用用户的语言回复，公式用 $ 或 $$ 包裹。',
};

export class Runtime {
  readonly policy: RuntimePolicy;
  readonly state: SessionState;
  private readonly log: SessionLog;
  private active?: AbortController;

  constructor(private readonly options: RuntimeOptions, sessionId?: string) {
    this.policy = loadRuntimePolicy(options.workspace, { overrides: options.policy });
    this.log = new SessionLog(options.workspace, sessionId, options.modelName);
    this.state = this.log.state;
  }

  static resume(options: RuntimeOptions, sessionId: string) {
    return new Runtime(options, sessionId);
  }

  close() {
    this.log.append({ type: 'session.end' });
  }

  private messages() {
    const { globalSummary, recentMessages } = this.state;
    const prompt = globalSummary ? { ...system, content: system.content + '\n' + globalSummary } : system;
    return [prompt, ...recentMessages];
  }

  watermark(tokens?: number) {
    if (tokens === undefined) {
      const text = JSON.stringify(this.messages());
      const ascii = text.replace(/[^\x00-\x7f]/g, '').length;
      tokens = Math.ceil(ascii / 4) + (text.length - ascii);
    }
    return computeWatermark(tokens, this.policy);
  }

  interrupt() {
    this.active?.abort();
  }

  async turn(prompt: string, options: { signal?: AbortSignal } = {}): Promise<{ answer: string } | { error: string }> {
    if (this.active) return { error: '已有回合正在执行' };
    this.active = new AbortController();
    const signal = options.signal ? AbortSignal.any([this.active.signal, options.signal]) : this.active.signal;
    const turn = ++this.state.turnNumber;
    const { onEvent } = this.options;
    const savedLength = this.state.recentMessages.length;
    try {
      this.log.append({ type: 'turn.start', turn });
      onEvent({ type: 'turn.start', turn });
      this.log.append({ type: 'message.user', turn, content: prompt });
      this.state.recentMessages.push({ role: 'user', content: prompt });
      const answer = await this.run(turn, signal);
      signal.throwIfAborted();
      this.log.append({ type: 'turn.end', turn });
      onEvent({ type: 'turn.end', turn });
      return { answer };
    } catch (cause) {
      this.state.recentMessages.length = savedLength;
      const error = signal.aborted ? '回合已中断' : cause instanceof Error ? cause.message : String(cause);
      this.log.append({ type: 'turn.end', turn, error });
      onEvent({ type: 'turn.end', turn, error });
      return { error };
    } finally {
      this.active = undefined;
    }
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
      const decision = await this.decide(signal);
      signal.throwIfAborted();
      this.log.append({ type: 'message.assistant', turn, ...decision });
      history.push({ role: 'assistant', ...decision });
      if (!decision.toolCalls?.length) return decision.content;
      for (const call of decision.toolCalls) {
        signal.throwIfAborted();
        await this.attempt(turn, call, signal);
      }
    }
    throw new Error('本回合已达到模型调用上限');
  }

  private async authorize(request: ApprovalRequest, signal: AbortSignal) {
    const { requestApproval, onEvent } = this.options;
    const { risk, toolName } = request;
    const level = this.policy.approvalLevel;
    if (risk === 'read' || level === 'full-auto') return true;
    if (level === 'read-only') return false;
    if (level === 'auto-edit' && risk === 'write') return true;
    if (this.state.approvedTools.has(toolName)) return true;
    if (!requestApproval) return level === 'ask' && risk === 'write';

    const requested: ApprovalEvent = { type: 'approval.requested', ...request };
    this.log.append(requested);
    onEvent(requested);
    const decision = await abortable(signal, () => requestApproval(request, signal)).catch(() => 'deny' as const);
    if (signal.aborted) return false;
    const decided: ApprovalEvent = { type: 'approval.decided', ...request, decision };
    this.log.append(decided);
    onEvent(decided);
    if (decision === 'allow_session') this.state.approvedTools.add(toolName);
    return decision === 'allow_once' || decision === 'allow_session';
  }

  private async attempt(turn: number, call: ToolCall, signal: AbortSignal) {
    const { tools, workspace, onEvent } = this.options;
    const attemptId = randomUUID();
    this.log.append({ type: 'attempt.start', turn, attemptId, toolName: call.name, args: call.arguments });
    onEvent({ type: 'attempt.start', turn, attemptId, toolName: call.name });
    const start = performance.now();
    const validated = tools.validateCall(call.name, call.arguments);
    let result: ToolResult;
    if (!validated.ok) {
      result = validated;
    } else {
      const request = { turn, attemptId, toolName: call.name, risk: validated.risk, args: call.arguments };
      const allowed = !signal.aborted && await this.authorize(request, signal);
      result = allowed
        ? await validated.execute({ signal, timeoutMs: this.policy.toolTimeoutMs })
        : failure('permission_denied', '已拒绝执行工具 ' + call.name);
    }
    if (signal.aborted) result = failure('interrupted', '工具执行已中断');
    const summary: ToolCallSummary = {
      toolName: call.name, status: signal.aborted ? 'interrupted' : result.ok ? 'success' : 'failed',
      abstractResult: result.summary, timestamp: Date.now(),
    };
    this.state.toolHistory.push(summary);
    const attempt: Attempt = {
      ...summary, attemptId, turn, sessionId: this.state.sessionId, repairCount: 0,
      durationMs: Math.round(performance.now() - start),
      error: result.ok ? undefined : result.error,
    };
    this.log.append({ type: 'attempt.end', ...attempt, summary: result.summary, toolCallId: call.id, result });
    this.state.recentMessages.push({
      role: 'tool', toolCallId: call.id, content: JSON.stringify(result),
    });
    await appendTrace(workspace, attempt, this.policy);
    onEvent({ type: 'attempt.end', ...attempt });
    signal.throwIfAborted();
  }
}
