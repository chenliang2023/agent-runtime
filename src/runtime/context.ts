import type { ToolCallSummary, ToolResult, ToolSchema } from '../domain.js';
import type { Message, ModelClient } from '../model/index.js';

export function estimateTokens(message: Message) {
  let text = message.content;
  if (message.role === 'assistant' && message.toolCalls?.length) text += JSON.stringify(message.toolCalls);
  if (message.role === 'tool') text += message.toolCallId;

  // Roughly four ASCII characters or one CJK character per token.
  let tokens = 0;
  for (const char of text) tokens += char.charCodeAt(0) < 128 ? 0.25 : 1;
  return Math.ceil(tokens);
}

const PRUNE_MIN_CHARS = 200;

export function prunePlaceholder(schema: ToolSchema | undefined, result: ToolResult) {
  if (schema?.kind !== 'readonly') return;
  const output = result.ok ? result.content : result.error.message;
  if (output.length < PRUNE_MIN_CHARS) return;
  const source = (result.spillPath ?? result.summary).replace(/\s+/g, ' ');
  const placeholder = '[' + schema.name + ' ' + source + '；内容已折叠，如需请重读]';
  // Failed results can repeat the entire error in their summary.
  if (result.ok && placeholder.length >= output.length) return;
  return placeholder;
}

const fields = ['目标', '已完成', '关键决定', '待办', '涉及文件', '未决问题'];
const heading = new RegExp('^(' + fields.join('|') + ')\\s*(?:[：:]|$)');

function normalizeSummary(content: string) {
  const sections = new Map<string, string>();
  let field: string | undefined = undefined;
  const lines = content.split(/\r?\n/);
  for (let line of lines) {
    const plain = line.trim()
      .replace(/^(?:[#>•-]|\*(?=\s)|\d+[.)、]|\s)+/, '')
      .replace(/^(\*{1,2}|_{1,2})(.+?)(?:\1|$)/, '$2');
    const match = plain.match(heading);
    if (match) {
      field = match[1];
      line = plain.slice(match[0].length);
    }
    if (field && line.trim()) sections.set(field, ((sections.get(field) ?? '') + '\n' + line).trim());
  }
  if (!field && content.trim()) sections.set(fields[0], lines.join('\n').trim());
  return fields.map(key => key + '：' + (sections.get(key) ?? '无')).join('\n');
}

export async function compact(
  model: ModelClient, globalSummary: string, messages: Message[], toolHistory: ToolCallSummary[], signal?: AbortSignal,
) {
  const decision = await model.decide({
    signal,
    messages: [
      { role: 'system', content: '将已有背景摘要、较早回合和工具摘要压缩为新的背景摘要。仅按以下六项逐行输出，缺项写无：\n'
        + fields.map(field => field + '：').join('\n') },
      { role: 'user', content: JSON.stringify({ globalSummary, messages, toolHistory }) },
    ],
    tools: [],
    onDelta: () => {},
  });
  return normalizeSummary(decision.content);
}
