import { stripVTControlCharacters } from 'node:util';
import stringWidth from 'string-width';
import type { Message } from '../model/index.js';
import { formatThinkingBlock } from '../render/events.js';
import { renderMarkdown } from '../render/markdown.js';

export type TranscriptItem =
  | { id: string; kind: 'user'; text: string }
  | { id: string; kind: 'thinking'; text: string; expanded: boolean; active: boolean; startedAt: number; durationMs?: number }
  | { id: string; kind: 'assistant'; text: string }
  | { id: string; kind: 'rail'; text: string }
  | { id: string; kind: 'system'; text: string };

export interface ViewportLine {
  text: string;
  kind: TranscriptItem['kind'];
  thinkingId?: string;
  isThinkingHeader?: boolean;
}

const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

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

export function buildViewportLines(items: TranscriptItem[], innerWidth: number): ViewportLine[] {
  const lines: ViewportLine[] = [];
  const width = Math.max(12, innerWidth);
  for (const item of items) {
    if (item.kind === 'thinking') {
      const rendered = formatThinkingBlock({
        text: item.text,
        expanded: item.expanded,
        active: item.active,
        durationMs: item.durationMs,
      });
      rendered.forEach((rawLine, idx) => {
        for (const wrapped of wrapTerminalLine(rawLine, width)) {
          lines.push({
            text: wrapped,
            kind: 'thinking',
            thinkingId: item.id,
            isThinkingHeader: idx === 0,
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
      items.push({ id: `${idPrefix}-${seq++}`, kind: 'assistant', text: renderMarkdown(message.content) });
    }
  }
  return items;
}

export function maskSensitiveCommandEcho(raw: string): string {
  const trimmed = stripVTControlCharacters(raw.trim());
  const match = /^(\/(?:endpoint|connect)\s+set-key\s+)(.+)$/i.exec(trimmed);
  if (!match) return trimmed;
  return match[1] + '********';
}
