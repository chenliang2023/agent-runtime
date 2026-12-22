import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import type { ModelClient } from '../src/model/index.js';
import { Runtime, type RuntimeEvent } from '../src/runtime/index.js';
import { createTools } from '../src/tools/index.js';

async function session(decide: ModelClient['decide']) {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-turn-'));
  onTestFinished(() => rm(workspace, { recursive: true, force: true }));
  const events: RuntimeEvent[] = [];
  const runtime = new Runtime({
    workspace, model: { decide }, tools: createTools(workspace),
    onEvent: event => events.push(event),
  });
  const trace = async () => {
    const path = join(workspace, '.agent/traces', runtime.state.sessionId + '.trace.jsonl');
    return (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  };
  return { runtime, events, trace, workspace };
}

test('a Turn streams the calculator result and records the Attempt', async () => {
  const prompt = '3*(4+5) 等于多少';
  const { runtime, events, trace } = await session(async ({ messages, tools, onDelta }) => {
    const last = messages.at(-1)!;
    if (last.role === 'user') {
      expect(last.content).toBe(prompt);
      expect(messages[0].role).toBe('system');
      expect(tools).toContainEqual(expect.objectContaining({ name: 'calculator' }));
      return { content: '', toolCalls: [
        { id: 'calc', name: 'calculator', arguments: '{"expression":"3*(4+5)"}' },
      ] };
    }
    expect(last).toMatchObject({ role: 'tool', toolCallId: 'calc' });
    const answer = JSON.parse(last.content).content;
    onDelta(answer);
    return { content: answer };
  });
  expect(await runtime.turn(prompt)).toEqual({ answer: '27' });
  expect(events.map(event => event.type)).toEqual([
    'turn.start', 'attempt.start', 'attempt.end', 'model.delta', 'turn.end',
  ]);
  expect(events[3]).toMatchObject({ delta: '27' });
  expect(runtime.state.toolHistory).toMatchObject([
    { toolName: 'calculator', status: 'success', abstractResult: '27' },
  ]);
  expect(await trace()).toMatchObject([{
    attemptId: expect.any(String), sessionId: runtime.state.sessionId, turn: 1,
    toolName: 'calculator', status: 'success', durationMs: expect.any(Number),
    timestamp: expect.any(Number),
  }]);
});

test('a Turn reports malformed and schema-invalid arguments to the model and Trace Log', async () => {
  const { runtime, trace } = await session(async ({ messages }) => {
    if (messages.at(-1)?.role === 'user') return {
      content: '',
      toolCalls: ['{', '{"expression":42}'].map((args, index) => ({
        id: String(index), name: 'calculator', arguments: args,
      })),
    };
    const errors = messages.slice(-2).map(message => JSON.parse(message.content).error.code);
    return { content: errors.join(',') };
  });
  expect(await runtime.turn('计算')).toEqual({ answer: 'invalid_arguments,invalid_arguments' });
  const attempts = await trace();
  expect(attempts).toHaveLength(2);
  for (const attempt of attempts) {
    expect(attempt).toMatchObject({ status: 'failed', error: { code: 'invalid_arguments' } });
  }
});

test('the model gets one retry per decision and a second failure ends the Turn cleanly', async () => {
  let requests = 0;
  const { runtime, events } = await session(async () => {
    requests++;
    if (requests === 2) return { content: '恢复成功' };
    throw new Error('API unavailable');
  });
  expect(await runtime.turn('第一次')).toEqual({ answer: '恢复成功' });
  expect(await runtime.turn('第二次')).toMatchObject({ error: expect.stringContaining('API unavailable') });
  expect(requests).toBe(4);
  expect(events.at(-1)).toMatchObject({ type: 'turn.end', turn: 2, error: expect.any(String) });
});

test('todo writes an Anchor through a Turn and the next Turn can read it', async () => {
  const { runtime, workspace } = await session(async ({ messages }) => {
    const last = messages.at(-1)!;
    if (last.role === 'tool') return { content: JSON.parse(last.content).content };
    const args = last.content === '记录' ? { action: 'add', text: '写测试' } : { action: 'list' };
    return { content: '', toolCalls: [{ id: last.content, name: 'todo', arguments: JSON.stringify(args) }] };
  });
  await runtime.turn('记录');
  const stored = JSON.parse(await readFile(join(workspace, '.agent/anchors/todo.json'), 'utf8'));
  expect(stored).toMatchObject([{ text: '写测试', done: false }]);
  expect(await runtime.turn('查看')).toMatchObject({ answer: expect.stringContaining('写测试') });
});

test('a failed Turn leaves only completed history for the next user message', async () => {
  const { runtime } = await session(async ({ messages }) => {
    const last = messages.at(-1)!;
    if (last.content === '开始') return { content: '已就绪' };
    if (last.content === '计算') return {
      content: '', toolCalls: [{ id: 'calc', name: 'calculator', arguments: '{"expression":"1+2"}' }],
    };
    if (last.role === 'tool') throw new Error('offline');
    return { content: messages.slice(1).map(message => message.content).join('|') };
  });
  await runtime.turn('开始');
  expect(await runtime.turn('计算')).toMatchObject({ error: expect.stringContaining('offline') });
  expect(await runtime.turn('继续')).toEqual({ answer: '开始|已就绪|继续' });
  expect(runtime.state.toolHistory).toMatchObject([{ toolName: 'calculator', status: 'success' }]);
});
