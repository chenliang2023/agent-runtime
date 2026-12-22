import { randomUUID } from 'node:crypto';
import type { ExperienceUpdate, RuntimePolicy, ToolCallSummary } from '../domain.js';
import { recordFailure, selectExperiences } from '../exp/index.js';
import type { Message, ModelClient, ToolCall } from '../model/index.js';
import { replaySession, startSession } from '../store/session.js';
import { appendTrace, type Attempt } from '../store/trace.js';
import type { ToolRegistry } from '../tools/registry.js';

export { clearExperiences, listExperiences } from '../exp/index.js';
export { listSessions } from '../store/session.js';

export type RuntimeEvent =
  | ExperienceUpdate
  | { type: 'experience.injected'; turn: number; ids: string[] }
  | { type: 'turn.start'; turn: number }
  | { type: 'model.delta'; delta: string }
  | { type: 'model.retry' }
  | { type: 'attempt.start'; turn: number; attemptId: string; toolName: string }
  | ({ type: 'attempt.end' } & Attempt)
  | { type: 'turn.end'; turn: number; error?: string };

export interface RuntimeOptions {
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

export class Runtime {
  readonly state;
  private readonly log;
  private turnNumber;
  private closed = false;

  constructor(options: RuntimeOptions);
  constructor(private readonly options: RuntimeOptions & { [resumedSession]?: ReturnType<typeof replaySession> }) {
    const session = options[resumedSession] ?? startSession(options);
    this.state = session.state;
    this.log = session.log;
    this.turnNumber = session.turn;
  }

  static resume(options: RuntimeOptions & { sessionId: string }) {
    return prepareResume(options.workspace, options.sessionId).open(options);
  }

  close() {
    if (this.closed) return;
    this.log.append({ type: 'session.end' });
    this.closed = true;
  }

  async turn(prompt: string): Promise<{ answer: string } | { error: string }> {
    if (this.closed) return { error: '会话已关闭' };
    const turn = ++this.turnNumber;
    const { onEvent } = this.options;
    const savedLength = this.state.recentMessages.length;
    try {
      this.log.append({ type: 'turn.start', turn });
      onEvent({ type: 'turn.start', turn });
      this.injectExperiences(turn);
      this.log.append({ type: 'message.user', turn, content: prompt });
      this.state.recentMessages.push({ role: 'user', content: prompt });
      const answer = await this.run(turn);
      this.log.append({ type: 'turn.end', turn });
      onEvent({ type: 'turn.end', turn });
      return { answer };
    } catch (cause) {
      this.state.recentMessages.length = savedLength;
      const error = cause instanceof Error ? cause.message : String(cause);
      this.log.append({ type: 'turn.end', turn, error });
      onEvent({ type: 'turn.end', turn, error });
      return { error };
    }
  }

  private injectExperiences(turn: number) {
    const { workspace, tools, policy, onEvent } = this.options;
    this.state.injectedExperiences = selectExperiences(
      workspace, this.state.projectId, tools.definitions(), policy?.maxInjectedExperiences,
    );
    const ids = this.state.injectedExperiences.map(entry => entry.id);
    if (!ids.length) return;
    this.log.append({ type: 'experience.injection', turn, ids });
    onEvent({ type: 'experience.injected', turn, ids });
  }

  private context(): Message[] {
    const { globalSummary, anchors, recentMessages } = this.state;
    const parts = [system];
    if (globalSummary) parts.push('背景摘要：' + globalSummary);
    for (const [key, value] of Object.entries(anchors)) parts.push(key + '：' + value);
    for (const entry of this.state.injectedExperiences) parts.push('避坑经验：' + entry.avoidanceRule);
    return [{ role: 'system', content: parts.join('\n') }, ...recentMessages];
  }

  private async run(turn: number) {
    const { model, tools, onEvent } = this.options;
    const history = this.state.recentMessages;
    for (let step = 0; step < 12; step++) {
      const decide = () => model.decide({
        messages: this.context(),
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
      const { content, toolCalls } = decision;
      this.log.append({ type: 'message.assistant', turn, content, toolCalls });
      history.push({ role: 'assistant', content, toolCalls });
      if (!toolCalls?.length) return content;
      for (const call of toolCalls) await this.attempt(turn, call);
    }
    throw new Error('本回合已达到模型调用上限');
  }

  private async attempt(turn: number, call: ToolCall) {
    const { tools, workspace, onEvent } = this.options;
    const attemptId = randomUUID();
    const info = { attemptId, turn, toolName: call.name, toolCallId: call.id };
    this.log.append({ type: 'attempt.start', ...info, args: call.arguments });
    onEvent({ type: 'attempt.start', turn, attemptId, toolName: call.name });
    const start = performance.now();
    const result = await tools.executeCall(call.name, call.arguments);
    const summary: ToolCallSummary = {
      toolName: call.name, status: result.ok ? 'success' : 'failed',
      abstractResult: result.summary, timestamp: Date.now(),
    };
    const attempt: Attempt = {
      ...summary, attemptId, turn, sessionId: this.state.sessionId,
      durationMs: Math.round(performance.now() - start),
      error: result.ok ? undefined : result.error,
    };
    this.log.append({
      type: 'attempt.end', ...info, status: summary.status, summary: result.summary,
      timestamp: summary.timestamp, durationMs: attempt.durationMs, result, spillPath: result.spillPath, error: attempt.error,
    });
    this.state.toolHistory.push(summary);
    this.state.recentMessages.push({
      role: 'tool', toolCallId: call.id, content: JSON.stringify(result),
    });
    await appendTrace(workspace, attempt);
    onEvent({ type: 'attempt.end', ...attempt });
    if (!result.ok && result.error.code !== 'permission_denied') {
      const updates = await recordFailure(workspace, this.state, call.name, result.error, this.options.model);
      const demoted = new Set(updates.filter(update => update.reason === 'demoted').map(update => update.id));
      if (demoted.size) {
        this.state.injectedExperiences = this.state.injectedExperiences.filter(entry => !demoted.has(entry.id));
      }
      for (const update of updates) {
        this.log.append(update);
        onEvent(update);
      }
    }
  }
}
