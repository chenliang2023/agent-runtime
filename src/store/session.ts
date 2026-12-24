import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type {
  ApprovalDecision, ApprovalRequest, AttemptRef, Checkpoint, ExperienceEntry, ExperienceUpdate,
  ToolCallSummary, ToolError, ToolResult,
} from '../domain.js';
import type { Decision, Message, ToolCall } from '../model/index.js';

interface SessionInfo {
  sessionId: string;
  projectId: string;
  createdAt: number;
  model: string;
}

export interface SessionState extends SessionInfo {
  readonly name: string;
  globalSummary: string;
  lastCompactionSeq: number;
  anchors: Record<string, string>;
  injectedExperiences: ExperienceEntry[];
  recentMessages: Message[];
  toolHistory: ToolCallSummary[];
  checkpoints: Checkpoint[];
  retry: { turn: number; perFingerprint: Record<string, number>; sessionTotal: number };
}

interface SessionTurn {
  user: Message;
  seq: number;
  summaries: ToolCallSummary[];
}

export interface CompactionEvent {
  type: 'compaction';
  seq: number;
  baseSummary: string;
  replayFromSeq: number;
}

type SessionEvent =
  | ExperienceUpdate
  | { type: 'experience.injection'; turn: number; ids: string[] }
  | ({ type: 'session.start' } & SessionInfo)
  | { type: 'session.renamed'; name: string }
  | { type: 'session.model'; model: string }
  | { type: 'turn.start'; turn: number }
  | { type: 'message.user'; turn: number; content: string }
  | ({ type: 'message.assistant'; turn: number } & Decision)
  | ({ type: 'attempt.start'; args: string; toolCallId?: string } & AttemptRef)
  | { type: 'attempt.end'; attemptId: string; turn?: number; toolName?: string; toolCallId?: string;
      status: ToolCallSummary['status']; summary?: string; durationMs: number;
      timestamp?: number; repairCount?: number; result?: ToolResult; spillPath?: string; error?: ToolError }
  | ({ type: 'repair.start' } & AttemptRef)
  | ({ type: 'repair.end'; ok: boolean; result?: ToolResult } & AttemptRef)
  | ({ type: 'circuit.open'; result: ToolResult; timestamp: number; scrubArgs: boolean } & AttemptRef)
  | ({ type: 'approval.requested' } & ApprovalRequest)
  | ({ type: 'approval.decided'; decision: ApprovalDecision } & ApprovalRequest)
  | { type: 'prune'; attemptIds: string[]; placeholders?: Record<string, string> }
  | Omit<CompactionEvent, 'seq'>
  | { type: 'anchor'; key: string; value: string }
  | { type: 'turn.end'; turn: number; error?: string }
  | { type: 'session.end' };

export function validateSessionId(sessionId: string) {
  if (!/^[\w-]+(?:\.[\w-]+)*$/.test(sessionId)) throw new Error('无效的会话 ID');
}

function sessionPath(workspace: string, id: string) {
  validateSessionId(id);
  return join(workspace, '.agent', 'sessions', id + '.jsonl');
}

function cleanName(value: string) {
  return stripVTControlCharacters(value).replace(/\s+/g, ' ').replace(/\p{Cc}/gu, '').trim();
}

function defaultName(content: string) {
  const chars = Array.from(cleanName(content));
  return chars.length > 40 ? chars.slice(0, 39).join('') + '…' : chars.join('') || '新会话';
}

class SessionLog {
  constructor(private readonly path: string, private seq = 0, private separator = '', private title?: string) {}

  get name() {
    return this.title ?? '新会话';
  }

  get nextSeq() {
    return this.seq + 1;
  }

  rename(value: string) {
    const name = cleanName(value);
    if (!name) throw new Error('会话名称不能为空');
    this.append({ type: 'session.renamed', name });
    this.title = name;
  }

  setModel(model: string) {
    const cleaned = cleanName(model);
    if (!cleaned) throw new Error('模型名称不能为空');
    this.append({ type: 'session.model', model: cleaned });
  }

  append<T extends SessionEvent>(event: T) {
    const timed = event.type === 'attempt.start' || event.type === 'approval.requested' || event.type === 'approval.decided';
    const entry = { ...event, seq: this.seq + 1, ...(timed ? { timestamp: Date.now() } : {}) };
    const line = JSON.stringify(entry) + '\n';
    appendFileSync(this.path, this.separator + line, { flag: event.type === 'session.start' ? 'wx' : 'a' });
    if (event.type === 'message.user') this.title ??= defaultName(event.content);
    this.seq++;
    this.separator = '';
    return entry;
  }
}

