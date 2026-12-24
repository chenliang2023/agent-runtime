import type OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { ThinkingLevel } from '../domain.js';
import type { Message, ModelClient } from './index.js';

function toMessage(message: Message): ChatCompletionMessageParam {
  if (message.role === 'tool') {
    return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
  }
  if (message.role === 'assistant') {
    return {
      role: 'assistant', content: message.content || null,
      tool_calls: message.toolCalls?.length ? message.toolCalls.map(({ id, name, arguments: args }) => ({
        type: 'function', id, function: { name, arguments: args },
      })) : undefined,
    };
  }
  return message;
}

export interface OpenAICompatibleOptions {
  apiKey: string;
  baseURL: string;
  model: string;
  thinking?: ThinkingLevel;
  sendReasoningEffort?: boolean;
}

export function extractReasoningDelta(chunk: unknown): string | undefined {
  const delta = (chunk as {
    choices?: Array<{ delta?: { reasoning_content?: unknown; reasoning?: unknown } }>;
  })?.choices?.[0]?.delta;
  if (!delta) return undefined;
  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) return delta.reasoning_content;
  if (typeof delta.reasoning === 'string' && delta.reasoning) return delta.reasoning;
  return undefined;
}

export function buildReasoningPayload(thinking: ThinkingLevel | undefined, sendReasoningEffort = true) {
  if (!sendReasoningEffort || !thinking || thinking === 'auto' || thinking === 'off') return {};
  return { reasoning_effort: thinking };
}

function isReasoningParamError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const status = (error as { status?: number })?.status;
  const badStatus = status === undefined || status === 400 || status === 422;
  return badStatus && /reasoning_effort|unknown.*param|unrecognized.*request|unsupported.*(reasoning|effort)/i.test(message);
}

export function createOpenAICompatibleClient({
  apiKey, baseURL, model, thinking: defaultThinking, sendReasoningEffort = true,
}: OpenAICompatibleOptions): ModelClient {
  if (!apiKey.trim()) throw new Error('API Key 未设置，请先配置端点或设置 DEEPSEEK_API_KEY');
  const options = {
    apiKey: apiKey.trim(),
    baseURL,
    maxRetries: 0, // The Runtime owns the single retry for each decision.
  };
  let client: OpenAI | undefined;
  async function getCompletions() {
    if (!client) {
      const { default: OpenAI } = await import('openai');
      client ??= new OpenAI(options);
    }
    return client.chat.completions;
  }
  return {
    async repair(request, signal) {
      const completions = await getCompletions();
      const { choices } = await completions.create({
        model, response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: '根据工具定义和错误修正参数。仅输出修正后的 JSON 参数对象。' },
          { role: 'user', content: JSON.stringify(request) },
        ],
      }, { signal });
      const choice = choices[0];
      if (choice?.finish_reason !== 'stop' || !choice.message.content) throw new Error('参数修复未完成');
      return choice.message.content;
    },
    async decide({ messages, tools, onDelta, onThinking, thinking, signal }) {
      const completions = await getCompletions();
      const effectiveThinking = thinking ?? defaultThinking;
      const extra = buildReasoningPayload(effectiveThinking, sendReasoningEffort);
      try {
        const stream = completions.stream({
          model,
          messages: messages.map(toMessage),
          tools: tools.length ? tools.map(({ name, description, parameters }) => ({
            type: 'function', function: { name, description, parameters },
          })) : undefined,
          ...extra,
        } as Parameters<typeof completions.stream>[0], { signal });
        stream.on('content.delta', ({ delta }) => onDelta(delta));
        if (onThinking) {
          stream.on('chunk', chunk => {
            const reasoning = extractReasoningDelta(chunk);
            if (reasoning) onThinking(reasoning);
          });
        }
        const { choices } = await stream.finalChatCompletion();
        const choice = choices[0];
        if (!choice) throw new Error('模型未返回有效响应');
        const { message, finish_reason: reason } = choice;
        if (reason !== 'stop' && reason !== 'tool_calls') throw new Error('模型响应中断：' + reason);
        const toolCalls = message.tool_calls?.map(call => {
          if (call.type !== 'function') throw new Error('不支持的工具类型');
          return { id: call.id, name: call.function.name, arguments: call.function.arguments };
        });
        const content = message.content ?? '';
        if (!content && !toolCalls?.length) throw new Error('模型返回了空响应');
        return { content, toolCalls: toolCalls?.length ? toolCalls : undefined };
      } catch (error) {
        if ('reasoning_effort' in extra && isReasoningParamError(error)) {
          throw new Error(
            `当前中转站或模型不支持 reasoning_effort=${effectiveThinking}。请用 /thinking auto 恢复默认，或在 /endpoint 中关闭思考参数透传。`,
          );
        }
        throw error;
      }
    },
  };
}

export function deepSeek(model: string): ModelClient {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) throw new Error('请在环境变量或 .env 中设置 DEEPSEEK_API_KEY');
  return createOpenAICompatibleClient({
    apiKey,
    baseURL: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
    model,
  });
}
