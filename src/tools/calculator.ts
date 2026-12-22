import { failure } from './registry.js';
import type { ToolResult } from '../domain.js';

export function calculate({ expression }: { expression: string }): ToolResult {
  let position = 0;
  function skipSpace() {
    while (/\s/.test(expression.charAt(position))) position++;
  }

  function take(symbol: string) {
    if (expression[position] !== symbol) return false;
    position++;
    skipSpace();
    return true;
  }

  function factor(): number {
    if (take('+')) return factor();
    if (take('-')) return -factor();
    if (take('(')) {
      const value = sum();
      if (!take(')')) throw new SyntaxError('缺少右括号');
      return value;
    }
    const number = /^(?:\d+\.?\d*|\.\d+)/.exec(expression.slice(position));
    if (!number) throw new SyntaxError('需要数字或括号');
    position += number[0].length;
    skipSpace();
    return Number(number[0]);
  }

  function product() {
    let value = factor();
    while (true) {
      if (take('*')) value *= factor();
      else if (take('/')) {
        const divisor = factor();
        if (divisor === 0) throw new RangeError('除数不能为零');
        value /= divisor;
      } else return value;
    }
  }

  function sum() {
    let value = product();
    while (true) {
      if (take('+')) value += product();
      else if (take('-')) value -= product();
      else return value;
    }
  }

  try {
    skipSpace();
    const result = sum();
    if (position !== expression.length) throw new SyntaxError('多余的字符');
    if (!Number.isFinite(result)) return failure('overflow', '结果超出数值范围');
    return { ok: true, summary: String(result), content: String(result) };
  } catch (error) {
    if (error instanceof SyntaxError) return failure('syntax_error', error.message);
    if (error instanceof RangeError) return failure('division_by_zero', error.message);
    throw error;
  }
}
