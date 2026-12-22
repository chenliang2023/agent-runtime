#!/usr/bin/env node
import { stripVTControlCharacters } from 'node:util';
import { Command } from 'commander';
import { config } from 'dotenv';
import { deepSeek } from '../model/deepseek.js';
import type { ModelClient } from '../model/index.js';
import { renderMarkdown } from '../render/markdown.js';
import { formatTrace } from '../render/trace.js';
import { Runtime, type RuntimeEvent, type RuntimeOptions } from '../runtime/index.js';
import { followTrace, latestTraceSessionId, readTrace } from '../store/trace.js';
import { createTools } from '../tools/index.js';

config({ quiet: true });
const modelName = process.env.DEEPSEEK_MODEL || 'deepseek-chat';

function createRuntime(
  model: ModelClient, onEvent: (event: RuntimeEvent) => void, requestApproval?: RuntimeOptions['requestApproval'],
) {
  const workspace = process.cwd();
  return new Runtime({ workspace, model, modelName, tools: createTools(workspace), onEvent, requestApproval });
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
  const workspace = process.cwd();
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

program.command('run <prompt>').description('运行一个回合并输出回答').action(async (prompt: string) => {
  const runtime = createRuntime(deepSeek(modelName), () => {}, async () => 'deny');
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
program.action(async () => {
  if (!process.stdin.isTTY) throw new Error('请在交互式终端启动，或使用 agent run "问题"');
  const model = deepSeek(modelName);
  const { startTui } = await import('../tui/index.js');
  await startTui(onEvent => createRuntime(model, onEvent), modelName);
});

try {
  await program.parseAsync();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode ??= 1;
}
