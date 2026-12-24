import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import type { ModelClient, ToolCall } from '../src/model/index.js';
import { Runtime, type RuntimeEvent, type RuntimeOptions } from '../src/runtime/index.js';
import { replaySession } from '../src/store/session.js';
import { createTools } from '../src/tools/index.js';

async function session(decide: ModelClient['decide'], options: Partial<RuntimeOptions> = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-fault-'));
  onTestFinished(() => rm(workspace, { recursive: true, force: true }));
  const events: RuntimeEvent[] = [];
  const settings: RuntimeOptions = {
    workspace, model: { decide }, tools: createTools(workspace),
    onEvent: event => events.push(event), ...options,
  };
  const runtime = new Runtime(settings);
  const id = runtime.state.sessionId;
  const trace = async () => {
    const text = await readFile(join(workspace, '.agent/traces', id + '.trace.jsonl'), 'utf8');
    return text.trim().split('\n').map(line => JSON.parse(line));
  };
  return { workspace, runtime, events, settings, id, trace };
}

function callTools(...toolCalls: ToolCall[]): ModelClient['decide'] {
  return async ({ messages }) => {
    if (messages.at(-1)?.role === 'user') return { content: '', toolCalls };
    return { content: JSON.stringify(messages.slice(-toolCalls.length).map(m => JSON.parse(m.content))) };
  };
}

test('a Turn reports malformed, invalid, unknown and out-of-bound calls and can still read valid lines', async () => {
  const { runtime, trace, workspace } = await session(callTools(
    { id: 'json', name: 'calculator', arguments: '{' },
    { id: 'schema', name: 'calculator', arguments: '{"expression":12}' },
    { id: 'tool', name: 'missing', arguments: '{}' },
    { id: 'invalid', name: 'read_docs', arguments: '{"path":"guide.md","endLine":9}' },
    { id: 'valid', name: 'read_docs', arguments: '{"path":"guide.md","startLine":2}' },
  ));
  await writeFile(join(workspace, 'guide.md'), 'one\ntwo');
  const result = await runtime.turn('read');
  if ('error' in result) throw new Error(result.error);
  const errors = [
    { code: 'invalid_arguments' }, { code: 'invalid_arguments' }, { code: 'unknown_tool' },
    { code: 'invalid_range', validRange: '1–2', hint: expect.stringContaining('endLine') },
  ];
  expect(JSON.parse(result.answer)).toMatchObject([
    ...errors.map(error => ({ ok: false, error })), { ok: true, content: 'two' },
  ]);
  expect(await trace()).toMatchObject([
    ...errors.map(error => ({ status: 'failed', error })), { status: 'success' },
  ]);
});

test.each(['readonly', 'mutating'] as const)('a timeout aborts a %s tool and reports its retryability', async kind => {
  const { runtime, settings, trace } = await session(callTools(
    { id: 'slow', name: 'slow', arguments: '{}' },
  ), { policy: { toolTimeoutMs: 10, approvalLevel: 'auto-edit' } });
  const signals: (AbortSignal | undefined)[] = [];
  settings.tools.registerTool({
    name: 'slow', kind, risk: kind === 'readonly' ? 'read' : 'write',
    parameters: { type: 'object' }, description: 'never resolves',
    handler: (_, context) => {
      signals.push(context?.signal);
      return new Promise<never>(() => {});
    },
  });
  const result = await runtime.turn('slow');
  if ('error' in result) throw new Error(result.error);
  const count = kind === 'readonly' ? 4 : 1;
  expect(signals).toHaveLength(count);
  for (const signal of signals) expect(signal?.aborted).toBe(true);
  const error = { code: 'timeout', retryable: kind === 'readonly', message: expect.stringContaining('10') };
  expect(await trace()).toMatchObject(Array(count).fill({ status: 'failed', repairCount: 0, error }));
  const finalError = kind === 'readonly' ? { code: 'circuit_open', retryable: false } : error;
  expect(JSON.parse(result.answer)).toMatchObject([{ ok: false, error: finalError }]);
  const history = Array(count).fill({ toolName: 'slow', status: 'failed' });
  if (kind === 'readonly') history.push({ toolName: 'slow', status: 'circuit_open' });
  expect(runtime.state.toolHistory).toMatchObject(history);
});

