import { appendFile, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { formatTrace } from '../src/render/trace.js';
import { Runtime } from '../src/runtime/index.js';
import { replaySessionLog } from '../src/store/session.js';
import { appendTrace, followTrace, latestTraceSessionId, readTrace } from '../src/store/trace.js';
import { createTools } from '../src/tools/index.js';

async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), 'agent-trace-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function attempt(attemptId: string, sessionId = 's.1') {
  return {
    sessionId, attemptId, turn: 1, toolName: 'read_docs', status: 'success' as const,
    durationMs: 2, timestamp: 1, abstractResult: '文档',
  };
}

test.each(['../escape', '..', 'a..b', 'a\\b', 'a/b'])('Session and Trace reject %s', async id => {
  const dir = await workspace();
  expect(() => replaySessionLog(dir, id)).toThrow('无效的会话 ID');
  await expect(appendTrace(dir, attempt('a', id))).rejects.toThrow('无效的会话 ID');
  await expect(readTrace(dir, id)).rejects.toThrow('无效的会话 ID');
  const controller = new AbortController();
  onTestFinished(() => controller.abort());
  await expect(followTrace(dir, id, [], controller.signal).next()).rejects.toThrow('无效的会话 ID');
});

test('followTrace waits for the first attempt in an empty workspace', async () => {
  const dir = await workspace();
  const controller = new AbortController();
  onTestFinished(() => controller.abort());
  const stream = followTrace(dir, 's.1', [], controller.signal);
  const [first] = await Promise.all([stream.next(), appendTrace(dir, attempt('first'))]);
  expect(first).toMatchObject({ done: false, value: [{ attemptId: 'first' }] });
  controller.abort();
  expect((await stream.next()).done).toBe(true);
});

test('followTrace catches up, yields each new attempt once across rotation and stops while waiting', async () => {
  const dir = await workspace();
  const append = (id: string) => appendTrace(dir, attempt(id), { traceMaxBytes: 1, traceMaxFiles: 2 });
  await append('initial');
  const initial = await readTrace(dir, 's.1');
  await append('gap');
  const controller = new AbortController();
  onTestFinished(() => controller.abort());
  const stream = followTrace(dir, 's.1', initial, controller.signal);
  expect(await stream.next()).toMatchObject({ value: [{ attemptId: 'gap' }] });
  for (const id of ['live', 'rotated']) {
    const next = stream.next();
    await append(id);
    expect(await next).toMatchObject({ value: [{ attemptId: id }] });
  }
  // A previously seen ID becomes visible again after leaving the retained files.
  const next = stream.next();
  await append('initial');
  await append('last');
  expect(await next).toMatchObject({ value: [{ attemptId: 'last' }] });
  const waiting = stream.next();
  controller.abort();
  expect((await waiting).done).toBe(true);
});

test('Trace rotation keeps the latest attempts in chronological order even with oversized records', async () => {
  const dir = await workspace();
  expect(await latestTraceSessionId(dir)).toBeUndefined();
  await mkdir(join(dir, '.agent'));
  await writeFile(join(dir, '.agent/config.json'), '{"traceMaxBytes":1,"traceMaxFiles":3}');
  const runtime = new Runtime({
    workspace: dir, tools: createTools(dir), onEvent: () => {},
    model: { async decide({ messages }) {
      const last = messages.at(-1)!;
      if (last.role === 'tool') return { content: 'done' };
      return { content: '', toolCalls: [{ id: 'c', name: last.content, arguments: '{"expression":"2"}' }] };
    } },
  });
  for (const prompt of ['first', 'calculator', 'missing', 'calculator']) {
    expect(await runtime.turn(prompt)).toEqual({ answer: 'done' });
  }
  const id = runtime.state.sessionId;
  const file = id + '.trace.jsonl';
  const traces = join(dir, '.agent/traces');
  expect((await readdir(traces)).sort()).toEqual([file, file + '.1', file + '.2']);
  const attempts = await readTrace(dir, id);
  expect(attempts.map(a => a.turn)).toEqual([2, 3, 4]);
  expect(attempts[1]).toMatchObject({ status: 'failed', repairCount: 0, error: { code: 'unknown_tool' } });
  const lines = formatTrace(attempts).split('\n');
  expect(lines).toHaveLength(3);
  for (const value of ['turn=3', attempts[1].attemptId, 'missing', 'failed', 'durationMs=', 'repairCount=0',
    'unknown_tool', '未知工具 missing']) expect(lines[1]).toContain(value);
  expect(await latestTraceSessionId(dir)).toBe(id);
});

test('Trace reads legacy records, skips broken lines and prunes old files when the limit decreases', async () => {
  const dir = await workspace();
  const traces = join(dir, '.agent/traces');
  await mkdir(traces, { recursive: true });
  const file = join(traces, 's.trace.jsonl');
  const legacy = attempt('a', 's');
  const line = JSON.stringify(legacy) + '\n';
  const old = join(traces, 'old.trace.jsonl');
  await writeFile(old, line);
  await utimes(old, 1, 1);
  await writeFile(file + '.10', line);
  await writeFile(file + '.2', JSON.stringify({ ...legacy, attemptId: 'b', repairCount: 2 }));
  await writeFile(file, '\n{broken\nnull\n{}\n{"attemptId":"bad","toolName":"partial"}\n');
  await appendFile(file, JSON.stringify({ ...legacy, attemptId: 'c' }) + '\n');
  expect(await latestTraceSessionId(dir)).toBe('s');
  expect(await readTrace(dir, 's')).toMatchObject([
    { attemptId: 'a', repairCount: 0 }, { attemptId: 'b', repairCount: 2 }, { attemptId: 'c', repairCount: 0 },
  ]);
  await appendTrace(dir, { ...legacy, attemptId: 'd' }, { traceMaxBytes: 1, traceMaxFiles: 1 });
  expect((await readdir(traces)).sort()).toEqual(['old.trace.jsonl', 's.trace.jsonl']);
  expect(await readTrace(dir, 's')).toMatchObject([{ attemptId: 'd', repairCount: 0 }]);
});
