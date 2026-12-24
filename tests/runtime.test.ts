import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import type { ModelClient, RepairRequest, ToolCall } from '../src/model/index.js';
import { Runtime, type RuntimeEvent, type RuntimeOptions } from '../src/runtime/index.js';
import { createTools } from '../src/tools/index.js';

async function session(
  decide: ModelClient['decide'], repair?: ModelClient['repair'],
  options: Pick<RuntimeOptions, 'policy' | 'requestApproval'> = {},
) {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-turn-'));
  onTestFinished(() => rm(workspace, { recursive: true, force: true }));
  const events: RuntimeEvent[] = [];
  const tools = createTools(workspace);
  const runtime = new Runtime({
    workspace, model: { decide, repair }, tools, ...options,
    onEvent: event => events.push(event),
  });
  const trace = async () => {
    const path = join(workspace, '.agent/traces', runtime.state.sessionId + '.trace.jsonl');
    return (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  };
  return { runtime, events, trace, workspace, tools };
}

function callTools(...toolCalls: ToolCall[]): ModelClient['decide'] {
  return async ({ messages }) => {
    const last = messages.at(-1)!;
    if (last.role === 'user') return { content: '', toolCalls };
    const result = JSON.parse(last.content);
    return { content: result.ok ? result.content : result.error.code };
  };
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

test('a Turn can complete more than twelve tool steps by default', async () => {
  let steps = 0;
  const { runtime } = await session(async ({ tools, messages }) => {
    expect(tools.length).toBeGreaterThan(0);
    if (steps === 13) return { content: JSON.parse(messages.at(-1)!.content).content };
    const id = String(++steps);
    return { content: '', toolCalls: [{ id, name: 'calculator', arguments: JSON.stringify({ expression: id }) }] };
  });
  expect(await runtime.turn('连续计算')).toEqual({ answer: '13' });
  expect(runtime.state.toolHistory).toHaveLength(13);
});

test('the step cap finishes the last tool batch, streams one tool-free summary and replays the Turn', async () => {
  let decisions = 0;
  const calc = (id: string) => ({ id, name: 'calculator', arguments: JSON.stringify({ expression: id }) });
  const decide: ModelClient['decide'] = async ({ messages, tools, onDelta }) => {
    decisions++;
    if (decisions === 1) return { content: '', toolCalls: [calc('1'), calc('2')] };
    if (decisions === 2) {
      expect(tools.length).toBeGreaterThan(0);
      return { content: '', toolCalls: [calc('3'), calc('4')] };
    }
    expect(tools).toEqual([]);
    expect(messages[0]).toMatchObject({ role: 'system', content: expect.stringContaining('阶段总结') });
    expect(messages.map(message => message.role)).toEqual([
      'system', 'user', 'assistant', 'tool', 'tool', 'assistant', 'tool', 'tool',
    ]);
    expect(JSON.parse(messages.at(-1)!.content).content).toBe('4');
    onDelta('算到了 4');
    return { content: '算到了 4' };
  };
  const { runtime, workspace, tools, events } = await session(decide, undefined, { policy: { maxStepsPerTurn: 2 } });
  expect(await runtime.turn('计算')).toEqual({ answer: '算到了 4' });
  expect(decisions).toBe(3);
  expect(events.slice(-2)).toEqual([{ type: 'model.delta', delta: '算到了 4' }, { type: 'turn.end', turn: 1 }]);
  expect(runtime.state.recentMessages).toHaveLength(8);
  const resumed = Runtime.resume({ workspace, tools, sessionId: runtime.state.sessionId, model: { decide }, onEvent: () => {} });
  expect(resumed.state.recentMessages).toEqual(runtime.state.recentMessages);
  expect(resumed.state.toolHistory).toEqual(runtime.state.toolHistory);
});

test.each(['   ', '已读完', 'empty response'])('a tool-free summary handles %j without executing or logging stray calls', async content => {
  let decisions = 0;
  const call = { name: 'calculator', arguments: '{"expression":"42"}', id: 'calc' };
  const { runtime, workspace, events } = await session(async () => {
    if (++decisions === 1) return { content: '', toolCalls: [call] };
    if (content === 'empty response') throw new Error('模型返回了空响应');
    if (decisions > 2) return { content: '额外请求' };
    return { content, toolCalls: [call] };
  }, undefined, { policy: { maxStepsPerTurn: 1 } });
  const result = await runtime.turn('计算');
  expect(result).toEqual({
    answer: content === '已读完' ? content : expect.stringMatching(/步数上限.*42.*保留/),
  });
  expect(decisions).toBe(content === 'empty response' ? 3 : 2);
  expect(events.filter(event => event.type === 'model.retry')).toHaveLength(content === 'empty response' ? 1 : 0);
  expect(runtime.state.toolHistory).toHaveLength(1);
  const path = join(workspace, '.agent/sessions', runtime.state.sessionId + '.jsonl');
  const entries = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(entries.at(-2)).toMatchObject({ type: 'message.assistant', content: runtime.state.recentMessages.at(-1)!.content });
  expect(entries.at(-2)).not.toHaveProperty('toolCalls');
});

test('a compaction failure right before stage summary still preserves completed Turn progress', async () => {
  let turn2Decisions = 0;
  const decide: ModelClient['decide'] = async ({ messages, tools }) => {
    if (!tools.length && messages[0].content.includes('压缩为新的背景摘要')) {
      if (turn2Decisions > 0) throw new Error('compaction offline');
      return { content: '目标：第一回合' };
    }
    if (messages.at(-1)?.content === '第一回合') return { content: '完成一' };
    turn2Decisions++;
    if (turn2Decisions === 1) {
      return { content: '', toolCalls: [{ id: 'calc', name: 'calculator', arguments: '{"expression":"6*7"}' }] };
    }
    expect(tools).toEqual([]);
    expect(JSON.parse(messages.at(-1)!.content).content).toBe('42');
    return { content: '阶段总结：已算得 42' };
  };
  const { runtime, workspace, tools } = await session(decide, undefined, {
    policy: { keepTurns: 1, compactionWatermark: 0, maxStepsPerTurn: 1 },
  });
  expect(await runtime.turn('第一回合')).toEqual({ answer: '完成一' });
  expect(await runtime.turn('第二回合')).toEqual({ answer: '阶段总结：已算得 42' });
  const resumed = Runtime.resume({ workspace, tools, sessionId: runtime.state.sessionId, model: { decide }, onEvent: () => {} });
  expect(resumed.state.recentMessages).toEqual(runtime.state.recentMessages);
  expect(resumed.state.recentMessages.at(-1)).toEqual({ role: 'assistant', content: '阶段总结：已算得 42' });
});

test('the third equivalent read in a Turn prompts a change and a new range continues normally', async () => {
  const args = [
    '{"path":"guide.md","endLine":1}',
    ' { "endLine": 1, "path": "guide.md" } ',
    '{"path":"guide.md","endLine":1}',
    '{"path":"guide.md","startLine":2}',
  ];
  const results: string[] = [];
  const { runtime, workspace } = await session(async ({ messages, tools }) => {
    const last = messages.at(-1)!;
    if (last.role === 'tool') results.push(JSON.parse(last.content).content);
    if (!tools.length) return { content: '提前结束' };
    if (results.length === args.length) return { content: results.at(-1)! };
    const id = String(results.length);
    return { content: '', toolCalls: [{ name: 'read_docs', id, arguments: args[results.length] }] };
  });
  await writeFile(join(workspace, 'guide.md'), 'first\nsecond');
  expect(await runtime.turn('阅读')).toEqual({ answer: 'second' });
  expect(results).toEqual(['first', 'first', expect.stringMatching(/^first.*参数.*直接作答/s), 'second']);
});

test('the repeat reminder never triggers a spurious Spill for tool output within budget', async () => {
  const calls = ['1', '2', '3'].map(id => ({ id, name: 'calculator', arguments: '{"expression":"1234567890"}' }));
  const { runtime, events } = await session(callTools(...calls), undefined, { policy: { defaultOutputBudget: 12 } });
  const result = await runtime.turn('计算');
  if ('error' in result) throw new Error(result.error);
  expect(result.answer).toMatch(/^1234567890\n.*参数.*直接作答/);
  expect(events.some(event => event.type === 'spill')).toBe(false);
});

test('the repeat reminder compares executed arguments even when Repair calls hide them from history', async () => {
  const calls = ['1', '2', '3'].map(id => ({ id, name: 'calculator', arguments: '{}' }));
  const repairs = ['1', '2', '2'];
  const { runtime } = await session(callTools(...calls, {
    id: '4', name: 'calculator', arguments: '{"expression":"2"}',
  }), async () => JSON.stringify({ expression: repairs.shift() }));
  expect(await runtime.turn('计算')).toEqual({ answer: expect.stringMatching(/^2.*连续.*参数.*直接作答/s) });
  const replies = runtime.state.recentMessages.filter(message => message.role === 'tool');
  expect(replies.slice(0, 3).map(reply => JSON.parse(reply.content).content)).toEqual(['1', '2', '2']);
  expect(runtime.state.retry.sessionTotal).toBe(3);
});

test('the fourth matching read ends the Turn after its batch, with replayable results and no retries', async () => {
  let decisions = 0;
  const decide: ModelClient['decide'] = async ({ tools, messages }) => {
    decisions++;
    if (decisions === 5) {
      expect(tools).toEqual([]);
      expect(messages[0].content).toMatch(/重复.*阶段总结/);
      expect(messages.slice(-2)).toMatchObject([{ toolCallId: '4' }, { toolCallId: 'last' }]);
      return { content: '已停止重复读取' };
    }
    if (decisions > 5) return { content: '额外决策' };
    const calls = [{ name: 'calculator', id: String(decisions), arguments: '{"expression":"1"}' }];
    if (decisions === 4) calls.push({ name: 'calculator', id: 'last', arguments: '{"expression":"2"}' });
    return { content: '', toolCalls: calls };
  };
  const { runtime, events, tools, workspace } = await session(decide);
  expect(await runtime.turn('计算')).toEqual({ answer: '已停止重复读取' });
  expect(decisions).toBe(5);
  expect(events.some(event => event.type === 'circuit.open')).toBe(false);
  expect(events.at(-1)).toEqual({ type: 'turn.end', turn: 1 });
  expect(runtime.state.retry).toEqual({ turn: 1, perFingerprint: {}, sessionTotal: 0 });
  expect(runtime.state.toolHistory.map(item => item.status)).toEqual(Array(5).fill('success'));
  const resumed = Runtime.resume({ workspace, tools, sessionId: runtime.state.sessionId, model: { decide }, onEvent: () => {} });
  expect(resumed.state.recentMessages).toEqual(runtime.state.recentMessages);
  expect(resumed.state.recentMessages).toHaveLength(11);
});

test.each([
  { name: 'todo', arguments: '{"action":"list"}', status: 'success' },
  { name: 'calculator', arguments: '{}', status: 'failed' },
])('a $status $name call breaks consecutive reads, as does a new Turn', async middle => {
  const read = { name: 'calculator', arguments: '{"expression":"3"}' };
  const calls = [read, read, middle, read, read].map((call, id) => ({
    id: String(id), name: call.name, arguments: call.arguments,
  }));
  const { runtime } = await session(callTools(...calls), undefined, { policy: { approvalLevel: 'auto-edit' } });
  for (const prompt of ['计算', '继续']) {
    expect(await runtime.turn(prompt)).toEqual({ answer: '3' });
    expect(runtime.state.toolHistory.at(-3)?.status).toBe(middle.status);
    expect(JSON.stringify(runtime.state.recentMessages)).not.toContain('直接作答');
  }
});

test('without a Repair call validation errors reach the model and the Trace Log', async () => {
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

test.each(['{broken', '{"expression":717}'])('isolated Repair call rewrites %s before execution', async raw => {
  const requests: RepairRequest[] = [];
  const { runtime, events, trace } = await session(
    callTools({ id: 'calc', name: 'calculator', arguments: raw }),
    async request => {
      requests.push(request);
      return '{"expression":"21*2"}';
    },
  );
  expect(await runtime.turn('private prompt')).toEqual({ answer: '42' });
  expect(requests).toEqual([{
    tool: { name: 'calculator', description: expect.any(String), parameters: expect.any(Object) },
    arguments: raw, error: { code: 'invalid_arguments', message: expect.any(String), hint: expect.any(String) },
  }]);
  const history = runtime.state.recentMessages;
  expect(history.filter(message => message.role === 'tool')).toEqual([
    { role: 'tool', toolCallId: 'calc', content: expect.stringContaining('42') },
  ]);
  expect(JSON.stringify(history)).not.toMatch(/broken|717|21\*2|invalid_arguments/);
  expect(events.map(event => event.type)).toEqual([
    'turn.start', 'attempt.start', 'attempt.end', 'experience.updated', 'repair.start', 'repair.end',
    'attempt.start', 'attempt.end', 'turn.end',
  ]);
  expect(runtime.state.toolHistory.map(item => item.status)).toEqual(['failed', 'success']);
  expect(await trace()).toMatchObject([{ error: { code: 'invalid_arguments' } }, { status: 'success' }]);
});

test('out-of-bound errors guide successive Repair calls without exposing intermediate results', async () => {
  const requests: RepairRequest[] = [];
  const { runtime, workspace, trace } = await session(
    callTools({ id: 'docs', name: 'read_docs', arguments: '{"path":"missing.md"}' }),
    async request => {
      requests.push(request);
      return requests.length === 1 ? '{"path":"guide.md","endLine":8}' : '{"path":"guide.md","endLine":1}';
    },
  );
  await writeFile(join(workspace, 'guide.md'), 'first\nsecond');
  expect(await runtime.turn('阅读')).toEqual({ answer: 'first' });
  expect(requests).toMatchObject([
    { error: { hint: expect.stringContaining('guide.md') } },
    { arguments: '{"path":"guide.md","endLine":8}', error: { validRange: '1–2' } },
  ]);
  expect(JSON.stringify(runtime.state.recentMessages)).not.toMatch(/missing|endLine|invalid_range/);
  expect((await trace()).map(item => item.status)).toEqual(['failed', 'failed', 'success']);
});

test('the fourth failure opens the circuit for the original fingerprint despite changing arguments', async () => {
  let repairs = 0;
  const { runtime, events, trace } = await session(
    callTools({ id: 'bad', name: 'calculator', arguments: ' { ' }),
    async () => JSON.stringify({ expression: ++repairs }),
  );
  expect(await runtime.turn('重试')).toEqual({ answer: 'circuit_open' });
  expect(repairs).toBe(3);
  expect(runtime.state.retry).toEqual({ turn: 1, perFingerprint: expect.any(Object), sessionTotal: 3 });
  expect(Object.values(runtime.state.retry.perFingerprint)).toEqual([3]);
  expect(runtime.state.toolHistory.map(item => item.status)).toEqual([
    'failed', 'failed', 'failed', 'failed', 'circuit_open',
  ]);
  expect(await trace()).toHaveLength(4);
  expect(events.filter(event => event.type === 'circuit.open')).toHaveLength(1);
  expect(JSON.parse(runtime.state.recentMessages.at(-2)!.content).error).toMatchObject({
    code: 'circuit_open', retryable: false,
  });
});

test('equivalent arguments share a per-Turn budget and the Session stops after 20 retries', async () => {
  const args = ['{"a":{"x":1,"y":2},"b":2}', ' { "b":2, "a":{"y":2,"x":1} } '];
  const calls = Array.from({ length: 4 }, (_, i) => ({
    name: 'calculator', id: String(i), arguments: args[i % 2],
  }));
  let repairs = 0;
  const { runtime } = await session(callTools(...calls), async () => {
    repairs++;
    return '{"expression":"2"}';
  });
  for (let turn = 1; turn <= 7; turn++) {
    expect(await runtime.turn('计算')).toEqual({ answer: 'circuit_open' });
    expect(runtime.state.retry.turn).toBe(turn);
    expect(Object.values(runtime.state.retry.perFingerprint)).toEqual([turn === 7 ? 2 : 3]);
  }
  expect(runtime.state.retry.sessionTotal).toBe(20);
  expect(repairs).toBe(20);
});

test('readonly failures retry directly with unique request IDs in the Trace Log', async () => {
  const ids: (string | undefined)[] = [];
  const { runtime, tools, events, trace } = await session(
    callTools({ id: 'read', name: 'lookup', arguments: '{}' }),
  );
  tools.registerTool({
    name: 'lookup', description: 'lookup', kind: 'readonly', risk: 'read', parameters: { type: 'object' },
    handler: (_, context) => {
      ids.push(context?.requestId);
      if (ids.length === 1) throw new Error('offline');
      if (ids.length === 2) return {
        ok: false, summary: 'busy', error: { code: 'busy', message: 'busy', retryable: true },
      };
      return { ok: true, summary: 'done', content: 'done' };
    },
  });
  expect(await runtime.turn('查询')).toEqual({ answer: 'done' });
  expect(new Set(ids).size).toBe(3);
  expect(ids).not.toContain(undefined);
  expect((await trace()).map(attempt => attempt.requestId)).toEqual(ids);
  expect(runtime.state.retry.sessionTotal).toBe(2);
  expect(events.some(event => event.type === 'repair.start')).toBe(false);
  expect(runtime.state.recentMessages.filter(message => message.role === 'tool')).toHaveLength(1);
});

test('a mutating tool preserves its pre-execution Checkpoint even on a rewritable handler error', async () => {
  let executions = 0;
  const { runtime, tools, events } = await session(
    callTools({ id: 'update', name: 'update', arguments: 'null' }),
    async () => '{"value":1}', { policy: { approvalLevel: 'auto-edit' } },
  );
  const observed: unknown[] = [];
  tools.registerTool({
    name: 'update', description: 'update', kind: 'mutating', risk: 'write', parameters: { type: 'object' },
    handler: (args: { value: number }) => {
      executions++;
      observed.push(structuredClone(runtime.state.checkpoints));
      args.value++;
      return { ok: false, summary: 'failed', error: {
        code: 'invalid_arguments', message: 'partial write', hint: 'try again', retryable: true,
      } };
    },
  });
  expect(await runtime.turn('更新')).toEqual({ answer: 'invalid_arguments' });
  expect(executions).toBe(1);
  expect(runtime.state.checkpoints).toEqual([{ turn: 1, toolName: 'update', args: { value: 1 } }]);
  expect(observed).toEqual([runtime.state.checkpoints]);
  expect(events.filter(event => event.type === 'repair.start')).toHaveLength(1);
  expect(runtime.state.retry.sessionTotal).toBe(1);
});

const todoCall = { id: 'add', name: 'todo', arguments: '{"action":"add","text":"写测试"}' };

test('non-interactive ask denies writes and records approval in the append-only Session Log', async () => {
  const { runtime, workspace, events } = await session(callTools(todoCall), async () => '{}');
  expect(runtime.getApprovalLevel()).toBe('ask');
  expect(await runtime.turn('写入')).toEqual({ answer: 'permission_denied' });
  expect(JSON.parse(runtime.state.recentMessages.at(-2)!.content).error.retryable).toBe(false);
  await expect(readFile(join(workspace, '.agent/anchors/sessions', runtime.state.sessionId, 'todo.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  const path = join(workspace, '.agent/sessions', runtime.state.sessionId + '.jsonl');
  const first = await readFile(path, 'utf8');
  runtime.setApprovalLevel('read-only');
  expect(await runtime.turn('再试')).toEqual({ answer: 'permission_denied' });
  const log = await readFile(path, 'utf8');
  expect(log.startsWith(first)).toBe(true);
  const rows = log.trim().split('\n').map(line => JSON.parse(line));
  expect(rows.map(row => row.seq)).toEqual(rows.map((_, index) => index + 1));
  const approvalRows = rows.filter(row => row.type.startsWith('approval.'));
  expect(approvalRows).toMatchObject([
    { type: 'approval.requested', turn: 1, level: 'ask', risk: 'write', toolName: 'todo', timestamp: expect.any(Number) },
    { type: 'approval.decided', decision: 'deny' },
    { type: 'approval.requested', turn: 2, level: 'read-only' },
    { type: 'approval.decided', decision: 'deny' },
  ]);
  expect(approvalRows).toMatchObject(events.filter(event => event.type.startsWith('approval.')));
  expect(events.some(event => event.type === 'repair.start')).toBe(false);
  expect(runtime.state.checkpoints).toEqual([]);
  expect(runtime.state.retry).toEqual({ turn: 2, perFingerprint: {}, sessionTotal: 0 });
});

function execCall(command: string) {
  return { id: command, name: 'shell', arguments: JSON.stringify({ command }) };
}

async function approvalSession(calls: ToolCall[], options: Pick<RuntimeOptions, 'policy' | 'requestApproval'>) {
  const fixture = await session(callTools(...calls), async () => '{"action":"list"}', options);
  fixture.tools.registerTool({
    name: 'shell', description: 'command', kind: 'mutating', risk: 'exec', parameters: { type: 'object' },
    handler: ({ command }: { command: string }) => ({ ok: true, summary: 'done', content: command }),
  });
  return fixture;
}

test.each([
  ['read-only', [], [], ['todo', 'shell']],
  ['ask', ['todo', 'shell'], ['todo', 'shell'], ['todo', 'shell']],
  ['auto-edit', ['shell'], ['todo', 'shell'], ['shell']],
  ['full-auto', [], ['todo', 'shell'], []],
] as const)('approval ladder at %s only logs prompts and denials, not auto-allowed runs', async (
  approvalLevel, prompts, writes, loggedTools,
) => {
  const asked: string[] = [];
  const { runtime, workspace, events } = await approvalSession([
    { id: 'calc', name: 'calculator', arguments: '{"expression":"2"}' }, todoCall, execCall('pwd'),
  ], {
    policy: { approvalLevel },
    requestApproval: async request => {
      asked.push(request.toolName);
      return 'allow_once';
    },
  });
  expect(await runtime.turn('执行')).toEqual({ answer: approvalLevel === 'read-only' ? 'permission_denied' : 'pwd' });
  expect(runtime.state.toolHistory[0]).toMatchObject({ toolName: 'calculator', status: 'success' });
  expect(runtime.state.checkpoints.map(item => item.toolName)).toEqual(writes);
  expect(asked).toEqual(prompts);
  expect(events.filter(event => event.type === 'approval.requested').map(event => event.toolName)).toEqual(loggedTools);
  expect(events.filter(event => event.type === 'approval.decided').map(event => event.toolName)).toEqual(loggedTools);
  const logPath = join(workspace, '.agent/sessions', runtime.state.sessionId + '.jsonl');
  const rows = (await readFile(logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(rows.filter(row => row.type === 'approval.requested').map(row => row.toolName)).toEqual(loggedTools);
  expect(rows.filter(row => row.type === 'approval.decided').map(row => row.toolName)).toEqual(loggedTools);
});

test('a Session grant is scoped by tool, skips repeat prompts, and read-only overrides it', async () => {
  const asked: string[] = [];
  const { runtime, events } = await approvalSession([todoCall, execCall('pwd')], {
    requestApproval: async request => {
      asked.push(request.toolName);
      return request.toolName === 'todo' ? 'allow_session' : 'deny';
    },
  });
  await runtime.turn('执行');
  await runtime.turn('再次执行');
  expect(asked).toEqual(['todo', 'shell', 'shell']);
  runtime.setApprovalLevel('read-only');
  expect(await runtime.turn('只读')).toEqual({ answer: 'permission_denied' });
  expect(runtime.state.checkpoints.map(item => item.toolName)).toEqual(['todo', 'todo']);
  expect(events.filter(event => event.type === 'approval.decided').map(event => event.decision))
    .toEqual(['allow_session', 'deny', 'deny', 'deny', 'deny']);
  expect(runtime.state.retry.sessionTotal).toBe(0);
  expect(events.some(event => event.type === 'repair.start')).toBe(false);
});

test('read-only denies even malformed writes before any Repair call', async () => {
  const { runtime, events } = await approvalSession([{ ...todoCall, arguments: '{' }], {
    policy: { approvalLevel: 'read-only' }, requestApproval: async () => 'allow_once',
  });
  expect(await runtime.turn('记录')).toEqual({ answer: 'permission_denied' });
  expect(events.some(event => event.type === 'repair.start')).toBe(false);
  expect(runtime.state.retry.sessionTotal).toBe(0);
  expect(runtime.state.checkpoints).toEqual([]);
});

test('full-auto requires fresh approval for dangerous commands and never caches a Session grant from them', async () => {
  const commands = [
    'rm -rf folder', 'rm -fr folder', 'sudo rm -r -f folder', 'git push --force',
    'git push origin main -f', 'git reset --hard HEAD', 'mkfs.ext4 /dev/example', 'dd if=input of=output',
  ];
  const warnings: boolean[] = [];
  const { runtime } = await approvalSession([execCall('pwd'), ...commands.map(execCall)], {
    policy: { approvalLevel: 'full-auto' },
    requestApproval: async request => {
      warnings.push(request.dangerous);
      return warnings.length === 1 ? 'allow_session' : 'deny';
    },
  });
  expect(await runtime.turn('运行')).toEqual({ answer: 'permission_denied' });
  expect(warnings).toEqual(commands.map(() => true));
  expect(runtime.state.checkpoints.map(item => item.args)).toEqual([{ command: 'pwd' }, { command: commands[0] }]);
  expect(runtime.state.retry.sessionTotal).toBe(0);
  // Switching down to ask must still prompt for benign exec because the dangerous command did not grant session access.
  runtime.setApprovalLevel('ask');
  const before = warnings.length;
  expect(await runtime.turn('再试')).toEqual({ answer: 'permission_denied' });
  expect(warnings.length).toBeGreaterThan(before);
  expect(warnings[before]).toBe(false);
});

test.each(['ask', 'auto-edit'] as const)(
  'dangerous commands still prompt under %s even after a Session grant on benign exec',
  async approvalLevel => {
    const seen: { command: string; dangerous: boolean }[] = [];
    const { runtime } = await approvalSession([execCall('pwd'), execCall('ls'), execCall('rm -rf folder')], {
      policy: { approvalLevel },
      requestApproval: async request => {
        seen.push({ command: (request.args as { command: string }).command, dangerous: request.dangerous });
        return request.dangerous ? 'deny' : 'allow_session';
      },
    });
    expect(await runtime.turn('执行')).toEqual({ answer: 'permission_denied' });
    expect(seen).toEqual([
      { command: 'pwd', dangerous: false },
      { command: 'rm -rf folder', dangerous: true },
    ]);
    expect(runtime.state.checkpoints.map(item => item.args)).toEqual([{ command: 'pwd' }, { command: 'ls' }]);
  },
);

test('failed arguments never enter main history, even while the Attempt is running', async () => {
  const snapshots: string[] = [];
  const { runtime, tools } = await session(
    callTools({ id: 'lookup', name: 'lookup', arguments: '{"key":"missing"}' }),
    async () => '{"key":"replacement"}',
  );
  tools.registerTool({
    name: 'lookup', description: 'lookup', kind: 'readonly', risk: 'read', parameters: { type: 'object' },
    handler: ({ key }: { key: string }) => {
      snapshots.push(JSON.stringify(runtime.state.recentMessages));
      if (key === 'missing') return {
        ok: false, summary: 'unavailable', error: { code: 'out_of_bounds', message: 'unavailable', retryable: false },
      };
      return { ok: true, summary: 'found', content: 'found' };
    },
  });
  expect(await runtime.turn('lookup')).toEqual({ answer: 'found' });
  expect(snapshots).toHaveLength(2);
  expect(snapshots.join('')).not.toMatch(/missing|replacement/);
});

test('unavailable approval blocks a malformed write before spending any retry budget', async () => {
  const { runtime, events } = await approvalSession([{ ...todoCall, arguments: '{' }], {});
  expect(await runtime.turn('执行')).toEqual({ answer: 'permission_denied' });
  expect(runtime.state.retry.sessionTotal).toBe(0);
  expect(events.some(event => event.type === 'repair.start')).toBe(false);
  expect(runtime.state.checkpoints).toEqual([]);
});

test('workspace escapes stay terminal even with a Repair call available', async () => {
  const { runtime, events } = await session(
    callTools({ id: 'escape', name: 'read_docs', arguments: '{"path":"../private.md"}' }),
    async () => '{}',
  );
  expect(await runtime.turn('读文档')).toEqual({ answer: 'invalid_path' });
  expect(runtime.state.retry.sessionTotal).toBe(0);
  expect(events.some(event => event.type === 'repair.start')).toBe(false);
});

test('policy overrides cap direct retries independently per tool and across the Session', async () => {
  const { runtime, tools, events } = await session(callTools(
    { id: 'a', name: 'slow', arguments: '{}' },
    { id: 'b', name: 'busy', arguments: '{}' },
    { id: 'c', name: 'slow', arguments: ' { } ' },
  ), undefined, { policy: { maxRetriesPerFingerprint: 1, maxRetriesPerSession: 2 } });
  for (const name of ['slow', 'busy']) {
    tools.registerTool({
      name, description: name, kind: 'readonly', risk: 'read', parameters: { type: 'object' },
      handler: () => ({
        ok: false, summary: 'timeout', error: { code: 'timeout', message: 'timeout', retryable: false },
      }),
    });
  }
  expect(await runtime.turn('第一回合')).toEqual({ answer: 'circuit_open' });
  expect(Object.values(runtime.state.retry.perFingerprint)).toEqual([1, 1]);
  expect(await runtime.turn('第二回合')).toEqual({ answer: 'circuit_open' });
  expect(runtime.state.retry).toEqual({ turn: 2, perFingerprint: {}, sessionTotal: 2 });
  expect(events.filter(event => event.type === 'attempt.start')).toHaveLength(8);
});

test('a repaired mutation asks once with corrected arguments and preserves an allow-once decision', async () => {
  const seen: unknown[] = [];
  const { runtime, events } = await approvalSession([{ ...todoCall, arguments: '{}' }, { ...todoCall, id: 'next' }], {
    requestApproval: async request => {
      seen.push(request.args);
      return seen.length === 1 ? 'allow_once' : 'deny';
    },
  });
  expect(await runtime.turn('执行')).toEqual({ answer: 'permission_denied' });
  expect(seen).toEqual([{ action: 'list' }, { action: 'add', text: '写测试' }]);
  expect(runtime.state.checkpoints).toEqual([{ toolName: 'todo', args: { action: 'list' }, turn: 1 }]);
  expect(runtime.state.retry.sessionTotal).toBe(1);
  expect(events.filter(event => event.type === 'repair.start')).toHaveLength(1);
});

test('a failed Repair call closes its event pair and keeps repair details out of history', async () => {
  const { runtime, events } = await session(
    callTools({ id: 'calc', name: 'calculator', arguments: 'broken' }),
    async () => { throw new Error('private transport details'); },
  );
  expect(await runtime.turn('计算')).toEqual({ answer: 'repair_failed' });
  expect(runtime.state.retry.sessionTotal).toBe(1);
  expect(events.filter(event => event.type.startsWith('repair.'))).toMatchObject([
    { type: 'repair.start' }, { type: 'repair.end', ok: false },
  ]);
  expect(JSON.stringify(runtime.state.recentMessages)).not.toMatch(/broken|invalid_arguments|private transport/);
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
  runtime.setApprovalLevel('auto-edit');
  await runtime.turn('记录');
  const stored = JSON.parse(
    await readFile(join(workspace, '.agent/anchors/sessions', runtime.state.sessionId, 'todo.json'), 'utf8'),
  );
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