test('model retries replace partial output, while interruption rolls back without retry or late deltas', async () => {
  let requests = 0;
  let lateDelta: (text: string) => void = () => {};
  let activeSignal: AbortSignal | undefined;
  const { runtime, events } = await session(async ({ messages, onDelta, signal }) => {
    requests++;
    const prompt = messages.at(-1)!.content;
    if (prompt === 'retry' && requests === 1 || prompt === 'offline') {
      onDelta('partial');
      throw new Error('offline');
    }
    if (prompt === 'cancel') {
      activeSignal = signal;
      lateDelta = onDelta;
      onDelta('draft');
      runtime.interrupt();
      return new Promise<never>(() => {});
    }
    return { content: messages.slice(1).map(message => message.content).join('|') };
  });
  expect(await runtime.turn('retry')).toEqual({ answer: 'retry' });
  expect(await runtime.turn('offline')).toMatchObject({ error: expect.stringContaining('offline') });
  expect(await runtime.turn('cancel')).toMatchObject({ error: expect.stringContaining('中断') });
  expect(activeSignal?.aborted).toBe(true);
  lateDelta('late');
  expect(requests).toBe(5);
  expect(events.filter(event => event.type === 'model.retry')).toHaveLength(2);
  expect(events).not.toContainEqual({ type: 'model.delta', delta: 'late' });
  expect(await runtime.turn('next')).toEqual({ answer: 'retry|retry|next' });
});

test('an external AbortSignal interrupts a batch at the active Attempt and preserves earlier Turns', async () => {
  const controller = new AbortController();
  const { runtime, events, settings, trace } = await session(async request => {
    const prompt = request.messages.at(-1)!.content;
    if (prompt !== 'cancel') return { content: 'ok' };
    return callTools(
      { id: 'a', name: 'wait', arguments: '{}' },
      { id: 'b', name: 'todo', arguments: '{"action":"add","text":"late"}' },
    )(request);
  });
  let signal: AbortSignal | undefined;
  settings.tools.registerTool({
    name: 'wait', kind: 'readonly', risk: 'read', parameters: {}, description: 'wait',
    handler: (_, context) => {
      signal = context?.signal;
      controller.abort();
      return { ok: true, summary: 'too late', content: '' };
    },
  });
  await runtime.turn('first');
  expect(await runtime.turn('cancel', { signal: controller.signal })).toHaveProperty('error');
  expect(signal?.aborted).toBe(true);
  const interrupted = { toolName: 'wait', status: 'interrupted' };
  expect(runtime.state.toolHistory).toMatchObject([interrupted]);
  expect(events.filter(e => e.type === 'attempt.end')).toMatchObject([interrupted]);
  expect(await trace()).toMatchObject([{ ...interrupted, error: { code: 'interrupted' } }]);
  expect(await runtime.turn('next')).toEqual({ answer: 'ok' });
  expect(runtime.state.recentMessages.map(m => m.content)).toEqual(['first', 'ok', 'next', 'ok']);
});

test.each([undefined, 'test-model'])('session.start records the project, creation time and model %s', async modelName => {
  const { workspace, id } = await session(async () => ({ content: 'ok' }), { modelName });
  const event = JSON.parse(await readFile(join(workspace, '.agent/sessions', id + '.jsonl'), 'utf8'));
  expect(event).toMatchObject({
    type: 'session.start', sessionId: id, projectId: resolve(workspace), createdAt: expect.any(Number),
    model: modelName ?? 'deepseek-chat',
  });
});

test('interrupting a running tool persists the Attempt and a subsequent recovery retains completed messages only', async () => {
  const { runtime, id, settings, trace, events, workspace } = await session(async request => {
    if (request.messages.at(-1)?.content === 'wait') {
      return callTools({ id: '1', name: 'wait', arguments: '{}' })(request);
    }
    return callTools({ id: '2', name: 'calculator', arguments: '{"expression":"4"}' })(request);
  });
  settings.tools.registerTool({
    name: 'wait', description: 'wait', parameters: {}, kind: 'readonly', risk: 'read',
    handler: () => {
      runtime.interrupt();
      return new Promise<never>(() => {});
    },
  });
  await runtime.turn('before');
  const before = [...runtime.state.recentMessages];
  expect(await runtime.turn('wait')).toHaveProperty('error');
  const attempt = (await trace()).at(-1);
  expect(attempt).toMatchObject({ status: 'interrupted', turn: 2 });
  expect(events).toContainEqual({ type: 'attempt.end', ...attempt });
  runtime.close();
  const log = join(workspace, '.agent/sessions', id + '.jsonl');
  const records = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(records.map(e => e.type)).toEqual([
    'session.start', 'turn.start', 'message.user', 'message.assistant', 'attempt.start', 'attempt.end',
    'message.assistant', 'turn.end', 'turn.start', 'message.user', 'message.assistant', 'attempt.start',
    'attempt.end', 'turn.end', 'session.end',
  ]);
  expect(records[12]).toMatchObject({ attemptId: attempt.attemptId, status: 'interrupted' });
  const recovered = Runtime.resume({ ...settings, sessionId: id });
  expect(recovered.state.recentMessages).toEqual(before);
  expect(recovered.state.toolHistory).toEqual(runtime.state.toolHistory);
  expect(await recovered.turn('after')).toHaveProperty('answer');
  expect(events.at(-1)).toMatchObject({ type: 'turn.end', turn: 3 });
});

