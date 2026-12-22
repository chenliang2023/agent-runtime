import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { abortable } from '../abort.js';
import { defaultPolicy, type ExperienceEntry, type ExperienceUpdate, type ToolError, type ToolSchema } from '../domain.js';
import type { ModelClient } from '../model/index.js';

function experiencePath(workspace: string) {
  return join(workspace, '.agent', 'experience.json');
}

export function listExperiences(workspace: string, projectId?: string): ExperienceEntry[] {
  const path = experiencePath(workspace);
  if (!existsSync(path)) return [];
  const entries: ExperienceEntry[] = JSON.parse(readFileSync(path, 'utf8'));
  return projectId === undefined ? entries : entries.filter(entry => entry.projectId === projectId);
}

export function clearExperiences(workspace: string) {
  save(workspace, []);
}

export function selectExperiences(
  workspace: string, projectId: string, tools: ToolSchema[], limit = defaultPolicy.maxInjectedExperiences,
) {
  const names = new Set(tools.map(tool => tool.name));
  return listExperiences(workspace, projectId)
    .filter(entry => entry.status === 'injectable' && (!entry.toolName || names.has(entry.toolName)))
    .sort((a, b) => b.hitCount - a.hitCount || b.lastSeen - a.lastSeen || a.id.localeCompare(b.id))
    .slice(0, Math.max(0, limit));
}

function save(workspace: string, entries: ExperienceEntry[]) {
  const path = experiencePath(workspace);
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + '.' + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(entries, null, 2) + '\n');
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function failurePattern({ code, message }: ToolError) {
  const normalized = message.toLowerCase().trim().replace(/\s+/g, ' ')
    .replace(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/g, '<uuid>')
    .replace(/\b\d+(?:\.\d+)?\b/g, '#');
  return code.toLowerCase() + ': ' + normalized;
}

async function distill(model: ModelClient, toolName: string, error: ToolError, signal: AbortSignal) {
  const { content } = await abortable(signal, () => model.decide({
    signal,
    messages: [
      { role: 'system', content: '根据工具错误，用一句简短的话说明下次调用前该做什么。只输出规避规则。' },
      { role: 'user', content: JSON.stringify({ toolName, error }) },
    ],
    tools: [], onDelta: () => {},
  }));
  return content.trim().split(/\n|(?<=[。！？])|(?<=[.!?])\s/)[0].slice(0, 200);
}

export async function recordFailure(
  workspace: string, session: { projectId: string; sessionId: string; injectedExperiences: ExperienceEntry[] },
  toolName: string, error: ToolError, model: ModelClient, signal: AbortSignal = new AbortController().signal,
): Promise<ExperienceUpdate[]> {
  const { projectId, sessionId } = session;
  const errorPattern = failurePattern(error);
  const samePattern = (item: ExperienceEntry) => item.projectId === projectId && item.errorPattern === errorPattern;
  const matches = (item: ExperienceEntry) => samePattern(item) && item.toolName === toolName;
  let entries = listExperiences(workspace);
  function saveHits(hits: ExperienceEntry[], reason: ExperienceUpdate['reason']): ExperienceUpdate[] {
    const now = Date.now();
    for (const hit of hits) {
      hit.hitCount++;
      hit.lastSeen = now;
    }
    save(workspace, entries);
    return hits.map(({ id, status, toolName }) => ({
      type: 'experience.updated', id, status, toolName, errorPattern, reason,
    }));
  }

  const injected = new Set(session.injectedExperiences.map(item => item.id));
  const demoted = entries.filter(item => injected.has(item.id) && samePattern(item)
    && (!item.toolName || item.toolName === toolName));
  if (demoted.length) {
    for (const item of demoted) {
      item.status = 'recorded';
      item.seenSessions = [sessionId];
    }
    return saveHits(demoted, 'demoted');
  }

  let entry = entries.find(matches);
  let avoidanceRule;
  const invalidArguments = error.code.toLowerCase() === 'invalid_arguments';
  if (!entry && !invalidArguments) {
    const rule = await distill(model, toolName, error, signal).catch(() => '');
    signal.throwIfAborted();
    avoidanceRule = rule || '调用 ' + toolName + ' 前检查输入，避免再次出现：' + error.message;
    // Another Session can update the store while the model is working.
    entries = listExperiences(workspace);
    entry = entries.find(matches);
  }
  let reason: ExperienceUpdate['reason'] = 'hit';
  if (!entry) {
    reason = 'created';
    entry = {
      id: randomUUID(), projectId, toolName, errorPattern,
      avoidanceRule: avoidanceRule ?? '调用 ' + toolName + ' 前按参数 Schema 检查：' + error.message,
      status: 'recorded', hitCount: 0, seenSessions: [sessionId], lastSeen: Date.now(),
    };
    entries.push(entry);
  } else if (!entry.seenSessions.includes(sessionId)) {
    entry.seenSessions.push(sessionId);
    if (entry.status === 'recorded' && entry.seenSessions.length >= 2) {
      entry.status = 'injectable';
      reason = 'promoted';
    }
  }
  return saveHits([entry], reason);
}
