import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import type { RuntimePolicy } from '../src/domain.js';
import type { Message, ModelClient } from '../src/model/index.js';
import { Runtime, type RuntimeEvent } from '../src/runtime/index.js';
import { createTools } from '../src/tools/index.js';

async function session(decide: ModelClient['decide'], policy: Partial<RuntimePolicy> = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-compression-'));
  onTestFinished(() => rm(workspace, { recursive: true, force: true }));
  const tools = createTools(workspace);
  const events: RuntimeEvent[] = [];
  const runtime = new Runtime({
    workspace, model: { decide }, tools, policy, onEvent: event => events.push(event),
  });
  return { runtime, tools, events, workspace };
}

test('Watermark counts Chinese and English against the window minus the Output Reserve', async () => {
  let started = 0;
  const { runtime } = await session(async () => {
    started = runtime.watermark();
    return { content: 'done' };
  }, {
    windowTokens: 120, outputReserveTokens: 20,
  });
  const initial = runtime.watermark();
  expect(initial).toBeGreaterThan(0);
  expect(await runtime.turn('中文test')).toEqual({ answer: 'done' });
  expect(started - initial).toBeCloseTo(0.03);
  expect(runtime.watermark() - initial).toBeCloseTo(0.04);
});

test('tool arguments can reach the high Watermark between two decisions in one Turn', async () => {
  let context: Message[] = [];
  const { runtime, events } = await session(async ({ messages, tools }) => {
    if (!tools.length) return { content: '目标：继续计算' };
    context = messages;
    if (messages.at(-1)?.content === '计算') return {
      content: '', toolCalls: [{ id: 'calc', name: 'calculator', arguments: '{"expression":"2+2"}' + ' '.repeat(3000) }],
    };
    return { content: '完成' };
  }, { windowTokens: 9_000, keepTurns: 1 });
  await runtime.turn('开始');
  expect(runtime.watermark()).toBeLessThan(0.55);
  expect(await runtime.turn('计算')).toEqual({ answer: '完成' });
  expect(events.map(event => event.type).slice(-3)).toEqual(['attempt.end', 'compaction', 'turn.end']);
  expect(context.map(message => message.role)).toEqual(['system', 'system', 'user', 'assistant', 'tool']);
  expect(context[1].content).toContain('继续计算');
});

test.each([
  { budget: 4_000, outputBudget: undefined },
  { budget: 160, outputBudget: 160 },
  { budget: 24, outputBudget: 24 },
])('Spill keeps both ends and a path at a $budget character budget', async ({ budget, outputBudget }) => {
  const padding = '\u{20000}'.repeat(budget / 4);
  const original = 'HEAD' + padding + 'MIDDLE' + padding + 'TAIL';
  const { runtime, tools, events, workspace } = await session(async ({ messages }) => {
    const last = messages.at(-1)!;
    if (last.role === 'tool') return { content: last.content };
    return { content: '', toolCalls: [{ id: 'doc', name: 'inspect', arguments: '{}' }] };
  });
  tools.registerTool({
    name: 'inspect', description: '读取结果', kind: 'readonly', risk: 'read',
    parameters: { type: 'object' }, outputBudget,
    handler: () => ({ ok: true, summary: 'doc', content: original }),
  });
  const result = await runtime.turn('读取');
  if ('error' in result) throw new Error(result.error);
  const { content, spillPath } = JSON.parse(result.answer);
  const id = runtime.state.sessionId;
  const trace = JSON.parse(await readFile(join(workspace, '.agent/traces', id + '.trace.jsonl'), 'utf8'));
  expect(spillPath).toBe('.agent/spill/' + id + '/' + trace.attemptId + '.txt');
  expect(trace.spillPath).toBe(spillPath);
  expect(await readFile(join(workspace, spillPath), 'utf8')).toBe(original);
  expect(content).toMatch(/^HEAD.*TAIL$/s);
  if (budget > spillPath.length) expect(content).toContain(spillPath);
  expect(content).not.toMatch(/[\uD800-\uDFFF]/u);
  expect(content.length).toBeLessThanOrEqual(budget);
  expect(result.answer).not.toContain('MIDDLE');
  expect(events).toContainEqual({
    type: 'spill', attemptId: trace.attemptId, toolName: 'inspect', spillPath, originalChars: original.length, budget,
  });
});

