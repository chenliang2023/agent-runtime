import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import {
  deleteEndpoint,
  loadCredentials,
  loadUserSettings,
  maskApiKey,
  nextThinkingLevel,
  normalizeBaseUrl,
  parseModelSpec,
  resolveActiveTarget,
  resolveApiKey,
  setActiveEndpoint,
  setActiveModel,
  setThemePreference,
  setThinkingPreference,
  testEndpointConnection,
  updateEndpointApiKey,
  updateEndpointReasoningParam,
  updateEndpointUrl,
  upsertEndpoint,
} from '../src/user-config.js';

async function tempHome() {
  const homeDir = await mkdtemp(join(tmpdir(), 'agent-user-config-'));
  onTestFinished(() => rm(homeDir, { recursive: true, force: true }));
  return homeDir;
}

test('normalizeBaseUrl trims trailing slashes and accidental /chat/completions suffix', () => {
  expect(normalizeBaseUrl('https://relay.example.com/v1/')).toBe('https://relay.example.com/v1');
  expect(normalizeBaseUrl('https://relay.example.com/v1/chat/completions/')).toBe('https://relay.example.com/v1');
  expect(normalizeBaseUrl('http://localhost:11434/v1/chat/completions')).toBe('http://localhost:11434/v1');
  expect(() => normalizeBaseUrl('')).toThrow(/baseURL/);
  expect(() => normalizeBaseUrl('ftp://bad.example.com')).toThrow(/http/);
  expect(() => normalizeBaseUrl('not-a-url')).toThrow(/无效/);
});

test('API key resolution supports env refs and masking never leaks raw secrets', () => {
  const env = { MY_RELAY_KEY: 'sk-live-secret-987654' };
  expect(resolveApiKey('${MY_RELAY_KEY}', env)).toBe('sk-live-secret-987654');
  expect(resolveApiKey('${MISSING_KEY}', env)).toBeUndefined();
  expect(resolveApiKey('sk-direct-12345678', env)).toBe('sk-direct-12345678');

  expect(maskApiKey('${MY_RELAY_KEY}', env)).toBe('${MY_RELAY_KEY} (已解析)');
  expect(maskApiKey('${MISSING_KEY}', env)).toBe('${MISSING_KEY} (未设置)');
  expect(maskApiKey('sk-direct-12345678', env)).toBe('sk-d****5678');
  expect(maskApiKey('short', env)).toBe('****');
  expect(maskApiKey(undefined, env)).toBe('未设置');
});

test('parseModelSpec handles bare models, model#thinking shortcuts, and rejects invalid efforts', () => {
  expect(parseModelSpec('deepseek-chat')).toEqual({ model: 'deepseek-chat' });
  expect(parseModelSpec('claude-sonnet-4#high')).toEqual({ model: 'claude-sonnet-4', thinking: 'high' });
  expect(parseModelSpec('o3-mini#xhigh')).toEqual({ model: 'o3-mini', thinking: 'xhigh' });
  expect(() => parseModelSpec('gpt-4o#ultra')).toThrow(/无效的思考强度/);
  expect(() => parseModelSpec('#high')).toThrow(/模型名称不能为空/);
});

test('default settings use christmas theme, auto thinking, and fall back to env variables when unconfigured', async () => {
  const homeDir = await tempHome();
  const env = {
    DEEPSEEK_API_KEY: 'sk-env-secret-4321',
    DEEPSEEK_BASE_URL: 'https://api.deepseek.com/',
    DEEPSEEK_MODEL: 'deepseek-reasoner',
  };
  const settings = loadUserSettings({ homeDir, env });
  expect(settings).toEqual({ thinking: 'auto', theme: 'christmas', endpoints: [] });

  const target = resolveActiveTarget({ homeDir, env });
  expect(target.source).toBe('env');
  expect(target.baseURL).toBe('https://api.deepseek.com');
  expect(target.apiKey).toBe('sk-env-secret-4321');
  expect(target.maskedKey).toBe('sk-e****4321');
  expect(target.model).toBe('deepseek-reasoner');
  expect(target.thinking).toBe('auto');
});

