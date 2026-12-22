import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export interface CompactionEvent {
  type: 'compaction';
  seq: number;
  baseSummary: string;
  replayFromSeq: number;
}

type Entry = { type: 'turn.start'; turn: number } | Omit<CompactionEvent, 'seq'>;

export class SessionLog {
  private seq = 0;

  constructor(private readonly workspace: string, private readonly sessionId: string) {}

  async append<T extends Entry>(event: T) {
    const entry = { ...event, seq: ++this.seq };
    const directory = join(this.workspace, '.agent', 'sessions');
    await mkdir(directory, { recursive: true });
    await appendFile(join(directory, this.sessionId + '.jsonl'), JSON.stringify(entry) + '\n');
    return entry;
  }
}
