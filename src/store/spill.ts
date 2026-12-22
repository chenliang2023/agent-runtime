import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

interface SpillOptions {
  workspace: string;
  sessionId: string;
  attemptId: string;
  output: string;
  budget: number;
}

export async function spillOutput({ workspace, sessionId, attemptId, output, budget }: SpillOptions) {
  const directory = '.agent/spill/' + sessionId;
  const spillPath = directory + '/' + attemptId + '.txt';
  await mkdir(join(workspace, directory), { recursive: true });
  await writeFile(join(workspace, spillPath), output);

  const notice = '\n…[完整输出：' + spillPath + ']…\n';
  const middle = budget >= notice.length + 2 ? notice : '…';
  const remaining = Math.max(0, budget - middle.length);
  // A character at either cut can span two UTF-16 code units.
  const head = output.slice(0, Math.ceil(remaining / 2)).replace(/[\uD800-\uDBFF]$/, '');
  const tail = output.slice(output.length - Math.floor(remaining / 2)).replace(/^[\uDC00-\uDFFF]/, '');
  return { spillPath, content: budget > 0 ? head + middle + tail : '' };
}