async function failedRead(message: string, outputBudget?: number) {
  const run = await session(async ({ messages }) => {
    const result = messages.find(message => message.role === 'tool');
    if (result) return { content: result.content };
    return { content: '', toolCalls: [{ id: 'doc', name: 'inspect', arguments: '{}' }] };
  }, { keepTurns: 1, pruneWatermark: 0 });
  run.tools.registerTool({
    name: 'inspect', description: '读取结果', kind: 'readonly', risk: 'read',
    parameters: { type: 'object' }, outputBudget,
    handler: () => ({ ok: false, summary: message, error: { code: 'read_failed', message, retryable: false } }),
  });
  return run;
}

test('Spill bounds a failed tool result and Pruning keeps the path to the full error', async () => {
  const original = 'HEAD' + 'x'.repeat(400) + 'MIDDLE' + 'y'.repeat(400) + 'TAIL';
  const budget = 240;
  const { runtime, events, workspace } = await failedRead(original, budget);
  const result = await runtime.turn('读取');
  if ('error' in result) throw new Error(result.error);
  const { ok, error, summary, spillPath } = JSON.parse(result.answer);
  expect(ok).toBe(false);
  expect(error.message).toMatch(/^HEAD.*TAIL$/s);
  expect(error.message.length).toBeLessThanOrEqual(budget);
  expect(summary).toBe(error.message);
  expect(result.answer).not.toContain('MIDDLE');
  const id = runtime.state.sessionId;
  const trace = JSON.parse(await readFile(join(workspace, '.agent/traces', id + '.trace.jsonl'), 'utf8'));
  expect(spillPath).toBe('.agent/spill/' + id + '/' + trace.attemptId + '.txt');
  expect(trace).toMatchObject({ status: 'failed', error, abstractResult: summary, spillPath });
  expect(await readFile(join(workspace, spillPath), 'utf8')).toBe(original);
  expect(events).toContainEqual({
    type: 'spill', attemptId: trace.attemptId, toolName: 'inspect', spillPath, originalChars: original.length, budget,
  });
  expect(await runtime.turn('继续')).toEqual({ answer: '[inspect ' + spillPath + '；内容已折叠，如需请重读]' });
});

test('Pruning folds an old read-only error with a repeated summary into one line', async () => {
  const detail = 'x'.repeat(195);
  const { runtime } = await failedRead('FAIL\n' + detail);
  await runtime.turn('读取');
  expect(await runtime.turn('继续')).toEqual({ answer: '[inspect FAIL ' + detail + '；内容已折叠，如需请重读]' });
});

test('Pruning folds only large old read-only results once and keeps the Spill path', async () => {
  let context: Message[] = [];
  const large = '内容'.repeat(300);
  const { runtime, workspace, events } = await session(async ({ messages }) => {
    context = messages;
    const last = messages.at(-1)!;
    if (last.role === 'tool' || last.content === '继续') return { content: '完成' };
    return { content: '', toolCalls: [
      { id: 'doc', name: 'read_docs', arguments: '{"path":"doc.md"}' },
      { id: 'short', name: 'calculator', arguments: '{"expression":"2+3"}' },
      { id: 'write', name: 'todo', arguments: JSON.stringify({ action: 'add', text: large }) },
    ] };
  }, { windowTokens: 11_700, defaultOutputBudget: 300, approvalLevel: 'auto-edit' });
  await writeFile(join(workspace, 'doc.md'), large);
  await runtime.turn('第一回合');
  await runtime.turn('第二回合');
  await runtime.turn('继续');
  const before = context.filter(message => message.role === 'tool').map(message => message.content);
  expect(before).toHaveLength(6);
  expect(runtime.watermark()).toBeGreaterThanOrEqual(0.55);
  expect(runtime.watermark()).toBeLessThan(0.75);
  expect(events.some(event => event.type === 'prune')).toBe(false);
  await runtime.turn('继续');
  const after = context.filter(message => message.role === 'tool').map(message => message.content);
  expect(after[0]).toContain('已折叠');
  expect(after[0]).toContain(JSON.parse(before[0]).spillPath);
  expect(after[0]).not.toContain('\n');
  expect(after.slice(1)).toEqual(before.slice(1));
  const first = events.find(event => event.type === 'attempt.end')!;
  expect(events.filter(event => event.type === 'prune')).toEqual([{ type: 'prune', attemptIds: [first.attemptId] }]);
  await runtime.turn('继续');
  const pruned = events.filter(event => event.type === 'prune').flatMap(event => event.attemptIds);
  expect(pruned).toHaveLength(2);
  expect(pruned[1]).not.toBe(first.attemptId);
});

