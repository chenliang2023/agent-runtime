import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ToolCallSummary, ToolError } from '../domain.js';

export interface Attempt extends ToolCallSummary {
  sessionId: string;
  attemptId: string;
  requestId?: string;
  turn: number;
  durationMs: number;
  spillPath?: string;
  error?: ToolError;
}

export async function appendTrace(workspace: string, attempt: Attempt) {
  const directory = join(workspace, '.agent', 'traces');
  await mkdir(directory, { recursive: true });
  const path = join(directory, attempt.sessionId + '.trace.jsonl');
  await appendFile(path, JSON.stringify(attempt) + '\n');
}
