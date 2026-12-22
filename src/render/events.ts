import { stripVTControlCharacters } from 'node:util';
import type { Watermark } from '../config.js';
import type { ApprovalLevel } from '../domain.js';
import type { Message } from '../model/index.js';
import type { RuntimeEvent } from '../runtime/index.js';
import type { TraceRecord } from '../store/trace.js';
import { renderMarkdown } from './markdown.js';

export const approvalLabels = {
  allow_once: '允许一次', allow_session: '本次会话总是允许', deny: '拒绝',
};

export function formatEvent(event: RuntimeEvent | ({ type: 'attempt.end' } & TraceRecord)): string {
  switch (event.type) {
    case 'approval.requested': {
      const warning = event.dangerous ? ' · 危险命令，请仔细核对' : '';
      return event.toolName + ' · ' + event.risk + warning + '\n' + JSON.stringify(event.args);
    }
    case 'approval.decided': return event.toolName + ' · ' + approvalLabels[event.decision];
    case 'repair.start': return '正在修复 ' + event.toolName + ' 的参数';
    case 'repair.end': return event.toolName + (event.ok ? ' 参数修复完成' : ' 参数修复失败');
    case 'circuit.open': return event.toolName + ' 重试额度已用尽，已熔断';
    case 'experience.injected': return '已注入 ' + event.ids.length + ' 条避坑经验';
    case 'experience.updated': {
      const status = event.status === 'injectable' ? '可注入' : '仅记录';
      return '避坑经验 · ' + (event.toolName ?? event.id) + ' · ' + status;
    }
    case 'attempt.start': return '正在执行 ' + event.toolName;
    case 'spill': return event.toolName + ' · 输出外溢至 ' + event.spillPath;
    case 'prune': return '微压缩 · 已折叠 ' + event.attemptIds.length + ' 条工具结果';
    case 'compaction': return '已压缩较早回合，背景摘要已更新';
    case 'anchor': return '已重注状态锚点 · ' + event.key;
    case 'attempt.end': {
      if (event.status === 'interrupted') return event.toolName + ' · ' + event.durationMs + ' ms · 已中断';
      const result = event.error ? '失败：' + event.error.message : event.abstractResult;
      return event.toolName + ' · ' + event.durationMs + ' ms · ' + result;
    }
    case 'turn.end': return event.error ? '错误：' + event.error : '';
    case 'model.retry': return '正在重试模型请求';
    case 'model.delta': return event.delta;
    case 'turn.start': return '正在请求模型';
  }
}

export function formatStatus(
  model: string,
  messages: number,
  activeTool?: string,
  watermark?: number | Watermark,
  approvalLevel?: ApprovalLevel,
) {
  let status = model + '  ·  上下文 ' + messages + ' 条消息';
  if (watermark !== undefined) {
    const ratio = typeof watermark === 'number' ? watermark : watermark.ratio;
    status += '  ·  水位 ' + Math.round(ratio * 100) + '%';
    if (typeof watermark !== 'number') {
      if (watermark.level === 'prune') status += '（微压缩阈值）';
      if (watermark.level === 'compaction') status += '（压缩阈值）';
    }
  }
  if (activeTool) status += '  ·  ' + activeTool;
  if (approvalLevel) status += '  ·  审批 ' + approvalLevel;
  return status;
}

export function formatHistory(globalSummary: string, messages: Message[]): string[] {
  const lines = globalSummary ? ['背景摘要：' + renderMarkdown(globalSummary)] : [];
  for (const message of messages) {
    if (message.role === 'user') lines.push('› ' + stripVTControlCharacters(message.content));
    if (message.role === 'assistant' && message.content) lines.push(renderMarkdown(message.content));
  }
  return lines;
}