test('Compaction rolls the Global Summary forward and logs the start of each three-Turn Keep Window', async () => {
  const inputs: string[] = [];
  let context: Message[] = [];
  const { runtime, workspace, events } = await session(async ({ messages, tools, onDelta }) => {
    if (!tools.length) {
      inputs.push(messages.map(message => message.content).join('\n'));
      onDelta('内部摘要');
      return { content: '目标：完成任务\n待办：第' + inputs.length + '步' };
    }
    context = messages;
    const last = messages.at(-1)!;
    if (last.content === '旧问题' || last.content === '新问题') {
      return { content: '', toolCalls: [{ id: 'sum', name: 'calculator', arguments: '{"expression":"2+3"}' }] };
    }
    return { content: '已答' };
  }, { compactionWatermark: 0 });
  await runtime.turn('旧问题');
  const oldLength = runtime.state.recentMessages.length;
  await runtime.turn('新问题');
  await runtime.turn('第三回合');
  const kept = runtime.state.recentMessages.slice(oldLength);
  expect(inputs).toHaveLength(0);
  expect(await runtime.turn('第四回合')).toEqual({ answer: '已答' });
  const summary = runtime.state.globalSummary;
  for (const field of ['目标', '已完成', '关键决定', '待办', '涉及文件', '未决问题']) {
    expect(inputs[0]).toContain(field);
    expect(summary).toContain(field + '：');
  }
  expect(inputs[0]).toContain('旧问题');
  expect(inputs[0]).toContain('abstractResult');
  expect(inputs[0]).not.toContain('新问题');
  expect(summary).toContain('第1步');
  expect(context[1]).toMatchObject({ role: 'system', content: expect.stringContaining(summary) });
  expect(context.slice(2)).toEqual([...kept, { role: 'user', content: '第四回合' }]);
  expect(runtime.state.recentMessages).toEqual([...context.slice(2), { role: 'assistant', content: '已答' }]);

  expect(await runtime.turn('第五回合')).toEqual({ answer: '已答' });
  expect(inputs[1]).toContain('第1步');
  expect(inputs[1]).toContain('新问题');
  expect(inputs[1]).not.toContain('旧问题');
  expect(events.some(event => event.type === 'model.delta')).toBe(false);
  const path = join(workspace, '.agent/sessions', runtime.state.sessionId + '.jsonl');
  const log = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const compactions = log.filter(event => event.type === 'compaction');
  expect(compactions).toEqual(events.filter(event => event.type === 'compaction'));
  expect(compactions).toHaveLength(2);
  expect(compactions[0].baseSummary).toBe(summary);
  expect(compactions[1].baseSummary).toBe(runtime.state.globalSummary);
  expect(runtime.state.lastCompactionSeq).toBe(compactions[1].seq);
  expect(compactions[1].seq).toBeGreaterThan(compactions[0].seq);
  expect(compactions[1].replayFromSeq).toBeGreaterThan(compactions[0].replayFromSeq);
  for (const [index, compaction] of compactions.entries()) {
    expect(compaction.replayFromSeq).toBeGreaterThanOrEqual(1);
    expect(compaction.replayFromSeq).toBeLessThanOrEqual(compaction.seq);
    expect(log.find(event => event.seq === compaction.replayFromSeq)).toMatchObject({ type: 'turn.start', turn: index + 2 });
  }
});

test('Compaction extracts six formatted headings after a preamble and preserves unstructured text', async () => {
  let summary = [
    '以下是摘要：',
    '1. **目标**：完成任务',
    '2) 已完成 : 读取计划',
    '3、__关键决定：__ 保留原文',
    '> - *待办* ：写测试',
    '• ## 涉及文件：__init__.py',
    '*未决问题：待确认',
  ].join('\r\n');
  const { runtime } = await session(async ({ tools }) => ({
    content: tools.length ? '完成' : summary,
  }), { keepTurns: 1, compactionWatermark: 0 });
  await runtime.turn('开始');
  await runtime.turn('继续');
  expect(runtime.state.globalSummary).toBe([
    '目标：完成任务', '已完成：读取计划', '关键决定：保留原文',
    '待办：写测试', '涉及文件：__init__.py', '未决问题：待确认',
  ].join('\n'));
  summary = '  继续整理文件  ';
  await runtime.turn('再继续');
  expect(runtime.state.globalSummary).toBe('目标：继续整理文件\n已完成：无\n关键决定：无\n待办：无\n涉及文件：无\n未决问题：无');
});

