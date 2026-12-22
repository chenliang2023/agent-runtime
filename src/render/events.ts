import type { Watermark } from '../config.js';
import type { RuntimeEvent } from '../runtime/index.js';
import type { TraceRecord } from '../store/trace.js';

export function formatEvent(event: RuntimeEvent | ({ type: 'attempt.end' } & TraceRecord)): string {
  switch (event.type) {
    case 'attempt.start': return '正在执行 ' + event.toolName;
    case 'approval.requested': return '等待审批 ' + event.toolName;
    case 'approval.decided': return event.toolName + ' · ' + event.decision;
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

export function formatStatus(model: string, messages: number, activeTool?: string, watermark?: Watermark) {
  let status = model + '  ·  上下文 ' + messages + ' 条消息';
  if (watermark) {
    status += '  ·  水位约 ' + Math.round(watermark.ratio * 100) + '%';
    if (watermark.level === 'prune') status += '（微压缩阈值）';
    if (watermark.level === 'compaction') status += '（压缩阈值）';
  }
  return activeTool ? status + '  ·  ' + activeTool : status;
}
