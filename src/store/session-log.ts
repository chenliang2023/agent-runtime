import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ApprovalDecision, ApprovalRequest } from '../domain.js';

export interface CompactionEvent {
  type: 'compaction';
  seq: number;
  baseSummary: string;
  replayFromSeq: number;
  timestamp?: number;
}

export type SessionLogEvent =
  | { type: 'turn.start'; turn: number }
  | Omit<CompactionEvent, 'seq' | 'timestamp'>
  | ({ type: 'approval.requested' } & ApprovalRequest)
  | ({ type: 'approval.decided'; decision: ApprovalDecision } & ApprovalRequest);

export class SessionLog {
  private seq = 0;

  constructor(private readonly workspace: string, private readonly sessionId: string) {}

  async append<T extends SessionLogEvent>(event: T) {
    const entry = { ...event, seq: ++this.seq, timestamp: Date.now() };
    const directory = join(this.workspace, '.agent', 'sessions');
    await mkdir(directory, { recursive: true });
    await appendFile(join(directory, this.sessionId + '.jsonl'), JSON.stringify(entry) + '\n');
    return entry;
  }
}
