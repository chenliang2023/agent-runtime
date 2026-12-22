import { randomUUID } from 'node:crypto';
import type { ToolCallSummary } from '../domain.js';
import type { Message, ModelClient, ToolCall } from '../model/index.js';
import { appendTrace, type Attempt } from '../store/trace.js';
import type { ToolRegistry } from '../tools/registry.js';

export type RuntimeEvent =
  | { type: 'turn.start'; turn: number }
  | { type: 'model.delta'; delta: string }
  | { type: 'model.retry' }
  | { type: 'attempt.start'; turn: number; attemptId: string; toolName: string }
  | ({ type: 'attempt.end' } & Attempt)
  | { type: 'turn.end'; turn: number; error?: string };

interface SessionState {
  sessionId: string;
  recentMessages: Message[];
  toolHistory: ToolCallSummary[];
}

interface RuntimeOptions {
  workspace: string;
  model: ModelClient;
  tools: ToolRegistry;
  onEvent: (event: RuntimeEvent) => void;
}

const system: Message = {
  role: 'system',
  content: '使用工具完成任务。算术题必须调用 calculator 并根据结果回答。用用户的语言回复，公式用 $ 或 $$ 包裹。',
};

export class Runtime {
  readonly state: SessionState = { sessionId: randomUUID(), recentMessages: [], toolHistory: [] };
  private turnNumber = 0;

  constructor(private readonly options: RuntimeOptions) {}

  async turn(prompt: string): Promise<{ answer: string } | { error: string }> {
    const turn = ++this.turnNumber;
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
      history.push({ role: 'assistant', ...decision });
      if (!decision.toolCalls?.length) return decision.content;
      for (const call of decision.toolCalls) await this.attempt(turn, call);
    }
    throw new Error('本回合已达到模型调用上限');
  }

  private async attempt(turn: number, call: ToolCall) {
    const { tools, workspace, onEvent } = this.options;
    const attemptId = randomUUID();
    onEvent({ type: 'attempt.start', turn, attemptId, toolName: call.name });
    const start = performance.now();
    const result = await tools.executeCall(call.name, call.arguments);
    const summary: ToolCallSummary = {
      toolName: call.name, status: result.ok ? 'success' : 'failed',
      abstractResult: result.summary, timestamp: Date.now(),
    };
    this.state.toolHistory.push(summary);
    const attempt: Attempt = {
      ...summary, attemptId, turn, sessionId: this.state.sessionId,
      durationMs: Math.round(performance.now() - start),
      error: result.ok ? undefined : result.error,
    };
    this.state.recentMessages.push({
      role: 'tool', toolCallId: call.id, content: JSON.stringify(result),
    });
    await appendTrace(workspace, attempt);
    onEvent({ type: 'attempt.end', ...attempt });
  }
}
