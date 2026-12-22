import { expect, test } from 'vitest';
import { approvalKey, approvalLayout } from '../src/tui/approval.js';

test('wide approval options fit one row, narrow terminals stack the same shortcuts', () => {
  const wide = approvalLayout(false, 80);
  const narrow = approvalLayout(false, 36);
  expect(wide.direction).toBe('row');
  expect(narrow.direction).toBe('column');
  expect(narrow.options).toEqual(wide.options);
  expect(wide.options.map(option => option.label)).toEqual(['1/y 允许一次', '2/a 本次会话总是允许', '3/n 拒绝']);
  expect(approvalLayout(true, 36).options.map(option => option.label)).toEqual(['1/y 允许一次', '2/n 拒绝']);
});

test('arrows wrap in either orientation, Enter confirms and Esc denies', () => {
  const { options } = approvalLayout(false, 80);
  expect(approvalKey(options, 0, '', { leftArrow: true })).toBe(2);
  expect(approvalKey(options, 0, '', { upArrow: true })).toBe(2);
  expect(approvalKey(options, 2, '', { rightArrow: true })).toBe(0);
  expect(approvalKey(options, 0, '', { downArrow: true })).toBe(1);
  expect(approvalKey(options, 1, '', { return: true })).toBe('allow_session');
  expect(approvalKey(options, 0, '', { escape: true })).toBe('deny');
});

test('shortcuts follow the visible choices and modified keys cannot grant approval', () => {
  const ordinary = approvalLayout(false, 80).options;
  const dangerous = approvalLayout(true, 24).options;
  for (const input of ['1', 'y', 'Y']) expect(approvalKey(ordinary, 2, input, {})).toBe('allow_once');
  for (const input of ['2', 'a', 'A']) expect(approvalKey(ordinary, 0, input, {})).toBe('allow_session');
  for (const input of ['3', 'n', 'N']) expect(approvalKey(ordinary, 0, input, {})).toBe('deny');
  for (const input of ['3', 'a', 'A', 'yes']) expect(approvalKey(dangerous, 0, input, {})).toBeUndefined();
  expect(approvalKey(dangerous, 0, '2', {})).toBe('deny');
  expect(approvalKey(dangerous, 1, '', { downArrow: true })).toBe(0);
  for (const modifier of [{ ctrl: true }, { meta: true }]) {
    expect(approvalKey(ordinary, 0, 'y', modifier)).toBeUndefined();
    expect(approvalKey(ordinary, 1, '2', modifier)).toBeUndefined();
    expect(approvalKey(ordinary, 1, '', { ...modifier, return: true })).toBeUndefined();
    expect(approvalKey(dangerous, 0, '', { ...modifier, upArrow: true })).toBeUndefined();
  }
});
