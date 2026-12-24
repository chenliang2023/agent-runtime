#!/usr/bin/env node
import { stripVTControlCharacters } from 'node:util';
import { Command, Option } from 'commander';
import { config } from 'dotenv';
import { approvalLevels, type ApprovalLevel } from '../domain.js';
import { formatExperiences, formatSessionList } from '../render/listings.js';
import { formatTrace } from '../render/trace.js';
import {
  clearExperiences, followTrace, latestTraceSessionId, listExperiences, listSessions, readTrace,
} from '../runtime/queries.js';
import type { ResolvedModelTarget } from '../user-config.js';

config({ quiet: true });
const workspace = process.cwd();

async function createClientForTarget(target: ResolvedModelTarget) {
  const { createOpenAICompatibleClient } = await import('../model/deepseek.js');
  if (!target.apiKey) {
    if (target.source === 'env') {
      throw new Error('请在环境变量或 .env 中设置 DEEPSEEK_API_KEY，或在 TUI 中运行 /endpoint 配置端点');
    }
    throw new Error(`端点 ${target.endpointName} 未配置可用的 API Key，请运行 /endpoint 设置`);
  }
  return createOpenAICompatibleClient({
    apiKey: target.apiKey,
    baseURL: target.baseURL,
    model: target.model,
    thinking: target.thinking,
    sendReasoningEffort: target.sendReasoningEffort,
  });
}

async function openTui(id?: string) {
  let initial: ReturnType<typeof import('../runtime/index.js').prepareResume> | undefined;
  if (id !== undefined) {
    const { prepareResume } = await import('../runtime/index.js');
    initial = prepareResume(workspace, id);
  }
  if (!process.stdin.isTTY) throw new Error('请在交互式终端启动，或使用 agent run "问题"');
  const [{ createOpenAICompatibleClient }, { resolveActiveTarget }] = await Promise.all([
    import('../model/deepseek.js'),
    import('../user-config.js'),
  ]);
  const startupTarget = resolveActiveTarget({ modelOverride: initial?.model });

  function buildFromTarget(target: ResolvedModelTarget) {
    if (!target.apiKey) {
      if (target.source === 'env') {
        throw new Error('请在环境变量或 .env 中设置 DEEPSEEK_API_KEY，或在 TUI 中运行 /endpoint 配置端点');
      }
      throw new Error(`端点 ${target.endpointName} 未配置可用的 API Key，请运行 /endpoint 设置`);
    }
    return createOpenAICompatibleClient({
      apiKey: target.apiKey,
      baseURL: target.baseURL,
      model: target.model,
      thinking: target.thinking,
      sendReasoningEffort: target.sendReasoningEffort,
    });
  }

  // Allow opening TUI even before the user sets an API key so they can configure via /endpoint,
  // while still validating eagerly on resume/turn when a key is missing.
  const createModelForTarget = (target: ResolvedModelTarget) => buildFromTarget(target);
  const createModel = (name: string) => buildFromTarget(resolveActiveTarget({ modelOverride: name }));

  const [{ createTools }, { startTui }] = await Promise.all([import('../tools/index.js'), import('../tui/index.js')]);
  const initialSafeClient = (target: ResolvedModelTarget) => {
    try {
      return buildFromTarget(target);
    } catch (error) {
      // Only defer missing-key error on initial startup when there is no initial resumed session.
      if (!initial && !target.apiKey) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          decide: async () => { throw new Error(message); },
        };
      }
      throw error;
    }
  };

  let initialized = false;
  await startTui({
    workspace,
    tools: createTools(workspace),
    defaultModel: startupTarget.model,
    initial,
    createModel,
    createModelForTarget: target => {
      if (!initialized) {
        initialized = true;
        return initialSafeClient(target);
      }
      return createModelForTarget(target);
    },
  });
}

const program = new Command().name('agent').description('Agent Runtime 终端助手');

const trace = program.command('trace <sessionId>').description('查看会话的工具尝试')
  .action((sessionId: string) => showTrace(sessionId));
trace.command('tail [sessionId]').description('查看最近的工具尝试，默认选择最新会话')
  .option('-n, --lines <count>', '显示条数', '20')
  .option('-f, --follow', '持续显示新尝试')
  .action((sessionId: string | undefined, options: { lines: string; follow?: boolean }) => {
    const lines = Number(options.lines);
    if (!Number.isSafeInteger(lines) || lines < 1) throw new Error('--lines 需要正整数');
    return showTrace(sessionId, lines, options.follow);
  });

async function showTrace(sessionId?: string, lines?: number, follow = false) {
  const id = sessionId ?? await latestTraceSessionId(workspace);
  if (!id) throw new Error('当前工作区没有轨迹日志');
  const attempts = await readTrace(workspace, id);
  if (attempts.length) console.log(formatTrace(lines ? attempts.slice(-lines) : attempts));
  else if (!follow || !sessionId) throw new Error('找不到会话的轨迹记录：' + id);
  if (!follow) return;

  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  try {
    for await (const added of followTrace(workspace, id, attempts, controller.signal)) {
      console.log(formatTrace(added));
    }
  } finally {
    process.off('SIGINT', stop);
  }
}

program.command('run <prompt>').description('运行一个回合并输出回答')
  .addOption(new Option('--approval <level>', '审批级别').choices(approvalLevels))
  .option('--yes', '自动允许需要询问的操作')
  .action(async (prompt: string, options: { approval?: ApprovalLevel; yes?: boolean }) => {
    const [{ Runtime }, { resolveActiveTarget }, { createTools }, { renderMarkdown }] = await Promise.all([
      import('../runtime/index.js'),
      import('../user-config.js'),
      import('../tools/index.js'),
      import('../render/markdown.js'),
    ]);
    const target = resolveActiveTarget();
    const model = await createClientForTarget(target);
    const runtime = new Runtime({
      workspace,
      model,
      modelName: target.model,
      thinking: target.thinking,
      tools: createTools(workspace),
      onEvent: () => {},
      policy: { approvalLevel: options.approval },
      requestApproval: options.yes ? async () => 'allow_once' : undefined,
    });
    let interrupted = false;
    function interrupt() {
      if (interrupted) process.exit(130);
      interrupted = true;
      process.exitCode = 130;
      runtime.interrupt();
    }
    process.on('SIGINT', interrupt);
    try {
      const result = await runtime.turn(prompt);
      if (interrupted) return;
      if ('error' in result) throw new Error(result.error);
      const output = renderMarkdown(result.answer);
      console.log(process.stdout.isTTY ? output : stripVTControlCharacters(output));
    } finally {
      process.off('SIGINT', interrupt);
      runtime.close();
    }
  });

program.command('sessions').description('列出会话').action(() => {
  console.log(formatSessionList(listSessions(workspace)));
});
program.command('resume <id>').description('恢复会话').action((id: string) => openTui(id));

const experience = program.command('experience').description('管理避坑经验');
experience.command('list').description('列出避坑经验').action(() => {
  console.log(formatExperiences(listExperiences(workspace)));
});
experience.command('clear').description('清空经验库').action(() => {
  clearExperiences(workspace);
  console.log('已清空经验库');
});

program.action(() => openTui());

try {
  await program.parseAsync();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode ??= 1;
}
