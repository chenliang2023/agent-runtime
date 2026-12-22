import { randomUUID } from 'node:crypto';
import { defaultPolicy, type RuntimePolicy, type ToolCallSummary } from '../domain.js';
import type { Message, ModelClient, ToolCall } from '../model/index.js';
import { readAnchors } from '../store/anchors.js';
import { SessionLog, type CompactionEvent } from '../store/session-log.js';
import { spillOutput } from '../store/spill.js';
import { appendTrace, type Attempt } from '../store/trace.js';
import type { ToolRegistry } from '../tools/registry.js';
import { compact, estimateTokens, prunePlaceholder } from './context.js';

export type RuntimeEvent =
  | { type: 'turn.start'; turn: number }
  | { type: 'model.delta'; delta: string }
  | { type: 'model.retry' }
  | { type: 'attempt.start'; turn: number; attemptId: string; toolName: string }
  | { type: 'spill'; attemptId: string; toolName: string; spillPath: string; originalChars: number; budget: number }
  | { type: 'prune'; attemptIds: string[] }
  | CompactionEvent
  | { type: 'anchor'; key: string; value: string }
  | ({ type: 'attempt.end' } & Attempt)
  | { type: 'turn.end'; turn: number; error?: string };

interface SessionState {
  sessionId: string;
  globalSummary: string;
  anchors: Record<string, string>;
  lastCompactionSeq: number;
  recentMessages: Message[];
  toolHistory: ToolCallSummary[];
}

interface RuntimeOptions {
  workspace: string;
  model: ModelClient;
  tools: ToolRegistry;
  policy?: Partial<RuntimePolicy>;
  onEvent: (event: RuntimeEvent) => void;
}

const system: Message = {
  role: 'system',
  content: '使用工具完成任务。算术题必须调用 calculator 并根据结果回答。用用户的语言回复，公式用 $ 或 $$ 包裹。',
};

export class Runtime {
  readonly state: SessionState = {
    sessionId: randomUUID(), globalSummary: '', anchors: {}, lastCompactionSeq: 0,
    recentMessages: [], toolHistory: [],
  };
  private readonly policy: RuntimePolicy;
  private readonly log: SessionLog;
  private readonly turns: { user: Message; seq: number; summaries: ToolCallSummary[] }[] = [];
  private readonly pruneCandidates = new WeakMap<Message, { attemptId: string; placeholder: string }>();
  private turnNumber = 0;

  constructor(private readonly options: RuntimeOptions) {
    this.policy = { ...defaultPolicy, ...options.policy };
    this.log = new SessionLog(options.workspace, this.state.sessionId);
  }

  private messages(): Message[] {
    const { globalSummary, anchors, recentMessages } = this.state;
    const messages: Message[] = [system];
    if (globalSummary) messages.push({ role: 'system', content: '背景摘要：\n' + globalSummary });
    const entries = Object.entries(anchors).map(([key, value]) => key + '：\n' + value);
    if (entries.length) messages.push({ role: 'system', content: '状态锚点：\n' + entries.join('\n') });
    return messages.concat(recentMessages);
  }

  private async refreshAnchors() {
    this.state.anchors = await readAnchors(this.options.workspace);
    for (const [key, value] of Object.entries(this.state.anchors)) {
      this.options.onEvent({ type: 'anchor', key, value });
    }
  }

  watermark() {
    const { windowTokens, outputReserveTokens } = this.policy;
    const usedTokens = this.messages().reduce((sum, message) => sum + estimateTokens(message), 0);
    return usedTokens / Math.max(1, windowTokens - outputReserveTokens);
  }

  private prune(boundary: number) {
    const history = this.state.recentMessages;
    const attemptIds: string[] = [];
    for (let i = 0; i < boundary; i++) {
      const candidate = this.pruneCandidates.get(history[i]);
      if (!candidate) continue;
      history[i] = { ...history[i], content: candidate.placeholder };
      attemptIds.push(candidate.attemptId);
    }
    if (attemptIds.length) this.options.onEvent({ type: 'prune', attemptIds });
  }

  private async compress() {
    const count = this.turns.length - Math.max(1, this.policy.keepTurns);
    if (count <= 0) return;
    const level = this.watermark();
    const firstKept = this.turns[count];
    const history = this.state.recentMessages;
    const boundary = history.indexOf(firstKept.user);
    if (level >= this.policy.compactionWatermark) {
      const summaries = this.turns.slice(0, count).flatMap(turn => turn.summaries);
      const baseSummary = await compact(this.options.model, this.state.globalSummary, history.slice(0, boundary), summaries);
      const event = await this.log.append({ type: 'compaction', baseSummary, replayFromSeq: firstKept.seq });
      this.state.globalSummary = baseSummary;
      this.state.lastCompactionSeq = event.seq;
      this.turns.splice(0, count);
      history.splice(0, boundary);
      this.options.onEvent(event);
      await this.refreshAnchors();
    } else if (level >= this.policy.pruneWatermark) {
      this.prune(boundary);
    }
  }

  async turn(prompt: string): Promise<{ answer: string } | { error: string }> {
    const turn = ++this.turnNumber;
    const { onEvent } = this.options;
    const user: Message = { role: 'user', content: prompt };
    const history = this.state.recentMessages;
    history.push(user);
    try {
      const event = { type: 'turn.start', turn } as const;
      onEvent(event);
      const { seq } = await this.log.append(event);
      this.turns.push({ user, seq, summaries: [] });
      const answer = await this.run(turn);
      onEvent({ type: 'turn.end', turn });
      return { answer };
    } catch (cause) {
      history.splice(history.indexOf(user));
      if (this.turns.at(-1)?.user === user) this.turns.pop();
      const error = cause instanceof Error ? cause.message : String(cause);
      onEvent({ type: 'turn.end', turn, error });
      return { error };
    }
  }

  private async run(turn: number) {
    const { model, tools, onEvent } = this.options;
    const history = this.state.recentMessages;
    for (let step = 0; step < 12; step++) {
      await this.compress();
      const decide = () => model.decide({
        messages: this.messages(),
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
    let result = await tools.executeCall(call.name, call.arguments);
    const schema = tools.getSchema(call.name);
    const budget = schema?.outputBudget ?? this.policy.defaultOutputBudget;
    const output = result.ok ? result.content : result.error.message;
    if (output.length > budget) {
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
    const summary: ToolCallSummary = {
      toolName: call.name, status: result.ok ? 'success' : 'failed',
      abstractResult: result.summary, timestamp: Date.now(),
    };
    this.state.toolHistory.push(summary);
    this.turns.at(-1)!.summaries.push(summary);
    const attempt: Attempt = {
      ...summary, attemptId, turn, sessionId: this.state.sessionId,
      durationMs: Math.round(performance.now() - start),
      spillPath: result.spillPath,
      error: result.ok ? undefined : result.error,
    };
    const message: Message = { role: 'tool', toolCallId: call.id, content: JSON.stringify(result) };
    const placeholder = prunePlaceholder(schema, result);
    if (placeholder) this.pruneCandidates.set(message, { attemptId, placeholder });
    this.state.recentMessages.push(message);
    await appendTrace(workspace, attempt);
    onEvent({ type: 'attempt.end', ...attempt });
  }
}
