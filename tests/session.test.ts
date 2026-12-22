import { appendFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, expectTypeOf, onTestFinished, test } from 'vitest';
import type { ModelClient } from '../src/model/index.js';
import { listSessions, prepareResume, Runtime, type RuntimeOptions } from '../src/runtime/index.js';
import { createTools } from '../src/tools/index.js';

async function setup(decide: ModelClient['decide'] = async () => ({ content: '完成' })) {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-session-'));
  onTestFinished(() => rm(workspace, { recursive: true, force: true }));
  const options = {
    workspace, model: { decide }, modelName: 'test-model', tools: createTools(workspace),
    onEvent: () => {}, sessionId: 'session-1', projectId: 'project-1',
  };
  const path = join(workspace, '.agent/sessions/session-1.jsonl');
  const log = async () => (await readFile(path, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  return { options, path, log };
}

async function appendEvents(path: string, events: object[]) {
  await appendFile(path, events.map(event => JSON.stringify(event)).join('\n'));
}

test('the first logged user message names the Session even when the Turn fails', async () => {
  const { options } = await setup(async () => { throw new Error('offline'); });
  const original = new Runtime(options);
  expect(original.state.name).toBe('新会话');
  await original.turn('  \x1b[31m整理\x1b[0m\n   报告  ');
  expect(original.state.name).toBe('整理 报告');
  original.close();
  const resumed = Runtime.resume(options);
  expect(resumed.state).toStrictEqual(original.state);
  await resumed.turn('其他问题');
  expect(listSessions(options.workspace)[0].name).toBe('整理 报告');
});

test('long default names stop on a complete character and keep the logged message intact', async () => {
  const { options } = await setup();
  const original = new Runtime(options);
  const prefix = '文'.repeat(38) + '𠮷';
  const question = prefix + '后续问题';
  await original.turn(question);
  original.close();
  expect(original.state.name).toBe(prefix + '…');
  expect(listSessions(options.workspace)[0]).toMatchObject({ name: prefix + '…', preview: question });
  expect(Runtime.resume(options).state.recentMessages[0].content).toBe(question);
});

test('renaming before the first Turn survives Compaction and preserves the original preview', async () => {
  const { options, log } = await setup();
  const original = new Runtime({ ...options, policy: { keepTurns: 1, compactionWatermark: 0 } });
  expect(() => original.renameSession(' \x1b[31m ')).toThrow('名称');
  original.renameSession('草稿');
  original.renameSession('  一期\n\x1b[32m 验收\x1b[0m ');
  await original.turn('原始问题');
  await original.turn('继续');
  original.close();
  expect(original.state.lastCompactionSeq).toBeGreaterThan(0);
  expect(original.state.name).toBe('一期 验收');
  expect((await log()).filter(event => event.type === 'session.renamed')).toEqual([
    { seq: 2, type: 'session.renamed', name: '草稿' },
    { seq: 3, type: 'session.renamed', name: '一期 验收' },
  ]);
  expect(Runtime.resume(options).state).toStrictEqual(original.state);
  expect(listSessions(options.workspace)[0]).toMatchObject({ name: '一期 验收', preview: '原始问题' });
  expect(() => original.renameSession('覆盖')).toThrow('已关闭');
});

test('the Session Log appends a complete Turn and closes once, preserving the tool result', async () => {
  const call = { id: 'calc', name: 'calculator', arguments: '{"expression":"3+4"}' };
  const { options, log, path } = await setup(async ({ messages }) =>
    messages.at(-1)?.role === 'user' ? { content: '', toolCalls: [call] } : { content: '7' });
  const runtime = new Runtime(options);
  const start = await readFile(path, 'utf8');
  expect(JSON.parse(start)).toEqual({
    type: 'session.start', seq: 1, projectId: 'project-1', sessionId: 'session-1',
    model: 'test-model', createdAt: expect.any(Number),
  });
  await runtime.turn('算一下\n3+4');
  await runtime.close();
  await runtime.close();
  expect((await readFile(path, 'utf8')).startsWith(start)).toBe(true);
  const events = await log();
  expect(events.map(event => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  expect(events).toMatchObject([
    { type: 'session.start' }, { type: 'turn.start', turn: 1 },
    { type: 'message.user', turn: 1, content: '算一下\n3+4' },
    { type: 'message.assistant', turn: 1, toolCalls: [call] },
    { type: 'attempt.start', attemptId: expect.any(String), toolName: 'calculator', toolCallId: 'calc', args: call.arguments },
    { type: 'attempt.end', attemptId: events[4].attemptId, turn: 1, toolName: 'calculator', toolCallId: 'calc',
      durationMs: expect.any(Number), timestamp: runtime.state.toolHistory[0].timestamp,
      status: 'success', summary: '7', result: { ok: true, content: '7' } },
    { type: 'message.assistant', turn: 1, content: '7' },
    { type: 'turn.end', turn: 1 }, { type: 'session.end' },
  ]);
});

test('prepareResume validates the ID and exposes the saved model before opening a Runtime', async () => {
  expectTypeOf(Runtime).constructorParameters.toEqualTypeOf<[RuntimeOptions]>();
  const { options, log } = await setup();
  const { workspace, sessionId, model, tools, onEvent } = options;
  expect(() => prepareResume(workspace, '../bad')).toThrow('无效的会话 ID');
  expect(() => prepareResume(workspace, sessionId)).toThrow('找不到会话');
  const original = new Runtime(options);
  await original.turn('原问题');
  original.close();
  const prepared = prepareResume(workspace, sessionId);
  expect(prepared.model).toBe('test-model');
  const resumed = prepared.open({ model, tools, onEvent });
  expect(resumed.state).toStrictEqual(original.state);
  await resumed.turn('继续');
  expect((await log()).at(-1)).toMatchObject({ type: 'turn.end', turn: 2 });
});

test('opening a prepared Session cannot close the same log and reuse its next sequence', async () => {
  expectTypeOf<RuntimeOptions>().not.toHaveProperty('previous');
  const { options, log } = await setup();
  const { workspace, sessionId, model, tools, onEvent } = options;
  const legacyOptions = { model, tools, onEvent, previous: new Runtime(options) };
  const resumed = prepareResume(workspace, sessionId).open(legacyOptions);
  resumed.renameSession('继续调查');
  resumed.close();
  expect((await log()).map(event => event.seq)).toEqual([1, 2, 3]);
  expect(listSessions(workspace)[0].name).toBe('继续调查');
});

test('Resume restores exact history, rolls back failed messages and continues sequence and Turn numbers', async () => {
  const { options, log, path } = await setup(async ({ messages }) => {
    const last = messages.at(-1)!;
    if (last.content === '失败') throw new Error('offline');
    if (last.role === 'user') return {
      content: '检查', toolCalls: ['{}', '{"expression":"1+1"}'].map((args, i) =>
        ({ id: String(i), name: 'calculator', arguments: args })),
    };
    return { content: '2' };
  });
  const original = new Runtime(options);
  await original.turn('计算');
  expect(await original.turn('失败')).toHaveProperty('error');
  original.close();
  const prefix = await readFile(path, 'utf8');
  const seq = (await log()).at(-1).seq;
  const resumed = Runtime.resume({ ...options, projectId: 'other', modelName: 'other' });
  expect(resumed.state).toStrictEqual(original.state);
  expect(resumed.state.recentMessages).toHaveLength(5);
  expect(resumed.state.toolHistory.map(item => item.status)).toEqual(['failed', 'success']);
  await resumed.turn('再算一次');
  resumed.close();
  const events = await log();
  expect((await readFile(path, 'utf8')).startsWith(prefix)).toBe(true);
  expect(events[seq]).toEqual({ type: 'turn.start', turn: 3, seq: seq + 1 });
  expect(events.filter(event => event.type === 'session.start')).toHaveLength(1);
  expect(events.filter(event => event.type === 'session.end')).toHaveLength(2);
  expect(events.map(event => event.seq)).toEqual(events.map((_, i) => i + 1));
});

test('Resume reuses an allow_session grant without asking again', async () => {
  const { options, log } = await setup(async ({ messages }) => {
    const last = messages.at(-1)!;
    if (last.role === 'tool') return { content: JSON.parse(last.content).summary };
    return { content: '', toolCalls: [{
      id: 'add', name: 'todo', arguments: JSON.stringify({ action: 'add', text: last.content }),
    }] };
  });
  let prompts = 0;
  const requestApproval = async () => {
    prompts++;
    return 'allow_session' as const;
  };
  const original = new Runtime({ ...options, requestApproval });
  expect(await original.turn('读文档')).toEqual({ answer: '1 条待办' });
  original.close();
  const resumed = Runtime.resume({ ...options, requestApproval });
  expect(await resumed.turn('写测试')).toEqual({ answer: '2 条待办' });
  resumed.close();
  expect(prompts).toBe(1);
  expect((await log()).filter(event => event.type === 'approval.decided'))
    .toMatchObject([{ decision: 'allow_session', toolName: 'todo', turn: 1 }]);
});

test('Resume restores a live Compaction and continues from its Keep Window', async () => {
  const inputs: string[] = [];
  const { options } = await setup(async ({ messages, tools }) => {
    if (!tools.length) {
      inputs.push(messages.at(-1)!.content);
      return { content: '目标：步骤' + inputs.length };
    }
    if (messages.at(-1)?.content === '计算') return {
      content: '', toolCalls: [{ id: 'calc', name: 'calculator', arguments: '{"expression":"3+4"}' }],
    };
    return { content: '完成' };
  });
  const policy = { keepTurns: 2, compactionWatermark: 0 };
  const original = new Runtime({ ...options, policy });
  await original.turn('开始');
  await original.turn('计算');
  await original.turn('检查');
  original.close();

  const resumed = Runtime.resume({ ...options, policy });
  expect(resumed.state.globalSummary).toContain('目标：步骤1');
  expect(resumed.state.name).toBe('开始');
  expect(resumed.state).toStrictEqual(original.state);
  expect(resumed.state.recentMessages.filter(message => message.role === 'user').map(message => message.content))
    .toEqual(['计算', '检查']);
  expect(await resumed.turn('继续')).toEqual({ answer: '完成' });
  expect(JSON.parse(inputs[1])).toMatchObject({
    globalSummary: original.state.globalSummary, toolHistory: [{ toolName: 'calculator', abstractResult: '7' }],
  });
  expect(resumed.state.recentMessages.map(message => message.content)).toEqual(['检查', '完成', '继续', '完成']);
  resumed.close();
});

const call = { id: 'call', name: 'search', arguments: '{}' };
const toolTurn = [
  { seq: 2, type: 'turn.start', turn: 1 },
  { seq: 3, type: 'message.user', turn: 1, content: '搜索' },
  { seq: 4, type: 'message.assistant', turn: 1, content: '', toolCalls: [call] },
  { seq: 5, type: 'attempt.start', turn: 1, attemptId: 'search-1', toolName: call.name, toolCallId: call.id, args: '{}' },
  { seq: 6, type: 'attempt.end', attemptId: 'search-1', status: 'success', summary: 'ok', durationMs: 5 },
];
const completedTurn = [
  ...toolTurn,
  { seq: 7, type: 'message.assistant', turn: 1, content: '完成' },
  { seq: 8, type: 'turn.end', turn: 1 },
];

test('a minimal attempt.end inherits the tool and call ID and supplies a reply on Resume', async () => {
  const { options, path } = await setup();
  new Runtime(options);
  await appendEvents(path, completedTurn);
  const { state } = Runtime.resume(options);
  expect(state.toolHistory).toEqual([
    { toolName: 'search', status: 'success', abstractResult: 'ok', timestamp: state.createdAt },
  ]);
  expect(state.recentMessages).toEqual([
    { role: 'user', content: '搜索' },
    { role: 'assistant', content: '', toolCalls: [call] },
    { role: 'tool', toolCallId: 'call', content: JSON.stringify({ ok: true, summary: 'ok' }) },
    { role: 'assistant', content: '完成' },
  ]);
});

test.each([
  [undefined, '[工具结果已折叠]'],
  [{ 'search-1': '检索结果已归档' }, '检索结果已归档'],
] as const)('prune replays placeholders %j and keeps the tool call ID and history', async (placeholders, content) => {
  const { options, path } = await setup();
  new Runtime(options);
  await appendEvents(path, [
    ...completedTurn,
    { seq: 9, type: 'prune', attemptIds: ['missing', 'search-1'], placeholders },
  ]);
  const { state } = Runtime.resume(options);
  expect(state.recentMessages[2]).toEqual({ role: 'tool', toolCallId: 'call', content });
  expect(state.toolHistory).toMatchObject([{ abstractResult: 'ok' }]);
});

test.each([
  { last: 'message.user', events: toolTurn.slice(0, 2), history: [] },
  { last: 'attempt.end', events: toolTurn, history: [{ toolName: 'search', status: 'success' }] },
])('a crash after $last rolls back the open Turn and retains Attempt history', async ({ events, history }) => {
  const { options, path } = await setup();
  new Runtime(options);
  await appendEvents(path, events);
  const resumed = Runtime.resume(options);
  expect(resumed.state.recentMessages).toEqual([]);
  expect(resumed.state.toolHistory).toMatchObject(history);
  await resumed.turn('继续');
  expect(Runtime.resume(options).state.recentMessages).toEqual(resumed.state.recentMessages);
});

test('an unfinished Attempt stays interrupted across Resume and unknown events are ignored', async () => {
  let roles: string[] = [];
  const { options, path, log } = await setup(async ({ messages }) => {
    roles = messages.map(message => message.role);
    return { content: '已恢复' };
  });
  new Runtime(options);
  await appendEvents(path, [
    { seq: 2, type: 'turn.start', turn: 1 },
    { seq: 3, type: 'message.user', turn: 1, content: '搜索' },
    { seq: 4, type: 'message.assistant', turn: 1, content: '',
      toolCalls: [{ id: 'call', name: 'search', arguments: '{}' }] },
    { seq: 5, type: 'attempt.start', turn: 1, attemptId: 'unfinished', toolName: 'search', toolCallId: 'call', args: '{}' },
    ...['repair.start', 'repair.end', 'approval.requested', 'approval.decided', 'future.event']
      .map((type, i) => ({ seq: 6 + i, type, turn: 'unrelated' })),
  ]);
  const resumed = Runtime.resume(options);
  expect(resumed.state.toolHistory).toMatchObject([{ toolName: 'search', status: 'interrupted' }]);
  await resumed.turn('继续');
  resumed.close();
  expect(roles).toEqual(['system', 'user']);
  expect((await log())[10]).toEqual({ seq: 11, type: 'turn.start', turn: 2 });
  expect(Runtime.resume(options).state.toolHistory).toEqual(resumed.state.toolHistory);
  expect(Runtime.resume(options).state.recentMessages).toEqual(resumed.state.recentMessages);
});

test.each([7, 10, 11])('the last Compaction replaces earlier history from seq %i', async replayFromSeq => {
  let prompt = '';
  const { options, path, log } = await setup(async ({ messages }) => {
    prompt = messages.map(message => message.content).join('|');
    return { content: '完成' };
  });
  new Runtime(options);
  await appendEvents(path, [
    { seq: 2, type: 'turn.start', turn: 4 },
    { seq: 3, type: 'message.user', turn: 4, content: '已压缩' },
    { seq: 4, type: 'attempt.start', turn: 4, toolName: 'search', attemptId: 'old' },
    { seq: 5, type: 'attempt.end', turn: 4, toolName: 'search', attemptId: 'old', status: 'failed' },
    { seq: 6, type: 'compaction', replayFromSeq: 2, baseSummary: '旧摘要' },
    { seq: 7, type: 'turn.start', turn: 5 },
    { seq: 8, type: 'message.user', turn: 5, content: '保留窗口' },
    { seq: 9, type: 'turn.end', turn: 5 },
    { seq: 10, type: 'compaction', replayFromSeq, baseSummary: '项目已就绪' },
    { seq: 11, type: 'anchor', key: 'plan', value: '完成测试' },
  ]);
  const resumed = Runtime.resume(options);
  expect(resumed.state).toMatchObject({
    sessionId: 'session-1', projectId: 'project-1', model: 'test-model', createdAt: expect.any(Number),
    lastCompactionSeq: 10, globalSummary: '项目已就绪', anchors: { plan: '完成测试' }, toolHistory: [],
    recentMessages: replayFromSeq === 7 ? [{ role: 'user', content: '保留窗口' }] : [],
  });
  await resumed.turn('新问题');
  expect(prompt).toContain('项目已就绪');
  expect(prompt).not.toMatch(/已压缩|旧摘要/);
  expect(prompt.includes('保留窗口')).toBe(replayFromSeq === 7);
  expect((await log())[11]).toEqual({ seq: 12, type: 'turn.start', turn: 6 });
});

test('Resume skips blank CRLF lines and a truncated record even after a new Turn is appended', async () => {
  const { options, path, log } = await setup();
  new Runtime(options);
  const prefix = [...await log(), ...completedTurn].map(event => JSON.stringify(event)).join('\r\n')
    + '\r\n \t\r\n{"type":"turn.start","seq":';
  await writeFile(path, prefix);
  const resumed = Runtime.resume(options);
  expect(resumed.state.recentMessages).toHaveLength(4);
  expect(await resumed.turn('继续')).toEqual({ answer: '完成' });
  const data = await readFile(path, 'utf8');
  expect(data.startsWith(prefix + '\n')).toBe(true);
  expect(JSON.parse(data.slice(prefix.length + 1).split('\n')[0])).toEqual({ type: 'turn.start', turn: 2, seq: 9 });
  expect(Runtime.resume(options).state).toStrictEqual(resumed.state);
});

test.each([1, undefined])('Resume counts only positive safe integer sequences (start seq %s)', async seq => {
  const { options, path, log } = await setup();
  new Runtime(options);
  const [start] = await log();
  await writeFile(path, JSON.stringify({ ...start, seq }) + '\n');
  const invalid = [undefined, '90', 'bad', 4.5, Number.MAX_SAFE_INTEGER + 1];
  await appendEvents(path, invalid.map(seq => ({ type: 'other', seq })));
  Runtime.resume(options).close();
  expect((await log()).at(-1)).toEqual({ type: 'session.end', seq: (seq ?? 0) + 1 });
});

test('listSessions skips corrupt and foreign logs while direct Resume rejects them', async () => {
  const { options, path } = await setup();
  new Runtime(options);
  const directory = join(options.workspace, '.agent/sessions');
  await writeFile(join(directory, 'broken.jsonl'), 'null\n{');
  await writeFile(join(directory, 'foreign.jsonl'), await readFile(path));
  expect(listSessions(options.workspace).map(item => item.sessionId)).toEqual([options.sessionId]);
  for (const id of ['broken', 'foreign']) {
    expect(() => prepareResume(options.workspace, id)).toThrow('无效的会话日志');
  }
});

test('sessions are listed most recently updated first, with metadata and a one-line preview', async () => {
  const { options, path } = await setup();
  const { workspace } = options;
  expect(await listSessions(workspace)).toEqual([]);
  await mkdir(join(workspace, '.agent/sessions'), { recursive: true });
  expect(await listSessions(workspace)).toEqual([]);
  const first = new Runtime(options);
  await first.turn('第一行\n第二行');
  await first.turn('继续');
  first.close();
  await utimes(path, 100, 100);
  const second = new Runtime({ ...options, sessionId: 'session-2' });
  second.close();
  expect(await listSessions(workspace)).toMatchObject([
    { sessionId: 'session-2', turnCount: 0, updatedAt: expect.any(Number) },
    { sessionId: 'session-1', createdAt: first.state.createdAt, updatedAt: 100000,
      model: 'test-model', turnCount: 2, preview: '第一行 第二行' },
  ]);
});

test('a failed Turn retains the Attempt and its spill path, with no messages after Resume', async () => {
  const { options, log } = await setup(async ({ messages }) => {
    if (messages.at(-1)?.role === 'tool') throw new Error('offline');
    return { content: '', toolCalls: [{ id: 'doc', name: 'report', arguments: '{}' }] };
  });
  options.tools.registerTool({
    name: 'report', kind: 'readonly', risk: 'read', description: 'report', parameters: { type: 'object' },
    handler: () => ({ ok: true, summary: '文档摘要', content: '首尾', spillPath: 'spill/report.txt' }),
  });
  const runtime = new Runtime(options);
  expect(await runtime.turn('读报告')).toHaveProperty('error');
  runtime.close();
  const events = await log();
  expect(events.find(event => event.type === 'attempt.end')).toMatchObject({
    summary: '文档摘要', spillPath: 'spill/report.txt', result: { content: '首尾' },
  });
  const { state } = Runtime.resume(options);
  expect(state.recentMessages).toEqual([]);
  expect(state.toolHistory).toStrictEqual(runtime.state.toolHistory);
});
