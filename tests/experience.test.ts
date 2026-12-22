import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import type { ExperienceEntry } from '../src/domain.js';
import type { ModelClient } from '../src/model/index.js';
import { clearExperiences, listExperiences, Runtime, type RuntimeEvent } from '../src/runtime/index.js';
import { createTools } from '../src/tools/index.js';
import { failure } from '../src/tools/registry.js';

async function setup() {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-exp-'));
  onTestFinished(() => rm(workspace, { recursive: true, force: true }));
  const events: RuntimeEvent[] = [];
  const options = {
    workspace, tools: createTools(workspace), onEvent: (event: RuntimeEvent) => events.push(event),
  };
  const log = async (id: string) => {
    const data = await readFile(join(workspace, '.agent/sessions', id + '.jsonl'), 'utf8');
    return data.trimEnd().split('\n').map(line => JSON.parse(line));
  };
  return { options, workspace, events, log };
}

function calculator(args: string) {
  return { content: '', toolCalls: [{ id: 'calc', name: 'calculator', arguments: args }] };
}

test('schema failures use a template with no extra model call and record each hit in one Session', async () => {
  const { workspace, options, events, log } = await setup();
  let requests = 0;
  const model: ModelClient = {
    async decide({ messages }) {
      requests++;
      return messages.at(-1)?.role === 'user' ? calculator('{}') : { content: '缺少算式' };
    },
  };
  const runtime = new Runtime({ ...options, model, sessionId: 's1' });
  await runtime.turn('计算');
  await runtime.turn('再算一次');
  runtime.close();
  expect(requests).toBe(4);
  const entries = await listExperiences(workspace);
  expect(entries).toMatchObject([{
    id: expect.any(String), projectId: runtime.state.projectId, toolName: 'calculator',
    errorPattern: expect.stringMatching(/invalid_arguments.*expression/),
    avoidanceRule: expect.stringContaining('expression'), status: 'recorded', hitCount: 2,
    seenSessions: ['s1'], lastSeen: expect.any(Number),
  }]);
  expect(events.filter(event => event.type === 'experience.updated')).toMatchObject([
    { id: entries[0].id, status: 'recorded', reason: 'created' },
    { id: entries[0].id, status: 'recorded', reason: 'hit' },
  ]);
  const updates = (await log('s1')).filter(event => event.type === 'experience.updated');
  expect(updates).toMatchObject([{ id: entries[0].id }, { id: entries[0].id }]);
});

test('a new semantic failure gets one private model decision and reuses its rule', async () => {
  const { workspace, options, events } = await setup();
  const distillations: string[] = [];
  const model: ModelClient = {
    async decide({ messages, tools, onDelta }) {
      if (!tools.length) {
        distillations.push(messages.map(message => message.content).join('\n'));
        onDelta('提炼中');
        return { content: '先确认除数非零。第二句话。' };
      }
      if (messages.at(-1)?.role === 'user') return calculator('{"expression":"1/0"}');
      onDelta('计算失败');
      return { content: '计算失败' };
    },
  };
  const runtime = new Runtime({ ...options, model });
  await runtime.turn('私有问题');
  await runtime.turn('再算一次');
  runtime.close();
  expect(distillations).toEqual([expect.stringMatching(/calculator.*division_by_zero/s)]);
  expect(distillations[0]).not.toContain('私有问题');
  expect(await listExperiences(workspace)).toMatchObject([{ hitCount: 2, avoidanceRule: '先确认除数非零。' }]);
  expect(events.filter(event => event.type === 'model.delta').map(event => event.delta))
    .toEqual(['计算失败', '计算失败']);
  expect(JSON.stringify(runtime.state.recentMessages)).not.toContain('先确认除数非零');
});

test.each(['throws', 'empty'])('failed distillation (%s) falls back without failing the Turn', async failure => {
  const { workspace, options } = await setup();
  const model: ModelClient = {
    async decide({ messages, tools }) {
      if (!tools.length) {
        if (failure === 'throws') throw new Error('offline');
        return { content: '  ' };
      }
      return messages.at(-1)?.role === 'user' ? calculator('{"expression":"1/0"}') : { content: '结束' };
    },
  };
  const runtime = new Runtime({ ...options, model });
  expect(await runtime.turn('算一下')).toEqual({ answer: '结束' });
  expect(await listExperiences(workspace)).toMatchObject([{
    avoidanceRule: expect.stringMatching(/calculator.*除数不能为零/),
  }]);
});

