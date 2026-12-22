import { stripVTControlCharacters as plain } from 'node:util';
import { expect, test } from 'vitest';
import { renderMarkdown } from '../src/render/markdown.js';
import { createMarkdownStreamRenderer } from '../src/render/stream.js';

test.each(['```', '~~~'])('a partial %s fence stays visible and its code grows character by character', fence => {
  const stream = createMarkdownStreamRenderer();
  let source = '';
  for (const char of fence + 'ts') {
    source += char;
    expect(plain(stream.push(char))).toContain(source);
  }
  const code = 'const result = 21 * 2;';
  source += '\n';
  stream.push('\n');
  let preview = '';
  for (const char of code) {
    source += char;
    preview = stream.push(char);
    expect(plain(preview)).toContain(source.split('\n')[1].trimEnd());
  }
  expect(preview).toMatch(/\x1b\[\d+mconst\x1b/);
  expect(stream.finish()).toBe(renderMarkdown(source));
  const rest = '\n' + fence + '\n\n$x^2$';
  expect(plain(stream.push(rest))).toContain('x²');
  expect(stream.finish()).toBe(renderMarkdown(source + rest));
});

test('chunked Markdown keeps incomplete formulas, unknown code, emphasis, lists and tables readable', () => {
  const stream = createMarkdownStreamRenderer();
  let source = '';
  const chunks = [
    ['# Title\n\n**str', 'str'], ['ong** *em', 'em'], ['* and `inline', 'inline'],
    ['` $x^', '$x^'], ['2$\n\n$$\n- x +', '- x +'], [' y\n$$\n\n- par', 'par'],
    ['tial\n\n| a | b |\n|---|', 'a'], ['---|\n| row', 'row'],
    [' | 2 |\n\n~~~unk', '~~~unk'], ['nown\nfoo($x$', 'foo($x$'], [')\n~~~', 'foo($x$)'],
  ];
  for (const [delta, visible] of chunks) {
    source += delta;
    expect(plain(stream.push(delta))).toContain(visible);
  }
  expect(stream.finish()).toBe(renderMarkdown(source));
  stream.reset();
  expect(stream.finish()).toBe('');
  expect(stream.push('new')).toBe('new');
});

test.each(['```inline```', '$$x^2$$ text'])('%s leaves following prose and fences readable', first => {
  const stream = createMarkdownStreamRenderer();
  const prose = first + '\n\n**Next**\n\n';
  expect(stream.push(prose)).toBe(renderMarkdown(prose));
  const code = '```js\nconst answer = 42;';
  const draft = stream.push(code);
  expect(plain(draft)).toContain('Next\n```js\nconst answer = 42;');
  expect(draft).toMatch(/\x1b\[\d+mconst\x1b/);
  const end = '\n```\n\nDone';
  const complete = renderMarkdown(prose + code + end);
  expect(stream.push(end)).toBe(complete);
  expect(stream.finish()).toBe(complete);
});

test('a display formula closing on the expression line releases the following code block', () => {
  const stream = createMarkdownStreamRenderer();
  stream.push('$$\nx^');
  const draft = stream.push('2$$\n\n~~~js\nconst answer = 42;');
  expect(plain(draft)).toContain('x²');
  expect(draft).toMatch(/\x1b\[\d+mconst\x1b/);
});

test('arbitrary boundaries preserve exact final ANSI output, including unfinished input', () => {
  const stream = createMarkdownStreamRenderer();
  for (const text of [
    'before\n\n```t', 'unknown\n\n~~~???\nhello', '*italic', '**strong', '`code', '$x_', '$$\\sqrt{',
    'a $x^2$\n\n```js\nconst x = 1;\n```\n\n$$\\frac{1}{2}$$',
  ]) {
    for (const size of [1, 2, 7, 13]) {
      stream.reset();
      for (let i = 0; i < text.length; i += size) stream.push(text.slice(i, i + size));
      expect(stream.finish()).toBe(renderMarkdown(text));
    }
  }
});
