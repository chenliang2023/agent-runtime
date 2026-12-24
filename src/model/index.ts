import type { ThinkingLevel, ToolError, ToolSchema } from '../domain.js';

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface Decision {
  content: string;
  toolCalls?: ToolCall[];
}

export type Message =
  | { role: 'system' | 'user'; content: string }
  | ({ role: 'assistant' } & Decision)
  | { role: 'tool'; toolCallId: string; content: string };

export interface RepairRequest {
  tool: Pick<ToolSchema, 'name' | 'description' | 'parameters'>;
  arguments: string;
  error: Omit<ToolError, 'retryable'>;
}

export interface ModelClient {
  repair?(request: RepairRequest, signal?: AbortSignal): Promise<string>;
  decide(request: {
    messages: Message[];
    tools: ToolSchema[];
    signal?: AbortSignal;
    thinking?: ThinkingLevel;
    onDelta: (delta: string) => void;
    onThinking?: (delta: string) => void;
  }): Promise<Decision>;
}