test('failure patterns ignore volatile values but distinguish properties, codes, tools and projects', async () => {
  const { workspace, options } = await setup();
  let distillations = 0;
  for (const name of ['alpha', 'beta']) {
    options.tools.registerTool({
      name, description: name, kind: 'readonly', risk: 'read', parameters: { type: 'object' },
      handler: ({ code, message }: { code: string; message: string }) => failure(code, message),
    });
  }
  const examples = [
    ['alpha', 'E42', 'FIELD1  at line 23:5  14e3b305-3616-4733-80ce-8614a9e2f565'],
    ['alpha', 'E42', 'field1 at line 891:9 774cfb32-733d-4044-8b26-744051bdfa45'],
    ['alpha', 'E42', 'field2 at line 23:5 14e3b305-3616-4733-80ce-8614a9e2f565'],
    ['alpha', 'schema_error', 'field1 at line 23:5 14e3b305-3616-4733-80ce-8614a9e2f565'],
    ['beta', 'E42', 'field1 at line 23:5 14e3b305-3616-4733-80ce-8614a9e2f565'],
    ['alpha', 'invalid_arguments', 'missing property field1'],
    ['alpha', 'permission_denied', '拒绝'],
  ];
  const model: ModelClient = {
    async decide({ messages, tools }) {
      if (!tools.length) distillations++;
      if (!tools.length || messages.at(-1)?.role === 'tool') return { content: '请先检查输入' };
      const calls = messages.at(-1)?.content === 'all' ? examples : examples.slice(0, 1);
      return { content: '', toolCalls: calls.map(([name, code, message], i) => ({
        id: String(i), name, arguments: JSON.stringify({ code, message }),
      })) };
    },
  };
  await new Runtime({ ...options, model, projectId: 'one' }).turn('all');
  await new Runtime({ ...options, model, projectId: 'two' }).turn('first');
  const entries = await listExperiences(workspace, 'one');
  expect(entries).toHaveLength(5);
  expect(entries[0]).toMatchObject({ errorPattern: expect.stringMatching(/e42.*field1/), hitCount: 2 });
  expect(await listExperiences(workspace, 'two')).toHaveLength(1);
  expect(distillations).toBe(5);
});

test('a second distinct Session promotes a failure and the next Turn injects it once', async () => {
  const { workspace, options, events, log } = await setup();
  const prompts: string[] = [];
  const model: ModelClient = {
    async decide({ messages }) {
      prompts.push(messages[0].content);
      return messages.at(-1)?.content === '计算' ? calculator('{}') : { content: '完成' };
    },
  };
  const first = { ...options, model, sessionId: 's1' };
  const runtime = new Runtime(first);
  await runtime.turn('计算');
  runtime.close();
  const resumed = Runtime.resume(first);
  await resumed.turn('计算');
  resumed.close();
  expect(await listExperiences(workspace)).toMatchObject([{ status: 'recorded', seenSessions: ['s1'] }]);
  const second = new Runtime({ ...options, model, sessionId: 's2' });
  await second.turn('计算');
  second.close();
  const [entry] = await listExperiences(workspace);
  expect(entry).toMatchObject({ status: 'injectable', seenSessions: ['s1', 's2'], hitCount: 3 });
  expect(events).toContainEqual(expect.objectContaining({ type: 'experience.updated', reason: 'promoted' }));
  expect(prompts.every(prompt => !prompt.includes(entry.avoidanceRule))).toBe(true);
  const third = new Runtime({ ...options, model, sessionId: 's3' });
  await third.turn('你好');
  expect(third.state.injectedExperiences).toEqual([entry]);
  expect(prompts.at(-1)?.endsWith(entry.avoidanceRule)).toBe(true);
  expect(events.filter(event => event.type === 'experience.injected')).toEqual([
    { type: 'experience.injected', turn: 1, ids: [entry.id] },
  ]);
  expect((await log('s3')).filter(event => event.type === 'experience.injection')).toMatchObject([
    { turn: 1, ids: [entry.id] },
  ]);
});

test('repeating an injected failure demotes it immediately and resets the promotion window', async () => {
  const { options, workspace, events, log } = await setup();
  const prompts: string[] = [];
  const model: ModelClient = {
    async decide({ messages }) {
      prompts.push(messages[0].content);
      return messages.at(-1)?.role === 'user' ? calculator('{}') : { content: '完成' };
    },
  };
  for (const sessionId of ['s1', 's2']) {
    const runtime = new Runtime({ ...options, model, sessionId });
    await runtime.turn('计算');
    runtime.close();
  }
  const [entry] = await listExperiences(workspace);
  const third = new Runtime({ ...options, model, sessionId: 's3' });
  await third.turn('计算');
  expect(prompts.at(-2)).toContain(entry.avoidanceRule);
  expect(prompts.at(-1)).not.toContain(entry.avoidanceRule);
  expect(third.state.injectedExperiences).toEqual([]);
  const demotion = expect.objectContaining({
    type: 'experience.updated', reason: 'demoted', id: entry.id, status: 'recorded',
  });
  expect(events).toContainEqual(demotion);
  expect(await log('s3')).toContainEqual(demotion);
  await third.turn('再来');
  third.close();
  expect(await listExperiences(workspace)).toMatchObject([{
    status: 'recorded', hitCount: 4, seenSessions: ['s3'],
  }]);
  const fourth = new Runtime({ ...options, model, sessionId: 's4' });
  await fourth.turn('计算');
  expect(prompts.at(-2)).not.toContain(entry.avoidanceRule);
  expect(events.filter(event => event.type === 'experience.injected')).toHaveLength(1);
  expect(await listExperiences(workspace)).toMatchObject([{ status: 'injectable', seenSessions: ['s3', 's4'] }]);
});

