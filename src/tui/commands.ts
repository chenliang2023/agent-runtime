import { stripVTControlCharacters } from 'node:util';
import { approvalLevels } from '../domain.js';
import type { ModelClient } from '../model/index.js';
import { formatExperiences, formatSessionList, sessionLabel, type SessionLabel } from '../render/listings.js';
import { formatTrace } from '../render/trace.js';
import { Runtime, prepareResume, type RuntimeOptions } from '../runtime/index.js';
import { clearExperiences, listExperiences, listSessions, loadRuntimePolicy, readTrace } from '../runtime/queries.js';

interface Command {
  command: string;
  args: string;
}

export function parseInput(value: string): Command | { prompt: string } {
  const prompt = value.trim();
  if (prompt === 'exit') return { command: '/exit', args: '' };
  if (prompt.startsWith('//')) return { prompt: prompt.slice(1) };
  const command = /^\/[a-zA-Z0-9_-]+(?=\s|$)/.exec(prompt)?.[0];
  return command ? { command, args: prompt.slice(command.length).trim() } : { prompt };
}

const sessionIndex = /^[1-9]\d*$/;

class AmbiguousSession extends Error {
  constructor(readonly sessions: SessionLabel[], choices: string[]) {
    super('匹配到多个会话，请用 /resume <序号> 选择\n' + choices.join('\n'));
  }
}

export function resolveSession(sessions: SessionLabel[], target: string): string | undefined {
  if (!target) return;
  if (sessions.some(session => session.sessionId === target)) return target;
  const byIndex = sessionIndex.test(target) && sessions[Number(target) - 1];
  if (byIndex) return byIndex.sessionId;
  const numbered = sessions.map((session, index) => ({ session, index: index + 1 }));
  const strong = numbered.filter(({ session }) => session.name === target || session.sessionId.startsWith(target));
  const matches = strong.length ? strong : numbered.filter(({ session }) => session.name.includes(target));
  if (matches.length > 1) {
    const choices = matches.map(({ index, session }) => index + '. ' + sessionLabel(session));
    throw new AmbiguousSession(sessions, choices);
  }
  return matches[0]?.session.sessionId;
}

export interface SessionOptions extends Pick<RuntimeOptions, 'workspace' | 'tools' | 'onEvent' | 'requestApproval'> {
  defaultModel: string;
  createModel: (name: string) => ModelClient;
  initial?: ReturnType<typeof prepareResume>;
}

type CommandResult = string | { resumed: boolean } | { exit: true };

const approvalUsage = '/approval [' + approvalLevels.join('|') + ']';
const help = [
  '/sessions  列出会话    /resume <序号|名称|ID前缀>  恢复会话',
  '/new  新建会话    /rename <名称>  重命名当前会话',
  '/trace [n]  最近的工具尝试（默认 20 条）',
  '/experience [list|clear]  查看或清空经验库，简写 /exp',
  approvalUsage + '  查看或设置审批级别',
  '/help  查看帮助    /exit  退出',
  '用 // 开头发送以 / 开头的原文    Ctrl+C 中断回合或退出',
].join('\n');

export function createSessionCommands({ createModel, defaultModel, initial, workspace, ...hooks }: SessionOptions) {
  function open(prepared?: ReturnType<typeof prepareResume>, current?: Runtime) {
    if (current) loadRuntimePolicy(workspace);
    const modelName = prepared?.model ?? defaultModel;
    const options = { ...hooks, model: createModel(modelName) };
    current?.close();
    return prepared ? prepared.open(options) : new Runtime({ ...options, workspace, modelName });
  }

  let runtime = open(initial);
  let listed: SessionLabel[] | undefined;

  function switchTo(prepared?: ReturnType<typeof prepareResume>) {
    runtime = open(prepared, runtime);
    listed = undefined;
    return { resumed: !!prepared };
  }

  async function execute({ command, args }: Command): Promise<CommandResult> {
    try {
      switch (command) {
        case '/sessions': {
          if (args) return '用法：/sessions';
          const sessions = listSessions(workspace);
          if (sessions.length) listed = sessions;
          return formatSessionList(sessions, runtime.state.sessionId);
        }
        case '/resume': {
          if (!args) return '用法：/resume <序号|名称|ID前缀>';
          const sessions = listed && sessionIndex.test(args) ? listed : listSessions(workspace);
          const id = resolveSession(sessions, args);
          if (!id) return '找不到会话，请用 /sessions 查看';
          if (id === runtime.state.sessionId) return '已在当前会话 ' + sessionLabel(runtime.state);
          return switchTo(prepareResume(workspace, id));
        }
        case '/new':
          if (args) return '用法：/new';
          return switchTo();
        case '/rename':
          if (!args) return '用法：/rename <名称>';
          runtime.renameSession(args);
          return '会话已重命名为 ' + sessionLabel(runtime.state);
        case '/trace': {
          const count = args ? Number(args) : 20;
          if (args && (!/^[1-9]\d*$/.test(args) || !Number.isSafeInteger(count))) return '用法：/trace [正整数]';
          const attempts = await readTrace(workspace, runtime.state.sessionId);
          return attempts.length ? formatTrace(attempts.slice(-count)) : '当前会话暂无轨迹记录';
        }
        case '/exp':
        case '/experience':
          if (!args || args === 'list') return formatExperiences(listExperiences(workspace));
          if (args !== 'clear') return '用法：/experience [list|clear]';
          clearExperiences(workspace);
          return '已清空经验库';
        case '/approval': {
          if (!args) return '当前审批级别：' + runtime.getApprovalLevel() + '\n' + approvalUsage;
          const level = approvalLevels.find(option => option === args);
          if (!level) return '用法：' + approvalUsage;
          runtime.setApprovalLevel(level);
          return '审批级别已改为 ' + level;
        }
        case '/help':
          return args ? '用法：/help' : help;
        case '/exit':
          if (args) return '用法：/exit';
          runtime.close();
          return { exit: true };
        default:
          return '未知命令 ' + command + '，输入 /help 查看用法';
      }
    } catch (error) {
      if (error instanceof AmbiguousSession) listed = error.sessions;
      return '错误：' + stripVTControlCharacters(error instanceof Error ? error.message : String(error));
    }
  }

  return { get runtime() { return runtime; }, execute };
}
