import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { renderMarkdown } from '../src/render/markdown.js';
import { createMarkdownStreamRenderer } from '../src/render/stream.js';
import { Runtime } from '../src/runtime/index.js';
import { createTools } from '../src/tools/index.js';
import { createMouseChunkSplitter, enterAlternateScreen, type GlobalShortcut, type MouseEvent } from '../src/tui/screen.js';
import {
  buildViewportLines,
  expandPastedTokens,
  formatCodeBlockCard,
  formatToolGroup,
  formatTurnCompleteLine,
  hitTestCollapsible,
  makePasteToken,
  sliceViewport,
  splitAssistantContent,
  toggleCollapsibleItems,
  type TranscriptItem,
} from '../src/tui/viewport.js';

async function tempWorkspace() {
  const parent = await mkdtemp(join(tmpdir(), 'agent-t09-'));
  onTestFinished(() => rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const root = join(parent, 'workspace');
  await mkdir(root);
  return { parent, root };
}

test('list_dir, write_file, read_file, and edit_file work inside workspace and block traversal/symlinks', async () => {
  const { parent, root } = await tempWorkspace();
  await writeFile(join(parent, 'secret.txt'), 'top-secret');
  await symlink(parent, join(root, 'escape'), 'junction');
  const tools = createTools(root);

  // Write nested HTML file.
  const wrote = await tools.execute('write_file', {
    path: 'demo/pelican.html',
    content: '<!DOCTYPE html>\n<html>\n<body>pelican</body>\n</html>\n',
  });
  expect(wrote).toMatchObject({ ok: true, summary: expect.stringContaining('demo/pelican.html') });

  // List directory shows subdirectory & file.
  expect(await tools.execute('list_dir', {})).toMatchObject({ ok: true, content: expect.stringContaining('demo/') });
  expect(await tools.execute('list_dir', { path: 'demo' })).toMatchObject({ ok: true, content: 'pelican.html' });

  // Read file range and out-of-bounds hint.
  expect(await tools.execute('read_file', { path: 'demo/pelican.html', startLine: 2, endLine: 3 }))
    .toMatchObject({ ok: true, content: '<html>\n<body>pelican</body>' });
  expect(await tools.execute('read_file', { path: 'demo/pelican.html', startLine: 1, endLine: 99 }))
    .toMatchObject({ ok: false, error: { code: 'out_of_bounds', validRange: '1–5' } });

  // Edit file uniquely and reject ambiguous matches unless replaceAll is set.
  const edited = await tools.execute('edit_file', {
    path: 'demo/pelican.html', target: '<body>pelican</body>', replacement: '<body>pelican 3D</body>',
  });
  expect(edited).toMatchObject({ ok: true });
  expect(await readFile(join(root, 'demo/pelican.html'), 'utf8')).toContain('pelican 3D');

  await tools.execute('write_file', { path: 'dup.txt', content: 'foo bar foo' });
  expect(await tools.execute('edit_file', { path: 'dup.txt', target: 'foo', replacement: 'baz' }))
    .toMatchObject({ ok: false, error: { code: 'ambiguous_match' } });
  expect(await tools.execute('edit_file', { path: 'dup.txt', target: 'foo', replacement: 'baz', replaceAll: true }))
    .toMatchObject({ ok: true });
  expect(await readFile(join(root, 'dup.txt'), 'utf8')).toBe('baz bar baz');

  // Block path traversal and symlink escape for read/write/list/edit.
  for (const bad of ['../secret.txt', 'escape/secret.txt', join(parent, 'secret.txt')]) {
    expect(await tools.execute('read_file', { path: bad })).toMatchObject({ ok: false, error: { code: 'invalid_path' } });
    expect(await tools.execute('write_file', { path: bad, content: 'hack' })).toMatchObject({ ok: false, error: { code: 'invalid_path' } });
    expect(await tools.execute('edit_file', { path: bad, target: 'a', replacement: 'b' })).toMatchObject({ ok: false, error: { code: 'invalid_path' } });
  }
  expect(await tools.execute('write_file', { path: 'escape/newdir/file.txt', content: 'hack' }))
    .toMatchObject({ ok: false, error: { code: 'invalid_path' } });
});

test('shell executes commands in workspace, reports failures, and honors approval ladder & dangerous guard', async () => {
  const { root } = await tempWorkspace();
  const tools = createTools(root);

  const ok = await tools.execute('shell', { command: 'node -e "console.log(21 * 2)"' });
  expect(ok).toMatchObject({ ok: true, content: expect.stringContaining('42') });

  const fail = await tools.execute('shell', { command: 'node -e "process.exit(3)"' });
  expect(fail).toMatchObject({ ok: false, error: { code: 'command_failed' } });

  // Timeout and AbortSignal both terminate long-running commands cleanly.
  const timedOut = await tools.execute('shell', { command: 'node -e "setTimeout(() => {}, 5000)"' }, { timeoutMs: 120 });
  expect(timedOut).toMatchObject({ ok: false, error: { code: 'timeout' } });

  const abort = new AbortController();
  setTimeout(() => abort.abort(), 80);
  const aborted = await tools.execute('shell', { command: 'node -e "setTimeout(() => {}, 5000)"' }, { signal: abort.signal });
  expect(aborted).toMatchObject({ ok: false, error: { code: 'interrupted' } });

  // Oversized shell output triggers L1 spill, and read_file on that spill file does not create nested spills (ADR-0013).
  const spillEvents: string[] = [];
  let step = 0;
  let spilledPath = '';
  const spillRuntime = new Runtime({
    workspace: root,
    tools,
    policy: { approvalLevel: 'full-auto', defaultOutputBudget: 200 },
    onEvent: event => {
      if (event.type === 'spill') {
        spillEvents.push(event.toolName);
        spilledPath = event.spillPath;
      }
    },
    model: {
      async decide() {
        step++;
        if (step === 1) {
          return {
            content: '',
            toolCalls: [{ id: 's1', name: 'shell', arguments: JSON.stringify({ command: 'node -e "console.log(\'x\'.repeat(1200))"' }) }],
          };
        }
        if (step === 2) {
          return {
            content: '',
            toolCalls: [{ id: 's2', name: 'read_file', arguments: JSON.stringify({ path: spilledPath }) }],
          };
        }
        return { content: '读取完成' };
      },
    },
  });
  expect(await spillRuntime.turn('大输出测试')).toEqual({ answer: '读取完成' });
  expect(spillEvents).toEqual(['shell']);
  spillRuntime.close();

  // Dangerous shell command still requires approval even in full-auto.
  const asked: string[] = [];
  const runtime = new Runtime({
    workspace: root,
    tools,
    policy: { approvalLevel: 'full-auto' },
    onEvent: () => {},
    requestApproval: async req => {
      asked.push(`${req.toolName}:${req.dangerous}`);
      return 'deny';
    },
    model: {
      async decide({ messages }) {
        const hasToolReply = messages.some(m => m.role === 'tool');
        if (!hasToolReply) {
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: 'shell', arguments: JSON.stringify({ command: 'rm -rf ./tmp' }) }],
          };
        }
        return { content: '已停止危险命令' };
      },
    },
  });
  expect(await runtime.turn('清理')).toEqual({ answer: '已停止危险命令' });
  expect(asked).toEqual(['shell:true']);
  runtime.close();
});

