#!/usr/bin/env node
import { stripVTControlCharacters } from 'node:util';
import { Command, Option } from 'commander';
import { config } from 'dotenv';
import { approvalLevels, defaultPolicy, type ApprovalLevel } from '../domain.js';
import { deepSeek } from '../model/deepseek.js';
import { renderMarkdown } from '../render/markdown.js';
import { clearExperiences, listExperiences, listSessions, prepareResume, Runtime } from '../runtime/index.js';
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
program.command('run <prompt>').description('运行一个回合并输出回答')
  .addOption(new Option('--approval <level>', '审批级别').choices(approvalLevels).default(defaultPolicy.approvalLevel))
  .option('--yes', '自动允许需要询问的操作')
  .action(async (prompt: string, options: { approval: ApprovalLevel; yes?: boolean }) => {
    const runtime = new Runtime({
      workspace, model: deepSeek(modelName), modelName, tools: createTools(workspace), onEvent: () => {},
      policy: { approvalLevel: options.approval },
      requestApproval: options.yes ? async () => 'allow_once' : undefined,
    });
    try {
      const result = await runtime.turn(prompt);
      if ('error' in result) throw new Error(result.error);
      const output = renderMarkdown(result.answer);
      console.log(process.stdout.isTTY ? output : stripVTControlCharacters(output));
    } finally {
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
  process.exitCode = 1;
}
