import { stripVTControlCharacters } from 'node:util';
import stringWidth from 'string-width';
import type { Message } from '../model/index.js';
import { formatThinkingBlock } from '../render/events.js';
import { renderMarkdown } from '../render/markdown.js';

export interface ToolGroupEntry {
  attemptId?: string;
  text: string;
  toolName?: string;
  status?: 'running' | 'success' | 'failed' | 'interrupted' | 'circuit_open';
  durationMs?: number;
  summary?: string;
}

export type TranscriptItem =
  | { id: string; kind: 'user'; text: string }
  | { id: string; kind: 'thinking'; text: string; expanded: boolean; active: boolean; startedAt: number; durationMs?: number }
  | { id: string; kind: 'tool-group'; entries: ToolGroupEntry[]; expanded: boolean; active: boolean }
  | { id: string; kind: 'code-block'; lang: string; code: string; lineCount: number; expanded: boolean }
  | { id: string; kind: 'assistant'; text: string }
  | { id: string; kind: 'rail'; text: string }
  | { id: string; kind: 'system'; text: string };

export interface ViewportLine {
  text: string;
  kind: TranscriptItem['kind'];
  thinkingId?: string;
  collapsibleId?: string;
  isCollapsibleHeader?: boolean;
  isThinkingHeader?: boolean;
}

const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/;
export const CODE_FOLD_THRESHOLD_LINES = 20;

/**
 * Wraps a single terminal line (possibly containing ANSI SGR codes and CJK wide chars)
 * to at most `maxWidth` columns so Ink viewport height stays exact.
 */
export function wrapTerminalLine(line: string, maxWidth: number): string[] {
  const width = Math.max(8, maxWidth);
  if (stringWidth(line) <= width) return [line];

  const results: string[] = [];
  let current = '';
  let currentWidth = 0;
  let activeAnsi = '';

  const tokens: Array<{ type: 'ansi' | 'char'; value: string }> = [];
  let last = 0;
  ANSI_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANSI_PATTERN.exec(line)) !== null) {
    if (match.index > last) {
      for (const ch of Array.from(line.slice(last, match.index))) {
        tokens.push({ type: 'char', value: ch });
      }
    }
    tokens.push({ type: 'ansi', value: match[0] });
    last = match.index + match[0].length;
  }
  if (last < line.length) {
    for (const ch of Array.from(line.slice(last))) {
      tokens.push({ type: 'char', value: ch });
    }
  }

  for (const token of tokens) {
    if (token.type === 'ansi') {
      current += token.value;
      activeAnsi = token.value === '\x1b[0m' || token.value === '\x1b[39m' ? '' : activeAnsi + token.value;
      continue;
    }
    const chWidth = stringWidth(token.value);
    if (currentWidth + chWidth > width && currentWidth > 0) {
      results.push(current + (activeAnsi ? '\x1b[0m' : ''));
      current = activeAnsi + token.value;
      currentWidth = chWidth;
    } else {
      current += token.value;
      currentWidth += chWidth;
    }
  }
  results.push(current);
  return results;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function formatToolGroup(item: Extract<TranscriptItem, { kind: 'tool-group' }>): string[] {
  const attempts = item.entries.filter(entry => entry.toolName);
  const completed = attempts.filter(entry => entry.status && entry.status !== 'running');
  const failed = completed.filter(entry => entry.status !== 'success').length;
  const totalMs = completed.reduce((sum, entry) => sum + (entry.durationMs ?? 0), 0);
  const last = attempts.at(-1) ?? item.entries.at(-1);

  if (!item.expanded) {
    if (item.active && last?.toolName) {
      return [`▸ 🔧 工具尝试中 (${attempts.length} 次 · ${last.toolName}) · 点击或 Ctrl+E 展开`];
    }
    if (completed.length === 1 && completed[0]) {
      const only = completed[0];
      const mark = only.status === 'success' ? '✓' : only.status === 'interrupted' ? '■' : '×';
      const detail = [only.toolName, only.durationMs !== undefined ? `${only.durationMs} ms` : '', only.summary]
        .filter(Boolean).join(' · ');
      return [`▸ 🔧 工具 · ${mark} ${detail} · 点击或 Ctrl+E 展开`];
    }
    const countLabel = completed.length > 0
      ? `共 ${completed.length} 次${failed ? `（${failed} 失败）` : ''}${totalMs ? ` · ${totalMs} ms` : ''}`
      : `共 ${item.entries.length} 条记录`;
    const latest = last?.toolName ? ` · 最近: ${last.toolName}` : '';
    return [`▸ 🔧 工具 · ${countLabel}${latest} · 点击或 Ctrl+E 展开`];
  }

  return [
    `▾ 🔧 工具尝试详情 (共 ${item.entries.length} 条) · 点击或 Ctrl+E 收起`,
    ...item.entries.map(entry => entry.text),
    '└────────────────────────',
  ];
}

