import { stripVTControlCharacters } from 'node:util';
import type { TraceRecord } from '../store/trace.js';

export function formatTraceAttempt(attempt: TraceRecord) {
  const { turn, attemptId, toolName, status, durationMs, repairCount = 0, error } = attempt;
  const fields = [
    'turn=' + turn, 'attemptId=' + attemptId, 'toolName=' + toolName, 'status=' + status,
    'durationMs=' + durationMs, 'repairCount=' + repairCount,
  ];
  if (error) fields.push('error=' + error.code + ' ' + error.message);
  return stripVTControlCharacters(fields.join(' ')).replace(/[\r\n]+/g, ' ');
}

export function formatTrace(attempts: TraceRecord[]) {
  return attempts.map(formatTraceAttempt).join('\n');
}
