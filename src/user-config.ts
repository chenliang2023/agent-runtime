import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { themeNames, thinkingLevels, type ThemeName, type ThinkingLevel } from './domain.js';

export interface EndpointConfig {
  id: string;
  name: string;
  baseURL: string;
  models: string[];
  defaultModel: string;
  sendReasoningEffort: boolean;
}

export interface UserSettings {
  activeEndpoint?: string;
  activeModel?: string;
  thinking: ThinkingLevel;
  theme: ThemeName;
  endpoints: EndpointConfig[];
}

export interface UserConfigOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ResolvedModelTarget {
  endpointId: string;
  endpointName: string;
  baseURL: string;
  apiKey?: string;
  rawApiKey?: string;
  maskedKey: string;
  model: string;
  models: string[];
  thinking: ThinkingLevel;
  sendReasoningEffort: boolean;
  source: 'endpoint' | 'env';
  configDir: string;
}

export interface EndpointUpsertInput {
  id?: string;
  name: string;
  baseURL: string;
  apiKey?: string;
  defaultModel?: string;
  models?: string[];
  sendReasoningEffort?: boolean;
  activate?: boolean;
}

export interface ConnectivityResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  models?: string[];
}

const DEFAULT_BASE_URL = 'https://api.deepseek.com';
const DEFAULT_MODELS = ['deepseek-chat', 'deepseek-reasoner'];
const ENV_REF = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

export function getUserConfigDir(options: UserConfigOptions = {}): string {
  const env = options.env ?? process.env;
  const custom = options.homeDir ?? env.AGENT_RUNTIME_HOME?.trim();
  return custom || join(homedir(), '.agent-runtime');
}

function settingsPath(options?: UserConfigOptions) {
  return join(getUserConfigDir(options), 'endpoints.json');
}

function credentialsPath(options?: UserConfigOptions) {
  return join(getUserConfigDir(options), 'credentials.json');
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('baseURL 不能为空');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('无效的 baseURL，请使用 http:// 或 https:// 开头的完整地址');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('baseURL 仅支持 http:// 或 https:// 协议');
  }
  let pathname = parsed.pathname.replace(/\/+$/, '');
  pathname = pathname.replace(/\/chat\/completions$/i, '');
  const base = parsed.origin + pathname;
  return base.replace(/\/+$/, '');
}

export function slugifyEndpointId(name: string): string {
  const cleaned = name.trim().toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_\u4e00-\u9fff-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!cleaned) throw new Error('端点名称不能为空');
  return cleaned;
}

export function resolveApiKey(raw: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const ref = ENV_REF.exec(trimmed);
  if (ref) return env[ref[1]]?.trim() || undefined;
  return trimmed;
}

export function maskApiKey(raw: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  if (!raw?.trim()) return '未设置';
  const trimmed = raw.trim();
  const ref = ENV_REF.exec(trimmed);
  if (ref) {
    return env[ref[1]]?.trim() ? `${trimmed} (已解析)` : `${trimmed} (未设置)`;
  }
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

export function isThinkingLevel(value: string): value is ThinkingLevel {
  return (thinkingLevels as readonly string[]).includes(value);
}

export function isThemeName(value: string): value is ThemeName {
  return (themeNames as readonly string[]).includes(value);
}

export function nextThinkingLevel(current: ThinkingLevel): ThinkingLevel {
  const index = thinkingLevels.indexOf(current);
  return thinkingLevels[(index + 1) % thinkingLevels.length];
}

export function parseModelSpec(raw: string): { model: string; thinking?: ThinkingLevel } {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('模型名称不能为空');
  const hash = trimmed.lastIndexOf('#');
  if (hash < 0) return { model: trimmed };
  const model = trimmed.slice(0, hash).trim();
  const suffix = trimmed.slice(hash + 1).trim();
  if (!model) throw new Error('模型名称不能为空');
  if (!isThinkingLevel(suffix)) {
    throw new Error(`无效的思考强度 ${suffix}，可选：${thinkingLevels.join('|')}`);
  }
  return { model, thinking: suffix };
}

function defaultSettings(): UserSettings {
  return { thinking: 'auto', theme: 'christmas', endpoints: [] };
}

function readJsonFile(path: string): unknown {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function writeJsonFile(path: string, value: unknown, secret = false) {
  const dir = join(path, '..');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', {
    encoding: 'utf8',
    ...(secret ? { mode: 0o600 } : {}),
  });
  if (secret) {
    try { chmodSync(path, 0o600); } catch { /* Windows ignores POSIX mode */ }
  }
}