test('Bracketed Paste preserves multiline prompts across chunks and enables/disables terminal mode cleanly', () => {
  const writes: string[] = [];
  const fakeTty = { isTTY: true, write: (s: string) => { writes.push(s); return true; } } as unknown as NodeJS.WriteStream;
  const restore = enterAlternateScreen(fakeTty);
  expect(writes[0]).toContain('\x1b[?2004h');
  restore();
  expect(writes[1]).toContain('\x1b[?2004l');

  const events: MouseEvent[] = [];
  const shortcuts: GlobalShortcut[] = [];
  const pastes: string[] = [];
  const splitter = createMouseChunkSplitter(
    e => events.push(e),
    s => shortcuts.push(s),
    p => pastes.push(p),
  );

  // Split paste start & end across chunk boundaries, with CRLF + bare CR inside.
  const p1 = splitter.push('hi \x1b[20');
  const p2 = splitter.push('0~Line 1\r\nLine 2\rLine 3\x1b[20');
  const p3 = splitter.push('1~\x05 end');
  expect(p1 + p2 + p3).toBe('hi  end');
  expect(pastes).toEqual(['Line 1\nLine 2\nLine 3']);
  expect(shortcuts).toEqual(['ctrl-e']);
  // Bare Esc passes through immediately without getting stuck in pending buffer.
  expect(splitter.push('\x1b')).toBe('\x1b');

  // Split right after bare ESC before [200~ when holdBareEsc is enabled (as in createFilteredStdin).
  const splitPastes: string[] = [];
  const escSplitter = createMouseChunkSplitter(() => {}, undefined, p => splitPastes.push(p), { holdBareEsc: true });
  expect(escSplitter.push('pre\x1b')).toBe('pre');
  expect(escSplitter.hasPending()).toBe(true);
  expect(escSplitter.push('[200~A\r\nB\x1b[201~post')).toBe('post');
  expect(splitPastes).toEqual(['A\nB']);

  // Paste token expansion restores full multiline content cleanly.
  const token = makePasteToken(1, pastes[0]);
  const map = new Map([[token, pastes[0]]]);
  expect(expandPastedTokens(`请帮我实现 ${token}`, map)).toBe('请帮我实现 Line 1\nLine 2\nLine 3');
});

