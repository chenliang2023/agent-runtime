import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ToolResult } from '../domain.js';
import { todoAnchorPath } from '../store/anchors.js';
import { failure, type ToolExecutionContext } from './registry.js';

interface Item { id: string; text: string; done: boolean }

type Action =
  | { action: 'list' }
  | { action: 'add'; text: string }
  | { action: 'update'; id: string; text: string }
  | { action: 'complete' | 'remove'; id: string };

export function todo(workspace: string, args: Action, context?: ToolExecutionContext): ToolResult {
  const path = todoAnchorPath(workspace, context?.sessionId);
  const directory = dirname(path);
  const items: Item[] = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [];
  if (args.action === 'add') {
    items.push({ id: randomUUID(), text: args.text, done: false });
  } else if (args.action !== 'list') {
    const index = items.findIndex(item => item.id === args.id);
    if (index < 0) return failure('not_found', '找不到对应的待办');
    if (args.action === 'remove') items.splice(index, 1);
    if (args.action === 'complete') items[index].done = true;
    if (args.action === 'update') items[index].text = args.text;
  }
  if (args.action !== 'list') {
    mkdirSync(directory, { recursive: true });
    const temp = path + '.' + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(items, null, 2) + '\n');
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  return { ok: true, summary: items.length + ' 条待办', content: JSON.stringify(items) };
}
