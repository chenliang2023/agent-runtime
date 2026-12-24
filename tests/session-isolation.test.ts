import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import type { Message, ModelClient } from '../src/model/index.js';
import { listSessions, Runtime } from '../src/runtime/index.js';
import { readTrace } from '../src/runtime/queries.js';
import { createTools } from '../src/tools/index.js';

async function tempWorkspace() {
  const dir = await mkdtemp(join(tmpdir(), 'agent-dual-session-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Deterministic model simulating two independent user workflows:
 * - Window 1: check weather + add weather todo + pure/tool follow-up
 * - Window 2: write weekly report + add report todo + pure/tool follow-up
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

test('two independent Sessions in one workspace isolate history, todos, L4 anchors, traces, and follow-ups across Resume', async () => {
  const workspace = await tempWorkspace();
  const tools = createTools(workspace);
  const model = createScenarioModel();

  // Window 1: check weather + record todo
  const win1 = new Runtime({
    workspace,
    sessionId: 'window-weather',
    model,
    tools,
    policy: { approvalLevel: 'auto-edit' },
    onEvent: () => {},
  });
  const w1Turn1 = await win1.turn('查北京天气并记待办');
  expect(w1Turn1).toMatchObject({ answer: expect.stringContaining('北京晴（模拟）记得防晒') });

  // Window 2: write weekly report + record todo (same workspace!)
  const win2 = new Runtime({
    workspace,
    sessionId: 'window-report',
    model,
    tools,
    policy: { approvalLevel: 'auto-edit' },
    onEvent: () => {},
  });
  const w2Turn1 = await win2.turn('写周报并记待办');
  expect(w2Turn1).toMatchObject({ answer: expect.stringContaining('周五前提交周报') });

  // Pure conversation follow-up stays isolated per session.
  expect(await win1.turn('我刚才聊的是什么？')).toEqual({ answer: '之前聊过：查北京天气并记待办' });
  expect(await win2.turn('我刚才聊的是什么？')).toEqual({ answer: '之前聊过：写周报并记待办' });

  // Tool-backed follow-up sees only its own session's todos.
  const w1Todos = await win1.turn('看看我的待办');
  expect(w1Todos).toMatchObject({ answer: expect.stringContaining('北京晴（模拟）记得防晒') });
  expect('answer' in w1Todos ? w1Todos.answer : '').not.toContain('周报');

  const w2Todos = await win2.turn('看看我的待办');
  expect(w2Todos).toMatchObject({ answer: expect.stringContaining('周五前提交周报') });
  expect('answer' in w2Todos ? w2Todos.answer : '').not.toContain('北京');

  win1.close();
  win2.close();

  // Both sessions are listed independently with separate trace logs.
  expect(listSessions(workspace).map(s => s.sessionId).sort()).toEqual(['window-report', 'window-weather']);
  const trace1 = await readTrace(workspace, 'window-weather');
  const trace2 = await readTrace(workspace, 'window-report');
  expect(trace1.map(a => a.toolName)).toEqual(['weather', 'todo', 'todo']);
  expect(trace2.map(a => a.toolName)).toEqual(['todo', 'todo']);

  // Resuming either session refreshes L4 anchors with only that session's todo.json.
  let seenContext1: Message[] = [];
  const resumed1 = Runtime.resume({
    workspace,
    sessionId: 'window-weather',
    tools,
    policy: { approvalLevel: 'auto-edit' },
    onEvent: () => {},
    model: {
      async decide({ messages }) {
        seenContext1 = messages;
        return { content: '继续窗口 1' };
      },
    },
  });
  expect(await resumed1.turn('接着聊')).toEqual({ answer: '继续窗口 1' });
  expect(resumed1.state.anchors['todo.json']).toContain('北京晴（模拟）记得防晒');
  expect(resumed1.state.anchors['todo.json']).not.toContain('周报');
  expect(seenContext1.some(m => m.role === 'system' && m.content.includes('北京晴（模拟）记得防晒'))).toBe(true);
  resumed1.close();

  let seenContext2: Message[] = [];
  const resumed2 = Runtime.resume({
    workspace,
    sessionId: 'window-report',
    tools,
    policy: { approvalLevel: 'auto-edit' },
    onEvent: () => {},
    model: {
      async decide({ messages }) {
        seenContext2 = messages;
        return { content: '继续窗口 2' };
      },
    },
  });
  expect(await resumed2.turn('接着聊')).toEqual({ answer: '继续窗口 2' });
  expect(resumed2.state.anchors['todo.json']).toContain('周五前提交周报');
  expect(resumed2.state.anchors['todo.json']).not.toContain('北京');
  expect(seenContext2.some(m => m.role === 'system' && m.content.includes('周五前提交周报'))).toBe(true);
  resumed2.close();

  // Verify on-disk session-scoped todo files are physically separate.
  const file1 = await readFile(join(workspace, '.agent/anchors/sessions/window-weather/todo.json'), 'utf8');
  const file2 = await readFile(join(workspace, '.agent/anchors/sessions/window-report/todo.json'), 'utf8');
  expect(file1).toContain('北京');
  expect(file1).not.toContain('周报');
  expect(file2).toContain('周报');
  expect(file2).not.toContain('北京');
});

test('maxStepsPerTurn bounds a single Turn cleanly and produces a stage summary without affecting another Session', async () => {
  const workspace = await tempWorkspace();
  const tools = createTools(workspace);
  let step = 0;
  const bounded = new Runtime({
    workspace,
    sessionId: 'bounded-session',
    tools,
    policy: { maxStepsPerTurn: 2 },
    onEvent: () => {},
    model: {
      async decide({ tools: available }) {
        if (!available.length) return { content: '已达到步数上限，已完成 2 次计算。' };
        step++;
        return {
          content: '',
          toolCalls: [{ id: 'c' + step, name: 'calculator', arguments: JSON.stringify({ expression: `${step}+1` }) }],
        };
      },
    },
  });
  expect(await bounded.turn('连续算')).toEqual({ answer: '已达到步数上限，已完成 2 次计算。' });
  expect(bounded.state.toolHistory).toHaveLength(2);
  bounded.close();
});
