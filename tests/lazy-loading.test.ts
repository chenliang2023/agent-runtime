import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, onTestFinished, test } from 'vitest';
import { startSession } from '../src/store/session.js';
import { appendTrace } from '../src/store/trace.js';

const cli = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));

// A fresh module cache for every invocation, observing both ESM imports and CommonJS require().
const observe = `
  import { registerHooks } from 'node:module';
  registerHooks({
    resolve(specifier, context, next) {
      if (['openai', 'cli-highlight', 'highlight.js'].includes(specifier)) console.log('loaded', specifier);
      return next(specifier, context);
    }
  });
`;

function run(cwd: string, ...args: string[]) {
  return execFileSync(process.execPath, [
    '--import', import.meta.resolve('tsx'), '--import', 'data:text/javascript,' + encodeURIComponent(observe), ...args,
  ], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, DEEPSEEK_API_KEY: '', AGENT_RUNTIME_HOME: join(tmpdir(), 'agent-lazy-isolated-home') },
  });
}

test('agent help requires a Session ID for trace and resume', () => {
  const help = run(process.cwd(), cli, '--help');
  expect(help).toContain('trace <sessionId>');
  expect(help).toContain('resume <id>');
});

test.each([
  ['sessions', '暂无会话'],
  ['trace sample', 'attemptId=one'],
  ['trace tail', 'attemptId=one'],
  ['experience list', '暂无避坑经验'],
  ['experience clear', '已清空经验库'],
])('agent %s works without loading the model SDK or highlighter', async (command, output) => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-cli-'));
  onTestFinished(() => rm(workspace, { recursive: true, force: true }));
  await appendTrace(workspace, {
    sessionId: 'sample', attemptId: 'one', toolName: 'todo', turn: 1, timestamp: 0,
    durationMs: 3, status: 'success', abstractResult: 'ok',
  });
  const result = run(workspace, cli, ...command.split(' '));
  expect(result).toContain(output);
  expect(result).not.toContain('loaded ');
});

test('TUI Resume rechecks the model configuration even for the startup model', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-tui-'));
  onTestFinished(() => rm(workspace, { recursive: true, force: true }));
  startSession({ workspace, sessionId: 'saved', modelName: 'startup' });
  const result = run(process.cwd(), '--input-type=module', '--eval', String.raw`
    import { PassThrough } from 'node:stream';
    import { setImmediate as tick } from 'node:timers/promises';
    const entry = import.meta.resolve('./src/cli/index.ts');
    process.chdir(process.argv.pop());
    const ready = Promise.withResolvers();
    const input = Object.assign(new PassThrough(), { isTTY: true, ref() {}, unref() {}, setRawMode: ready.resolve });
    Object.defineProperty(process, 'stdin', { value: input });
    process.env.DEEPSEEK_MODEL = 'startup';
    process.env.DEEPSEEK_API_KEY = 'test';
    const app = import(entry);
    await ready.promise;
    process.env.DEEPSEEK_API_KEY = '';
    for (const key of ['/resume saved', '\r', '\x03']) {
      input.write(key);
      await tick();
      await tick();
    }
    await app;
  `, workspace);
  expect(result).toContain('DEEPSEEK_API_KEY');
  expect(result).not.toContain('loaded openai');
});

test('Markdown loads the highlighter for the first code block, including after streaming plain text', () => {
  const result = run(process.cwd(), '--input-type=module', '--eval', `
    import { renderMarkdown } from './src/render/markdown.ts';
    import { createMarkdownStreamRenderer } from './src/render/stream.ts';
    const stream = createMarkdownStreamRenderer();
    console.log(stream.push('正文 **强调** 和 $x$'));
    console.log(renderMarkdown('- 列表\\n\\n|表|\\n|--|\\n|值|'));
    console.log('before code');
    console.log(renderMarkdown('~~~js\\nconst x = 1;\\n~~~'));
  `);
  const [prose, code] = result.split('before code');
  expect(prose).toContain('正文');
  expect(prose).not.toContain('loaded ');
  expect(code).toContain('loaded cli-highlight');
  expect(code).toContain('const');
});

test('DeepSeek checks the API key at startup and loads the SDK only on the first request', () => {
  const result = run(process.cwd(), '--input-type=module', '--eval', `
    import { deepSeek } from './src/model/deepseek.ts';
    try { deepSeek('model'); } catch (error) { console.log(error.message); }
    process.env.DEEPSEEK_API_KEY = 'test';
    globalThis.fetch = async () => { throw new Error('offline'); };
    const model = deepSeek('model');
    console.log('before request');
    await model.decide({ messages: [], tools: [], onDelta() {}, signal: AbortSignal.abort() }).catch(() => {});
  `);
  const [startup, request] = result.split('before request');
  expect(startup).toContain('DEEPSEEK_API_KEY');
  expect(startup).not.toContain('loaded openai');
  expect(request).toContain('loaded openai');
});
