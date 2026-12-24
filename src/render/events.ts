import { basename } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { Chalk } from 'chalk';
import stringWidth from 'string-width';
import type { Watermark } from '../config.js';
import type { ApprovalLevel, ThemeName, ThinkingLevel, ToolSchema } from '../domain.js';
import type { Message } from '../model/index.js';
import type { RuntimeEvent } from '../runtime/index.js';
import type { SessionState } from '../store/session.js';
import type { TraceRecord } from '../store/trace.js';
import type { ResolvedModelTarget } from '../user-config.js';
import { sessionLabel } from './listings.js';
import { renderMarkdown } from './markdown.js';
import { detectColorLevel, getTheme } from './theme.js';

export const approvalLabels = {
  allow_once: '允许一次', allow_session: '本次会话总是允许', deny: '拒绝',
};

const color = new Chalk({ level: detectColorLevel() || 1 });
type DisplayEvent = RuntimeEvent | ({ type: 'attempt.end' } & TraceRecord);

const success = color.green('✓');
const failure = color.red('×');
const stopped = color.yellow('■');

function presentEvent(event: DisplayEvent): { text: string; marker?: string } {
  switch (event.type) {
    case 'approval.requested': {
      const warning = event.dangerous ? ' · 危险命令，请仔细核对' : '';
      return { text: event.toolName + ' · ' + event.risk + warning + '\n' + JSON.stringify(event.args) };
    }
    case 'approval.decided': return {
      marker: event.decision === 'deny' ? stopped : success,
      text: event.toolName + ' · ' + approvalLabels[event.decision],
    };
    case 'repair.start': return { marker: color.yellow('↻'), text: '正在修复 ' + event.toolName + ' 的参数' };
    case 'repair.end': return {
      marker: event.ok ? success : failure,
      text: event.toolName + (event.ok ? ' 参数修复完成' : ' 参数修复失败'),
    };
    case 'circuit.open': return { marker: color.red('!'), text: event.toolName + ' 重试额度已用尽，已熔断' };
    case 'experience.injected': return { marker: color.magenta('↓'), text: '已注入 ' + event.ids.length + ' 条避坑经验' };
    case 'experience.updated': {
      const status = event.status === 'injectable' ? '可注入' : '仅记录';
      return { marker: color.magenta('✦'), text: '避坑经验 · ' + (event.toolName ?? event.id) + ' · ' + status };
    }
    case 'attempt.start': return { marker: color.cyan('▶'), text: '正在执行 ' + event.toolName };
    case 'spill': return { marker: color.blue('↗ L1'), text: event.toolName + ' · 输出外溢至 ' + event.spillPath };
    case 'prune': return { marker: color.blue('− L2'), text: '微压缩 · 已折叠 ' + event.attemptIds.length + ' 条工具结果' };
    case 'compaction': return { marker: color.magenta('≋ L3'), text: '已压缩较早回合，背景摘要已更新' };
    case 'anchor': return { marker: color.cyan('↳ L4'), text: '已重注状态锚点 · ' + event.key };
    case 'attempt.end': {
      const fields = [event.toolName, event.durationMs + ' ms'];
      if (event.repairCount && event.repairCount > 0) fields.push('repair=' + event.repairCount);
      if (event.status === 'interrupted') fields.push('已中断');
      else if (event.status === 'failed') fields.push('失败：' + (event.error?.message ?? event.abstractResult));
      else fields.push(event.abstractResult);
      const marker = event.status === 'interrupted' ? stopped : event.status === 'success' ? success : failure;
      return { marker, text: fields.join(' · ') };
    }
    case 'turn.end': return { marker: failure, text: event.error ? '错误：' + event.error : '' };
    case 'model.retry': return { text: '正在重试模型请求' };
    case 'model.thinking': return { text: event.delta };
    case 'model.delta': return { text: event.delta };
    case 'turn.start': return { text: '正在请求模型' };
  }
}

export function formatEvent(event: DisplayEvent): string {
  return presentEvent(event).text;
}