test('large 40KB HTML code blocks stream fast without freezing and fold by default with click hit-testing', () => {
  const bigHtml = '```html\n' + Array.from({ length: 1000 }, (_, i) => `<div id="row-${i}">pelican riding bicycle</div>`).join('\n') + '\n```';
  expect(bigHtml.length).toBeGreaterThan(40_000);

  const t0 = performance.now();
  const rendered = renderMarkdown(bigHtml);
  const singleMs = performance.now() - t0;
  expect(rendered).toContain('row-999');
  expect(singleMs).toBeLessThan(500);

  const stream = createMarkdownStreamRenderer();
  const s0 = performance.now();
  for (let i = 0; i < bigHtml.length; i += 400) {
    stream.push(bigHtml.slice(i, i + 400));
  }
  const streamMs = performance.now() - s0;
  expect(streamMs).toBeLessThan(500);

  // Long code block splits into a default-collapsed code-block item; prose stays normal.
  const split = splitAssistantContent(`说明文字\n\n${bigHtml}\n\n完成总结`, 'a1');
  expect(split.map(item => item.kind)).toEqual(['assistant', 'code-block', 'assistant']);
  const codeItem = split[1] as Extract<TranscriptItem, { kind: 'code-block' }>;
  expect(codeItem.expanded).toBe(false);
  expect(codeItem.lang).toBe('html');
  expect(codeItem.lineCount).toBe(1000);
  expect(formatCodeBlockCard(codeItem)).toHaveLength(1);
  expect(formatCodeBlockCard(codeItem)[0]).toContain('1000 行');

  // Tool group defaults collapsed to 1 summary line and expands into full rail details.
  const toolGroup: Extract<TranscriptItem, { kind: 'tool-group' }> = {
    id: 'tg1',
    kind: 'tool-group',
    expanded: false,
    active: false,
    entries: [
      { text: '│ ✓ list_dir · 4 ms · .（0 项）', toolName: 'list_dir', status: 'success', durationMs: 4, summary: '.（0 项）' },
      { text: '│ ✓ write_file · 8 ms · 已写入 pelican.html', toolName: 'write_file', status: 'success', durationMs: 8, summary: '已写入 pelican.html' },
    ],
  };
  expect(formatToolGroup(toolGroup)).toHaveLength(1);
  expect(formatToolGroup(toolGroup)[0]).toContain('共 2 次');
  expect(formatToolGroup({ ...toolGroup, expanded: true }).length).toBe(4);

  // Click hit-testing locates both tool groups and collapsed code blocks accurately.
  const items: TranscriptItem[] = [
    { id: 'u1', kind: 'user', text: '› 生成 pelican.html' },
    toolGroup,
    codeItem,
  ];
  const lines = buildViewportLines(items, 90);
  const sliced = sliceViewport(lines, 10, 0);
  expect(hitTestCollapsible(sliced.visible, 5, 5)).toBeUndefined();
  expect(hitTestCollapsible(sliced.visible, 6, 5)).toBe('tg1');
  expect(hitTestCollapsible(sliced.visible, 7, 5)).toBe(codeItem.id);

  // Ctrl+E toggles both tool-group and code-block in the latest turn together, and turn completion line formats cleanly.
  const expandedBoth = toggleCollapsibleItems(items, undefined, ['tool-group', 'code-block']);
  expect((expandedBoth[1] as Extract<TranscriptItem, { kind: 'tool-group' }>).expanded).toBe(true);
  expect((expandedBoth[2] as Extract<TranscriptItem, { kind: 'code-block' }>).expanded).toBe(true);
  const collapsedBoth = toggleCollapsibleItems(expandedBoth, undefined, ['tool-group', 'code-block']);
  expect((collapsedBoth[1] as Extract<TranscriptItem, { kind: 'tool-group' }>).expanded).toBe(false);
  expect((collapsedBoth[2] as Extract<TranscriptItem, { kind: 'code-block' }>).expanded).toBe(false);

  expect(formatTurnCompleteLine(2350, 2)).toBe('✓ 回合完成 · 耗时 2.4s · 工具 2 次');
  expect(formatTurnCompleteLine(800, 0)).toBe('✓ 回合完成 · 耗时 0.8s');
});
