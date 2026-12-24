import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ToolResult } from '../domain.js';
import { spillSourceSymbol, type SpillSource } from './documents.js';
import { failure } from './registry.js';

type FileReadResult = ToolResult & { [spillSourceSymbol]?: SpillSource };

function inside(root: string, target: string) {
  const local = relative(root, target);
  return local !== '..' && !local.startsWith('..' + sep) && !isAbsolute(local);
}

function toPosixRel(root: string, target: string) {
  return relative(root, target).replace(/\\/g, '/') || '.';
}

async function resolveSafeExisting(workspace: string, targetPath: string) {
  const root = await realpath(workspace);
  const resolved = resolve(root, targetPath);
  if (!inside(root, resolved)) {
    return { ok: false as const, error: failure('invalid_path', '路径超出工作区边界') };
  }
  let actual: string;
  try {
    actual = await realpath(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        ok: false as const,
        error: failure('not_found', '找不到文件或目录：' + targetPath, {
          hint: '请先调用 list_dir 查看工作区内的实际路径',
        }),
      };
    }
    throw error;
  }
  if (!inside(root, actual)) {
    return { ok: false as const, error: failure('invalid_path', '路径通过符号链接指向工作区之外') };
  }
  return { ok: true as const, root, resolved, actual, rel: toPosixRel(root, actual) };
}

async function resolveSafeWrite(workspace: string, targetPath: string) {
  const root = await realpath(workspace);
  const resolved = resolve(root, targetPath);
  if (!inside(root, resolved) || resolved === root) {
    return { ok: false as const, error: failure('invalid_path', '只能写入工作区内的文件路径') };
  }
  // Verify the nearest existing ancestor doesn't escape the workspace via symlink.
  let probe = resolved;
  while (true) {
    try {
      const actual = await realpath(probe);
      if (!inside(root, actual)) {
        return { ok: false as const, error: failure('invalid_path', '目标路径通过符号链接指向工作区之外') };
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return { ok: true as const, root, resolved, rel: toPosixRel(root, resolved) };
}

async function atomicWrite(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + '.tmp-' + randomUUID();
  try {
    await writeFile(temp, content, 'utf8');
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

export async function listDir(workspace: string, args: { path?: string }): Promise<ToolResult> {
  const safe = await resolveSafeExisting(workspace, args.path?.trim() || '.');
  if (!safe.ok) return safe.error;
  const info = await stat(safe.actual);
  if (!info.isDirectory()) {
    return failure('not_a_directory', safe.rel + ' 不是目录', { hint: '如需查看文件内容请改用 read_file' });
  }
  const entries = await readdir(safe.actual, { withFileTypes: true });
  const dirs: string[] = [];
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) dirs.push(entry.name + '/');
    else files.push(entry.name);
  }
  dirs.sort();
  files.sort();
  const all = [...dirs, ...files];
  return {
    ok: true,
    summary: `${safe.rel}（${all.length} 项）`,
    content: all.length ? all.join('\n') : '(空目录)',
  };
}

export async function readFileTool(
  workspace: string,
  args: { path: string; startLine?: number; endLine?: number },
): Promise<FileReadResult> {
  const safe = await resolveSafeExisting(workspace, args.path);
  if (!safe.ok) return safe.error;
  const info = await stat(safe.actual);
  if (!info.isFile()) {
    return failure('not_a_file', safe.rel + ' 不是普通文件', { hint: '如需列目录请改用 list_dir' });
  }
  const raw = await readFile(safe.actual, 'utf8');
  const lines = raw.split(/\r?\n/);
  const startLine = args.startLine ?? 1;
  const endLine = args.endLine ?? lines.length;
  if (startLine > endLine || endLine > lines.length) {
    const validRange = '1–' + lines.length;
    return failure('out_of_bounds', '有效行号为 ' + validRange, {
      validRange,
      hint: '请确保 1 ≤ startLine ≤ endLine ≤ ' + lines.length,
    });
  }
  return {
    ok: true,
    summary: `${safe.rel} (${startLine}–${endLine}/${lines.length} 行)`,
    content: lines.slice(startLine - 1, endLine).join('\n'),
    [spillSourceSymbol]: { path: safe.actual, logical: safe.resolved, startLine, totalLines: lines.length },
  };
}

export async function writeFileTool(
  workspace: string,
  args: { path: string; content: string },
): Promise<ToolResult> {
  const safe = await resolveSafeWrite(workspace, args.path);
  if (!safe.ok) return safe.error;
  try {
    const info = await stat(safe.resolved);
    if (info.isDirectory()) return failure('is_directory', safe.rel + ' 是目录，不能作为文件写入');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await atomicWrite(safe.resolved, args.content);
  const lines = args.content ? args.content.split(/\r?\n/).length : 0;
  const bytes = Buffer.byteLength(args.content, 'utf8');
  return {
    ok: true,
    summary: `已写入 ${safe.rel}（${lines} 行，${bytes} 字节）`,
    content: JSON.stringify({ path: safe.rel, lines, bytes }),
  };
}

export async function editFileTool(
  workspace: string,
  args: { path: string; target: string; replacement: string; replaceAll?: boolean },
): Promise<ToolResult> {
  if (!args.target) {
    return failure('invalid_arguments', 'target 不能为空', { hint: '请提供需要替换的原始文本片段' });
  }
  const safe = await resolveSafeExisting(workspace, args.path);
  if (!safe.ok) return safe.error;
  const info = await stat(safe.actual);
  if (!info.isFile()) return failure('not_a_file', safe.rel + ' 不是普通文件');

  const content = await readFile(safe.actual, 'utf8');
  const occurrences = content.split(args.target).length - 1;
  if (occurrences === 0) {
    return failure('not_found', '未在文件中找到匹配的目标片段', {
      hint: '请先调用 read_file 核对准确内容与空白符',
    });
  }
  if (occurrences > 1 && !args.replaceAll) {
    return failure('ambiguous_match', `找到 ${occurrences} 处匹配，无法确定替换哪一处`, {
      hint: '请补充更多上下文使 target 唯一，或设置 replaceAll: true',
    });
  }
  const updated = args.replaceAll
    ? content.split(args.target).join(args.replacement)
    : content.replace(args.target, () => args.replacement);
  await atomicWrite(safe.actual, updated);
  const replaced = args.replaceAll ? occurrences : 1;
  return {
    ok: true,
    summary: `已修改 ${safe.rel}（替换 ${replaced} 处）`,
    content: JSON.stringify({ path: safe.rel, replaced }),
  };
}
