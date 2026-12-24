import { stripVTControlCharacters } from 'node:util';
import { renderMarkdown } from './markdown.js';

const STREAM_HIGHLIGHT_LIMIT = 2_000;

function scanBlocks(source: string) {
  let open: { start: number; marker: string; header: string } | undefined;
  let lastClosedEnd = 0;
  for (const match of source.matchAll(/^ {0,3}(`{3,}|~{3,}|\$\$)(.*)$|\$\$[ \t]*$/gm)) {
    const [, marker, rest] = match;
    if (!marker) {
      if (open?.marker === '$$') {
        open = undefined;
        lastClosedEnd = match.index + match[0].length;
      }
    } else if (open) {
      if (marker.startsWith(open.marker) && !rest.trim()) {
        open = undefined;
        lastClosedEnd = match.index + match[0].length;
      }
    } else {
      if (marker.startsWith('`') && rest.includes('`')) continue;
      if (marker === '$$' && rest.includes('$$')) continue;
      open = { start: match.index, marker, header: match[0] };
    }
  }
  return { open, lastClosedEnd };
}

export function createMarkdownStreamRenderer() {
  let source = '';
  let cachedPrefixEnd = -1;
  let cachedPrefixRendered = '';

  function renderCachedPrefix(text: string, end: number) {
    if (cachedPrefixEnd !== end) {
      cachedPrefixRendered = renderMarkdown(text.slice(0, end));
      cachedPrefixEnd = end;
    }
    return cachedPrefixRendered;
  }

  function preview(text: string) {
    // Marked hides an unfinished fence header and treats an open display formula as prose.
    const { open, lastClosedEnd } = scanBlocks(text);
    if (!open) {
      // Once a large fenced block closes, cache everything up to its end so trailing prose deltas stay O(tail).
      if (lastClosedEnd > 0 && text.length > STREAM_HIGHLIGHT_LIMIT) {
        const prefix = renderCachedPrefix(text, lastClosedEnd);
        const tail = text.slice(lastClosedEnd).trimStart();
        return tail ? [prefix, renderMarkdown(tail)].filter(Boolean).join('\n\n') : prefix;
      }
      return renderMarkdown(text);
    }

    const before = renderCachedPrefix(text, open.start);
    const block = text.slice(open.start);
    const parts = [before];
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