function sanitizeEndpoint(raw: unknown): EndpointConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const item = raw as Record<string, unknown>;
  if (typeof item.name !== 'string' || typeof item.baseURL !== 'string') return undefined;
  try {
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : slugifyEndpointId(item.name);
    const baseURL = normalizeBaseUrl(item.baseURL);
    const models = Array.isArray(item.models)
      ? Array.from(new Set(item.models.filter((m): m is string => typeof m === 'string' && !!m.trim()).map(m => m.trim())))
      : [];
    const defaultModel = typeof item.defaultModel === 'string' && item.defaultModel.trim()
      ? item.defaultModel.trim()
      : (models[0] ?? 'deepseek-chat');
    if (!models.includes(defaultModel)) models.unshift(defaultModel);
    return {
      id,
      name: item.name.trim(),
      baseURL,
      models,
      defaultModel,
      sendReasoningEffort: item.sendReasoningEffort !== false,
    };
  } catch {
    return undefined;
  }
}

export function loadUserSettings(options?: UserConfigOptions): UserSettings {
  const data = readJsonFile(settingsPath(options));
  if (!data || typeof data !== 'object' || Array.isArray(data)) return defaultSettings();
  const obj = data as Record<string, unknown>;
  const endpoints = Array.isArray(obj.endpoints)
    ? obj.endpoints.map(sanitizeEndpoint).filter((item): item is EndpointConfig => !!item)
    : [];
  const activeEndpoint = typeof obj.activeEndpoint === 'string' && endpoints.some(e => e.id === obj.activeEndpoint)
    ? obj.activeEndpoint
    : endpoints[0]?.id;
  const activeModel = typeof obj.activeModel === 'string' && obj.activeModel.trim() ? obj.activeModel.trim() : undefined;
  const thinking = typeof obj.thinking === 'string' && isThinkingLevel(obj.thinking) ? obj.thinking : 'auto';
  const theme = typeof obj.theme === 'string' && isThemeName(obj.theme) ? obj.theme : 'christmas';
  return { activeEndpoint, activeModel, thinking, theme, endpoints };
}

export function saveUserSettings(settings: UserSettings, options?: UserConfigOptions): UserSettings {
  writeJsonFile(settingsPath(options), settings, false);
  return settings;
}

export function loadCredentials(options?: UserConfigOptions): Record<string, string> {
  const data = readJsonFile(credentialsPath(options));
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (typeof value === 'string' && value.trim()) result[key] = value.trim();
  }
  return result;
}

export function saveCredentials(creds: Record<string, string>, options?: UserConfigOptions) {
  writeJsonFile(credentialsPath(options), creds, true);
}

export function findEndpoint(settings: UserSettings, target: string): EndpointConfig | undefined {
  const query = target.trim().toLowerCase();
  if (!query) return undefined;
  return settings.endpoints.find(ep => ep.id.toLowerCase() === query || ep.name.toLowerCase() === query);
}

export function upsertEndpoint(input: EndpointUpsertInput, options?: UserConfigOptions): { settings: UserSettings; endpoint: EndpointConfig } {
  const settings = loadUserSettings(options);
  const name = input.name.trim();
  if (!name) throw new Error('端点名称不能为空');
  const id = input.id?.trim() || slugifyEndpointId(name);
  const baseURL = normalizeBaseUrl(input.baseURL);
  const existing = settings.endpoints.find(ep => ep.id === id);
  const defaultModel = input.defaultModel?.trim() || existing?.defaultModel || 'deepseek-chat';
  const models = Array.from(new Set([
    defaultModel,
    ...(input.models ?? existing?.models ?? []),
  ].map(m => m.trim()).filter(Boolean)));
  const endpoint: EndpointConfig = {
    id,
    name,
    baseURL,
    models,
    defaultModel,
    sendReasoningEffort: input.sendReasoningEffort ?? existing?.sendReasoningEffort ?? true,
  };
  const nextEndpoints = existing
    ? settings.endpoints.map(ep => ep.id === id ? endpoint : ep)
    : [...settings.endpoints, endpoint];
  const activate = input.activate ?? !settings.activeEndpoint;
  const next: UserSettings = {
    ...settings,
    endpoints: nextEndpoints,
    activeEndpoint: activate ? id : settings.activeEndpoint,
    activeModel: activate ? endpoint.defaultModel : settings.activeModel,
  };
  saveUserSettings(next, options);
  if (input.apiKey !== undefined) {
    const creds = loadCredentials(options);
    if (input.apiKey.trim()) creds[id] = input.apiKey.trim();
    else delete creds[id];
    saveCredentials(creds, options);
  }
  return { settings: next, endpoint };
}

function resolveEditableEndpoint(target: string | undefined, options?: UserConfigOptions) {
  const settings = loadUserSettings(options);
  const endpoint = target ? findEndpoint(settings, target) : settings.endpoints.find(e => e.id === settings.activeEndpoint);
  if (!endpoint) throw new Error('未找到可更新的端点，请先用 /endpoint 新增端点');
  return { settings, endpoint };
}

