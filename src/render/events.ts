import { stripVTControlCharacters } from 'node:util';
import type { Message } from '../model/index.js';
import type { RuntimeEvent } from '../runtime/index.js';
import { renderMarkdown } from './markdown.js';

export function formatEvent(event: RuntimeEvent): string {
  switch (event.type) {
    case 'experience.injected': return '已注入 ' + event.ids.length + ' 条避坑经验';
    case 'experience.updated': {
      const status = event.status === 'injectable' ? '可注入' : '仅记录';
      return '避坑经验 · ' + (event.toolName ?? event.id) + ' · ' + status;
    }
    case 'attempt.start': return '正在执行 ' + event.toolName;
    case 'attempt.end': {
      const result = event.error ? '失败：' + event.error.message : event.abstractResult;
      return event.toolName + ' · ' + event.durationMs + ' ms · ' + result;
    }
    case 'turn.end': return event.error ? '错误：' + event.error : '';
    case 'model.retry': return '正在重试模型请求';
    case 'model.delta': return event.delta;
    case 'turn.start': return '正在请求模型';
  }
}

export function formatHistory(globalSummary: string, messages: Message[]): string[] {
  const lines = globalSummary ? ['背景摘要：' + renderMarkdown(globalSummary)] : [];
  for (const message of messages) {
    if (message.role === 'user') lines.push('› ' + stripVTControlCharacters(message.content));
    if (message.role === 'assistant' && message.content) lines.push(renderMarkdown(message.content));
  }
  return lines;
}

export function formatStatus(model: string, messages: number, activeTool?: string) {
  const status = model + '  ·  上下文 ' + messages + ' 条消息';
  return activeTool ? status + '  ·  ' + activeTool : status;
}
