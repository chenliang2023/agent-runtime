import type { RuntimeEvent } from '../runtime/index.js';

export function formatEvent(event: RuntimeEvent): string {
  switch (event.type) {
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

export function formatStatus(model: string, messages: number, activeTool?: string) {
  const status = model + '  ·  上下文 ' + messages + ' 条消息';
  return activeTool ? status + '  ·  ' + activeTool : status;
}
