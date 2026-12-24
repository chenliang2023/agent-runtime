import { PassThrough } from 'node:stream';

export type MouseEvent =
  | { type: 'click'; col: number; row: number }
  | { type: 'wheel'; direction: 'up' | 'down'; col: number; row: number };

export type GlobalShortcut = 'ctrl-b' | 'ctrl-e' | 'ctrl-o' | 'ctrl-t';

// Alternate screen + SGR mouse + Bracketed Paste Mode (\x1b[?2004h).
const ENTER_ALT_SCREEN = '\x1b[?1049h\x1b[2J\x1b[H\x1b[?1000h\x1b[?1006h\x1b[?2004h';
const LEAVE_ALT_SCREEN = '\x1b[?2004l\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l';

export function enterAlternateScreen(stdout: NodeJS.WriteStream): () => void {
  if (!stdout.isTTY) return () => {};
  let restored = false;
  stdout.write(ENTER_ALT_SCREEN);
  const restore = () => {
    if (restored) return;
    restored = true;
    stdout.write(LEAVE_ALT_SCREEN);
  };
  process.once('exit', restore);
  return () => {
    process.off('exit', restore);
    restore();
  };
}

const SGR_MOUSE_RE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

const SHORTCUT_BYTES: Record<string, GlobalShortcut> = {
  '\x02': 'ctrl-b',
  '\x05': 'ctrl-e',
  '\x0f': 'ctrl-o',
  '\x14': 'ctrl-t',
};

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function parseSgrMouse(button: number, col: number, row: number, action: string): MouseEvent | undefined {
  if (button === 64 && action === 'M') return { type: 'wheel', direction: 'up', col, row };
  if (button === 65 && action === 'M') return { type: 'wheel', direction: 'down', col, row };
  // Primary left button press (ignore drags & modifier-only noise).
  if ((button & 3) === 0 && (button & 32) === 0 && (button & 64) === 0 && action === 'M') {
    return { type: 'click', col, row };
  }
  return undefined;
}

/**
 * Returns the length of any trailing incomplete escape prefix for SGR mouse or bracketed paste.
 * Never buffers a bare single `\x1b` so pressing Esc stays instantaneous.
 */