function mutateEndpoint(
  target: string | undefined,
  transform: (endpoint: EndpointConfig) => EndpointConfig,
  options?: UserConfigOptions,
): EndpointConfig {
  const { settings, endpoint } = resolveEditableEndpoint(target, options);
  const updated = transform(endpoint);
  saveUserSettings({
    ...settings,
    endpoints: settings.endpoints.map(ep => ep.id === endpoint.id ? updated : ep),
  }, options);
  return updated;
}

export function updateEndpointUrl(target: string | undefined, rawUrl: string, options?: UserConfigOptions): EndpointConfig {
  const baseURL = normalizeBaseUrl(rawUrl);
  return mutateEndpoint(target, ep => ({ ...ep, baseURL }), options);
}

export function updateEndpointApiKey(target: string | undefined, apiKey: string, options?: UserConfigOptions): EndpointConfig {
  const { endpoint } = resolveEditableEndpoint(target, options);
  const trimmed = apiKey.trim();
  if (!trimmed) throw new Error('API Key 不能为空');
  const creds = loadCredentials(options);
  creds[endpoint.id] = trimmed;
  saveCredentials(creds, options);
  return endpoint;
}

export function updateEndpointModels(
  target: string | undefined, models: string[], options?: UserConfigOptions,
): EndpointConfig {
  const cleaned = Array.from(new Set(models.map(m => m.trim()).filter(Boolean)));
  if (!cleaned.length) throw new Error('模型列表不能为空');
  return mutateEndpoint(target, ep => ({
    ...ep,
    models: cleaned,
    defaultModel: cleaned.includes(ep.defaultModel) ? ep.defaultModel : cleaned[0],
  }), options);
}

export function mergeEndpointModels(
  target: string | undefined, discovered: string[], options?: UserConfigOptions,
): EndpointConfig | undefined {
  if (!discovered.length) return undefined;
  try {
    return mutateEndpoint(target, ep => {
      const merged = Array.from(new Set([...ep.models, ...discovered.slice(0, 30)]));
      return { ...ep, models: merged };
    }, options);
  } catch {
    return undefined;
  }
}

export function updateEndpointReasoningParam(
  target: string | undefined, enabled: boolean, options?: UserConfigOptions,
): EndpointConfig {
  return mutateEndpoint(target, ep => ({ ...ep, sendReasoningEffort: enabled }), options);
}

export function setActiveEndpoint(target: string, options?: UserConfigOptions): { settings: UserSettings; endpoint: EndpointConfig } {
  const settings = loadUserSettings(options);
  const endpoint = findEndpoint(settings, target);
  if (!endpoint) throw new Error('找不到端点：' + target);
  const next: UserSettings = {
    ...settings,
    activeEndpoint: endpoint.id,
    activeModel: endpoint.defaultModel,
  };
  saveUserSettings(next, options);
  return { settings: next, endpoint };
}

export function deleteEndpoint(target: string, options?: UserConfigOptions): { settings: UserSettings; removed: EndpointConfig } {
  const settings = loadUserSettings(options);
  const removed = findEndpoint(settings, target);
  if (!removed) throw new Error('找不到端点：' + target);
  const endpoints = settings.endpoints.filter(ep => ep.id !== removed.id);
  const activeEndpoint = settings.activeEndpoint === removed.id ? endpoints[0]?.id : settings.activeEndpoint;
  const nextActive = endpoints.find(ep => ep.id === activeEndpoint);
  const next: UserSettings = {
    ...settings,
    endpoints,
    activeEndpoint,
    activeModel: settings.activeEndpoint === removed.id ? nextActive?.defaultModel : settings.activeModel,
  };
  saveUserSettings(next, options);
  const creds = loadCredentials(options);
  if (removed.id in creds) {
    delete creds[removed.id];
    saveCredentials(creds, options);
  }
  return { settings: next, removed };
}

export function setActiveModel(modelSpec: string, options?: UserConfigOptions): {
  settings: UserSettings;
  model: string;
  thinking?: ThinkingLevel;
} {
  const parsed = parseModelSpec(modelSpec);
  const settings = loadUserSettings(options);
  const endpoints = settings.endpoints.map(ep => {
    if (ep.id !== settings.activeEndpoint) return ep;
    const models = ep.models.includes(parsed.model) ? ep.models : [...ep.models, parsed.model];
    return { ...ep, models, defaultModel: parsed.model };
  });
  const next: UserSettings = {
    ...settings,
    endpoints,
    activeModel: parsed.model,
    ...(parsed.thinking ? { thinking: parsed.thinking } : {}),
  };
  saveUserSettings(next, options);
  return { settings: next, ...parsed };
}