test('Replay survives a torn line and a missing attempt.end, then appends with increasing seq and Turn', async () => {
  const { runtime, settings, workspace, id, events } = await session(async () => ({ content: 'ok' }));
  await runtime.turn('before');
  const log = join(workspace, '.agent/sessions', id + '.jsonl');
  const prefix = await readFile(log, 'utf8');
  const crash = [
    { type: 'turn.start', turn: 2 },
    { type: 'message.user', turn: 2, content: 'crash' },
    { type: 'attempt.start', attemptId: 'lost', turn: 2, toolName: 'todo', args: '{}' },
  ].map((e, i) => JSON.stringify({ ...e, seq: 10 + i, timestamp: 100 + i })).join('\n');
  await appendFile(log, crash + '\n{"seq":13,"type":"attempt.en');
  const recovered = Runtime.resume({ ...settings, sessionId: id });
  expect(recovered.state.toolHistory).toMatchObject([{ toolName: 'todo', status: 'interrupted', timestamp: 102 }]);
  expect(recovered.state.recentMessages).toEqual(runtime.state.recentMessages);
  expect(await recovered.turn('next')).toEqual({ answer: 'ok' });
  expect(events.at(-1)).toMatchObject({ type: 'turn.end', turn: 3 });
  const text = await readFile(log, 'utf8');
  expect(text.startsWith(prefix + crash)).toBe(true);
  const appended = text.trimEnd().split('\n').slice(-4).map(line => JSON.parse(line));
  expect(appended.map(e => e.seq)).toEqual([13, 14, 15, 16]);
  expect(appended).toMatchObject([
    { type: 'turn.start', turn: 3 }, { type: 'message.user', turn: 3, content: 'next' },
    { type: 'message.assistant', turn: 3, content: 'ok' }, { type: 'turn.end', turn: 3 },
  ]);
  expect(Runtime.resume({ ...settings, sessionId: id }).state.recentMessages).toEqual(recovered.state.recentMessages);
});

const change = { id: 'w', name: 'change', arguments: '{}' };

test.each(['read-only', 'ask'] as const)('%s handles malformed writes without prompting or executing', async approvalLevel => {
  let prompts = 0;
  const { runtime, events, trace } = await session(callTools(
    { id: 'json', name: 'todo', arguments: '{' },
    { id: 'schema', name: 'todo', arguments: '{"action":"add"}' },
    { id: 'unknown', name: 'missing', arguments: '{}' },
  ), {
    policy: { approvalLevel },
    requestApproval: async () => { prompts++; return 'deny'; },
  });
  expect(await runtime.turn('check')).toHaveProperty('answer');
  expect(prompts).toBe(0);
  const denied = approvalLevel === 'read-only';
  const code = denied ? 'permission_denied' : 'invalid_arguments';
  expect(events.filter(event => event.type === 'approval.requested')).toHaveLength(denied ? 2 : 0);
  expect(events.filter(event => event.type === 'approval.decided')).toMatchObject(
    denied ? [{ decision: 'deny' }, { decision: 'deny' }] : [],
  );
  expect(runtime.state.checkpoints).toEqual([]);
  expect(await trace()).toMatchObject([
    { error: { code } }, { error: { code } },
    { error: { code: 'unknown_tool' } },
  ]);
});

test.each(['ask', 'auto-edit'] as const)('%s denies exec without an approval callback', async approvalLevel => {
  const { runtime, settings, trace } = await session(callTools(
    { id: 'e', name: 'execute', arguments: '{}' },
  ), { policy: { approvalLevel } });
  settings.tools.registerTool({
    name: 'execute', risk: 'exec', kind: 'mutating', description: 'execute', parameters: {},
    handler: () => ({ ok: true, summary: 'executed', content: '' }),
  });
  expect(await runtime.turn('check')).toHaveProperty('answer');
  expect(await trace()).toMatchObject([{ status: 'failed', error: { code: 'permission_denied' } }]);
});

