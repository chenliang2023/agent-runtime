import { stripVTControlCharacters } from 'node:util';
import { renderMarkdown } from './markdown.js';

function preview(source: string) {
  // Marked hides an unfinished fence header and treats an open display formula as prose.
  let open: { start: number; marker: string; header: string } | undefined;
  for (const match of source.matchAll(/^ {0,3}(`{3,}|~{3,}|\$\$)(.*)$|\$\$[ \t]*$/gm)) {
    const [, marker, rest] = match;
    if (!marker) {
      if (open?.marker === '$$') open = undefined;
    } else if (open) {
      if (marker.startsWith(open.marker) && !rest.trim()) open = undefined;
    } else {
      if (marker.startsWith('`') && rest.includes('`')) continue;
      if (marker === '$$' && rest.includes('$$')) continue;
      open = { start: match.index, marker, header: match[0] };
    }
  }
  if (!open) return renderMarkdown(source);
  const before = renderMarkdown(source.slice(0, open.start));
  const block = source.slice(open.start);
  const parts = [before];
  if (open.marker === '$$') parts.push(stripVTControlCharacters(block));
  else parts.push(stripVTControlCharacters(open.header), renderMarkdown(block));
  return parts.filter(Boolean).join('\n');
}

export function createMarkdownStreamRenderer() {
  let source = '';
  return {
    push(delta: string) {
      source += delta;
      return preview(source);
    },
    finish(answer = source) {
      return renderMarkdown(answer);
    },
    reset() {
      source = '';
    },
  };
}
