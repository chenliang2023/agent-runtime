import { stripVTControlCharacters } from 'node:util';
import { approvalLevels, themeNames, thinkingLevels, type ThemeName, type ThinkingLevel } from '../domain.js';
import type { ModelClient } from '../model/index.js';
import { formatStatusReport, formatToolsList } from '../render/events.js';
import { formatExperiences, formatSessionList, sessionLabel, type SessionLabel } from '../render/listings.js';
import { formatTrace } from '../render/trace.js';
import { Runtime, prepareResume, type RuntimeOptions } from '../runtime/index.js';
import { clearExperiences, listExperiences, listSessions, loadRuntimePolicy, readTrace } from '../runtime/queries.js';
import {
  deleteEndpoint,
  findEndpoint,
  loadCredentials,
  loadUserSettings,
  maskApiKey,
  mergeEndpointModels,
  resolveActiveTarget,
  resolveApiKey,
  setActiveEndpoint,
  setActiveModel,
  setThemePreference,
  setThinkingPreference,
  testEndpointConnection,
  updateEndpointApiKey,
  updateEndpointModels,
  updateEndpointReasoningParam,
  updateEndpointUrl,
  upsertEndpoint,
  type EndpointUpsertInput,
  type ResolvedModelTarget,
  type UserConfigOptions,
  type UserSettings,
} from '../user-config.js';
import { formatSlashHelp } from './slash-menu.js';

interface Command {
  command: string;
  args: string;
}

export function parseInput(value: string): Command | { prompt: string } {
  const prompt = value.replace(/\r\n?/g, '\n').trim();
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
  createModelForTarget?: (target: ResolvedModelTarget) => ModelClient;
  initial?: ReturnType<typeof prepareResume>;
  userConfig?: UserConfigOptions;
  fetchImpl?: typeof fetch;
  onSettingsChange?: (settings: UserSettings) => void;
}

export type PanelName = 'endpoint' | 'model' | 'thinking' | 'theme';

export type CommandResult =
  | string
  | { resumed: boolean }
  | { exit: true }
  | { clear: true }
  | { panel: PanelName };

const approvalUsage = '/approval [' + approvalLevels.join('|') + ']';
const thinkingUsage = '/thinking [' + thinkingLevels.join('|') + ']';
const themeUsage = '/theme [' + themeNames.join('|') + ']';
const endpointUsage =
  '用法：/endpoint [list|use <名>|set-url <URL>|set-key <Key>|set-models <m1,m2>|thinking-param <on|off>|test [名]|delete <名>]';

function formatEndpointList(userConfig?: UserConfigOptions): string {
  const settings = loadUserSettings(userConfig);
  const creds = loadCredentials(userConfig);
  const env = userConfig?.env ?? process.env;
  if (!settings.endpoints.length) {
    const fallback = resolveActiveTarget(userConfig);
    return [
      '尚未配置自定义端点，当前使用环境变量回退：',
      `  ${fallback.endpointName} · ${fallback.baseURL} · Key ${fallback.maskedKey} · 默认模型 ${fallback.model}`,
      '输入 /endpoint 打开配置向导添加中转站端点。',
    ].join('\n');
  }
  return settings.endpoints.map((ep, index) => {
    const active = ep.id === settings.activeEndpoint ? ' [当前]' : '';
    const key = maskApiKey(creds[ep.id], env);
    const param = ep.sendReasoningEffort ? '思考参数:开' : '思考参数:关';
    return `${index + 1}. ${ep.name} (${ep.id})${active}\n   ${ep.baseURL} · Key ${key} · 模型 ${ep.defaultModel} (${ep.models.length} 个) · ${param}`;
  }).join('\n');
}

function unreadyClient(reason: string): ModelClient {
  return {
    async decide() {
      throw new Error(reason);
    },
  };
}