export function formatCodeBlockCard(item: Extract<TranscriptItem, { kind: 'code-block' }>): string[] {
  const langTag = item.lang ? `[${item.lang}] ` : '';
  const size = formatByteSize(Buffer.byteLength(item.code, 'utf8'));
  if (!item.expanded) {
    return [`▸ 📄 代码块 ${langTag}· ${item.lineCount} 行 (${size}) · 已折叠 · 点击或 Ctrl+E 展开`];
  }
  const clean = stripVTControlCharacters(item.code).trimEnd();
  const body = clean.split(/\r?\n/).map(line => '│ ' + line);
  return [
    `▾ 📄 代码块 ${langTag}· ${item.lineCount} 行 (${size}) · 点击或 Ctrl+E 收起`,
    ...body,
    '└────────────────────────',
  ];
}

/**
 * Splits a Markdown assistant reply so short text and short code blocks render normally
 * via `renderMarkdown`, while long fenced code blocks (`> foldThresholdLines`) become
 * default-collapsed `code-block` cards that never freeze highlighting or flood the viewport.
 */
export function splitAssistantContent(
  markdown: string,
  idPrefix: string,
  foldThresholdLines = CODE_FOLD_THRESHOLD_LINES,
): TranscriptItem[] {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const items: TranscriptItem[] = [];
  let seq = 0;
  let proseLines: string[] = [];

  function flushProse() {
    const text = proseLines.join('\n').trim();
    proseLines = [];
    if (text) {
      items.push({ id: `${idPrefix}-p${seq++}`, kind: 'assistant', text: renderMarkdown(text) });
    }
  }

  let i = 0;
  while (i < lines.length) {
    const openMatch = FENCE_RE.exec(lines[i]);
    if (!openMatch) {
      proseLines.push(lines[i]);
      i++;
      continue;
    }
    const marker = openMatch[1];
    const rest = openMatch[2].trim();
    // Skip inline single-line backtick spans like ```inline```.
    if (marker.startsWith('`') && rest.includes('`')) {
      proseLines.push(lines[i]);
      i++;
      continue;
    }
    const lang = rest.split(/\s+/)[0] ?? '';
    const fenceChar = marker[0];
    const closeRe = new RegExp(`^ {0,3}${fenceChar}{${marker.length},}[ \\t]*$`);
    let end = i + 1;
    while (end < lines.length && !closeRe.test(lines[end])) end++;
    const codeLines = lines.slice(i + 1, end);
    const hasClose = end < lines.length;

    if (codeLines.length > foldThresholdLines) {
      flushProse();
      items.push({
        id: `${idPrefix}-c${seq++}`,
        kind: 'code-block',
        lang,
        code: codeLines.join('\n'),
        lineCount: codeLines.length,
        expanded: false,
      });
    } else {
      proseLines.push(...lines.slice(i, hasClose ? end + 1 : end));
    }
    i = hasClose ? end + 1 : end;
  }
  flushProse();

  if (!items.length && markdown.trim()) {
    items.push({ id: `${idPrefix}-p0`, kind: 'assistant', text: renderMarkdown(markdown) });
  }
  return items;
}

export type CollapsibleKind = 'thinking' | 'tool-group' | 'code-block';

function isCollapsible(item: TranscriptItem): item is Extract<TranscriptItem, { kind: CollapsibleKind }> {
  return item.kind === 'thinking' || item.kind === 'tool-group' || item.kind === 'code-block';
}

function renderCollapsibleLines(item: Extract<TranscriptItem, { kind: CollapsibleKind }>): string[] {
  if (item.kind === 'thinking') {
    return formatThinkingBlock({
      text: item.text,
      expanded: item.expanded,
      active: item.active,
      durationMs: item.durationMs,
    });
  }
  return item.kind === 'tool-group' ? formatToolGroup(item) : formatCodeBlockCard(item);
}

/**
 * Toggles a specific collapsible item by ID, or toggles all matching collapsible items
 * from the most recent turn when triggered by a keyboard shortcut (Ctrl+O / Ctrl+E).
 */
