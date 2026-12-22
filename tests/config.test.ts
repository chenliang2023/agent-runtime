import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { loadRuntimePolicy } from '../src/config.js';
import { defaultPolicy } from '../src/domain.js';
import { formatStatus } from '../src/render/events.js';
import { Runtime } from '../src/runtime/index.js';
import { ToolRegistry } from '../src/tools/registry.js';

async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), 'agent-policy-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, '.agent'));
  return dir;
}

test('policy combines defaults, workspace, environment and overrides in order', async () => {
  const dir = await workspace();
  expect(loadRuntimePolicy(dir, { env: {} })).toEqual({
    ...defaultPolicy, toolTimeoutMs: 30_000, traceMaxBytes: 1_048_576, traceMaxFiles: 5,
  });
  await writeFile(join(dir, '.agent/config.json'), JSON.stringify({
    windowTokens: 400, approvalLevel: 'ask', traceMaxFiles: 8, outputReserveTokens: 100,
    pruneWatermark: 0.1, compactionWatermark: 0.5,
  }));
  const env = { AGENT_APPROVAL_LEVEL: 'read-only', AGENT_TRACE_MAX_FILES: '3', AGENT_TOOL_TIMEOUT_MS: '15' };
  expect(loadRuntimePolicy(dir, { env, overrides: { traceMaxFiles: 2 } })).toMatchObject({
    windowTokens: 400, approvalLevel: 'read-only', traceMaxFiles: 2, toolTimeoutMs: 15, keepTurns: 3,
  });
  const runtime = new Runtime({
    workspace: dir, policy: { windowTokens: 500 }, tools: new ToolRegistry(),
    model: { decide: async () => ({ content: 'ok' }) }, onEvent: () => {},
  });
  expect(runtime.policy.traceMaxFiles).toBe(8);
  expect(runtime.watermarkStatus(39).level).toBe('normal');
  expect(runtime.watermarkStatus(40)).toMatchObject({ level: 'prune', ratio: 0.1 });
  expect(runtime.watermarkStatus(200).level).toBe('compaction');
  expect(formatStatus('model', 1, undefined, runtime.watermarkStatus(40))).toMatch(/10%.*微压缩/);
});

test('maxStepsPerTurn defaults to unlimited and accepts zero or a positive cap at each layer', async () => {
  const dir = await workspace();
  expect(loadRuntimePolicy(dir, { env: {} }).maxStepsPerTurn).toBe(0);
  for (const [maxStepsPerTurn, envLimit] of [[0, 15], [15, 0]]) {
    await writeFile(join(dir, '.agent/config.json'), JSON.stringify({ maxStepsPerTurn }));
    expect(loadRuntimePolicy(dir, { env: {} }).maxStepsPerTurn).toBe(maxStepsPerTurn);
    const env = { AGENT_MAX_STEPS_PER_TURN: String(envLimit) };
    expect(loadRuntimePolicy(dir, { env }).maxStepsPerTurn).toBe(envLimit);
    expect(loadRuntimePolicy(dir, { env, overrides: { maxStepsPerTurn } }).maxStepsPerTurn).toBe(maxStepsPerTurn);
  }
});

test('maxStepsPerTurn rejects invalid numbers, JSON strings and blank environment values', async () => {
  const dir = await workspace();
  const path = join(dir, '.agent/config.json');
  await writeFile(path, '{"maxStepsPerTurn":"0"}');
  expect(() => loadRuntimePolicy(dir, { env: {} })).toThrow(/maxStepsPerTurn/);
  for (const maxStepsPerTurn of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await writeFile(path, JSON.stringify({ maxStepsPerTurn }));
    expect(() => loadRuntimePolicy(dir, { env: {} })).toThrow(/maxStepsPerTurn/);
  }
  await writeFile(path, '{}');
  for (const maxStepsPerTurn of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
    expect(() => loadRuntimePolicy(dir, { overrides: { maxStepsPerTurn } })).toThrow(/maxStepsPerTurn/);
  }
  for (const value of ['-1', '1.5', '9007199254740992', 'no', '', '   ']) {
    const env = { AGENT_MAX_STEPS_PER_TURN: value };
    expect(() => loadRuntimePolicy(dir, { env })).toThrow(/maxStepsPerTurn/);
  }
});

test('undefined overrides preserve values from earlier policy layers', async () => {
  const dir = await workspace();
  await writeFile(join(dir, '.agent/config.json'), '{"traceMaxFiles":8}');
  const policy = loadRuntimePolicy(dir, {
    env: { AGENT_WINDOW_TOKENS: '16000' },
    overrides: { windowTokens: undefined, traceMaxFiles: undefined, approvalLevel: undefined, keepTurns: 5 },
  });
  expect(policy).toMatchObject({ windowTokens: 16000, traceMaxFiles: 8, approvalLevel: 'ask', keepTurns: 5 });
});

test('configuration rejects invalid JSON, keys, values and inconsistent thresholds', async () => {
  const dir = await workspace();
  const path = join(dir, '.agent/config.json');
  for (const invalid of ['{', '[]', 'null', '{"typo":1}', '{"keepTurns":"2"}']) {
    await writeFile(path, invalid);
    expect(() => loadRuntimePolicy(dir)).toThrow(/config.json|typo|keepTurns/);
  }
  await writeFile(path, '{}');
  for (const env of [
    { AGENT_APPROVAL_LEVEL: 'yes' }, { AGENT_TRACE_MAX_BYTES: '1.5' }, { AGENT_TRACE_MAX_FILES: '0' },
    { AGENT_TOOL_TIMEOUT_MS: 'no' }, { AGENT_PRUNE_WATERMARK: '0' }, { AGENT_COMPACTION_WATERMARK: '1.1' },
    { AGENT_MAX_RETRIES_PER_SESSION: '-1' }, { AGENT_DEFAULT_OUTPUT_BUDGET: '' },
  ]) expect(() => loadRuntimePolicy(dir, { env })).toThrow();
  expect(() => loadRuntimePolicy(dir, { overrides: { windowTokens: 8000 } })).toThrow(/outputReserveTokens/);
  expect(() => loadRuntimePolicy(dir, { overrides: { pruneWatermark: 0.75 } })).toThrow(/pruneWatermark/);
});