function session({ sessionId, projectId, createdAt, model }: SessionInfo, log: SessionLog, turn = 0) {
  const state: SessionState = {
    get name() { return log.name; },
    sessionId, projectId, createdAt, model, recentMessages: [], toolHistory: [],
    globalSummary: '', lastCompactionSeq: 0, anchors: {}, injectedExperiences: [],
    checkpoints: [], retry: { turn, perFingerprint: {}, sessionTotal: 0 },
  };
  const turns: SessionTurn[] = [];
  const pruneCandidates = new WeakMap<Message, { attemptId: string; toolName: string; result: ToolResult }>();
  return { state, log, turns, grants: new Set<string>(), pruneCandidates };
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
  return session(info, log);
}

type LoggedEvent = SessionEvent & { seq: number; timestamp?: number };

function validEvent(event: LoggedEvent) {
  switch (event.type) {
    case 'session.renamed':
      return typeof event.name === 'string' && !!cleanName(event.name);
    case 'session.model':
      return typeof event.model === 'string' && !!cleanName(event.model);
    case 'turn.start':
    case 'turn.end':
      return Number.isSafeInteger(event.turn);
    case 'message.user':
      return typeof event.content === 'string';
    case 'message.assistant':
      return typeof event.content === 'string' && (event.toolCalls == null ||
        (Array.isArray(event.toolCalls) && event.toolCalls.every(call =>
          typeof call?.id === 'string' && typeof call.name === 'string' && typeof call.arguments === 'string')));
    case 'attempt.start':
    case 'approval.requested':
    case 'approval.decided':
      return typeof event.attemptId === 'string' && typeof event.toolName === 'string';
    case 'attempt.end':
      return typeof event.attemptId === 'string' && ['success', 'failed', 'interrupted', 'circuit_open'].includes(event.status);
    case 'compaction':
      return typeof event.baseSummary === 'string' && Number.isSafeInteger(event.replayFromSeq);
    case 'anchor':
      return typeof event.key === 'string' && typeof event.value === 'string';
    default:
      return true;
  }
}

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
    if (event.type === 'session.start' && event.sessionId === id && typeof event.model === 'string'
      && typeof event.projectId === 'string' && Number.isFinite(event.createdAt)) {
      start ??= event;
    }
    if (!Number.isSafeInteger(event.seq) || event.seq <= seq) continue;
    seq = event.seq;
    if (!validEvent(event)) continue;
    events.push(event);
    if ('turn' in event && typeof event.turn === 'number' && Number.isSafeInteger(event.turn)) {
      turn = Math.max(turn, event.turn);
    }
  }
  if (!start) throw new Error('无效的会话日志 ' + id);
  // Names and latest model belong to the entire Session, including events before the Keep Window.
  const first = events.find(event => event.type === 'message.user');
  const renamed = events.findLast(event => event.type === 'session.renamed');
  const modelChanged = events.findLast(event => event.type === 'session.model');
  const title = renamed ? cleanName(renamed.name) : first && defaultName(first.content);
  const effectiveStart = modelChanged ? { ...start, model: cleanName(modelChanged.model) } : start;
  const log = new SessionLog(path, seq, data.endsWith('\n') ? '' : '\n', title);
  return { path, events, start: effectiveStart, log, turn, first };
}

