import { stripVTControlCharacters as plain } from 'node:util';
import { expect, test } from 'vitest';
import { formatEvent, formatHistory } from '../src/render/events.js';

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
