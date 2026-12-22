import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

interface SpillOptions {
  workspace: string;
  sessionId: string;
  attemptId: string;
  output: string;
  budget: number;
  range?: SpillRange | 'error';
}

interface SpillRange {
  startLine: number;
  totalLines: number;
}

function prefix(output: string, length: number) {
  return output.slice(0, length).replace(/[\uD800-\uDBFF]$/, '');
}

function fragment(output: string, budget: number, { startLine, totalLines }: SpillRange) {
  const notice = (end: number) => {
    const range = '\n[第 ' + startLine + '–' + end + ' 行，共 ' + totalLines + ' 行';
    const full = range + '。请用 startLine/endLine 分段读取]';
    if (full.length + 2 <= budget) return full;
    return range.length + 3 <= budget ? range + ']' : '';
  };
  let end = startLine;
  let cut = output.indexOf('\n');
  if (cut < 0 || cut + notice(end).length > budget) {
    const suffix = notice(end);
    return prefix(output, budget - suffix.length) + suffix;
  }
  while (true) {
    const next = output.indexOf('\n', cut + 1);
    if (next < 0 || next + notice(end + 1).length > budget) break;
    cut = next;
    end++;
  }
  return output.slice(0, cut) + notice(end);
}

export async function spillOutput({ workspace, sessionId, attemptId, output, budget, range }: SpillOptions) {
  if (range === 'error') return { content: prefix(output, budget) };
  if (range) return { content: fragment(output, budget, range) };
  const directory = '.agent/spill/' + sessionId;
  const spillPath = directory + '/' + attemptId + '.txt';
  await mkdir(join(workspace, directory), { recursive: true });
  await writeFile(join(workspace, spillPath), output);

  const lines = output.split(/\r?\n/).length;
  const fullNotice = '\n…[完整输出：' + spillPath + '，共 ' + lines + ' 行。用 read_docs 按 startLine/endLine 分段读取]…\n';
  const compactNotice = '\n…[完整输出：' + spillPath + ']…\n';
  const middle = budget >= fullNotice.length + 2
    ? fullNotice
    : budget >= compactNotice.length + 2
      ? compactNotice
      : budget >= spillPath.length + 2
        ? spillPath
        : '…';
  const remaining = Math.max(0, budget - middle.length);
  // A character at either cut can span two UTF-16 code units.
  const head = prefix(output, Math.ceil(remaining / 2));
  const tail = output.slice(output.length - Math.floor(remaining / 2)).replace(/^[\uDC00-\uDFFF]/, '');
  return { spillPath, content: budget > 0 ? head + middle + tail : '' };
}
