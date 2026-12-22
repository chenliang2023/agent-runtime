import { stripVTControlCharacters } from 'node:util';
import type { ExperienceEntry } from '../domain.js';
import type { SessionState, listSessions } from '../store/session.js';

export type SessionLabel = Pick<SessionState, 'sessionId' | 'name'>;

export function formatExperiences(entries: ExperienceEntry[]) {
  if (!entries.length) return '暂无避坑经验';
  return entries.map(entry => stripVTControlCharacters([
    entry.id, entry.toolName ?? '*', entry.status, entry.hitCount + ' 次', entry.avoidanceRule,
  ].join(' '))).join('\n');
}

export function sessionLabel({ name, sessionId }: SessionLabel) {
  return stripVTControlCharacters(name) + ' (' + stripVTControlCharacters(sessionId).slice(0, 8) + ')';
}

export function formatSessionList(sessions: ReturnType<typeof listSessions>, activeId?: string) {
  if (!sessions.length) return '暂无会话';
  return sessions.map((session, index) => {
    const { sessionId, model, turnCount, updatedAt } = session;
    const fields = [sessionLabel(session), stripVTControlCharacters(model), turnCount + ' 回合'];
    if (!activeId) fields.push(new Date(updatedAt).toISOString(), sessionId);
    if (activeId === sessionId) fields.push('当前');
    return (index + 1) + '. ' + fields.join(' · ');
  }).join('\n');
}
