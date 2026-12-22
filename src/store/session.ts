import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ExperienceEntry, ExperienceUpdate, ToolCallSummary, ToolError, ToolResult } from '../domain.js';
import type { Decision, Message } from '../model/index.js';

interface SessionInfo {
  sessionId: string;
  projectId: string;
  createdAt: number;
  model: string;
}

interface SessionState extends SessionInfo {
  globalSummary: string;
  lastCompactionSeq: number;
  anchors: Record<string, string>;
  injectedExperiences: ExperienceEntry[];
  recentMessages: Message[];
  toolHistory: ToolCallSummary[];
}

interface AttemptInfo {
  attemptId: string;
  turn: number;
  toolName: string;
  toolCallId?: string;
}

type SessionEvent =
  | ExperienceUpdate
  | { type: 'experience.injection'; turn: number; ids: string[] }
  | ({ type: 'session.start' } & SessionInfo)
  | { type: 'turn.start'; turn: number }
  | { type: 'message.user'; turn: number; content: string }
  | ({ type: 'message.assistant'; turn: number } & Decision)
  | ({ type: 'attempt.start'; args: string } & AttemptInfo)
  | { type: 'attempt.end'; attemptId: string; turn?: number; toolName?: string; toolCallId?: string;
      status: ToolCallSummary['status']; summary?: string; durationMs: number;
      timestamp?: number; result?: ToolResult; spillPath?: string; error?: ToolError }
  | { type: 'prune'; attemptIds: string[]; placeholders?: Record<string, string> }
  | { type: 'compaction'; baseSummary: string; replayFromSeq: number }
  | { type: 'anchor'; key: string; value: string }
  | { type: 'turn.end'; turn: number; error?: string }
  | { type: 'session.end' };

function sessionPath(workspace: string, id: string) {
  if (!/^[\w-][\w.-]*$/.test(id)) throw new Error('无效的会话 ID');
  return join(workspace, '.agent', 'sessions', id + '.jsonl');
}

class SessionLog {
  constructor(private readonly path: string, private seq = 0, private separator = '') {}

  append(event: SessionEvent) {
    const line = JSON.stringify({ ...event, seq: this.seq + 1 }) + '\n';
    appendFileSync(this.path, this.separator + line, { flag: event.type === 'session.start' ? 'wx' : 'a' });
    this.seq++;
    this.separator = '';
  }
}

function initialState({ sessionId, projectId, createdAt, model }: SessionInfo): SessionState {
  return {
    sessionId, projectId, createdAt, model, recentMessages: [], toolHistory: [],
    globalSummary: '', lastCompactionSeq: 0, anchors: {}, injectedExperiences: [],
  };
}

export function startSession(options: {
  workspace: string; sessionId?: string; projectId?: string; modelName?: string;
}) {
  const info = {
    sessionId: options.sessionId ?? randomUUID(), projectId: options.projectId ?? resolve(options.workspace),
    createdAt: Date.now(), model: options.modelName ?? 'deepseek-chat',
  };
  const path = sessionPath(options.workspace, info.sessionId);
  mkdirSync(dirname(path), { recursive: true });
  const log = new SessionLog(path);
  log.append({ type: 'session.start', ...info });
  return { state: initialState(info), log, turn: 0 };
}

type LoggedEvent = SessionEvent & { seq: number };

function readLog(workspace: string, id: string) {
  const path = sessionPath(workspace, id);
  if (!existsSync(path)) throw new Error('找不到会话 ' + id);
  const data = readFileSync(path, 'utf8');
  const events: LoggedEvent[] = [];
  let start: SessionInfo | undefined;
  let seq = 0;
  let turn = 0;
  for (const raw of data.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let event: LoggedEvent;
    try {
      event = JSON.parse(line);
    } catch {
      // A crash can leave a partial line before a later Resume appends more events.
      continue;
    }
    if (!event || typeof event.type !== 'string') continue;
    events.push(event);
    if (event.type === 'session.start' && event.sessionId === id && typeof event.model === 'string'
      && typeof event.projectId === 'string' && Number.isFinite(event.createdAt)) {
      start ??= event;
    }
    if (typeof event.seq === 'number' && Number.isSafeInteger(event.seq) && event.seq > 0) {
      seq = Math.max(seq, event.seq);
    }
    if ('turn' in event && typeof event.turn === 'number' && Number.isSafeInteger(event.turn)) {
      turn = Math.max(turn, event.turn);
    }
  }
  if (!start) throw new Error('无效的会话日志 ' + id);
  return { path, events, start, seq, turn, separator: data.endsWith('\n') ? '' : '\n' };
}

