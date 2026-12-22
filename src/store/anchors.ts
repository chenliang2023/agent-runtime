import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function readAnchors(workspace: string) {
  const anchors: Record<string, string> = {};
  for (const file of ['todo.json', 'plan.md', 'decisions.md']) {
    const path = join(workspace, '.agent', 'anchors', file);
    const value = await readFile(path, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    if (value.trim()) anchors[file] = value.trimEnd();
  }

  for (const args of [['status', '--short'], ['diff', '--stat']]) {
    const result = await run('git', args, { cwd: workspace, timeout: 3_000, windowsHide: true }).catch(() => undefined);
    if (result?.stdout.trim()) anchors['git ' + args.join(' ')] = result.stdout.trimEnd();
  }
  return anchors;
}
