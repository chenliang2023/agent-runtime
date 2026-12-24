import { stripVTControlCharacters as plain } from 'node:util';
import stringWidth from 'string-width';
import { expect, test } from 'vitest';
import { formatThinkingBlock, formatWatermarkBar } from '../src/render/events.js';
import { detectColorLevel, getTheme, inkColor } from '../src/render/theme.js';
import { createMouseChunkSplitter, enterAlternateScreen, type GlobalShortcut, type MouseEvent } from '../src/tui/screen.js';
import { buildViewportLines, hitTestThinking, sliceViewport, wrapTerminalLine, type TranscriptItem } from '../src/tui/viewport.js';

test('theme defaults to christmas and automatically downgrades TrueColor on low-color terminals', () => {
  expect(detectColorLevel({ COLORTERM: 'truecolor' }, true)).toBe(3);
  expect(detectColorLevel({ WT_SESSION: '1' }, true)).toBe(3);
  expect(detectColorLevel({ TERM: 'xterm-256color' }, true)).toBe(2);
  expect(detectColorLevel({ TERM: 'vt100' }, true)).toBe(1);
  expect(detectColorLevel({ NO_COLOR: '1' }, true)).toBe(0);

  const christmas = getTheme('christmas');
  expect(christmas.label).toBe('圣诞主题');
  expect(inkColor(christmas, 'border', 3)).toBe('#2E8B57');
  expect(inkColor(christmas, 'border', 1)).toBe('green');
  expect(inkColor(christmas, 'borderAccent', 3)).toBe('#E05252');
  expect(inkColor(christmas, 'borderAccent', 1)).toBe('red');

  const classic = getTheme('classic');
  expect(classic.label).toBe('经典深色');
  expect(inkColor(classic, 'accent', 3)).toBe('#38BDF8');
  expect(inkColor(classic, 'accent', 1)).toBe('cyan');
  expect(inkColor(classic, 'accent', 0)).toBeUndefined();
});

test('enterAlternateScreen enters and cleanly restores TTY buffer, and no-ops on non-TTY', () => {
  const chunks: string[] = [];
  const fakeTty = { isTTY: true, write: (s: string) => { chunks.push(s); return true; } } as unknown as NodeJS.WriteStream;
  const restore = enterAlternateScreen(fakeTty);
  expect(chunks[0]).toContain('\x1b[?1049h');
  expect(chunks[0]).toContain('\x1b[?1006h');
  restore();
  restore(); // idempotent
  expect(chunks).toHaveLength(2);
  expect(chunks[1]).toContain('\x1b[?1049l');
  expect(chunks[1]).toContain('\x1b[?1006l');
  expect(chunks[1]).toContain('\x1b[?25h');

  const nonTtyWrites: string[] = [];
  const fakePipe = { isTTY: false, write: (s: string) => { nonTtyWrites.push(s); return true; } } as unknown as NodeJS.WriteStream;
  enterAlternateScreen(fakePipe)();
  expect(nonTtyWrites).toEqual([]);
});

test('SGR mouse splitter extracts clicks, wheel scrolls & Ctrl+B/O/T shortcuts without leaking to text input', () => {
  const events: MouseEvent[] = [];
  const shortcuts: GlobalShortcut[] = [];
  const splitter = createMouseChunkSplitter(event => events.push(event), s => shortcuts.push(s));

  // Normal text + left click + release + wheel up + Ctrl+T/O/B + split wheel down.
  const out1 = splitter.push('abc\x1b[<0;12;7M\x1b[<0;12;7m\x14def\x0f\x1b[<64;20;9M\x02\x1b[<65;');
  const out2 = splitter.push('20;9Mxyz');
  expect(out1 + out2).toBe('abcdefxyz');
  expect(events).toEqual([
    { type: 'click', col: 12, row: 7 },
    { type: 'wheel', direction: 'up', col: 20, row: 9 },
    { type: 'wheel', direction: 'down', col: 20, row: 9 },
  ]);
  expect(shortcuts).toEqual(['ctrl-t', 'ctrl-o', 'ctrl-b']);
});

test('thinking blocks default collapsed, expand cleanly, and support click row hit-testing', () => {
  const collapsed = formatThinkingBlock({ text: '第一行思考\n第二行思考', expanded: false, active: false, durationMs: 1200 });
  expect(collapsed).toHaveLength(1);
  expect(collapsed[0]).toContain('▸ 💭 思考过程');
  expect(collapsed[0]).toContain('1.2s');
  expect(collapsed[0]).not.toContain('第一行思考');

  const expanded = formatThinkingBlock({ text: '第一行思考\n第二行思考', expanded: true, active: false, durationMs: 1200 });
  expect(expanded.length).toBeGreaterThanOrEqual(4);
  expect(expanded[0]).toContain('▾ 💭 思考过程');
  expect(expanded.join('\n')).toContain('第一行思考');

  const items: TranscriptItem[] = [
    { id: 'u1', kind: 'user', text: '› 你好' },
    { id: 't1', kind: 'thinking', text: '内部思考细节', expanded: false, active: false, startedAt: 0, durationMs: 500 },
    { id: 'a1', kind: 'assistant', text: '正式回复' },
  ];
  const lines = buildViewportLines(items, 80);
  const sliced = sliceViewport(lines, 10, 0);
  expect(sliced.visible).toHaveLength(3);
  // Content starts at terminal row 5 -> row 5 is user, row 6 is thinking, row 7 is assistant.
  expect(hitTestThinking(sliced.visible, 5, 5)).toBeUndefined();
  expect(hitTestThinking(sliced.visible, 6, 5)).toBe('t1');
  expect(hitTestThinking(sliced.visible, 7, 5)).toBeUndefined();
});

test('wrapTerminalLine respects CJK display width and preserves ANSI codes', () => {
  const wrapped = wrapTerminalLine('\x1b[32m中文字符测试一二三四五六七八九十\x1b[0m', 12);
  expect(wrapped.length).toBeGreaterThan(1);
  for (const line of wrapped) {
    expect(stringWidth(plain(line))).toBeLessThanOrEqual(12);
  }
  expect(formatWatermarkBar({ ratio: 0.4, level: 'normal' }, 10)).toBe('[████░░░░░░] 40% 正常');
});
