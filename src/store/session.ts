import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { ApprovalEvent, ToolCallSummary, ToolResult } from '../domain.js';
import type { Decision, Message } from '../model/index.js';
import type { Attempt } from './trace.js';

type SessionEvent =
  | ApprovalEvent
  | { type: 'session.start'; sessionId: string; projectId: string; createdAt: number; model: string }
  | { type: 'turn.start'; turn: number }
  | { type: 'message.user'; turn: number; content: string }
  | ({ type: 'message.assistant'; turn: number } & Decision)
  | { type: 'attempt.start'; turn: number; attemptId: string; toolName: string; args: string }
  | ({ type: 'attempt.end'; toolCallId?: string; result?: ToolResult; summary: string } & Attempt)
  | { type: 'compaction'; replayFromSeq: number; baseSummary: string }
  | { type: 'turn.end'; turn: number; error?: string }
  | { type: 'session.end' };

type SessionRecord = SessionEvent & { seq: number; timestamp: number };

export interface SessionState {
  sessionId: string;
  recentMessages: Message[];
  toolHistory: ToolCallSummary[];
  turnNumber: number;
  nextSeq: number;
  approvedTools: Set<string>;
  globalSummary: string;
}

function initialState(sessionId: string): SessionState {
  return {
    sessionId, recentMessages: [], toolHistory: [], turnNumber: 0, nextSeq: 1,
    approvedTools: new Set(), globalSummary: '',
  };
}

export function validateSessionId(sessionId: string) {
  if (!/^[\w-]+(?:\.[\w-]+)*$/.test(sessionId)) throw new Error('无效的会话 ID');
}

function sessionPath(workspace: string, sessionId: string) {
  validateSessionId(sessionId);
  return join(workspace, '.agent', 'sessions', sessionId + '.jsonl');
}

export function replaySessionLog(workspace: string, sessionId: string) {
  const source = readFileSync(sessionPath(workspace, sessionId), 'utf8');
  const state = initialState(sessionId);
  const records: SessionRecord[] = [];
  const decisions = new Set<string>();
  let boundary = 0;
  for (const line of source.split('\n')) {
    if (!line.trim()) continue;
    let event: SessionRecord;
    try {
      event = JSON.parse(line);
    } catch {
      // A crash can leave a torn line, including before a later recovery.
      continue;
    }
    if (!Number.isSafeInteger(event?.seq) || event.seq < state.nextSeq) continue;
    state.nextSeq = event.seq + 1;
    if ('turn' in event && Number.isSafeInteger(event.turn)) state.turnNumber = Math.max(state.turnNumber, event.turn);
    if (event.type === 'approval.decided') {
      decisions.add(event.attemptId);
      if (event.decision === 'allow_session') state.approvedTools.add(event.toolName);
    }
    if (event.type === 'compaction') {
      state.globalSummary = event.baseSummary;
      boundary = event.replayFromSeq;
    }
    records.push(event);
  }

  const attempts = new Map<string, ToolCallSummary>();
  const pendingCalls = new Set<string>();
  let messages: Message[] = [];
  for (const event of records) {
    if (event.seq <= boundary) continue;
    switch (event.type) {
      case 'turn.start':
        messages = [];
        pendingCalls.clear();
        break;
      case 'message.user':
        messages.push({ role: 'user', content: event.content });
        break;
      case 'message.assistant':
        messages.push({ role: 'assistant', content: event.content, toolCalls: event.toolCalls });
        for (const call of event.toolCalls ?? []) pendingCalls.add(call.id);
        break;
      case 'approval.requested':
      case 'attempt.start':
        if (event.type === 'approval.requested' && decisions.has(event.attemptId)) break;
        attempts.set(event.attemptId, {
          toolName: event.toolName, status: 'interrupted', timestamp: event.timestamp,
          abstractResult: event.type === 'approval.requested' ? '审批已中断' : '工具执行已中断',
        });
        break;
      case 'attempt.end': {
        const started = attempts.get(event.attemptId);
        attempts.set(event.attemptId, {
          toolName: event.toolName ?? started?.toolName ?? 'unknown', status: event.status,
          abstractResult: event.summary, timestamp: event.timestamp,
        });
        // ADR-0010 summary-only records follow the order of the assistant's tool calls.
        const toolCallId = event.toolCallId ?? pendingCalls.values().next().value;
        if (toolCallId && pendingCalls.delete(toolCallId)) {
          const content = event.result ? JSON.stringify(event.result) : event.summary;
          messages.push({ role: 'tool', toolCallId, content });
        }
        break;
      }
      case 'turn.end':
        if (event.error === undefined && !pendingCalls.size && messages[0]?.role === 'user' &&
            messages.at(-1)?.role === 'assistant') {
          state.recentMessages.push(...messages);
        }
        messages = [];
        break;
    }
  }
  state.toolHistory = [...attempts.values()];
  return { state, needsNewline: source.length > 0 && !source.endsWith('\n') };
}

export class SessionLog {
  readonly state: SessionState;
  private readonly path: string;
  private prefix = '';

  constructor(workspace: string, sessionId?: string, model = 'unknown') {
    if (sessionId !== undefined) {
      const replay = replaySessionLog(workspace, sessionId);
      this.state = replay.state;
      if (replay.needsNewline) this.prefix = '\n';
    } else {
      this.state = initialState(randomUUID());
      mkdirSync(join(workspace, '.agent', 'sessions'), { recursive: true });
    }
    this.path = sessionPath(workspace, this.state.sessionId);
    if (sessionId === undefined) {
      const root = resolve(workspace);
      this.append({
        type: 'session.start', sessionId: this.state.sessionId, projectId: basename(root) || root,
        createdAt: Date.now(), model,
      });
    }
  }

  append(event: SessionEvent) {
    const record = { timestamp: Date.now(), ...event, seq: this.state.nextSeq };
    appendFileSync(this.path, this.prefix + JSON.stringify(record) + '\n');
    this.prefix = '';
    this.state.nextSeq++;
  }
}
