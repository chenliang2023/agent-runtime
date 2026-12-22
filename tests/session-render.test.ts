import { stripVTControlCharacters as plain } from 'node:util';
import stringWidth from 'string-width';
import { expect, test } from 'vitest';
import { formatEvent, formatHeader, formatHistory, formatRail, formatStatusBar } from '../src/render/events.js';

test('Resume shows the Global Summary and conversation without raw tool payloads', () => {
  const lines = formatHistory('完成计算', [
    { role: 'user', content: '1 + 2' },
    { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'calculator', arguments: '{}' }] },
    { role: 'tool', toolCallId: '1', content: '{"ok":true,"summary":"3"}' },
    { role: 'assistant', content: '**答案** 3' },
  ]);
  expect(lines.map(plain)).toEqual(['背景摘要：完成计算', '› 1 + 2', '答案 3']);
});

test('Experience events show the injected count, affected tool and new status', () => {
  expect(formatEvent({ type: 'experience.injected', turn: 3, ids: ['a', 'b'] })).toContain('2 条避坑经验');
  expect(formatEvent({ type: 'experience.updated', toolName: 'todo', id: 'a', status: 'injectable' }))
    .toMatch(/todo.*可注入/);
  expect(formatEvent({ type: 'experience.updated', toolName: 'todo', id: 'a', status: 'recorded' }))
    .toMatch(/todo.*仅记录/);
});

test('the rail distinguishes successful, failed and interrupted Attempts and displays repairs', () => {
  const attempt = {
    type: 'attempt.end', turn: 1, sessionId: 's', attemptId: 'a', toolName: 'read_docs',
    durationMs: 31, timestamp: 1, status: 'success', abstractResult: '已读 3 行', repairCount: 2,
  } as const;
  expect(formatEvent(attempt)).toContain('repair=2');
  const success = formatRail(attempt);
  expect(success).toContain('\x1b[');
  expect(plain(success)).toMatch(/^│ ✓ read_docs.*31 ms.*repair=2.*已读 3 行/);
  const failed = formatRail({ ...attempt, status: 'failed', repairCount: 0,
    error: { code: 'io_error', message: '读取失败', retryable: true } });
  expect(plain(failed)).toMatch(/^│ × read_docs.*读取失败/);
  expect(failed).not.toContain('repair=');
  expect(plain(formatRail({ ...attempt, status: 'interrupted' }))).toMatch(/^│ ■ .*已中断/);
  expect(plain(formatRail({ type: 'turn.end', turn: 1, error: '超时' }))).toMatch(/^│ × .*超时/);
  expect(formatRail({ type: 'turn.end', turn: 1 })).toBe('');
});

test('the rail labels all four compression tiers without exposing anchor or summary contents', () => {
  const lines = [
    formatRail({ type: 'spill', toolName: 'read_docs', attemptId: 'a', spillPath: 'file', originalChars: 5, budget: 1 }),
    formatRail({ type: 'prune', attemptIds: ['a'] }),
    formatRail({ type: 'compaction', seq: 1, baseSummary: '隐藏', replayFromSeq: 1 }),
    formatRail({ type: 'anchor', key: 'todo', value: '隐藏' }),
  ].map(plain);
  expect(lines.join('\n')).toMatch(/│ .*L1.*外溢.*\n│ .*L2.*微压缩.*\n│ .*L3.*压缩.*\n│ .*L4.*锚点/);
  expect(lines.join('')).not.toContain('隐藏');
});

test('the header identifies the workspace and shows guidance only for an empty Session', () => {
  const session = { sessionId: '12345678-abcd', name: '新会话', recentMessages: [], globalSummary: '' };
  expect(plain(formatHeader(session, '/projects/示例', false))).toMatch(
    /^◆ agent-runtime · 新会话 \(12345678\) · 示例\n.*\/help/);
  const restored = { ...session, name: '任务', globalSummary: '摘要' };
  expect(plain(formatHeader(restored, '/projects/示例', true))).toBe('◆ agent-runtime · 任务 (12345678) · 示例 [已恢复]');
  const renamed = { ...session, name: '新名称' };
  expect(plain(formatHeader(renamed, '/projects/示例', false, false))).toBe('◆ agent-runtime · 新名称 (12345678) · 示例');
});

test('status aligns the approval and interrupt hint at the right edge across Watermark tiers', () => {
  const status = { model: '模型', messages: 7, approval: 'ask' as const, active: true, tool: 'todo' };
  for (const [level, label] of [['normal', '正常'], ['prune', '微压缩'], ['compaction', '压缩']] as const) {
    const line = formatStatusBar({ ...status, watermark: { ratio: 0.7, level } }, 90);
    expect(stringWidth(line)).toBe(90);
    expect(line).toContain('\x1b[');
    expect(plain(line)).toMatch(/^模型.*7 条消息.*70%.*todo\s+.*ask.*Ctrl\+C 中断$/);
    expect(plain(line)).toContain(label);
  }
  const narrow = formatStatusBar({ ...status, active: false, tool: undefined,
    approval: 'read-only', watermark: { ratio: 0.1, level: 'normal' } }, 42);
  expect(plain(narrow)).toMatch(/正常.*\n.*read-only.*Ctrl\+C 退出$/);
});
