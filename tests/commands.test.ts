import { mkdir, mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { recordFailure } from '../src/exp/index.js';
import { listSessions, Runtime } from '../src/runtime/index.js';
import { appendTrace } from '../src/store/trace.js';
import { createTools } from '../src/tools/index.js';
import { createSessionCommands, parseInput, resolveSession } from '../src/tui/commands.js';

async function setup() {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-commands-'));
  onTestFinished(() => rm(workspace, { recursive: true, force: true }));
  const options = { workspace, tools: createTools(workspace), onEvent: () => {} };
  function createModel(model: string) {
    if (model === 'unavailable') throw new Error('模型不可用');
    return { decide: async () => ({ content: model }) };
  }
  const session = createSessionCommands({ ...options, defaultModel: 'default', createModel });
  function execute(value: string) {
    const input = parseInput(value);
    if ('prompt' in input) throw new Error('expected a command');
    return session.execute(input);
  }
  return { options, session, execute };
}

test('only single-segment command words stay local, including unknown commands', () => {
  expect(parseInput('/full-auto')).toEqual({ command: '/full-auto', args: '' });
  expect(parseInput('/unknown_2 foo')).toEqual({ command: '/unknown_2', args: 'foo' });
  expect(parseInput(' /rename   一期 验收 ')).toEqual({ command: '/rename', args: '一期 验收' });
  expect(parseInput('//full-auto')).toEqual({ prompt: '/full-auto' });
  expect(parseInput('//foo bar')).toEqual({ prompt: '/foo bar' });
  for (const prompt of ['/', '/etc/hosts', '/usr/local/bin run', '/tmp.txt', '/路径', '普通问题']) {
    expect(parseInput(prompt)).toEqual({ prompt });
  }
});

test('Resume resolves IDs, list positions and names, showing original indices on conflicts', () => {
  const sessions = [
    { sessionId: 'abc', name: '一月验收' },
    { sessionId: 'abc12345-a', name: '一期' },
    { sessionId: 'abc67890-b', name: '一期' },
    { sessionId: 'other', name: '一期 总结' },
  ];
  expect(resolveSession(sessions, 'abc')).toBe('abc');
  expect(resolveSession(sessions, '3')).toBe('abc67890-b');
  expect(resolveSession(sessions, 'abc1')).toBe('abc12345-a');
  expect(resolveSession(sessions, '一月验收')).toBe('abc');
  expect(resolveSession(sessions, '总结')).toBe('other');
  expect(resolveSession(sessions, '不存在')).toBeUndefined();
  expect(() => resolveSession(sessions, '一期')).toThrow(/2.*一期.*abc12345.*\n.*3.*一期.*abc67890/);
  expect(() => resolveSession(sessions, 'ab')).toThrow(/1.*一月验收.*\n.*2.*一期.*\n.*3.*一期/);
});

test('/resume abc00000 lists a conflicting exact name and ID prefix with their row numbers', () => {
  const sessions = [
    { sessionId: 'other-id', name: 'abc00000' },
    { sessionId: 'abc00000-1111', name: '调查记录' },
    { sessionId: 'other', name: '备份 abc00000' },
  ];
  expect(() => resolveSession(sessions, 'abc00000')).toThrow(
    /^匹配到多个会话.*\n1\. abc00000 \(other-id\)\n2\. 调查记录 \(abc00000\)$/);
});

test('switching Sessions closes the old Runtime, restores the saved model and resets on /new', async () => {
  const { session, options, execute } = await setup();
  const original = session.runtime;
  const saved = new Runtime({
    ...options, model: { decide: async () => ({ content: '历史' }) }, modelName: 'other',
    sessionId: '12345678-old',
  });
  await saved.turn('旧问题');
  saved.close();
  expect(await execute('/sessions')).toMatch(/旧问题 \(12345678\).*other.*1 回合/);
  expect(await execute('/sessions')).toMatch(/新会话.*当前/);
  expect(await execute('/resume 旧问题')).toEqual({ resumed: true });
  expect(await original.turn('写入')).toEqual({ error: '会话已关闭' });
  const restored = session.runtime;
  expect(restored.state).toStrictEqual(saved.state);
  expect(await execute('/resume 12345678')).toContain('当前');
  expect(await restored.turn('继续')).toEqual({ answer: 'other' });
  expect(await execute('/new')).toEqual({ resumed: false });
  expect(await restored.turn('写入')).toEqual({ error: '会话已关闭' });
  expect(session.runtime.state).toMatchObject({ name: '新会话', model: 'default', recentMessages: [] });
  expect(await session.runtime.turn('新问题')).toEqual({ answer: 'default' });
  expect(await execute('/exit')).toEqual({ exit: true });
  expect(await session.runtime.turn('写入')).toEqual({ error: '会话已关闭' });
});

test('a failed Resume leaves the current Session usable', async () => {
  const { options, session, execute } = await setup();
  new Runtime({
    ...options, model: { decide: async () => ({ content: '' }) },
    modelName: 'unavailable', sessionId: 'bad-model',
  }).close();
  expect(await execute('/resume missing')).toContain('找不到会话');
  expect(await execute('/resume bad-model')).toContain('模型不可用');
  new Runtime({
    ...options, model: { decide: async () => ({ content: '' }) }, sessionId: 'valid-id',
  }).close();
  await writeFile(join(options.workspace, '.agent/config.json'), '{');
  expect(await execute('/resume valid-id')).toContain('JSON');
  expect(await execute('/new')).toContain('JSON');
  expect(await session.runtime.turn('继续')).toEqual({ answer: 'default' });
});

test.each([
  ['/resume missing', '找不到会话', 1],
  ['/resume 调查', '2. 调查记录', 2],
] as const)('after a rename and %s, Resume uses the last displayed row numbers', async (lookup, message, row) => {
  const { session, execute, options } = await setup();
  const other = new Runtime({
    ...options, model: { decide: async () => ({ content: '' }) }, sessionId: 'earlier',
  });
  other.renameSession('调查记录');
  other.close();
  const logs = join(options.workspace, '.agent/sessions');
  await utimes(join(logs, session.runtime.state.sessionId + '.jsonl'), 100, 100);
  await utimes(join(logs, 'earlier.jsonl'), 200, 200);
  expect(await execute('/sessions')).toMatch(/^1\. 调查记录/);
  await execute('/rename 调查进度');
  expect(await execute(lookup)).toContain(message);
  expect(await execute('/resume ' + row)).toEqual({ resumed: true });
  expect(session.runtime.state.name).toBe('调查记录');
});

test('/new leaves no orphan Session when the old log cannot be closed', async () => {
  const { session, execute, options } = await setup();
  const oldLog = join(options.workspace, '.agent/sessions', session.runtime.state.sessionId + '.jsonl');
  await rename(oldLog, oldLog + '.backup');
  await mkdir(oldLog);
  expect(await execute('/new')).toContain('错误');
  expect(listSessions(options.workspace)).toEqual([]);
});

test('local commands rename, change approval, and explain invalid input without starting a Turn', async () => {
  const { session, execute } = await setup();
  expect(await execute('/rename 一期 验收')).toContain('一期 验收');
  expect(await execute('/sessions')).toMatch(/一期 验收.*当前/);
  expect(await execute('/approval auto-edit')).toContain('auto-edit');
  for (const bad of ['/approval auto', '/approval ask extra', '/rename', '/resume', '/new extra', '/exit now']) {
    expect(await execute(bad)).toContain('用法');
  }
  expect(await execute('/approval')).toContain('auto-edit');
  expect(session.runtime.getApprovalLevel()).toBe('auto-edit');
  expect(await execute('/full-auto')).toMatch(/未知.*\/help/);
  const help = await execute('/help');
  for (const word of ['/sessions', '/resume', '/new', '/rename', '/trace', '/experience', '/exp',
    '/approval', '/exit', '/help', '//', 'Ctrl+C']) expect(help).toContain(word);
  expect(session.runtime.state.retry.turn).toBe(0);
});

test('/trace reads the active Session tail and /exp manages the shared workspace store', async () => {
  const { session, options: { workspace }, execute } = await setup();
  expect(await execute('/trace')).toContain('暂无');
  const { state } = session.runtime;
  const attempt = {
    sessionId: state.sessionId, turn: 1, toolName: 'calculator', status: 'success' as const,
    durationMs: 10, abstractResult: '结果', timestamp: 100,
  };
  await appendTrace(workspace, { ...attempt, attemptId: 'first' });
  await appendTrace(workspace, { ...attempt, attemptId: 'second' });
  expect(await execute('/trace')).toMatch(/first.*\n.*second/);
  expect(await execute('/trace 1')).toContain('attemptId=second');
  expect(await execute('/trace 1')).not.toContain('first');
  await recordFailure(workspace, state, 'calculator',
    { code: 'invalid_arguments', message: '缺少表达式', retryable: false }, { decide: async () => ({ content: '' }) });
  await execute('/new');
  expect(await execute('/trace')).toContain('暂无');
  for (const invalid of ['/trace 0', '/trace -1', '/trace 2.5', '/trace 1 2', '/exp invalid', '/experience clear all']) {
    expect(await execute(invalid)).toContain('用法');
  }
  expect(await execute('/experience')).toContain('缺少表达式');
  expect(await execute('/exp list')).toContain('calculator');
  expect(await execute('/exp clear')).toContain('已清空');
  expect(await execute('/experience list')).toContain('暂无');
});
