import type OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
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

export function deepSeek(model: string): ModelClient {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) throw new Error('请在环境变量或 .env 中设置 DEEPSEEK_API_KEY');
  const options = {
    apiKey, baseURL: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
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
    async decide({ messages, tools, onDelta, signal }) {
      const completions = await getCompletions();
      const stream = completions.stream({
        model, messages: messages.map(toMessage),
        tools: tools.length ? tools.map(({ name, description, parameters }) => ({
          type: 'function', function: { name, description, parameters },
        })) : undefined,
      }, { signal });
      stream.on('content.delta', ({ delta }) => onDelta(delta));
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
    },
  };
}
