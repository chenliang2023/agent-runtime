import { readdir, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ToolResult } from '../domain.js';
import { failure } from './registry.js';

interface DocQuery {
  path?: string;
  startLine?: number;
  endLine?: number;
}

const docExtension = /\.(md|mdx|txt|rst|adoc|markdown)$/i;

// Keep the source range available to L1 without serializing it into tool replies.
export const spillSourceSymbol = Symbol('source');
export type SpillSource = { path: string; logical: string; startLine: number; totalLines: number };
type DocResult = ToolResult & { [spillSourceSymbol]?: SpillSource };

function inside(root: string, path: string) {
  const local = relative(root, path);
  return local !== '..' && !local.startsWith('..' + sep) && !isAbsolute(local);
}

function isWorkspaceDoc(root: string, path: string) {
  return inside(root, path) && docExtension.test(path);
}

export async function readSpillRange(workspace: string, raw: string, result: DocResult) {
  const root = await realpath(workspace).catch(() => resolve(workspace));
  const directory = join(root, '.agent', 'spill');
  const spill = await realpath(directory).catch(() => directory);
  if (result.ok) {
    const file = result[spillSourceSymbol];
    return file && (inside(directory, file.logical) || inside(spill, file.path)) ? file : undefined;
  }
  // Validation can fail before readDocs runs, or the requested file can be missing.
  let path: unknown;
  try {
    path = JSON.parse(raw)?.path;
  } catch {
    return;
  }
  if (typeof path !== 'string') return;
  const resolved = resolve(root, path);
  if (inside(directory, resolved) || inside(resolve(workspace, '.agent', 'spill'), resolve(workspace, path))) {
    return 'error' as const;
  }
  const actual = await realpath(resolved).catch(() => realpath(dirname(resolved))).catch(() => undefined);
  if (actual && inside(spill, actual)) return 'error' as const;
}

async function listDocs(root: string, folder = ''): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
    const path = folder ? folder + '/' + entry.name : entry.name;
    if (entry.isFile() && docExtension.test(path)) files.push(path);
    if (entry.isDirectory() && (folder || path === 'docs')) {
      files.push(...await listDocs(root, path));
    }
  }
  return files.sort();
}

export async function readDocs(workspace: string, query: DocQuery): Promise<DocResult> {
  const root = await realpath(workspace);
  if (!query.path) {
    const files = await listDocs(root);
    return { ok: true, summary: files.length + ' 份文档', content: files.join('\n') };
  }
  const resolved = resolve(root, query.path);
  const invalidPath = () => failure('invalid_path', '只能读取工作区内的文档');
  if (!isWorkspaceDoc(root, resolved)) return invalidPath();
  let path: string;
  try {
    path = await realpath(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const candidates = await listDocs(root);
    return failure('not_found', '找不到指定文档', {
      hint: candidates.length ? '可用文档：' + candidates.join(', ') : undefined,
    });
  }
  if (!isWorkspaceDoc(root, path)) return invalidPath();
  const lines = (await readFile(path, 'utf8')).split(/\r?\n/);
  const { startLine = 1, endLine = lines.length } = query;
  if (startLine > endLine || endLine > lines.length) {
    const validRange = '1–' + lines.length;
    return failure('invalid_range', '有效行号为 ' + validRange, {
      validRange, hint: '请确保 1 ≤ startLine ≤ endLine ≤ ' + lines.length,
    });
  }
  return {
    ok: true, summary: relative(root, path), content: lines.slice(startLine - 1, endLine).join('\n'),
    [spillSourceSymbol]: { path, logical: resolved, startLine, totalLines: lines.length },
  };
}