export function setThinkingPreference(level: ThinkingLevel, options?: UserConfigOptions): UserSettings {
  if (!isThinkingLevel(level)) throw new Error(`无效的思考强度：${level}`);
  const settings = loadUserSettings(options);
  return saveUserSettings({ ...settings, thinking: level }, options);
}

export function setThemePreference(theme: ThemeName, options?: UserConfigOptions): UserSettings {
  if (!isThemeName(theme)) throw new Error(`无效的主题：${theme}`);
  const settings = loadUserSettings(options);
  return saveUserSettings({ ...settings, theme }, options);
}

export function resolveActiveTarget(
  options: UserConfigOptions & { modelOverride?: string } = {},
): ResolvedModelTarget {
  const env = options.env ?? process.env;
  const configDir = getUserConfigDir(options);
  const settings = loadUserSettings(options);
  const active = settings.activeEndpoint
    ? settings.endpoints.find(ep => ep.id === settings.activeEndpoint)
    : undefined;

  if (active) {
    const creds = loadCredentials(options);
    const rawApiKey = creds[active.id];
    const apiKey = resolveApiKey(rawApiKey, env);
    const model = options.modelOverride ?? settings.activeModel ?? active.defaultModel;
    return {
      endpointId: active.id,
      endpointName: active.name,
      baseURL: active.baseURL,
      apiKey,
      rawApiKey,
      maskedKey: maskApiKey(rawApiKey, env),
      model,
      models: active.models.includes(model) ? active.models : [model, ...active.models],
      thinking: settings.thinking,
      sendReasoningEffort: active.sendReasoningEffort,
      source: 'endpoint',
      configDir,
    };
  }

  const rawApiKey = env.DEEPSEEK_API_KEY?.trim() ? '${DEEPSEEK_API_KEY}' : undefined;
  const apiKey = env.DEEPSEEK_API_KEY?.trim() || undefined;
  const baseURL = normalizeBaseUrl(env.DEEPSEEK_BASE_URL?.trim() || DEFAULT_BASE_URL);
  const model = options.modelOverride ?? settings.activeModel ?? (env.DEEPSEEK_MODEL?.trim() || 'deepseek-chat');
  const models = DEFAULT_MODELS.includes(model) ? [...DEFAULT_MODELS] : [model, ...DEFAULT_MODELS];
  return {
    endpointId: 'env',
    endpointName: '环境变量 (DeepSeek)',
    baseURL,
    apiKey,
    rawApiKey,
    maskedKey: apiKey ? maskApiKey(apiKey, env) : '未设置',
    model,
    models,
    thinking: settings.thinking,
    sendReasoningEffort: true,
    source: 'env',
    configDir,
  };
}

export async function testEndpointConnection(
  target: { baseURL: string; apiKey?: string; model?: string },
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<ConnectivityResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const baseURL = normalizeBaseUrl(target.baseURL);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (target.apiKey?.trim()) headers.Authorization = 'Bearer ' + target.apiKey.trim();

  const start = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const modelsRes = await fetchImpl(baseURL + '/models', {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    const latencyMs = Math.round(performance.now() - start);
    if (modelsRes.ok) {
      let models: string[] | undefined;
      try {
        const body = await modelsRes.json() as { data?: Array<{ id?: string }> };
        if (Array.isArray(body?.data)) {
          models = body.data.map(item => item?.id).filter((id): id is string => typeof id === 'string' && !!id);
        }
      } catch { /* non-JSON body still counts as reachable */ }
      const detail = models?.length ? `连接成功（发现 ${models.length} 个模型）` : '连接成功';
      return { ok: true, latencyMs, message: detail, models };
    }
    if (modelsRes.status === 404 || modelsRes.status === 405) {
      const chatRes = await fetchImpl(baseURL + '/chat/completions', {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: target.model || 'deepseek-chat',
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
        }),
      });
      const chatLatency = Math.round(performance.now() - start);
      if (chatRes.ok) return { ok: true, latencyMs: chatLatency, message: '连接成功（/chat/completions 可用）' };
      return { ok: false, latencyMs: chatLatency, message: `连接失败：HTTP ${chatRes.status}` };
    }
    return { ok: false, latencyMs, message: `连接失败：HTTP ${modelsRes.status}` };
  } catch (error) {
    const latencyMs = Math.round(performance.now() - start);
    if (controller.signal.aborted) {
      return { ok: false, latencyMs, message: `连接超时（>${timeoutMs} ms）` };
    }
    return {
      ok: false,
      latencyMs,
      message: '连接失败：' + (error instanceof Error ? error.message : String(error)),
    };
  } finally {
    clearTimeout(timer);
  }
}
