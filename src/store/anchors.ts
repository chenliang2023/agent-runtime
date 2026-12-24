import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { validateSessionId } from './session.js';

const run = promisify(execFile);

export function todoAnchorPath(workspace: string, sessionId?: string): string {
  if (sessionId !== undefined) {
    validateSessionId(sessionId);
    return join(workspace, '.agent', 'anchors', 'sessions', sessionId, 'todo.json');
  }
  return join(workspace, '.agent', 'anchors', 'todo.json');
}

async function readOptionalFile(path: string): Promise<string | undefined> {
  return await readFile(path, 'utf8').catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
}

export async function readAnchors(workspace: string, sessionId?: string) {
  const anchors: Record<string, string> = {};

  let todoValue: string | undefined;
  if (sessionId !== undefined) {
    todoValue = await readOptionalFile(todoAnchorPath(workspace, sessionId));
    // Fall back to workspace-level todo.json only when the session file does not exist (ENOENT).
    if (todoValue === undefined) {
      todoValue = await readOptionalFile(todoAnchorPath(workspace));
    }
  } else {
    todoValue = await readOptionalFile(todoAnchorPath(workspace));
  }
  if (todoValue?.trim()) anchors['todo.json'] = todoValue.trimEnd();

  for (const file of ['plan.md', 'decisions.md']) {
    const value = await readOptionalFile(join(workspace, '.agent', 'anchors', file));
    if (value?.trim()) anchors[file] = value.trimEnd();
  }

  for (const args of [['status', '--short'], ['diff', '--stat']]) {
    const result = await run('git', args, { cwd: workspace, timeout: 3_000, windowsHide: true }).catch(() => undefined);
    if (result?.stdout.trim()) anchors['git ' + args.join(' ')] = result.stdout.trimEnd();
  }
  return anchors;
}