test('a failed decision after Compaction drops just the failed Turn and keeps a valid summary', async () => {
  const { runtime } = await session(async ({ messages, tools }) => {
    if (!tools.length) return { content: '已完成：第一回合' };
    if (messages.at(-1)?.content === '失败') throw new Error('offline');
    return { content: '完成' };
  }, { compactionWatermark: 0, keepTurns: 2 });
  await runtime.turn('第一回合');
  await runtime.turn('第二回合');
  expect(await runtime.turn('失败')).toMatchObject({ error: expect.stringContaining('offline') });
  expect(runtime.state.globalSummary).toContain('已完成：第一回合');
  expect(runtime.state.recentMessages).toEqual([
    { role: 'user', content: '第二回合' }, { role: 'assistant', content: '完成' },
  ]);
  expect(await runtime.turn('继续')).toEqual({ answer: '完成' });
  expect(runtime.state.recentMessages.map(message => message.content)).toEqual(['第二回合', '完成', '继续', '完成']);
});

test('Compaction re-injects Anchor files and Git changes as system context', async () => {
  let context: Message[] = [];
  const { runtime, workspace, events } = await session(async ({ messages, tools }) => {
    if (!tools.length) return { content: '目标：检查工作区' };
    context = messages;
    return { content: '完成' };
  }, { keepTurns: 1, compactionWatermark: 0 });
  const dir = join(workspace, '.agent/anchors');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'todo.json'), '["写测试"]');
  await writeFile(join(dir, 'plan.md'), '执行计划');
  await writeFile(join(dir, 'decisions.md'), '决定 A');
  execFileSync('git', ['init', '-q'], { cwd: workspace });
  await writeFile(join(workspace, 'file.txt'), 'first\n');
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', 'file.txt'], { cwd: workspace });
  await writeFile(join(workspace, 'file.txt'), 'first\nsecond\n');
  await runtime.turn('开始');
  expect(context.map(message => message.role)).toEqual(['system', 'user']);
  expect(await runtime.turn('继续')).toEqual({ answer: '完成' });
  expect(runtime.state.anchors).toEqual({
    'todo.json': '["写测试"]', 'plan.md': '执行计划', 'decisions.md': '决定 A',
    'git status --short': expect.stringContaining('AM file.txt'),
    'git diff --stat': expect.stringMatching(/file\.txt\s+\|\s+1 \+/),
  });
  expect(context.map(message => message.role)).toEqual(['system', 'system', 'system', 'user']);
  expect(context.at(-1)?.content).toBe('继续');
  for (const [key, value] of Object.entries(runtime.state.anchors)) {
    expect(context[2].content).toContain(value);
    expect(events).toContainEqual({ type: 'anchor', key, value });
  }
});

test('refreshing Anchors drops empty and missing files and skips Git outside a repository', async () => {
  let context: Message[] = [];
  const { runtime, workspace } = await session(async ({ messages, tools }) => {
    if (!tools.length) return { content: '目标：检查工作区' };
    context = messages;
    return { content: '完成' };
  }, { keepTurns: 1, compactionWatermark: 0 });
  const dir = join(workspace, '.agent/anchors');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'plan.md'), '执行计划');
  await writeFile(join(dir, 'decisions.md'), '  \n');
  await runtime.turn('开始');
  expect(await runtime.turn('继续')).toEqual({ answer: '完成' });
  expect(runtime.state.anchors).toEqual({ 'plan.md': '执行计划' });
  expect(context[2]).toEqual({ role: 'system', content: '状态锚点：\nplan.md：\n执行计划' });
  await rm(join(dir, 'plan.md'));
  expect(await runtime.turn('检查')).toEqual({ answer: '完成' });
  expect(runtime.state.anchors).toEqual({});
  expect(context.map(message => message.role)).toEqual(['system', 'system', 'user']);
  expect(context[1].content).toContain('背景摘要：');
});