export function formatRail(event: DisplayEvent) {
  const { marker = color.cyan('·'), text } = presentEvent(event);
  const plain = stripVTControlCharacters(text);
  return plain ? color.dim('│') + ' ' + marker + ' ' + plain : '';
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

export function formatHeader(
  session: Pick<SessionState, 'name' | 'sessionId' | 'recentMessages' | 'globalSummary'>,
  workspace: string, resumed: boolean,
  showGuide = !session.globalSummary && !session.recentMessages.length,
) {
  const folder = stripVTControlCharacters(basename(workspace) || workspace);
  let header = color.bold.cyan('◆ agent-runtime') + ' · ' + sessionLabel(session) + ' · ' + color.dim(folder);
  if (resumed) header += color.green(' [已恢复]');
  if (showGuide) {
    header += '\n' + color.dim('输入问题开始对话，/sessions 列出会话，/help 查看命令');
  }
  return header;
}

const watermarks = {
  normal: { label: '正常', style: color.green },
  prune: { label: '微压缩', style: color.yellow },
  compaction: { label: '压缩', style: color.red },
};
const approvals = { 'read-only': color.green, ask: color.cyan, 'auto-edit': color.yellow, 'full-auto': color.red };

interface Status {
  model: string;
  messages: number;
  tool?: string;
  watermark: Watermark;
  approval: ApprovalLevel;
  active: boolean;
}

export function formatStatusBar({ model, messages, tool, watermark, approval, active }: Status, columns: number) {
  const { label, style } = watermarks[watermark.level];
  const badge = style.inverse(' 水位 ' + Math.round(watermark.ratio * 100) + '% ' + label + ' ');
  let left = formatStatus(stripVTControlCharacters(model), messages) + '  ' + badge;
  if (tool) left += '  ' + color.cyan(stripVTControlCharacters(tool));
  const right = approvals[approval].inverse(' ' + approval + ' ') + color.dim('  Ctrl+C ' + (active ? '中断' : '退出'));
  const space = columns - stringWidth(right);
  const gap = space - stringWidth(left);
  return left + (gap > 0 ? ' '.repeat(gap) : '\n' + ' '.repeat(Math.max(0, space))) + right;
}

export function formatHistory(globalSummary: string, messages: Message[]): string[] {
  const lines = globalSummary ? ['背景摘要：' + renderMarkdown(globalSummary)] : [];
  for (const message of messages) {
    if (message.role === 'user') lines.push('› ' + stripVTControlCharacters(message.content));
    if (message.role === 'assistant' && message.content) lines.push(renderMarkdown(message.content));
  }
  return lines;
}

export function formatWatermarkBar(watermark: Watermark, width = 10): string {
  const clamped = Math.max(0, Math.min(1, watermark.ratio));
  const filled = Math.round(clamped * width);
  const bar = '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled));
  const { label } = watermarks[watermark.level];
  return `[${bar}] ${Math.round(watermark.ratio * 100)}% ${label}`;
}

export function formatToolsList(tools: ToolSchema[]): string {
  if (!tools.length) return '当前未注册任何工具';
  const riskLabels: Record<ToolSchema['risk'], string> = {
    read: 'read (只读)',
    write: 'write (写入)',
    exec: 'exec (执行)',
  };
  return tools.map((tool, index) => {
    const kindLabel = tool.kind === 'readonly' ? '只读' : '变更';
    return `${index + 1}. ${tool.name} · 风险 ${riskLabels[tool.risk]} · ${kindLabel}\n   ${stripVTControlCharacters(tool.description)}`;
  }).join('\n');
}

export interface StatusReportInfo {
  session: Pick<SessionState, 'name' | 'sessionId' | 'recentMessages' | 'globalSummary'>;
  target: ResolvedModelTarget;
  thinking: ThinkingLevel;
  theme: ThemeName;
  approval: ApprovalLevel;
  watermark: Watermark;
  windowTokens: number;
  outputReserveTokens: number;
  workspace: string;
}

export function formatStatusReport(info: StatusReportInfo): string {
  const available = info.windowTokens - info.outputReserveTokens;
  const used = Math.round(info.watermark.ratio * available);
  const themeLabel = `${getTheme(info.theme).label} (${info.theme})`;
  const sourceLabel = info.target.source === 'endpoint'
    ? `用户全局端点 (${info.target.configDir})`
    : `环境变量回退 (${info.target.configDir})`;
  const lines = [
    '当前运行状态：',
    `  会话：${sessionLabel(info.session)} · ${info.session.recentMessages.length} 条消息`,
    `  工作区：${stripVTControlCharacters(info.workspace)}`,
    `  端点：${stripVTControlCharacters(info.target.endpointName)} (${stripVTControlCharacters(info.target.baseURL)})`,
    `  API Key：${info.target.maskedKey}`,
    `  模型：${stripVTControlCharacters(info.target.model)}`,
    `  思考强度：${info.thinking}（参数透传：${info.target.sendReasoningEffort ? '开' : '关'}）`,
    `  主题：${themeLabel}`,
    `  审批级别：${info.approval}`,
    `  上下文水位：${formatWatermarkBar(info.watermark)}（约 ${used} / ${available} tokens，窗口 ${info.windowTokens}）`,
    `  配置来源：${sourceLabel}`,
  ];
  return lines.join('\n');
}

export interface ThinkingBlockState {
  text: string;
  expanded: boolean;
  active: boolean;
  durationMs?: number;
}

export function formatThinkingBlock({ text, expanded, active, durationMs }: ThinkingBlockState): string[] {
  const clean = stripVTControlCharacters(text).trimEnd();
  const charCount = Array.from(clean).length;
  const elapsed = durationMs !== undefined ? `${(durationMs / 1000).toFixed(1)}s` : '';
  const status = active ? '思考中…' : '思考过程';
  const meta = [charCount + ' 字', elapsed].filter(Boolean).join(' · ');
  if (!expanded) {
    return [`▸ 💭 ${status}${meta ? ` (${meta})` : ''} · 点击或 Ctrl+O 展开`];
  }
  const body = clean ? clean.split(/\r?\n/).map(line => '│ ' + line) : ['│ (等待思考流…)'];
  return [
    `▾ 💭 ${status}${meta ? ` (${meta})` : ''} · 点击或 Ctrl+O 收起`,
    ...body,
    '└────────────────────────',
  ];
}