function incompleteEscapeLength(tail: string, inPaste: boolean, holdBareEsc = false): number {
  if (inPaste) {
    for (let len = Math.min(tail.length, PASTE_END.length - 1); len >= 1; len--) {
      if (PASTE_END.startsWith(tail.slice(-len))) return len;
    }
    return 0;
  }
  const sgr = /\x1b\[<[\d;]*$/.exec(tail);
  if (sgr) return sgr[0].length;
  const minLen = holdBareEsc ? 1 : 2;
  for (let len = Math.min(tail.length, PASTE_START.length - 1); len >= minLen; len--) {
    if (PASTE_START.startsWith(tail.slice(-len))) return len;
  }
  return 0;
}

export function createMouseChunkSplitter(
  onMouse: (event: MouseEvent) => void,
  onShortcut?: (shortcut: GlobalShortcut) => void,
  onPaste?: (text: string) => void,
  options?: { holdBareEsc?: boolean },
) {
  let pending = '';
  let inPaste = false;
  let pasteBuffer = '';
  const holdBareEsc = options?.holdBareEsc ?? false;

  function stripShortcuts(segment: string): string {
    if (!onShortcut) return segment;
    let out = '';
    for (const ch of segment) {
      const shortcut = SHORTCUT_BYTES[ch];
      if (shortcut) onShortcut(shortcut);
      else out += ch;
    }
    return out;
  }

  function processNormalSegment(segment: string): string {
    let passthrough = '';
    let lastIndex = 0;
    SGR_MOUSE_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SGR_MOUSE_RE.exec(segment)) !== null) {
      passthrough += stripShortcuts(segment.slice(lastIndex, match.index));
      const event = parseSgrMouse(Number(match[1]), Number(match[2]), Number(match[3]), match[4]);
      if (event) onMouse(event);
      lastIndex = match.index + match[0].length;
    }
    passthrough += stripShortcuts(segment.slice(lastIndex));
    return passthrough;
  }

  return {
    push(chunk: string): string {
      let data = pending + chunk;
      pending = '';
      let passthrough = '';

      while (data.length > 0) {
        if (inPaste) {
          const endIdx = data.indexOf(PASTE_END);
          if (endIdx >= 0) {
            pasteBuffer += data.slice(0, endIdx);
            const finished = normalizeLineEndings(pasteBuffer);
            pasteBuffer = '';
            inPaste = false;
            if (finished) {
              if (onPaste) onPaste(finished);
              else passthrough += finished;
            }
            data = data.slice(endIdx + PASTE_END.length);
            continue;
          }
          const hold = incompleteEscapeLength(data, true);
          pasteBuffer += hold ? data.slice(0, -hold) : data;
          pending = hold ? data.slice(-hold) : '';
          break;
        }

        const startIdx = data.indexOf(PASTE_START);
        if (startIdx >= 0) {
          passthrough += processNormalSegment(data.slice(0, startIdx));
          inPaste = true;
          pasteBuffer = '';
          data = data.slice(startIdx + PASTE_START.length);
          continue;
        }

        const hold = incompleteEscapeLength(data, false, holdBareEsc);
        const ready = hold ? data.slice(0, -hold) : data;
        pending = hold ? data.slice(-hold) : '';
        passthrough += processNormalSegment(ready);
        break;
      }

      return passthrough;
    },
    hasPending(): boolean {
      return !inPaste && pending.length > 0;
    },
    flush(): string {
      const rest = pending;
      pending = '';
      if (inPaste) {
        const finished = normalizeLineEndings(pasteBuffer + rest);
        pasteBuffer = '';
        inPaste = false;
        if (finished && onPaste) {
          onPaste(finished);
          return '';
        }
        return finished;
      }
      return processNormalSegment(rest);
    },
  };
}

export function createFilteredStdin(
  source: NodeJS.ReadStream,
  onMouse: (event: MouseEvent) => void,
  onShortcut?: (shortcut: GlobalShortcut) => void,
  onPaste?: (text: string, forwardToInput: (raw: string) => void) => void,
): { stdin: NodeJS.ReadStream; cleanup: () => void } {
  const proxy = new PassThrough();
  const forwardToInput = (raw: string) => {
    if (raw) proxy.write(raw);
  };
  const splitter = createMouseChunkSplitter(
    onMouse,
    onShortcut,
    onPaste ? text => onPaste(text, forwardToInput) : undefined,
    { holdBareEsc: true },
  );
  let escTimer: ReturnType<typeof setTimeout> | undefined;

  const clearEscTimer = () => {
    if (escTimer) {
      clearTimeout(escTimer);
      escTimer = undefined;
    }
  };

  const onData = (chunk: Buffer | string) => {
    clearEscTimer();
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const clean = splitter.push(text);
    if (clean) proxy.write(clean);
    if (splitter.hasPending()) {
      escTimer = setTimeout(() => {
        escTimer = undefined;
        const rest = splitter.flush();
        if (rest) proxy.write(rest);
      }, 10);
    }
  };
  const onEnd = () => {
    clearEscTimer();
    const rest = splitter.flush();
    if (rest) proxy.write(rest);
    proxy.end();
  };

  source.on('data', onData);
  source.on('end', onEnd);

  const wrapped = Object.assign(proxy, {
    get isTTY() { return source.isTTY; },
    setRawMode(mode: boolean) {
      source.setRawMode?.(mode);
      return wrapped;
    },
    ref() {
      source.ref?.();
      return wrapped;
    },
    unref() {
      source.unref?.();
      return wrapped;
    },
  }) as unknown as NodeJS.ReadStream;

  return {
    stdin: wrapped,
    cleanup() {
      clearEscTimer();
      source.off('data', onData);
      source.off('end', onEnd);
      proxy.destroy();
    },
  };
}