export function replaySession(workspace: string, id: string) {
  const { events, start, log, turn } = readLog(workspace, id);
  const restored = session(start, log, turn);
  const { state, turns, grants, pruneCandidates } = restored;
  const compaction = events.findLast(event => event.type === 'compaction');
  if (compaction) {
    state.globalSummary = compaction.baseSummary;
    state.lastCompactionSeq = compaction.seq;
  }
  const decisions = new Set(events.filter(event => event.type === 'approval.decided').map(event => event.attemptId));
  const messages = state.recentMessages;
  const attempts = new Map<string, { summary: ToolCallSummary; toolCallId?: string; reply?: Message }>();
  const replies = new Map<string, Message>();
  const unanswered = new Set<string>();
  let calls: ToolCall[] = [];
  let turnSeq: number | undefined;
  let currentTurn: SessionTurn | undefined;
  let savedLength = 0;

  function finishTurn(failed: boolean) {
    if (failed || unanswered.size > 0) messages.length = savedLength;
    else if (currentTurn) turns.push(currentTurn);
    turnSeq = undefined;
    currentTurn = undefined;
    replies.clear();
    unanswered.clear();
    savedLength = messages.length;
  }

  function addSummary(summary: ToolCallSummary) {
    state.toolHistory.push(summary);
    currentTurn?.summaries.push(summary);
  }

  for (const event of events) {
    // Grants apply to the entire Session, including decisions before the Keep Window.
    if (event.type === 'approval.decided' && event.decision === 'allow_session' && !event.dangerous) {
      grants.add(event.toolName);
    }
    if (compaction && event.seq < compaction.replayFromSeq) continue;
    switch (event.type) {
      case 'anchor':
        if (event.value) state.anchors[event.key] = event.value;
        else delete state.anchors[event.key];
        break;
      case 'turn.start':
        finishTurn(turnSeq !== undefined);
        turnSeq = event.seq ?? 0;
        break;
      case 'message.user': {
        const user: Message = { role: 'user', content: event.content };
        messages.push(user);
        currentTurn = { user, seq: turnSeq ?? event.seq, summaries: [] };
        break;
      }
      case 'message.assistant':
        messages.push({ role: 'assistant', content: event.content, toolCalls: event.toolCalls });
        calls = event.toolCalls ?? [];
        replies.clear();
        for (const call of calls) unanswered.add(call.id);
        break;
      case 'approval.requested':
      case 'attempt.start': {
        if (event.type === 'approval.requested' && (decisions.has(event.attemptId) || attempts.has(event.attemptId))) break;
        const summary: ToolCallSummary = {
          toolName: event.toolName, status: 'interrupted', timestamp: event.timestamp ?? start.createdAt,
          abstractResult: event.type === 'approval.requested' ? '审批已中断' : '尝试中断',
        };
        addSummary(summary);
        attempts.set(event.attemptId, { summary, toolCallId: event.type === 'attempt.start' ? event.toolCallId : undefined });
        break;
      }
      case 'attempt.end': {
        const meta = attempts.get(event.attemptId);
        const toolName = event.toolName ?? meta?.summary.toolName ?? 'unknown';
        // Older summary-only records identify calls by their order in the assistant batch.
        const toolCallId = event.toolCallId ?? meta?.toolCallId ?? unanswered.values().next().value;
        const abstractResult = event.summary ?? '';
        const summary = { toolName, status: event.status, abstractResult, timestamp: event.timestamp ?? start.createdAt };
        if (meta) Object.assign(meta.summary, summary);
        else addSummary(summary);
        const attempt = meta ?? { summary, toolCallId };
        attempts.set(event.attemptId, attempt);
        if (toolCallId !== undefined && (unanswered.has(toolCallId) || replies.has(toolCallId))) {
          const result = event.result ?? {
            ok: event.status === 'success', summary: abstractResult,
            ...(event.spillPath ? { spillPath: event.spillPath } : {}),
            ...(event.error ? { error: event.error } : {}),
          };
          // Retries share a reply within this assistant message. Later Turns may reuse the ID.
          let reply = replies.get(toolCallId);
          if (!reply) {
            reply = { role: 'tool', toolCallId, content: '' };
            replies.set(toolCallId, reply);
            messages.push(reply);
          }
          reply.content = JSON.stringify(result);
          attempt.reply = reply;
          if (event.result) pruneCandidates.set(reply, { attemptId: event.attemptId, toolName, result: event.result });
          unanswered.delete(toolCallId);
        }
        break;
      }
      case 'repair.start':
      case 'repair.end':
      case 'circuit.open': {
        const reply = attempts.get(event.attemptId)?.reply;
        if (reply?.role !== 'tool') break;
        if (event.type === 'repair.start' || (event.type === 'circuit.open' && event.scrubArgs)) {
          const call = calls.find(call => call.id === reply.toolCallId);
          if (call) call.arguments = '{}';
        }
        if (event.type !== 'repair.start' && event.result) {
          reply.content = JSON.stringify(event.result);
          pruneCandidates.delete(reply);
          if (event.type === 'circuit.open') addSummary({
            toolName: event.toolName, status: 'circuit_open', abstractResult: event.result.summary, timestamp: event.timestamp,
          });
        }
        break;
      }
      case 'prune': {
        if (!Array.isArray(event.attemptIds)) break;
        for (const id of event.attemptIds) {
          const reply = attempts.get(id)?.reply;
          if (!reply) continue;
          reply.content = event.placeholders?.[id] ?? '[工具结果已折叠]';
          pruneCandidates.delete(reply);
        }
        break;
      }
      case 'turn.end':
        finishTurn(event.error !== undefined);
    }
  }
  finishTurn(turnSeq !== undefined);
  return restored;
}

export function listSessions(workspace: string) {
  const directory = join(workspace, '.agent', 'sessions');
  if (!existsSync(directory)) return [];
  const sessions = [];
  for (const file of readdirSync(directory, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
    try {
      const { path, events, start, log, first } = readLog(workspace, file.name.slice(0, -6));
      sessions.push({
        name: log.name,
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
