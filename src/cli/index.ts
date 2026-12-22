#!/usr/bin/env node
import { stripVTControlCharacters } from 'node:util';
import { Command, Option } from 'commander';
import { config } from 'dotenv';
import { approvalLevels, type ApprovalLevel } from '../domain.js';
import { deepSeek } from '../model/deepseek.js';
import { renderMarkdown } from '../render/markdown.js';
import { formatTrace } from '../render/trace.js';
import { clearExperiences, listExperiences, listSessions, prepareResume, Runtime } from '../runtime/index.js';
import { followTrace, latestTraceSessionId, readTrace } from '../store/trace.js';
import { createTools } from '../tools/index.js';

config({ quiet: true });
const workspace = process.cwd();
const modelName = process.env.DEEPSEEK_MODEL || 'deepseek-chat';

async function openTui(sessionId?: string) {
  const prepared = sessionId === undefined ? undefined : prepareResume(workspace, sessionId);
  if (!process.stdin.isTTY) throw new Error('请在交互式终端启动，或使用 agent run "问题"');
  const name = prepared?.model ?? modelName;
  const model = deepSeek(name);
  const { startTui } = await import('../tui/index.js');
  await startTui((onEvent, requestApproval) => {
    const options = { model, tools: createTools(workspace), onEvent, requestApproval };
    return prepared ? prepared.open(options) : new Runtime({ ...options, workspace, modelName: name });
  }, name);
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
    const runtime = new Runtime({
      workspace, model: deepSeek(modelName), modelName, tools: createTools(workspace), onEvent: () => {},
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
  const sessions = listSessions(workspace);
  if (!sessions.length) console.log('暂无会话');
  for (const { sessionId, model, updatedAt, turnCount, preview } of sessions) {
    console.log(sessionId, new Date(updatedAt).toISOString(), model, turnCount + ' 回合', stripVTControlCharacters(preview));
  }
});
program.command('resume <id>').description('恢复会话').action((id: string) => openTui(id));

const experience = program.command('experience').description('管理避坑经验');
experience.command('list').description('列出避坑经验').action(() => {
  const entries = listExperiences(workspace);
  if (!entries.length) console.log('暂无避坑经验');
  for (const entry of entries) {
    console.log(entry.id, entry.toolName ?? '*', entry.status, entry.hitCount + ' 次', stripVTControlCharacters(entry.avoidanceRule));
  }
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
