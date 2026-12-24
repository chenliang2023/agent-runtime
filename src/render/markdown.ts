import { createRequire } from 'node:module';
import { stripVTControlCharacters } from 'node:util';
import { Chalk } from 'chalk';
import { Marked } from 'marked';
import stringWidth from 'string-width';
import { renderMath } from './math.js';
import { detectColorLevel } from './theme.js';

const color = new Chalk({ level: detectColorLevel() || 1 });
let highlighter: typeof import('cli-highlight') | undefined;
const markdown = new Marked({
  extensions: [{
    name: 'displayFormula',
    level: 'block',
    start: source => source.search(/^\$\$/m),
    tokenizer(source) {
      const match = /^\$\$[\s\S]+?\$\$(?=[ \t]*(?:\n|$))/.exec(source);
      if (match) return { type: 'displayFormula', raw: match[0] };
    },
    renderer: token => renderMath(token.raw.trimEnd(), true) + '\n',
  }, {
    name: 'formula',
    level: 'inline',
    start: source => source.indexOf('$'),
    tokenizer(source) {
      const match = /^\$\$[\s\S]+?\$\$|^\$(?!\$|\s)(?:\\.|[^$\n\\])+?(?<!\s)\$/.exec(source);
      if (match) return { type: 'formula', raw: match[0] };
    },
    renderer: token => renderMath(token.raw, token.raw.startsWith('$$')),
  }],
  renderer: {
    text(token) {
      return 'tokens' in token && token.tokens ? this.parser.parseInline(token.tokens) : token.text;
    },
    heading({ tokens }) { return color.bold.cyan(this.parser.parseInline(tokens)) + '\n\n'; },
    paragraph({ tokens }) { return this.parser.parseInline(tokens) + '\n\n'; },
    strong({ tokens }) { return color.bold(this.parser.parseInline(tokens)); },
    em({ tokens }) { return color.italic(this.parser.parseInline(tokens)); },
    del({ tokens }) { return color.strikethrough(this.parser.parseInline(tokens)); },
    codespan({ text }) { return color.yellow(text); },
    br() { return '\n'; },
    hr() { return '────────────\n'; },
    html({ text }) { return text; },
    link({ tokens, href }) { return this.parser.parseInline(tokens) + ' (' + href + ')'; },
    image({ text, href }) { return text + ' (' + href + ')'; },
    blockquote({ tokens }) { return color.dim(this.parser.parse(tokens).trimEnd().replace(/^/gm, '│ ')) + '\n\n'; },
    list({ ordered, start, items }) {
      return items.map((item, i) => {
        let prefix = ordered ? Number(start) + i + '. ' : '• ';
        if (item.task) prefix += item.checked ? '[x] ' : '[ ] ';
        return prefix + this.parser.parse(item.tokens, false).trimEnd().replace(/\n/g, '\n  ');
      }).join('\n') + '\n\n';
    },
    code({ text, lang }) {
      // Avoid multi-second synchronous regex highlighting freezes on huge code blocks.
      if (text.length > 8_000) return text + '\n\n';
      const { highlight, supportsLanguage } = highlighter ??= createRequire(import.meta.url)('cli-highlight');
      const language = lang?.split(/\s/)[0];
      if (language && !supportsLanguage(language)) return text + '\n\n';
      const theme = { keyword: color.magenta, string: color.green, number: color.cyan, comment: color.dim };
      return highlight(text, { language, theme, ignoreIllegals: true }) + '\n\n';
    },
    table({ header, rows }) {
      const cells = [header, ...rows].map(row => row.map(cell => this.parser.parseInline(cell.tokens)));
      const widths = header.map((_, i) => Math.max(...cells.map(row => stringWidth(row[i]))));
      const lines = cells.map(row => row.map((cell, i) => {
        return cell + ' '.repeat(widths[i] - stringWidth(cell));
      }).join(' │ ').trimEnd());
      lines.splice(1, 0, widths.map(width => '─'.repeat(width)).join('─┼─'));
      return lines.join('\n') + '\n\n';
    },
  },
});

export function renderMarkdown(source: string): string {
  const text = stripVTControlCharacters(source);
  try {
    return markdown.parse(text, { async: false }).trimEnd();
  } catch {
    return text;
  }
}