export function createSessionCommands({
  createModel,
  createModelForTarget,
  defaultModel,
  initial,
  workspace,
  userConfig,
  fetchImpl,
  onSettingsChange,
  ...hooks
}: SessionOptions) {
  function currentSettings() {
    return loadUserSettings(userConfig);
  }

  function currentTarget(modelOverride?: string): ResolvedModelTarget {
    return resolveActiveTarget({ ...userConfig, modelOverride });
  }

  function buildClient(modelName: string): ModelClient {
    if (createModelForTarget) {
      return createModelForTarget(currentTarget(modelName));
    }
    return createModel(modelName);
  }

  let sessionDefaultModel = defaultModel;

  function open(prepared?: ReturnType<typeof prepareResume>, current?: Runtime) {
    if (current) loadRuntimePolicy(workspace);
    const settings = currentSettings();
    const modelName = prepared?.model ?? sessionDefaultModel;
    const options = { ...hooks, model: buildClient(modelName), thinking: settings.thinking };
    current?.close();
    return prepared ? prepared.open(options) : new Runtime({ ...options, workspace, modelName });
  }

  let runtime = open(initial);
  let listed: SessionLabel[] | undefined;

  /**
   * Applies the active global endpoint/model/thinking target to the live runtime.
   * If the new endpoint is missing a valid API key, swaps in an unready client instead
   * of silently keeping the previous endpoint's client.
   */
  function applyLiveTarget(modelOverride?: string, strict = false): { warning?: string } {
    const settings = currentSettings();
    const target = currentTarget(modelOverride);
    const modelName = modelOverride ?? target.model;
    sessionDefaultModel = modelName;
    runtime.setThinkingLevel(settings.thinking);
    try {
      const client = buildClient(modelName);
      runtime.setModel(client, modelName);
      onSettingsChange?.(settings);
      return {};
    } catch (error) {
      if (strict) throw error;
      const reason = stripVTControlCharacters(error instanceof Error ? error.message : String(error));
      runtime.setModel(unreadyClient(reason), modelName);
      onSettingsChange?.(settings);
      return { warning: reason };
    }
  }

  function switchTo(prepared?: ReturnType<typeof prepareResume>) {
    runtime = open(prepared, runtime);
    listed = undefined;
    return { resumed: !!prepared };
  }

  async function testEndpoint(targetName?: string) {
    const settings = currentSettings();
    const creds = loadCredentials(userConfig);
    const env = userConfig?.env ?? process.env;
    let endpointId: string | undefined;
    let baseURL: string;
    let apiKey: string | undefined;
    let model: string;
    let label: string;

    if (targetName) {
      const ep = findEndpoint(settings, targetName);
      if (!ep) throw new Error('找不到端点：' + targetName);
      endpointId = ep.id;
      baseURL = ep.baseURL;
      apiKey = resolveApiKey(creds[ep.id], env);
      model = ep.defaultModel;
      label = ep.name;
    } else {
      const target = currentTarget();
      endpointId = target.source === 'endpoint' ? target.endpointId : undefined;
      baseURL = target.baseURL;
      apiKey = target.apiKey;
      model = target.model;
      label = target.endpointName;
    }

    const result = await testEndpointConnection({ baseURL, apiKey, model }, { fetchImpl });
    if (result.ok && result.models?.length && endpointId) {
      mergeEndpointModels(endpointId, result.models, userConfig);
      onSettingsChange?.(currentSettings());
    }
    return { ...result, label, baseURL };
  }

  async function handleEndpointCommand(args: string): Promise<CommandResult> {
    if (!args) return { panel: 'endpoint' };
    const [sub, ...rest] = args.split(/\s+/);
    const restText = rest.join(' ').trim();
    switch (sub) {
      case 'list':
        return restText ? endpointUsage : formatEndpointList(userConfig);
      case 'use': {
        if (!restText) return '用法：/endpoint use <端点名或ID>';
        const { endpoint } = setActiveEndpoint(restText, userConfig);
        const { warning } = applyLiveTarget(endpoint.defaultModel);
        return warning
          ? `已切换默认端点为 ${endpoint.name}，但客户端暂未就绪：${warning}`
          : `已切换至端点 ${endpoint.name}（${endpoint.baseURL} · 模型 ${endpoint.defaultModel}），已保存为全局默认`;
      }
      case 'set-url': {
        if (!restText) return '用法：/endpoint set-url <baseURL>';
        const updated = updateEndpointUrl(undefined, restText, userConfig);
        const { warning } = applyLiveTarget();
        return warning
          ? `端点 ${updated.name} 的 baseURL 已更新为 ${updated.baseURL}（注意：${warning}）`
          : `端点 ${updated.name} 的 baseURL 已更新为 ${updated.baseURL}`;
      }
      case 'set-key': {
        if (!restText) return '用法：/endpoint set-key <apiKey或${ENV_VAR}>';
        const updated = updateEndpointApiKey(undefined, restText, userConfig);
        const masked = maskApiKey(restText, userConfig?.env);
        const { warning } = applyLiveTarget();
        return warning
          ? `端点 ${updated.name} 的 API Key 已更新（${masked}），但暂未就绪：${warning}`
          : `端点 ${updated.name} 的 API Key 已更新（${masked}），已隔离保存至用户目录（不落盘到项目仓库）`;
      }
      case 'set-models': {
        if (!restText) return '用法：/endpoint set-models <模型1,模型2,...>';
        const list = restText.split(/[,\s]+/).map(item => item.trim()).filter(Boolean);
        const updated = updateEndpointModels(undefined, list, userConfig);
        applyLiveTarget(updated.defaultModel);
        return `端点 ${updated.name} 的模型列表已更新为：${updated.models.join(', ')}`;
      }
      case 'thinking-param': {
        if (restText !== 'on' && restText !== 'off') return '用法：/endpoint thinking-param <on|off>';
        const updated = updateEndpointReasoningParam(undefined, restText === 'on', userConfig);
        applyLiveTarget();
        return `端点 ${updated.name} 的思考参数透传已${restText === 'on' ? '开启' : '关闭'}`;
      }
      case 'test': {
        const result = await testEndpoint(restText || undefined);
        return `${result.label} (${result.baseURL})：${result.message}（${result.latencyMs} ms）`;
      }
      case 'delete':
      case 'remove': {
        if (!restText) return '用法：/endpoint delete <端点名或ID>';
        const { removed } = deleteEndpoint(restText, userConfig);
        const { warning } = applyLiveTarget();
        return warning
          ? `已删除端点 ${removed.name}（当前配置未就绪：${warning}）`
          : `已删除端点 ${removed.name}`;
      }
      default:
        return endpointUsage;
    }
  }

  async function execute({ command, args }: Command): Promise<CommandResult> {
    try {
      switch (command) {
        case '/endpoint':
        case '/connect':
          return await handleEndpointCommand(args);
        case '/model':
        case '/models': {
          if (!args) return { panel: 'model' };
          if (/\s/.test(args)) return '用法：/model [模型ID[#思考档位]]';
          const { model, thinking } = setActiveModel(args, userConfig);
          const { warning } = applyLiveTarget(model);
          const base = thinking
            ? `模型已切换为 ${model}，思考强度设为 ${thinking}（已保存为全局默认）`
            : `模型已切换为 ${model}（已保存为全局默认）`;
          return warning ? `${base}；注意：${warning}` : base;
        }
        case '/thinking':
        case '/effort': {
          if (!args) return { panel: 'thinking' };
          const level = thinkingLevels.find(option => option === args);
          if (!level) return '用法：' + thinkingUsage;
          const settings = setThinkingPreference(level, userConfig);
          runtime.setThinkingLevel(level);
          onSettingsChange?.(settings);
          return `思考强度已设为 ${level}（已保存为全局默认）`;
        }
        case '/theme': {
          if (!args) return { panel: 'theme' };
          const theme = themeNames.find(option => option === args);
          if (!theme) return '用法：' + themeUsage;
          const settings = setThemePreference(theme, userConfig);
          onSettingsChange?.(settings);
          return `主题已切换为 ${theme === 'christmas' ? '圣诞主题 (christmas)' : '经典深色 (classic)'}（已保存为全局默认）`;
        }
        case '/compact': {
          if (args) return '用法：/compact';
          const result = await runtime.manualCompact();
          if (!result.compacted) return result.message;
          const watermark = runtime.watermarkStatus();
          return `已完成 L3 手动压缩（合并 ${result.turns} 个回合），背景摘要已更新，当前水位 ${Math.round(watermark.ratio * 100)}%`;
        }
        case '/status': {
          if (args) return '用法：/status';
          const settings = currentSettings();
          const target = currentTarget(runtime.state.model);
          return formatStatusReport({
            session: runtime.state,
            target,
            thinking: runtime.getThinkingLevel(),
            theme: settings.theme,
            approval: runtime.getApprovalLevel(),
            watermark: runtime.watermarkStatus(),
            windowTokens: runtime.policy.windowTokens,
            outputReserveTokens: runtime.policy.outputReserveTokens,
            workspace,
          });
        }
        case '/tools':
          if (args) return '用法：/tools';
          return formatToolsList(runtime.getToolDefinitions());
        case '/clear':
          if (args) return '用法：/clear';
          return { clear: true };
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
          return args ? '用法：/help' : formatSlashHelp();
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

  // Helpers exposed for TUI interactive panels & shortcuts (persist + live apply).
  function saveAndApplyEndpoint(input: EndpointUpsertInput) {
    const { endpoint } = upsertEndpoint({ ...input, activate: input.activate ?? true }, userConfig);
    const { warning } = applyLiveTarget(endpoint.defaultModel);
    return { endpoint, warning };
  }

  function activateEndpoint(id: string) {
    const { endpoint } = setActiveEndpoint(id, userConfig);
    const { warning } = applyLiveTarget(endpoint.defaultModel);
    return { endpoint, warning };
  }

  function changeEndpointUrl(id: string, url: string) {
    const endpoint = updateEndpointUrl(id, url, userConfig);
    const { warning } = applyLiveTarget();
    return { endpoint, warning };
  }

  function changeEndpointKey(id: string, key: string) {
    const endpoint = updateEndpointApiKey(id, key, userConfig);
    const { warning } = applyLiveTarget();
    return { endpoint, warning };
  }

  function changeEndpointModels(id: string, models: string[]) {
    const endpoint = updateEndpointModels(id, models, userConfig);
    const { warning } = applyLiveTarget(endpoint.defaultModel);
    return { endpoint, warning };
  }

  function toggleEndpointReasoningParam(id: string) {
    const settings = currentSettings();
    const ep = findEndpoint(settings, id);
    if (!ep) throw new Error('找不到端点：' + id);
    const endpoint = updateEndpointReasoningParam(id, !ep.sendReasoningEffort, userConfig);
    const { warning } = applyLiveTarget();
    return { endpoint, warning };
  }

  function removeEndpointById(id: string) {
    const { removed } = deleteEndpoint(id, userConfig);
    const { warning } = applyLiveTarget();
    return { removed, warning };
  }

  function selectModel(modelSpec: string) {
    const result = setActiveModel(modelSpec, userConfig);
    const { warning } = applyLiveTarget(result.model);
    return { ...result, warning };
  }

  function selectThinking(level: ThinkingLevel) {
    const settings = setThinkingPreference(level, userConfig);
    runtime.setThinkingLevel(level);
    onSettingsChange?.(settings);
    return level;
  }

  function selectTheme(theme: ThemeName) {
    const settings = setThemePreference(theme, userConfig);
    onSettingsChange?.(settings);
    return theme;
  }

  return {
    get runtime() { return runtime; },
    execute,
    getSettings: currentSettings,
    getTarget: () => currentTarget(runtime.state.model),
    saveAndApplyEndpoint,
    activateEndpoint,
    changeEndpointUrl,
    changeEndpointKey,
    changeEndpointModels,
    toggleEndpointReasoningParam,
    removeEndpointById,
    selectModel,
    selectThinking,
    selectTheme,
    testEndpoint,
  };
}
