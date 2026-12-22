import type { ApprovalLevel } from '../domain.js';
import type { RuntimeEvent } from '../runtime/index.js';

export const approvalLabels = {
  allow_once: '允许一次', allow_session: '本次会话总是允许', deny: '拒绝',
};

export function formatEvent(event: RuntimeEvent): string {
  switch (event.type) {
    case 'approval.requested': {
      const warning = event.dangerous ? ' · 危险命令，请仔细核对' : '';
      return event.toolName + ' · ' + event.risk + warning + '\n' + JSON.stringify(event.args);
    }
    case 'approval.decided': return event.toolName + ' · ' + approvalLabels[event.decision];
    case 'repair.start': return '正在修复 ' + event.toolName + ' 的参数';
    case 'repair.end': return event.toolName + (event.ok ? ' 参数修复完成' : ' 参数修复失败');
    case 'circuit.open': return event.toolName + ' 重试额度已用尽，已熔断';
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

export function formatStatus(
  model: string,
  messages: number,
  activeTool?: string,
  watermark?: number,
  approvalLevel?: ApprovalLevel,
) {
  let status = model + '  ·  上下文 ' + messages + ' 条消息';
  if (watermark !== undefined) status += '  ·  水位 ' + Math.round(watermark * 100) + '%';
  if (activeTool) status += '  ·  ' + activeTool;
  if (approvalLevel) status += '  ·  审批 ' + approvalLevel;
  return status;
}
