import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { approvalLevels, defaultPolicy, type RuntimePolicy } from './domain.js';

interface PolicyOptions {
  env?: NodeJS.ProcessEnv;
  overrides?: Partial<RuntimePolicy>;
}

function readConfig(path: string): Partial<RuntimePolicy> {
  if (!existsSync(path)) return {};
  const source = readFileSync(path, 'utf8');
  let config;
  try {
    config = JSON.parse(source);
  } catch {
    throw new Error(path + ' 需要有效的 JSON');
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(path + ' 需要 JSON 对象');
  }
  return config;
}

export function loadRuntimePolicy(workspace: string, options: PolicyOptions = {}): RuntimePolicy {
  const env = options.env ?? process.env;
  const file = readConfig(join(workspace, '.agent', 'config.json'));
  const environment: Record<string, string | number> = {};
  for (const key of Object.keys(defaultPolicy)) {
    const value = env['AGENT_' + key.replace(/[A-Z]/g, '_$&').toUpperCase()];
    if (value !== undefined) environment[key] = key === 'approvalLevel' || !value.trim() ? value : Number(value);
  }
  const overrides = Object.fromEntries(Object.entries(options.overrides ?? {}).filter(([, value]) => value !== undefined));
  const policy = { ...defaultPolicy, ...file, ...environment, ...overrides };
  for (const [key, value] of Object.entries(policy)) {
    if (!Object.hasOwn(defaultPolicy, key)) throw new Error('未知配置项 ' + key);
    // Programmatic callers can force compression or disable injection with zero.
    if (overrides[key] === 0 && ['pruneWatermark', 'compactionWatermark', 'maxInjectedExperiences'].includes(key)) continue;
    if (key === 'approvalLevel') {
      if (!approvalLevels.some(level => level === value)) {
        throw new Error('无效的 approvalLevel');
      }
    } else if (key === 'pruneWatermark' || key === 'compactionWatermark') {
      if (typeof value !== 'number' || !(value > 0 && value <= 1)) {
        throw new Error(key + ' 必须大于 0 且不超过 1');
      }
    } else if (key === 'maxStepsPerTurn') {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new Error('maxStepsPerTurn 必须是非负安全整数');
      }
    } else if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
      throw new Error(key + ' 必须是正整数');
    }
  }
  if (policy.toolTimeoutMs > 2_147_483_647) throw new Error('toolTimeoutMs 超出计时器范围');
  if (policy.outputReserveTokens >= policy.windowTokens) {
    throw new Error('outputReserveTokens 必须小于 windowTokens');
  }
  if (policy.compactionWatermark !== 0 && policy.pruneWatermark >= policy.compactionWatermark) {
    throw new Error('pruneWatermark 必须小于 compactionWatermark');
  }
  return policy;
}

export interface Watermark {
  ratio: number;
  level: 'normal' | 'prune' | 'compaction';
}

export function computeWatermark(tokens: number, policy: RuntimePolicy): Watermark {
  const ratio = tokens / (policy.windowTokens - policy.outputReserveTokens);
  if (ratio >= policy.compactionWatermark) return { ratio, level: 'compaction' };
  if (ratio >= policy.pruneWatermark) return { ratio, level: 'prune' };
  return { ratio, level: 'normal' };
}