export function toggleCollapsibleItems(
  items: TranscriptItem[],
  id?: string,
  preferredKinds?: ReadonlyArray<CollapsibleKind>,
): TranscriptItem[] {
  if (id) {
    return items.map(item => (item.id === id && isCollapsible(item) ? { ...item, expanded: !item.expanded } : item));
  }
  const lastUserIdx = items.findLastIndex(item => item.kind === 'user');
  const turnStart = lastUserIdx >= 0 ? lastUserIdx : 0;
  const matchKind = (item: TranscriptItem): item is Extract<TranscriptItem, { kind: CollapsibleKind }> =>
    isCollapsible(item) && (!preferredKinds || preferredKinds.includes(item.kind));

  const inLatestTurn = items.slice(turnStart).filter(matchKind);
  const targets = inLatestTurn.length
    ? inLatestTurn
    : (() => {
      const last = [...items].reverse().find(matchKind) ?? [...items].reverse().find(isCollapsible);
      return last ? [last] : [];
    })();
  if (!targets.length) return items;
  const targetIds = new Set(targets.map(t => t.id));
  const nextExpanded = targets.some(t => !t.expanded);
  return items.map(item => (targetIds.has(item.id) && isCollapsible(item) ? { ...item, expanded: nextExpanded } : item));
}

export function formatTurnCompleteLine(elapsedMs: number, toolCount: number): string {
  const seconds = (Math.max(0, elapsedMs) / 1000).toFixed(1);
  return `✓ 回合完成 · 耗时 ${seconds}s${toolCount ? ` · 工具 ${toolCount} 次` : ''}`;
}

export function buildViewportLines(items: TranscriptItem[], innerWidth: number): ViewportLine[] {
  const lines: ViewportLine[] = [];
  const width = Math.max(12, innerWidth);
  for (const item of items) {
    if (isCollapsible(item)) {
      const rendered = renderCollapsibleLines(item);
      rendered.forEach((rawLine, idx) => {
        for (const wrapped of wrapTerminalLine(rawLine, width)) {
          lines.push({
            text: wrapped,
            kind: item.kind,
            collapsibleId: item.id,
            isCollapsibleHeader: idx === 0,
            ...(item.kind === 'thinking' ? { thinkingId: item.id, isThinkingHeader: idx === 0 } : {}),
          });
        }
      });
      continue;
    }
    const rawLines = item.text.split(/\r?\n/);
    for (const rawLine of rawLines) {
      for (const wrapped of wrapTerminalLine(rawLine, width)) {
        lines.push({ text: wrapped, kind: item.kind });
      }
    }
  }
  return lines;
}

export function sliceViewport(lines: ViewportLine[], height: number, scrollFromBottom: number) {
  const safeHeight = Math.max(1, height);
  const maxScroll = Math.max(0, lines.length - safeHeight);
  const clampedScroll = Math.max(0, Math.min(maxScroll, scrollFromBottom));
  const endIndex = Math.max(0, lines.length - clampedScroll);
  const startIndex = Math.max(0, endIndex - safeHeight);
  return {
    visible: lines.slice(startIndex, endIndex),
    startIndex,
    endIndex,
    maxScroll,
    clampedScroll,
    total: lines.length,
  };
}

export function hitTestCollapsible(visible: ViewportLine[], clickRow: number, contentTopRow: number): string | undefined {
  const index = clickRow - contentTopRow;
  if (index < 0 || index >= visible.length) return undefined;
  return visible[index]?.collapsibleId;
}

export function hitTestThinking(visible: ViewportLine[], clickRow: number, contentTopRow: number): string | undefined {
  const index = clickRow - contentTopRow;
  if (index < 0 || index >= visible.length) return undefined;
  return visible[index]?.thinkingId;
}

export function historyToTranscript(globalSummary: string, messages: Message[], idPrefix = 'hist'): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  let seq = 0;
  if (globalSummary) {
    items.push({ id: `${idPrefix}-${seq++}`, kind: 'system', text: '背景摘要：\n' + renderMarkdown(globalSummary) });
  }
  for (const message of messages) {
    if (message.role === 'user') {
      items.push({ id: `${idPrefix}-${seq++}`, kind: 'user', text: '› ' + stripVTControlCharacters(message.content) });
    } else if (message.role === 'assistant' && message.content) {
      items.push(...splitAssistantContent(message.content, `${idPrefix}-${seq++}`));
    }
  }
  return items;
}

export function expandPastedTokens(raw: string, pasted: ReadonlyMap<string, string>): string {
  if (!pasted.size) return raw;
  let result = raw;
  for (const [token, content] of pasted) {
    if (result.includes(token)) {
      result = result.split(token).join(content);
    }
  }
  return result;
}

export function makePasteToken(index: number, text: string): string {
  const lines = text.split('\n').length;
  const chars = Array.from(text).length;
  return `[粘贴 #${index} · ${lines}行/${chars}字]`;
}

export function maskSensitiveCommandEcho(raw: string): string {
  const trimmed = stripVTControlCharacters(raw.trim());
  const match = /^(\/(?:endpoint|connect)\s+set-key\s+)(.+)$/i.exec(trimmed);
  if (!match) return trimmed;
  return match[1] + '********';
}
