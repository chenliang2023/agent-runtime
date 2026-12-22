import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ApprovalDecision, ApprovalRequest } from '../domain.js';

export type SessionLogEvent =
  | ({ type: 'approval.requested' } & ApprovalRequest)
  | ({ type: 'approval.decided'; decision: ApprovalDecision } & ApprovalRequest);

export class SessionLog {
  private seq = 0;
  private readonly directory: string;

  constructor(workspace: string, private readonly sessionId: string) {
    this.directory = join(workspace, '.agent', 'sessions');
  }

  append(event: SessionLogEvent) {
    if (!this.seq) mkdirSync(this.directory, { recursive: true });
    const entry = { ...event, seq: this.seq + 1, timestamp: Date.now() };
    appendFileSync(join(this.directory, this.sessionId + '.jsonl'), JSON.stringify(entry) + '\n');
    this.seq++;
  }
}
