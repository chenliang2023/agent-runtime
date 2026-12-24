import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { buildReasoningPayload, extractReasoningDelta } from '../src/model/deepseek.js';
import type { ModelClient } from '../src/model/index.js';
import { Runtime, type RuntimeEvent } from '../src/runtime/index.js';
import { createTools } from '../src/tools/index.js';
import { createSessionCommands, parseInput } from '../src/tui/commands.js';
import { completeSlashCommand, filterSlashCommands } from '../src/tui/slash-menu.js';
import { maskSensitiveCommandEcho } from '../src/tui/viewport.js';
import { loadUserSettings, upsertEndpoint } from '../src/user-config.js';

async function setupEnv() {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-t08-ws-'));
  const homeDir = await mkdtemp(join(tmpdir(), 'agent-t08-home-'));
  onTestFinished(async () => {
    await rm(workspace, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
  });
  return { workspace, homeDir };
}

test('reasoning payload and streaming delta extraction support OpenAI-compatible relays', () => {
  expect(buildReasoningPayload('auto', true)).toEqual({});
  expect(buildReasoningPayload('off', true)).toEqual({});
  expect(buildReasoningPayload('high', false)).toEqual({});
  expect(buildReasoningPayload('high', true)).toEqual({ reasoning_effort: 'high' });
  expect(buildReasoningPayload('xhigh', true)).toEqual({ reasoning_effort: 'xhigh' });

  expect(extractReasoningDelta({ choices: [{ delta: { reasoning_content: '先想一下' } }] })).toBe('先想一下');
  expect(extractReasoningDelta({ choices: [{ delta: { reasoning: 'step 1' } }] })).toBe('step 1');
  expect(extractReasoningDelta({ choices: [{ delta: { content: '正式回答' } }] })).toBeUndefined();
});

test('Runtime streams model.thinking without polluting final answers or session history', async () => {
  const { workspace } = await setupEnv();
  const events: RuntimeEvent[] = [];
  let seenThinkingParam: string | undefined;
  const model: ModelClient = {
    async decide({ onDelta, onThinking, thinking }) {
      seenThinkingParam = thinking;
      onThinking?.('推理步骤 1');
      onThinking?.(' -> 推理步骤 2');
      onDelta('最终答案');
      return { content: '最终答案' };
    },
  };

  const runtime = new Runtime({
    workspace,
    model,
    modelName: 'deepseek-reasoner',
    thinking: 'high',
    tools: createTools(workspace),
    onEvent: event => events.push(event),
  });
  const result = await runtime.turn('测试思考');
  runtime.close();

  expect(result).toEqual({ answer: '最终答案' });
  expect(seenThinkingParam).toBe('high');
  expect(events.filter(e => e.type === 'model.thinking').map(e => e.delta).join('')).toBe('推理步骤 1 -> 推理步骤 2');

  const assistantMsg = runtime.state.recentMessages.find(m => m.role === 'assistant');
  expect(assistantMsg?.content).toBe('最终答案');
  expect(JSON.stringify(runtime.state.recentMessages)).not.toContain('推理步骤');

  // Resume should also contain zero leaked thinking content.
  const resumed = Runtime.resume({
    workspace, sessionId: runtime.state.sessionId, model, tools: createTools(workspace), onEvent: () => {},
  });
  expect(resumed.state.recentMessages.find(m => m.role === 'assistant')?.content).toBe('最终答案');
  resumed.close();
});

test('manualCompact updates Global Summary, emits compaction event, and survives Resume', async () => {
  const { workspace } = await setupEnv();
  const events: RuntimeEvent[] = [];
  let callCount = 0;
  const model: ModelClient = {
    async decide({ messages }) {
      callCount++;
      if (messages[0]?.content.includes('压缩为新的背景摘要')) {
        return { content: '目标：验证手动压缩\n已完成：第一回合\n关键决定：保留摘要\n待办：无\n涉及文件：无\n未决问题：无' };
      }
      return { content: '回答 #' + callCount };
    },
  };
  const runtime = new Runtime({
    workspace, model, modelName: 'deepseek-chat', tools: createTools(workspace), onEvent: e => events.push(e),
  });

  expect(await runtime.manualCompact()).toEqual({ compacted: false, message: '当前会话暂无可压缩的对话历史' });

  await runtime.turn('第一问');
  await runtime.turn('第二问');
  const compacted = await runtime.manualCompact();
  expect(compacted.compacted).toBe(true);
  expect(runtime.state.globalSummary).toContain('目标：验证手动压缩');
  expect(events.some(e => e.type === 'compaction')).toBe(true);
  const sessionId = runtime.state.sessionId;
  runtime.close();

  const resumed = Runtime.resume({
    workspace, sessionId, model, tools: createTools(workspace), onEvent: () => {},
  });
  expect(resumed.state.globalSummary).toContain('目标：验证手动压缩');
  resumed.close();
});

test('all 8 new slash commands work end-to-end with global persistence and live session updates', async () => {
  const { workspace, homeDir } = await setupEnv();
  const userConfig = { homeDir, env: {} as NodeJS.ProcessEnv };
  const events: RuntimeEvent[] = [];

  upsertEndpoint({
    name: 'Relay A',
    baseURL: 'https://relay-a.example.com/v1',
    apiKey: 'sk-secret-value-9999',
    defaultModel: 'claude-sonnet-4',
    models: ['claude-sonnet-4', 'deepseek-reasoner'],
  }, userConfig);

  const session = createSessionCommands({
    workspace,
    tools: createTools(workspace),
    defaultModel: 'claude-sonnet-4',
    userConfig,
    onEvent: e => events.push(e),
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4' }] }), { status: 200 }),
    createModel: name => ({
      async decide({ messages }) {
        if (messages[0]?.content.includes('压缩为新的背景摘要')) {
          return { content: '目标：压缩完成\n已完成：测试\n关键决定：无\n待办：无\n涉及文件：无\n未决问题：无' };
        }
        return { content: 'from:' + name };
      },
    }),
  });

  async function exec(raw: string) {
    const parsed = parseInput(raw);
    if ('prompt' in parsed) throw new Error('expected command: ' + raw);
    return session.execute(parsed);
  }

  // Interactive panels open on bare config commands.
  expect(await exec('/endpoint')).toEqual({ panel: 'endpoint' });
  expect(await exec('/connect')).toEqual({ panel: 'endpoint' });
  expect(await exec('/model')).toEqual({ panel: 'model' });
  expect(await exec('/models')).toEqual({ panel: 'model' });
  expect(await exec('/thinking')).toEqual({ panel: 'thinking' });
  expect(await exec('/effort')).toEqual({ panel: 'thinking' });
  expect(await exec('/theme')).toEqual({ panel: 'theme' });

  // Direct subcommands persist to global settings & update live runtime.
  expect(await exec('/endpoint list')).toContain('Relay A');
  expect(await exec('/endpoint list')).not.toContain('sk-secret-value-9999');
  expect(await exec('/endpoint test')).toContain('连接成功');
  expect(await exec('/endpoint set-url https://relay-a2.example.com/v1/chat/completions')).toContain('https://relay-a2.example.com/v1');
  expect(await exec('/endpoint set-key sk-new-key-4321')).toContain('sk-n****4321');
  expect(await exec('/endpoint set-key sk-new-key-4321')).not.toContain('sk-new-key-4321');
  expect(await exec('/endpoint thinking-param off')).toContain('关闭');

  expect(await exec('/model deepseek-reasoner#high')).toContain('deepseek-reasoner');
  expect(session.runtime.state.model).toBe('deepseek-reasoner');
  expect(session.runtime.getThinkingLevel()).toBe('high');

  expect(await exec('/thinking medium')).toContain('medium');
  expect(session.runtime.getThinkingLevel()).toBe('medium');
  expect(loadUserSettings(userConfig).thinking).toBe('medium');

  expect(await exec('/theme classic')).toContain('classic');
  expect(loadUserSettings(userConfig).theme).toBe('classic');

  // /tools lists registered tools and their risk levels.
  const toolsOut = await exec('/tools');
  expect(toolsOut).toContain('calculator');
  expect(toolsOut).toContain('read');
  expect(toolsOut).toContain('todo');
  expect(toolsOut).toContain('write');

  // /status reports active endpoint, masked key (never raw), model, thinking, watermark, approval.
  const statusOut = await exec('/status');
  expect(statusOut).toContain('Relay A');
  expect(statusOut).toContain('sk-n****4321');
  expect(statusOut).not.toContain('sk-new-key-4321');
  expect(statusOut).toContain('deepseek-reasoner');
  expect(statusOut).toContain('medium');
  expect(statusOut).toContain('ask');

  // /compact compresses history and updates Global Summary.
  await session.runtime.turn('先聊一轮');
  const compactOut = await exec('/compact');
  expect(compactOut).toContain('已完成 L3 手动压缩');
  expect(session.runtime.state.globalSummary).toContain('压缩完成');

  // /clear signals viewport clear without wiping runtime conversation memory.
  await session.runtime.turn('保留这轮记忆');
  expect(await exec('/clear')).toEqual({ clear: true });
  expect(session.runtime.state.recentMessages.length).toBeGreaterThan(0);

  session.runtime.close();
});

test('slash command menu filters in real time and stays hidden for paths, escapes, and arguments', () => {
  const all = filterSlashCommands('/');
  expect(all?.length).toBeGreaterThanOrEqual(17);
  expect(filterSlashCommands('/end')?.map(c => c.name)).toContain('/endpoint');
  expect(filterSlashCommands('/con')?.map(c => c.name)).toContain('/endpoint');
  expect(filterSlashCommands('/th')?.map(c => c.name)).toEqual(['/thinking', '/theme']);
  expect(filterSlashCommands('/unknowncmd')).toEqual([]);

  for (const hidden of ['hello', '//full-auto', '/etc/hosts', '/resume saved', '/model deepseek-chat']) {
    expect(filterSlashCommands(hidden)).toBeNull();
  }

  const resumeSpec = all!.find(c => c.name === '/resume')!;
  const statusSpec = all!.find(c => c.name === '/status')!;
  expect(completeSlashCommand(resumeSpec)).toBe('/resume ');
  expect(completeSlashCommand(statusSpec)).toBe('/status');

  expect(maskSensitiveCommandEcho('/endpoint set-key sk-secret-12345')).toBe('/endpoint set-key ********');
  expect(maskSensitiveCommandEcho('/status')).toBe('/status');
});
