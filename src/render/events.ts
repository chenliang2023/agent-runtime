import type { RuntimeEvent } from '../runtime/index.js';

export function formatEvent(event: RuntimeEvent): string {
  switch (event.type) {
    case 'attempt.start': return '正在执行 ' + event.toolName;
    case 'spill': return event.toolName + ' · 输出外溢至 ' + event.spillPath;
    case 'prune': return '微压缩 · 已折叠 ' + event.attemptIds.length + ' 条工具结果';
    case 'compaction': return '已压缩较早回合，背景摘要已更新';
    case 'anchor': return '已重注状态锚点 · ' + event.key;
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

export function formatStatus(model: string, messages: number, activeTool?: string, watermark?: number) {
  let status = model + '  ·  上下文 ' + messages + ' 条消息';
  if (watermark !== undefined) status += '  ·  水位 ' + Math.round(watermark * 100) + '%';
  return activeTool ? status + '  ·  ' + activeTool : status;
}