test('endpoints and credentials persist separately in user config dir with full CRUD and global preferences', async () => {
  const homeDir = await tempHome();
  const opts = { homeDir, env: { RELAY_TOKEN: 'sk-from-env-7777' } };

  const { endpoint: ep1 } = upsertEndpoint({
    name: 'My Relay',
    baseURL: 'https://relay.example.com/v1/chat/completions',
    apiKey: 'sk-relay-secret-1111',
    defaultModel: 'claude-sonnet-4',
    models: ['claude-sonnet-4', 'gpt-4o'],
  }, opts);
  expect(ep1.id).toBe('my-relay');
  expect(ep1.baseURL).toBe('https://relay.example.com/v1');

  // Secrets live only in credentials.json, never in endpoints.json.
  const endpointsRaw = readFileSync(join(homeDir, 'endpoints.json'), 'utf8');
  const credsRaw = readFileSync(join(homeDir, 'credentials.json'), 'utf8');
  expect(endpointsRaw).not.toContain('sk-relay-secret-1111');
  expect(credsRaw).toContain('sk-relay-secret-1111');

  upsertEndpoint({
    name: 'Env Relay',
    baseURL: 'https://env-relay.example.com/v1',
    apiKey: '${RELAY_TOKEN}',
    defaultModel: 'deepseek-reasoner',
    activate: false,
  }, opts);

  setThinkingPreference('high', opts);
  setThemePreference('classic', opts);
  setActiveModel('o3-mini#xhigh', opts);

  let target = resolveActiveTarget(opts);
  expect(target.source).toBe('endpoint');
  expect(target.endpointId).toBe('my-relay');
  expect(target.model).toBe('o3-mini');
  expect(target.models).toContain('o3-mini');
  expect(target.thinking).toBe('xhigh');
  expect(loadUserSettings(opts).theme).toBe('classic');

  setActiveEndpoint('Env Relay', opts);
  target = resolveActiveTarget(opts);
  expect(target.endpointId).toBe('env-relay');
  expect(target.apiKey).toBe('sk-from-env-7777');
  expect(target.maskedKey).toBe('${RELAY_TOKEN} (已解析)');

  updateEndpointUrl('env-relay', 'https://new-relay.example.com/v2/', opts);
  updateEndpointApiKey('env-relay', 'sk-updated-9999', opts);
  updateEndpointReasoningParam('env-relay', false, opts);
  target = resolveActiveTarget(opts);
  expect(target.baseURL).toBe('https://new-relay.example.com/v2');
  expect(target.apiKey).toBe('sk-updated-9999');
  expect(target.sendReasoningEffort).toBe(false);

  deleteEndpoint('env-relay', opts);
  expect(loadCredentials(opts)['env-relay']).toBeUndefined();
  expect(loadUserSettings(opts).activeEndpoint).toBe('my-relay');
  expect(existsSync(join(homeDir, 'endpoints.json'))).toBe(true);
});

test('nextThinkingLevel cycles through all six levels in order', () => {
  expect(nextThinkingLevel('auto')).toBe('off');
  expect(nextThinkingLevel('off')).toBe('low');
  expect(nextThinkingLevel('low')).toBe('medium');
  expect(nextThinkingLevel('medium')).toBe('high');
  expect(nextThinkingLevel('high')).toBe('xhigh');
  expect(nextThinkingLevel('xhigh')).toBe('auto');
});

test('testEndpointConnection checks /models and falls back to /chat/completions on 404', async () => {
  const modelsOk = await testEndpointConnection(
    { baseURL: 'https://relay.example.com/v1', apiKey: 'sk-test' },
    {
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe('https://relay.example.com/v1/models');
        expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
        return new Response(JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }] }), { status: 200 });
      },
    },
  );
  expect(modelsOk.ok).toBe(true);
  expect(modelsOk.models).toEqual(['m1', 'm2']);
  expect(modelsOk.message).toContain('2 个模型');

  const calls: string[] = [];
  const fallbackOk = await testEndpointConnection(
    { baseURL: 'https://relay.example.com/v1', apiKey: 'sk-test', model: 'm1' },
    {
      fetchImpl: async (url) => {
        calls.push(String(url));
        if (String(url).endsWith('/models')) return new Response('', { status: 404 });
        return new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
      },
    },
  );
  expect(calls).toEqual(['https://relay.example.com/v1/models', 'https://relay.example.com/v1/chat/completions']);
  expect(fallbackOk.ok).toBe(true);

  const authFail = await testEndpointConnection(
    { baseURL: 'https://relay.example.com/v1', apiKey: 'bad' },
    { fetchImpl: async () => new Response('', { status: 401 }) },
  );
  expect(authFail.ok).toBe(false);
  expect(authFail.message).toContain('401');
});
