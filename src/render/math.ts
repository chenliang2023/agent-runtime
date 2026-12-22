import { parseDocument } from 'htmlparser2';
import katex from 'katex';

type MathNode = ReturnType<typeof parseDocument>['children'][number];

function script(text: string, position: '^' | '_') {
  const [letters, glyphs] = position === '^'
    ? ['0123456789+-=()inxy', '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁱⁿˣʸ']
    : ['0123456789+-=()aeijklmnoprstux', '₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑᵢⱼₖₗₘₙₒₚᵣₛₜᵤₓ'];
  const chars = Array.from(text.replaceAll('−', '-'));
  if (chars.some(char => !letters.includes(char))) return position + '(' + text + ')';
  return chars.map(char => glyphs[letters.indexOf(char)]).join('');
}

function group(text: string) {
  return text.length === 1 || /^\d+$/.test(text) ? text : '(' + text + ')';
}

function unicode(node: MathNode): string {
  if (node.type === 'text') return node.data.replaceAll('\u2061', '');
  if (node.type !== 'tag' || node.name === 'annotation') return '';
  const parts = node.children.map(unicode);
  const [base, first, second] = parts;
  switch (node.name) {
    case 'mover':
    case 'msup': return base + script(first, '^');
    case 'munder':
    case 'msub': return base + script(first, '_');
    case 'munderover':
    case 'msubsup': return base + script(first, '_') + script(second, '^');
    case 'mfrac': return group(base) + '/' + group(first);
    case 'msqrt': return '√' + group(parts.join(''));
    case 'mroot': return script(first, '^') + '√' + group(base);
    case 'mtable': return parts.join('\n  ');
    case 'mtr': return parts.join('  ');
    case 'mtd': return parts.join('');
    case 'mspace': return ' ';
    default: return parts.join('');
  }
}

export function renderMath(source: string, displayMode: boolean) {
  const delimiter = displayMode ? '$$' : '$';
  const expression = source.slice(delimiter.length, -delimiter.length);
  try {
    const markup = katex.renderToString(expression, { output: 'mathml', displayMode });
    const document = parseDocument(markup, { xmlMode: true });
    const text = document.children.map(unicode).join('');
    return displayMode ? '\n  ' + text + '\n' : text;
  } catch {
    return source;
  }
}
