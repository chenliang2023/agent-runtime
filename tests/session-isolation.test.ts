import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import type { Message, ModelClient } from '../src/model/index.js';
import { listSessions, Runtime } from '../src/runtime/index.js';
import { readTrace } from '../src/runtime/queries.js';
import { readAnchors, todoAnchorPath } from '../src/store/anchors.js';
import { createTools } from '../src/tools/index.js';

async function tempWorkspace() {
  const dir = await mkdtemp(join(tmpdir(), 'agent-dual-session-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Deterministic model simulating two independent Sessions in one workspace:
 * - Session 1: check weather + manage weather todos + pure/tool follow-up
 * - Session 2: write weekly report + manage report todos + pure/tool follow-up
 */
function createScenarioModel(): ModelClient {
  return {
    async decide({ messages, tools }) {
      if (!tools.length) {
        return { content: '目标：保持当前会话上下文\n已完成：记录对应待办\n关键决定：无\n待办：见状态锚点\n涉及文件：无\n未决问题：无' };
      }
      const last = messages.at(-1)!;
      if (last.role === 'user') {
        if (last.content.includes('查北京天气并记待办')) {
          return {
            content: '',
            toolCalls: [{ id: 'w1', name: 'weather', arguments: JSON.stringify({ city: '北京' }) }],
          };
        }
        if (last.content.includes('写周报并记待办')) {
          return {
            content: '',
            toolCalls: [{ id: 't2', name: 'todo', arguments: JSON.stringify({ action: 'add', text: '周五前提交周报' }) }],
          };
        }
        if (last.content === '我刚才聊的是什么？') {
          const users = messages.filter(m => m.role === 'user').map(m => m.content);
          return { content: '之前聊过：' + users.slice(0, -1).join(' / ') };
        }
        if (last.content === '看看我的待办') {
          return {
            content: '',
            toolCalls: [{ id: 'list-todo', name: 'todo', arguments: JSON.stringify({ action: 'list' }) }],
          };
        }
      }
      if (last.role === 'tool') {
        if (last.toolCallId === 'w1') {
          const weather = JSON.parse(JSON.parse(last.content).content) as { city: string; condition: string };
          return {
            content: '',
            toolCalls: [{
              id: 't1',
              name: 'todo',
              arguments: JSON.stringify({ action: 'add', text: `${weather.city}${weather.condition}记得防晒` }),
            }],
          };
        }
        if (last.toolCallId === 't1' || last.toolCallId === 't2') {
          return { content: '已记录待办：' + JSON.parse(last.content).content };
        }
        if (last.toolCallId === 'list-todo') {
          return { content: '当前待办：' + JSON.parse(last.content).content };
        }
      }
      return { content: '收到' };
    },
  };
}

test('two independent Sessions in one workspace isolate history, todos, L3/L4 anchors, traces, and follow-ups across Resume', async () => {
  const workspace = await tempWorkspace();
  const tools = createTools(workspace);
  const model = createScenarioModel();

  // Seed a legacy workspace-level todo.json to ensure session-scoped todo.json takes precedence.
  await mkdir(join(workspace, '.agent/anchors'), { recursive: true });
  await writeFile(join(workspace, '.agent/anchors/todo.json'), '[{"id":"legacy","text":"工作区旧待办","done":false}]');

  // Session 1: check weather + add todo
  const session1 = new Runtime({
    workspace,
    sessionId: 'session-weather',
    model,
    tools,
    policy: { approvalLevel: 'auto-edit' },
    onEvent: () => {},
  });
  expect(await session1.turn('查北京天气并记待办'))
    .toMatchObject({ answer: expect.stringContaining('北京晴（模拟）记得防晒') });

  // Session 2: write weekly report + add todo (same workspace)
  const session2 = new Runtime({
    workspace,
    sessionId: 'session-report',
    model,
    tools,
    policy: { approvalLevel: 'auto-edit' },
    onEvent: () => {},
  });
  expect(await session2.turn('写周报并记待办'))
    .toMatchObject({ answer: expect.stringContaining('周五前提交周报') });

  // Pure conversation follow-up stays isolated per Session.
  expect(await session1.turn('我刚才聊的是什么？')).toEqual({ answer: '之前聊过：查北京天气并记待办' });
  expect(await session2.turn('我刚才聊的是什么？')).toEqual({ answer: '之前聊过：写周报并记待办' });

  // Tool-backed follow-up sees only its own Session's todos.
  const s1Todos = await session1.turn('看看我的待办');
  expect(s1Todos).toMatchObject({ answer: expect.stringContaining('北京晴（模拟）记得防晒') });
  expect('answer' in s1Todos ? s1Todos.answer : '').not.toContain('周报');

  const s2Todos = await session2.turn('看看我的待办');
  expect(s2Todos).toMatchObject({ answer: expect.stringContaining('周五前提交周报') });
  expect('answer' in s2Todos ? s2Todos.answer : '').not.toContain('北京');

  // Mutating Session 1's todo (update / complete / remove) never affects Session 2.
  const s1Raw = JSON.parse(await readFile(todoAnchorPath(workspace, 'session-weather'), 'utf8')) as Array<{ id: string }>;
  expect(await tools.execute('todo', { action: 'update', id: s1Raw[0].id, text: '北京记得带伞' }, { sessionId: 'session-weather' }))
    .toMatchObject({ ok: true });
  expect(await tools.execute('todo', { action: 'complete', id: s1Raw[0].id }, { sessionId: 'session-weather' }))
    .toMatchObject({ ok: true });

  // L3 Compaction refreshes L4 anchors with each Session's own todo.json (never workspace legacy or sibling Session).
  expect((await session1.manualCompact()).compacted).toBe(true);
  expect(session1.state.anchors['todo.json']).toContain('北京记得带伞');
  expect(session1.state.anchors['todo.json']).not.toContain('周报');
  expect(session1.state.anchors['todo.json']).not.toContain('工作区旧待办');

  expect((await session2.manualCompact()).compacted).toBe(true);
  expect(session2.state.anchors['todo.json']).toContain('周五前提交周报');
  expect(session2.state.anchors['todo.json']).not.toContain('北京');
  expect(session2.state.anchors['todo.json']).not.toContain('工作区旧待办');

  session1.close();
  session2.close();

  // Both Sessions are listed independently with separate trace logs.
  expect(listSessions(workspace).map(s => s.sessionId).sort()).toEqual(['session-report', 'session-weather']);
  expect((await readTrace(workspace, 'session-weather')).map(a => a.toolName)).toEqual(['weather', 'todo', 'todo']);
  expect((await readTrace(workspace, 'session-report')).map(a => a.toolName)).toEqual(['todo', 'todo']);

  // Resuming each Session preserves its own L4 anchor and conversation context.
  for (const [sessionId, expectedTodo, forbiddenText] of [
    ['session-weather', '北京记得带伞', '周报'],
    ['session-report', '周五前提交周报', '北京'],
  ] as const) {
    let seenContext: Message[] = [];
    const resumed = Runtime.resume({
      workspace,
      sessionId,
      tools,
      policy: { approvalLevel: 'auto-edit' },
      onEvent: () => {},
      model: {
        async decide({ messages }) {
          seenContext = messages;
          return { content: '继续 ' + sessionId };
        },
      },
    });
    expect(await resumed.turn('接着聊')).toEqual({ answer: '继续 ' + sessionId });
    expect(resumed.state.anchors['todo.json']).toContain(expectedTodo);
    expect(resumed.state.anchors['todo.json']).not.toContain(forbiddenText);
    expect(seenContext.some(m => m.role === 'system' && m.content.includes(expectedTodo))).toBe(true);
    resumed.close();
  }

  // Removing Session 1's todo leaves Session 2 intact; blank session file does not leak workspace todos.
  expect(await tools.execute('todo', { action: 'remove', id: s1Raw[0].id }, { sessionId: 'session-weather' }))
    .toMatchObject({ ok: true });
  await writeFile(todoAnchorPath(workspace, 'session-weather'), '   \n');
  expect((await readAnchors(workspace, 'session-weather'))['todo.json']).toBeUndefined();
  expect((await readAnchors(workspace, 'session-report'))['todo.json']).toContain('周五前提交周报');

  // Invalid sessionId (empty or traversal) is rejected.
  for (const badId of ['', '../escape']) {
    expect(() => todoAnchorPath(workspace, badId)).toThrow(/无效的会话 ID/);
    await expect(readAnchors(workspace, badId)).rejects.toThrow(/无效的会话 ID/);
  }
});

test('maxStepsPerTurn bounds one Session cleanly without restricting an independent Session', async () => {
  const workspace = await tempWorkspace();
  const tools = createTools(workspace);
  let boundedStep = 0;
  const bounded = new Runtime({
    workspace,
    sessionId: 'bounded-session',
    tools,
    policy: { maxStepsPerTurn: 2 },
    onEvent: () => {},
    model: {
      async decide({ tools: available }) {
        if (!available.length) return { content: '已达到步数上限，已完成 2 次计算。' };
        boundedStep++;
        return {
          content: '',
          toolCalls: [{ id: 'b' + boundedStep, name: 'calculator', arguments: JSON.stringify({ expression: `${boundedStep}+1` }) }],
        };
      },
    },
  });

  let freeStep = 0;
  const unbounded = new Runtime({
    workspace,
    sessionId: 'unbounded-session',
    tools,
    policy: { maxStepsPerTurn: 0 },
    onEvent: () => {},
    model: {
      async decide() {
        if (freeStep === 3) return { content: '已完成 3 次计算' };
        freeStep++;
        return {
          content: '',
          toolCalls: [{ id: 'u' + freeStep, name: 'calculator', arguments: JSON.stringify({ expression: `${freeStep}*2` }) }],
        };
      },
    },
  });

  expect(await bounded.turn('连续算')).toEqual({ answer: '已达到步数上限，已完成 2 次计算。' });
  expect(bounded.state.toolHistory).toHaveLength(2);
  expect(await unbounded.turn('连续算三次')).toEqual({ answer: '已完成 3 次计算' });
  expect(unbounded.state.toolHistory).toHaveLength(3);
  bounded.close();
  unbounded.close();
});