test.each(['read-only', 'ask', 'auto-edit', 'full-auto'] as const)('approval level %s enforces tool risk', async level => {
  const prompts: string[] = [];
  const { runtime, settings, events, trace } = await session(callTools(
    { id: 'r', name: 'view', arguments: '{}' }, change, { id: 'e', name: 'execute', arguments: '{}' },
  ), { policy: { approvalLevel: level }, requestApproval: async request => {
    prompts.push(request.toolName);
    return 'deny';
  } });
  const effects: string[] = [];
  for (const [name, risk] of [['view', 'read'], ['change', 'write'], ['execute', 'exec']] as const) {
    settings.tools.registerTool({
      name, risk, kind: risk === 'read' ? 'readonly' : 'mutating', description: name, parameters: {},
      handler: () => {
        effects.push(name);
        return { ok: true, summary: name, content: name };
      },
    });
  }
  const result = await runtime.turn('check');
  if ('error' in result) throw new Error(result.error);
  const allowed = { 'read-only': ['view'], ask: ['view'], 'auto-edit': ['view', 'change'], 'full-auto': ['view', 'change', 'execute'] };
  const asked = { 'read-only': [], ask: ['change', 'execute'], 'auto-edit': ['execute'], 'full-auto': [] };
  expect(effects).toEqual(allowed[level]);
  expect(prompts).toEqual(asked[level]);
  const logged = level === 'read-only' ? ['change', 'execute'] : asked[level];
  const denied = { code: 'permission_denied', retryable: false };
  const results = JSON.parse(result.answer);
  const attempts = await trace();
  expect(attempts).toHaveLength(3);
  for (let i = effects.length; i < 3; i++) {
    expect(results[i]).toMatchObject({ ok: false, error: denied });
    expect(attempts[i]).toMatchObject({ status: 'failed', error: denied });
  }
  expect(events.filter(e => e.type === 'approval.requested').map(e => e.toolName)).toEqual(logged);
  expect(events.filter(e => e.type === 'approval.decided')).toMatchObject(
    logged.map(toolName => ({ toolName, decision: 'deny' })),
  );
});

test('allow_once expires after one Attempt and allow_session survives recovery for that tool', async () => {
  const todo = { id: 'todo', name: 'todo', arguments: '{"action":"list"}' };
  let requests = 0;
  const { runtime, settings, id, events } = await session(callTools(todo), {
    requestApproval: async () => ++requests === 1 ? 'allow_once' : 'allow_session',
  });
  await runtime.turn('once');
  await runtime.turn('session');
  await runtime.turn('again');
  expect(requests).toBe(2);
  const recovered = Runtime.resume({ ...settings, sessionId: id });
  expect(await recovered.turn('replay')).toHaveProperty('answer');
  expect(requests).toBe(2);
  expect(recovered.state.toolHistory.map(a => a.status)).toEqual(Array(4).fill('success'));
  expect(events.filter(e => e.type === 'approval.decided')).toMatchObject([
    { decision: 'allow_once' }, { decision: 'allow_session' },
  ]);
});

test('interrupting approval persists an interrupted Attempt without granting late permission or executing', async () => {
  let prompts = 0;
  let effects = 0;
  let signal: AbortSignal | undefined;
  const { runtime, settings, workspace, id, events, trace } = await session(callTools(change), {
    requestApproval: async (_, pendingSignal) => {
      prompts++;
      if (prompts > 1) return 'deny';
      signal = pendingSignal;
      runtime.interrupt();
      return 'allow_session';
    },
  });
  settings.tools.registerTool({
    name: change.name, description: 'test', parameters: {}, kind: 'mutating', risk: 'write',
    handler: () => {
      effects++;
      return { ok: true, summary: 'changed', content: '' };
    },
  });
  expect(await runtime.turn('pending')).toHaveProperty('error');
  expect(signal?.aborted).toBe(true);
  expect(events.map(e => e.type)).toEqual([
    'turn.start', 'attempt.start', 'approval.requested', 'attempt.end', 'turn.end',
  ]);
  expect(await trace()).toMatchObject([{ status: 'interrupted' }]);
  const log = await readFile(join(workspace, '.agent/sessions', id + '.jsonl'), 'utf8');
  expect(log).toContain('approval.requested');
  expect(log).not.toContain('approval.decided');
  const recovered = Runtime.resume({ ...settings, sessionId: id });
  expect(recovered.state.toolHistory).toMatchObject([{ status: 'interrupted' }]);
  expect(prompts).toBe(1);
  await recovered.turn('new request');
  expect(prompts).toBe(2);
  expect(effects).toBe(0);
});

