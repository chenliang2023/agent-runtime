import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { ToolRegistry } from '../src/tools/registry.js';
import { createTools } from '../src/tools/index.js';

test('the Tool Registry validates the advertised schema and catches handler errors', async () => {
  const tools = new ToolRegistry();
  const parameters = {
    type: 'object', properties: { value: { type: 'integer', minimum: 1 } }, required: ['value'],
  };
  tools.registerTool({
    name: 'example', kind: 'readonly', risk: 'read', description: 'example', parameters,
    handler: async () => { throw new Error('offline'); },
  });
  expect(tools.definitions()[0].parameters).toEqual(parameters);
  expect(await tools.execute('example', { value: 0 })).toMatchObject({
    ok: false, summary: expect.any(String), error: { code: 'invalid_arguments', retryable: false },
  });
  expect(await tools.execute('example', { value: 1 })).toMatchObject({
    ok: false, error: { code: 'tool_error', message: 'offline', retryable: false },
  });
});

test('the Tool Registry passes the request ID to the handler after validation', async () => {
  const tools = new ToolRegistry();
  const ids: (string | undefined)[] = [];
  tools.registerTool({
    name: 'lookup', kind: 'readonly', risk: 'read', description: 'lookup', parameters: { type: 'object' },
    handler: (_, context) => {
      ids.push(context?.requestId);
      return { ok: true, summary: 'done', content: 'done' };
    },
  });
  await tools.executeCall('lookup', 'null', { requestId: 'invalid' });
  await tools.executeCall('lookup', '{}', { requestId: 'first' });
  await tools.execute('lookup', {}, { requestId: 'second' });
  expect(ids).toEqual(['first', 'second']);
});

test('read-only providers expose structured mock data and can be replaced', async () => {
  const tools = createTools('.');
  const query = { query: 'Ink' };
  const search = await tools.execute('search', query);
  expect(search).toMatchObject({ ok: true, content: expect.stringContaining('Ink') });
  expect(await tools.execute('search', query)).toEqual(search);
  const weather = await tools.execute('weather', { city: '北京' });
  expect(weather).toMatchObject({ ok: true });
  if (weather.ok) expect(JSON.parse(weather.content)).toMatchObject({ city: '北京', temperatureC: 22 });
  const custom = createTools('.', {
    search: async query => [{ title: query, url: 'https://example.org' }],
    weather: async city => ({ city, temperatureC: 5, condition: '雨' }),
  });
  expect(await custom.execute('search', query)).toMatchObject({ content: expect.stringContaining('example.org') });
  expect(await custom.execute('weather', { city: '上海' })).toMatchObject({ content: expect.stringContaining('雨') });
});

async function workspace() {
  const parent = await mkdtemp(join(tmpdir(), 'agent-tools-'));
  onTestFinished(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'workspace');
  await mkdir(root);
  return root;
}

test('read_docs lists docs and reads inclusive lines within the workspace only', async () => {
  const root = await workspace();
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'docs/guide.md'), 'one\r\ntwo\r\nthree');
  await writeFile(join(root, '../private.md'), 'outside');
  await symlink(join(root, '..'), join(root, 'link'), 'junction');
  const tools = createTools(root);
  expect(await tools.execute('read_docs', {})).toMatchObject({ content: expect.stringContaining('docs/guide.md') });
  expect(await tools.execute('read_docs', { path: 'docs/guide.md', startLine: 2, endLine: 3 }))
    .toMatchObject({ ok: true, content: 'two\nthree' });
  for (const path of ['../nonexistent.md', '..', '../private.md', 'link/private.md', join(root, '../private.md')]) {
    expect(await tools.execute('read_docs', { path })).toMatchObject({ ok: false, error: { code: 'invalid_path' } });
  }
});

test('read_docs suggests valid lines and candidate files for out-of-bound errors', async () => {
  const root = await workspace();
  await writeFile(join(root, 'guide.md'), 'one\ntwo');
  const tools = createTools(root);
  for (const range of [{ startLine: 2, endLine: 1 }, { endLine: 3 }]) {
    expect(await tools.execute('read_docs', { path: 'guide.md', ...range })).toMatchObject({
      ok: false, error: { code: 'invalid_range', validRange: '1–2', hint: expect.stringContaining('endLine') },
    });
  }
  expect(await tools.execute('read_docs', { path: 'missing.md' })).toMatchObject({
    ok: false, error: { code: 'not_found', hint: expect.stringContaining('guide.md') },
  });
});

test('todo changes persist across Tool Registries and invalid updates preserve the file', async () => {
  const root = await workspace();
  const run = async (args: object) => {
    const result = await createTools(root).execute('todo', args);
    if (!result.ok) throw new Error(result.error.message);
    return JSON.parse(result.content);
  };
  const [{ id }] = await run({ action: 'add', text: 'initial' });
  await run({ action: 'update', id, text: 'revised' });
  await run({ action: 'complete', id });
  expect(await run({ action: 'list' })).toEqual([{ id, text: 'revised', done: true }]);
  const path = join(root, '.agent/anchors/todo.json');
  const before = await readFile(path, 'utf8');
  expect(await createTools(root).execute('todo', { action: 'update', id })).toMatchObject({ ok: false });
  expect(await readFile(path, 'utf8')).toBe(before);
  await run({ action: 'remove', id });
  expect(await run({ action: 'list' })).toEqual([]);
});

test('the built-in model tools expose their kinds, risks and schemas', () => {
  const definitions = createTools('.').definitions();
  expect(definitions.map(tool => tool.name).sort()).toEqual([
    'calculator', 'edit_file', 'list_dir', 'read_docs', 'read_file', 'search', 'shell', 'todo', 'weather', 'write_file',
  ]);
  const expected: Record<string, [string, string]> = {
    calculator: ['readonly', 'read'],
    search: ['readonly', 'read'],
    weather: ['readonly', 'read'],
    read_docs: ['readonly', 'read'],
    list_dir: ['readonly', 'read'],
    read_file: ['readonly', 'read'],
    todo: ['mutating', 'write'],
    write_file: ['mutating', 'write'],
    edit_file: ['mutating', 'write'],
    shell: ['mutating', 'exec'],
  };
  for (const tool of definitions) {
    expect(tool.parameters.type).toBe('object');
    expect([tool.kind, tool.risk]).toEqual(expected[tool.name]);
  }
});

test('calculator handles precedence, unary negatives, decimals and structured errors', async () => {
  const tools = createTools('.');
  const evaluate = (expression: string) => tools.execute('calculator', { expression });
  expect(await evaluate('3*(4+5)')).toMatchObject({ ok: true, content: '27' });
  expect(await evaluate('+5')).toMatchObject({ ok: true, content: '5' });
  expect(await evaluate(' + (2 + 3) ')).toMatchObject({ ok: true, content: '5' });
  expect(await evaluate(' -(.5 + 1.5) * 4 / 2 - -1 ')).toMatchObject({ ok: true, content: '-3' });
  expect(await evaluate('1/(1-1)')).toMatchObject({ ok: false, error: { code: 'division_by_zero' } });
  for (const expression of ['2 +', '1 2', 'process.exit()', '(3*4']) {
    expect(await evaluate(expression)).toMatchObject({ ok: false, error: { code: 'syntax_error' } });
  }
});
