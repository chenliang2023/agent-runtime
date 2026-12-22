import { stripVTControlCharacters as plain } from 'node:util';
import { expect, test } from 'vitest';
import { renderMarkdown } from '../src/render/markdown.js';
import { formatEvent, formatStatus } from '../src/render/events.js';

test('Markdown styles text and code and aligns a table with Chinese content', () => {
  const output = renderMarkdown([
    '# 计算', '', '- **答案** 和 *演示*，用 \u0060x\u0060', '', '1. 算式', '2. 结果', '',
    '~~~js', 'const answer = 27;', '~~~', '', '| 工具 | value |', '| --- | --- |', '| calc | 27 |',
  ].join('\n'));
  const text = plain(output);
  expect(text).toContain('计算');
  expect(text).toContain('• 答案 和 演示，用 x');
  expect(text).toContain('1. 算式\n2. 结果');
  expect(text).toContain('const answer = 27;');
  expect(output).toMatch(/\x1b\[\d+mconst\x1b/);
  expect(text).toContain('工具 │ value');
  expect(text).toContain('calc │ 27');
});

test('inline and display math use Unicode and preserve invalid LaTeX and code', () => {
  const output = plain(renderMarkdown(String.raw`$\alpha_i^2 + \frac{1}{2} \le \sqrt{x}$

$$
\sum_{i=0}^{n} \int \ge \ne \times \div \pm \infty \to \beta
$$

$\notARealCommand{x}$

~~~txt
$x^2$
~~~`));
  expect(output).toContain('αᵢ²');
  expect(output).toContain('1/2');
  expect(output).toContain('√x');
  for (const glyph of '≤∑ᵢ₌₀ⁿ∫≥≠×÷±∞→β') expect(output).toContain(glyph);
  expect(output).toContain('$\\notARealCommand{x}$');
  expect(output).toContain('$x^2$');
});

test('Attempt lines and status show tool, failure, timing and context', () => {
  const start = { attemptId: 'a', turn: 1, toolName: 'calculator' };
  expect(formatEvent({ ...start, type: 'attempt.start' })).toContain('calculator');
  const end = formatEvent({
    ...start, type: 'attempt.end', sessionId: 's', status: 'failed', durationMs: 12,
    timestamp: 123, abstractResult: '缺少参数', error: { code: 'invalid_arguments', message: '缺少参数', retryable: false },
  });
  expect(end).toContain('12 ms');
  expect(end).toContain('缺少参数');
  expect(formatEvent({ type: 'turn.end', turn: 1, error: '网络错误' })).toContain('网络错误');
  expect(formatStatus('deepseek-chat', 7, 'todo')).toMatch(/deepseek-chat.*7.*todo/);
});

test('Repair call and Circuit break events identify the tool and outcome', () => {
  const event = { turn: 1, attemptId: 'a', toolName: 'calculator' };
  expect(formatEvent({ ...event, type: 'repair.start' })).toMatch(/修复.*calculator/);
  expect(formatEvent({ ...event, type: 'repair.end', ok: true })).toMatch(/calculator.*修复完成/);
  expect(formatEvent({ ...event, type: 'repair.end', ok: false })).toMatch(/calculator.*修复失败/);
  expect(formatEvent({ ...event, type: 'circuit.open' })).toMatch(/calculator.*熔断/);
});

test('Approval requests, decisions and the status line show the active policy', () => {
  const request = {
    turn: 1, attemptId: 'a', toolName: 'shell', risk: 'exec', level: 'full-auto',
    args: { command: 'git reset --hard' }, dangerous: true,
  } as const;
  const prompt = formatEvent({ ...request, type: 'approval.requested' });
  expect(prompt).toMatch(/shell.*exec.*危险/);
  expect(prompt).toContain('git reset --hard');
  expect(formatEvent({ ...request, type: 'approval.decided', decision: 'allow_once' })).toContain('允许一次');
  expect(formatEvent({ ...request, type: 'approval.decided', decision: 'allow_session' })).toContain('本次会话总是允许');
  expect(formatEvent({ ...request, type: 'approval.decided', decision: 'deny' })).toMatch(/shell.*拒绝/);
  expect(formatStatus('deepseek-chat', 4, 'shell', 0.55, 'full-auto')).toMatch(/deepseek-chat.*4 条消息.*55%.*shell.*full-auto/);
});

test('status shows the live Watermark alongside the message count and active tool', () => {
  expect(formatStatus('deepseek-chat', 7, 'todo', 0.55)).toMatch(/deepseek-chat.*7 条消息.*55%.*todo/);
});

test('Spill reports where to read the full tool output', () => {
  expect(formatEvent({
    type: 'spill', attemptId: 'a', toolName: 'read_docs', spillPath: '.agent/spill/s/a.txt',
    originalChars: 4200, budget: 4000,
  })).toContain('.agent/spill/s/a.txt');
});

test('Pruning reports how many tool results were folded', () => {
  expect(formatEvent({ type: 'prune', attemptIds: ['a', 'b'] })).toContain('2');
});

test('Compaction reports the new summary without printing its contents', () => {
  const line = formatEvent({ type: 'compaction', seq: 5, baseSummary: '目标：完成任务', replayFromSeq: 2 });
  expect(line).toContain('压缩');
  expect(line).not.toContain('完成任务');
});

test('Anchor events name the refreshed source', () => {
  expect(formatEvent({ type: 'anchor', key: 'plan.md', value: '执行计划' })).toContain('plan.md');
});

test('ordinary comparisons in prose stay readable in a terminal', () => {
  expect(plain(renderMarkdown('2 < 3 & 1 > 0'))).toBe('2 < 3 & 1 > 0');
});

test('inline formulas preserve adjacent currency amounts', () => {
  const text = plain(renderMarkdown('It costs $10 and $20. $x$ and $\\alpha_i^2$'));
  expect(text).toBe('It costs $10 and $20. x and αᵢ²');
});

test('display formulas keep Markdown markers and blank lines inside math', () => {
  expect(plain(renderMarkdown('$$\n- x + y\n$$')).trim()).toBe('−x+y');
  expect(plain(renderMarkdown('比较\n$$\na\n\n> b\n$$\n结束'))).toMatch(/比较\s+a>b\s+结束/);
  expect(plain(renderMarkdown('$$\n# invalid\n$$'))).toContain('# invalid');
});

test('task list items keep their checked state', () => {
  expect(plain(renderMarkdown('- [x] done\n- [ ] todo'))).toBe('• [x] done\n• [ ] todo');
});

test('MathML roots, upper and lower limits, and matrices keep their structure', () => {
  expect(plain(renderMarkdown('$\\sqrt[3]{x}$'))).toBe('³√x');
  expect(plain(renderMarkdown('$$\\lim_{x \\to 0} x$$')).trim()).toBe('lim_(x→0)x');
  expect(plain(renderMarkdown('$x \\overset{2}{=} y$'))).toBe('x=²y');
  const matrix = '$$\\begin{pmatrix}1 & 2 \\\\ 3 & 4\\end{pmatrix}$$';
  expect(plain(renderMarkdown(matrix)).trim()).toBe('(1  2\n  3  4)');
});
