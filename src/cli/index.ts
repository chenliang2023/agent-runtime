#!/usr/bin/env node
import { stripVTControlCharacters } from 'node:util';
import { Command, Option } from 'commander';
import { config } from 'dotenv';
import { approvalLevels, defaultPolicy, type ApprovalLevel } from '../domain.js';
import { deepSeek } from '../model/deepseek.js';
import type { ModelClient } from '../model/index.js';
import { renderMarkdown } from '../render/markdown.js';
import { Runtime, type RuntimeOptions } from '../runtime/index.js';
import { createTools } from '../tools/index.js';

config({ quiet: true });
const modelName = process.env.DEEPSEEK_MODEL || 'deepseek-chat';

function createRuntime(model: ModelClient, options: Pick<RuntimeOptions, 'onEvent' | 'requestApproval' | 'policy'>) {
  const workspace = process.cwd();
  return new Runtime({ workspace, model, tools: createTools(workspace), ...options });
}

const program = new Command().name('agent').description('Agent Runtime 终端助手');
program.command('run <prompt>').description('运行一个回合并输出回答')
  .addOption(new Option('--approval <level>', '审批级别').choices(approvalLevels).default(defaultPolicy.approvalLevel))
  .option('--yes', '自动允许需要询问的操作')
  .action(async (prompt: string, options: { approval: ApprovalLevel; yes?: boolean }) => {
    const runtime = createRuntime(deepSeek(modelName), {
      onEvent: () => {},
      policy: { approvalLevel: options.approval },
      requestApproval: options.yes ? async () => 'allow_once' : undefined,
    });
    const result = await runtime.turn(prompt);
    if ('error' in result) throw new Error(result.error);
    const output = renderMarkdown(result.answer);
    console.log(process.stdout.isTTY ? output : stripVTControlCharacters(output));
  });
program.action(async () => {
  if (!process.stdin.isTTY) throw new Error('请在交互式终端启动，或使用 agent run "问题"');
  const model = deepSeek(modelName);
  const { startTui } = await import('../tui/index.js');
  await startTui((onEvent, requestApproval) => createRuntime(model, { onEvent, requestApproval }), modelName);
});

try {
  await program.parseAsync();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