test.each([false, true])('repeat failure demotes all injected wildcard and matching rules (specific rule: %s)', async specific => {
  const { options, workspace, events, log } = await setup();
  const wildcard: ExperienceEntry = {
    id: 'common', projectId: 'one', errorPattern: 'division_by_zero: 除数不能为零', avoidanceRule: '检查除数',
    status: 'injectable', hitCount: 2, seenSessions: ['s1', 's2'], lastSeen: 1,
  };
  const entries = [wildcard];
  if (specific) entries.push({ ...wildcard, id: 'calc', toolName: 'calculator' });
  await mkdir(join(workspace, '.agent'));
  await writeFile(join(workspace, '.agent/experience.json'), JSON.stringify(entries));
  const model: ModelClient = {
    async decide({ messages }) {
      return messages.at(-1)?.content === '计算' ? calculator('{"expression":"1/0"}') : { content: '完成' };
    },
  };
  const runtime = new Runtime({ ...options, model, projectId: 'one', sessionId: 's3' });
  await runtime.turn('计算');
  runtime.close();
  expect(events).toContainEqual({ type: 'experience.injected', turn: 1, ids: entries.map(entry => entry.id).sort() });
  expect(runtime.state.injectedExperiences).toEqual([]);
  const expected = entries.map(({ id }) => ({ id, status: 'recorded', reason: 'demoted' }));
  expect(events.filter(event => event.type === 'experience.updated')).toMatchObject(expected);
  expect((await log('s3')).filter(event => event.type === 'experience.updated')).toMatchObject(expected);
  const saved = listExperiences(workspace);
  expect(saved).toMatchObject(entries.map(({ id }) => ({ id, status: 'recorded', hitCount: 3, seenSessions: ['s3'] })));
  for (const item of saved) expect(item.lastSeen).toBeGreaterThan(1);
  const next = new Runtime({ ...options, model, projectId: 'one', sessionId: 's4' });
  await next.turn('继续');
  expect(next.state.injectedExperiences).toEqual([]);
});

test('each Turn injects only matching rules in priority order, capped at five or the configured limit', async () => {
  const { options, workspace } = await setup();
  const rule = (id: string, overrides: Partial<ExperienceEntry> = {}): ExperienceEntry => ({
    id, projectId: 'one', toolName: 'calculator', errorPattern: id, avoidanceRule: '规则' + id,
    hitCount: 2, seenSessions: ['s1', 's2'], status: 'injectable', lastSeen: 1, ...overrides,
  });
  const entries = [
    rule('foreign', { projectId: 'two', hitCount: 99 }), rule('missing', { toolName: 'absent', hitCount: 99 }),
    rule('new', { status: 'recorded', hitCount: 99 }), rule('d'), rule('c'), rule('b'), rule('a'),
    rule('recent', { lastSeen: 10 }), rule('common', { toolName: undefined, hitCount: 3 }),
  ];
  await mkdir(join(workspace, '.agent'));
  await writeFile(join(workspace, '.agent/experience.json'), JSON.stringify(entries));
  const model: ModelClient = { async decide({ messages }) { return { content: messages[0].content }; } };
  for (const [limit, expected] of [
    [undefined, ['common', 'recent', 'a', 'b', 'c']], [3, ['common', 'recent', 'a']], [0, []],
  ] as const) {
    const runtime = new Runtime({ ...options, model, projectId: 'one', policy: { maxInjectedExperiences: limit } });
    const answer = await runtime.turn('开始');
    expect(runtime.state.injectedExperiences.map(entry => entry.id)).toEqual(expected);
    expect('answer' in answer && Array.from(answer.answer.matchAll(/规则(\w+)/g), match => match[1])).toEqual(expected);
    runtime.close();
  }
});

test('clearing the Experience Store affects the next Turn and preserves Session Logs', async () => {
  const { options, workspace, log } = await setup();
  const model: ModelClient = {
    async decide({ messages }) {
      return messages.at(-1)?.content === '计算' ? calculator('{}') : { content: '完成' };
    },
  };
  expect(await listExperiences(workspace)).toEqual([]);
  const first = new Runtime({ ...options, model });
  await first.turn('计算');
  first.close();
  const second = new Runtime({ ...options, model, sessionId: 'second' });
  await second.turn('计算');
  await second.turn('开始');
  expect(second.state.injectedExperiences).toHaveLength(1);
  const before = await log('second');
  await clearExperiences(workspace);
  expect(await listExperiences(workspace)).toEqual([]);
  expect(await log('second')).toEqual(before);
  await second.turn('继续');
  expect(second.state.injectedExperiences).toEqual([]);
});
