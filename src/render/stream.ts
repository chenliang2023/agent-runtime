import { stripVTControlCharacters } from 'node:util';
import { renderMarkdown } from './markdown.js';

const STREAM_HIGHLIGHT_LIMIT = 2_000;

function findOpenBlock(source: string) {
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
  return open;
}

export function createMarkdownStreamRenderer() {
  let source = '';
  let cachedPrefixEnd = -1;
  let cachedPrefixRendered = '';

  function preview(text: string) {
    // Marked hides an unfinished fence header and treats an open display formula as prose.
    const open = findOpenBlock(text);
    if (!open) return renderMarkdown(text);

    if (cachedPrefixEnd !== open.start) {
      cachedPrefixRendered = renderMarkdown(text.slice(0, open.start));
      cachedPrefixEnd = open.start;
    }
    const block = text.slice(open.start);
    const parts = [cachedPrefixRendered];
    if (open.marker === '$$') {
      parts.push(stripVTControlCharacters(block));
    } else if (block.length > STREAM_HIGHLIGHT_LIMIT) {
      // Skip expensive O(N²) re-highlighting on large streaming code blocks.
      parts.push(stripVTControlCharacters(block));
    } else {
      parts.push(stripVTControlCharacters(open.header), renderMarkdown(block));
    }
    return parts.filter(Boolean).join('\n');
  }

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
      cachedPrefixEnd = -1;
      cachedPrefixRendered = '';
    },
  };
}