export function replaySession(workspace: string, id: string) {
  const { path, events, start, seq, turn, separator } = readLog(workspace, id);
  const state = initialState(start);
  const compaction = events.findLast(event => event.type === 'compaction');
  if (compaction) {
    state.globalSummary = compaction.baseSummary;
    state.lastCompactionSeq = compaction.seq;
  }
  const messages = state.recentMessages;
  const attempts = new Map<string, ToolCallSummary>();
  const attemptMeta = new Map<string, { toolName: string; toolCallId?: string }>();
  const attemptToToolCallId = new Map<string, string>();
  const unanswered = new Set<string>();
  let savedLength = 0;
  let turnOpen = false;
  function finishTurn(failed = false) {
    if (failed || turnOpen || unanswered.size > 0) messages.length = savedLength;
    unanswered.clear();
    savedLength = messages.length;
  }

  for (const event of events) {
    if (compaction && event.seq < compaction.replayFromSeq) continue;
    switch (event.type) {
      case 'anchor':
        state.anchors[event.key] = event.value;
        break;
      case 'turn.start':
        finishTurn();
        turnOpen = true;
        break;
      case 'message.user':
        messages.push({ role: 'user', content: event.content });
        break;
      case 'message.assistant':
        messages.push({ role: 'assistant', content: event.content, toolCalls: event.toolCalls });
        for (const call of event.toolCalls ?? []) unanswered.add(call.id);
        break;
      case 'attempt.start':
        attemptMeta.set(event.attemptId, { toolName: event.toolName, toolCallId: event.toolCallId });
        attempts.set(event.attemptId, {
          toolName: event.toolName, status: 'interrupted', abstractResult: '尝试中断', timestamp: start.createdAt,
        });
        break;
      case 'attempt.end': {
        const meta = attemptMeta.get(event.attemptId);
        attemptMeta.delete(event.attemptId);
        const toolName = event.toolName ?? meta?.toolName ?? 'unknown';
        const toolCallId = event.toolCallId ?? meta?.toolCallId;
        const abstractResult = event.summary ?? '';
        attempts.set(event.attemptId, {
          toolName, status: event.status, abstractResult, timestamp: event.timestamp ?? start.createdAt,
        });
        if (toolCallId !== undefined) {
          attemptToToolCallId.set(event.attemptId, toolCallId);
          const result = event.result ?? {
            ok: event.status === 'success', summary: abstractResult,
            ...(event.spillPath ? { spillPath: event.spillPath } : {}),
            ...(event.error ? { error: event.error } : {}),
          };
          messages.push({ role: 'tool', toolCallId, content: JSON.stringify(result) });
          unanswered.delete(toolCallId);
        }
        break;
      }
      case 'prune': {
        if (!Array.isArray(event.attemptIds)) break;
        const replacements = new Map<string, string>();
        for (const id of event.attemptIds) {
          const callId = attemptToToolCallId.get(id);
          if (callId !== undefined) replacements.set(callId, event.placeholders?.[id] ?? '[工具结果已折叠]');
        }
        for (const message of messages) {
          if (message.role === 'tool') message.content = replacements.get(message.toolCallId) ?? message.content;
        }
        break;
      }
      case 'turn.end':
        turnOpen = false;
        finishTurn(event.error !== undefined);
    }
  }
  finishTurn();
  state.toolHistory = Array.from(attempts.values());
  return { state, log: new SessionLog(path, seq, separator), turn };
}

export function listSessions(workspace: string) {
  const directory = join(workspace, '.agent', 'sessions');
  if (!existsSync(directory)) return [];
  const sessions = [];
  for (const file of readdirSync(directory, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
    try {
      const { path, events, start } = readLog(workspace, file.name.slice(0, -6));
      const first = events.find(event => event.type === 'message.user');
      sessions.push({
        sessionId: start.sessionId, createdAt: start.createdAt, updatedAt: statSync(path).mtimeMs,
        model: start.model, turnCount: events.filter(event => event.type === 'turn.start').length,
        preview: first?.content.trim().replace(/\s+/g, ' ').slice(0, 80) ?? '',
      });
    } catch {
      continue;
    }
  }
  return sessions.sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId));
}