test('a dangling approval in a crashed Session is interrupted on Replay, with no prompt or side effect', async () => {
  let prompts = 0;
  const { settings, workspace, id } = await session(callTools(
    { id: 'c', name: 'calculator', arguments: '{"expression":"1"}' },
  ), {
    requestApproval: async () => { prompts++; return 'allow_session'; },
  });
  const path = join(workspace, '.agent/sessions', id + '.jsonl');
  await appendFile(path, JSON.stringify({
    type: 'approval.requested', seq: 2, turn: 1, timestamp: 2, attemptId: 'pending',
    toolName: 'todo', risk: 'write', args: '{"action":"add","text":"pending"}',
  }) + '\n');
  const recovered = Runtime.resume({ ...settings, sessionId: id });
  expect(recovered.state.toolHistory).toMatchObject([{ toolName: 'todo', status: 'interrupted' }]);
  expect(replaySession(workspace, id).grants.size).toBe(0);
  expect(await recovered.turn('next')).toHaveProperty('answer');
  expect(Runtime.resume({ ...settings, sessionId: id }).state.toolHistory).toEqual(recovered.state.toolHistory);
  expect(prompts).toBe(0);
  await expect(readFile(join(workspace, '.agent/anchors/sessions', id, 'todo.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('Replay uses the last compaction boundary and baseSummary and continues the original Turn numbering', async () => {
  const { runtime, settings, workspace, id, events } = await session(async ({ messages }) => {
    if (messages.at(-1)?.content === 'next') return { content: messages.map(m => m.content).join('|') };
    return { content: 'done' };
  });
  await runtime.turn('old');
  await runtime.turn('keep');
  const path = join(workspace, '.agent/sessions', id + '.jsonl');
  const records = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const boundary = records.find(event => event.type === 'turn.start' && event.turn === 2).seq;
  await appendFile(path, JSON.stringify({
    type: 'compaction', timestamp: 200, seq: records.at(-1).seq + 1, baseSummary: 'summary', replayFromSeq: boundary,
  }) + '\n');
  const recovered = Runtime.resume({ ...settings, sessionId: id });
  expect(recovered.state.globalSummary).toBe('summary');
  expect(recovered.state.recentMessages.map(m => m.content)).toEqual(['keep', 'done']);
  expect(await recovered.turn('next')).toEqual({ answer: expect.stringContaining('summary|keep|done|next') });
  expect(events.at(-1)).toMatchObject({ type: 'turn.end', turn: 3 });
});

test('Replay pairs summary-only Attempt records with tool calls and drops incomplete message batches', async () => {
  const { settings, workspace, id } = await session(async () => ({ content: 'ok' }));
  const path = join(workspace, '.agent/sessions', id + '.jsonl');
  const toolCalls = [{ id: 'calc', name: 'calculator', arguments: '{"expression":"2"}' }];
  const events = [
    { type: 'turn.start', turn: 1 },
    { type: 'message.user', turn: 1, content: 'calc' },
    { type: 'message.assistant', turn: 1, content: '', toolCalls },
    { type: 'attempt.start', turn: 1, attemptId: 'a', toolName: 'calculator' },
    { type: 'attempt.end', attemptId: 'a', durationMs: 1, summary: '2', status: 'success' },
    { type: 'message.assistant', turn: 1, content: 'done' },
    { type: 'turn.end', turn: 1 },
    { type: 'turn.start', turn: 2 },
    { type: 'message.user', turn: 2, content: 'crash' },
    { type: 'message.assistant', turn: 2, content: '', toolCalls },
    { type: 'attempt.start', turn: 2, attemptId: 'b', toolName: 'calculator' },
    { type: 'turn.end', turn: 2 },
    { type: 'attempt.end', attemptId: 'c', durationMs: 1, summary: 'orphan', status: 'failed' },
  ];
  await appendFile(path, events.map((e, i) => JSON.stringify({ ...e, seq: i + 2, timestamp: i })).join('\n'));
  const recovered = Runtime.resume({ ...settings, sessionId: id });
  expect(recovered.state.recentMessages).toMatchObject([
    { role: 'user', content: 'calc' }, { role: 'assistant', toolCalls },
    { role: 'tool', toolCallId: 'calc', content: expect.stringContaining('2') },
    { role: 'assistant', content: 'done' },
  ]);
  expect(recovered.state.toolHistory).toMatchObject([
    { status: 'success', toolName: 'calculator' }, { status: 'interrupted' }, { status: 'failed', toolName: 'unknown' },
  ]);
});
