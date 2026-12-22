import { on } from 'node:events';
import { watch } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultPolicy, type RuntimePolicy, type ToolCallSummary, type ToolError } from '../domain.js';
import { validateSessionId } from './session.js';

export interface Attempt extends ToolCallSummary {
  sessionId: string;
  attemptId: string;
  requestId?: string;
  turn: number;
  durationMs: number;
  spillPath?: string;
  repairCount: number;
  error?: ToolError;
}

export type TraceRecord = Omit<Attempt, 'repairCount'> & { repairCount?: number };
type TraceLimits = Pick<RuntimePolicy, 'traceMaxBytes' | 'traceMaxFiles'>;
const suffix = '.trace.jsonl';

function missing(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOENT') throw error;
}

async function traceFiles(directory: string, sessionId: string) {
  const base = sessionId + suffix;
  const names = await readdir(directory).catch(missing) ?? [];
  return names.filter(name => name === base ||
    (name.startsWith(base + '.') && /^[1-9]\d*$/.test(name.slice(base.length + 1))))
    .map(name => ({ path: join(directory, name), index: Number(name.slice(base.length + 1)) }))
    .sort((a, b) => b.index - a.index);
}

async function rotate(directory: string, sessionId: string, limit: number) {
  for (const { path, index } of await traceFiles(directory, sessionId)) {
    if (index === 0 && limit <= 1) await truncate(path);
    else if (index + 1 >= limit) await rm(path);
    else await rename(path, join(directory, sessionId + suffix + '.' + (index + 1)));
  }
}

export async function appendTrace(workspace: string, attempt: TraceRecord, limits: TraceLimits = defaultPolicy) {
  validateSessionId(attempt.sessionId);
  const directory = join(workspace, '.agent', 'traces');
  await mkdir(directory, { recursive: true });
  const path = join(directory, attempt.sessionId + suffix);
  const line = JSON.stringify({ ...attempt, repairCount: attempt.repairCount ?? 0 }) + '\n';
  const current = await stat(path).catch(missing);
  if (current && current.size > 0 && current.size + Buffer.byteLength(line) > limits.traceMaxBytes) {
    await rotate(directory, attempt.sessionId, limits.traceMaxFiles);
  }
  await appendFile(path, line);
}

export async function readTrace(workspace: string, sessionId: string): Promise<Attempt[]> {
  validateSessionId(sessionId);
  const attempts: Attempt[] = [];
  const files = await traceFiles(join(workspace, '.agent', 'traces'), sessionId);
  for (const { path } of files) {
    const source = await readFile(path, 'utf8').catch(missing);
    if (!source) continue;
    for (const line of source.split('\n')) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (typeof record?.attemptId !== 'string' || typeof record.toolName !== 'string') continue;
        if (!Number.isInteger(record.turn) || !Number.isFinite(record.durationMs)) continue;
        if (!['success', 'failed', 'interrupted', 'circuit_open'].includes(record.status)) continue;
        attempts.push({ ...record, repairCount: record.repairCount ?? 0 });
      } catch {
        // A partial line may be visible while another process is appending.
      }
    }
  }
  return attempts;
}

export async function* followTrace(workspace: string, sessionId: string, initial: Attempt[], signal: AbortSignal) {
  validateSessionId(sessionId);
  const directory = join(workspace, '.agent', 'traces');
  await mkdir(directory, { recursive: true });
  if (signal.aborted) return;
  const seen = new Set(initial.map(attempt => attempt.attemptId));
  async function* readNew() {
    const added: Attempt[] = [];
    for (const attempt of await readTrace(workspace, sessionId)) {
      if (seen.has(attempt.attemptId)) continue;
      seen.add(attempt.attemptId);
      added.push(attempt);
    }
    if (added.length && !signal.aborted) yield added;
  }

  // Subscribe before catching up. Rotation replaces the file, so watch its directory.
  const watcher = watch(directory, { signal });
  const changes = on(watcher, 'change', { close: ['close'] });
  try {
    yield* readNew();
    for await (const [, filename] of changes) {
      if (signal.aborted) break;
      if (filename && filename !== sessionId + suffix) continue;
      yield* readNew();
    }
  } finally {
    watcher.close();
  }
}

export async function latestTraceSessionId(workspace: string) {
  const directory = join(workspace, '.agent', 'traces');
  let latest: string | undefined;
  let modified = -Infinity;
  for (const name of await readdir(directory).catch(missing) ?? []) {
    if (!name.endsWith(suffix)) continue;
    const info = await stat(join(directory, name)).catch(missing);
    if (info && info.isFile() && info.mtimeMs > modified) {
      latest = name.slice(0, -suffix.length);
      modified = info.mtimeMs;
    }
  }
  return latest;
}
