import { PassThrough } from 'node:stream';

export type MouseEvent =
  | { type: 'click'; col: number; row: number }
  | { type: 'wheel'; direction: 'up' | 'down'; col: number; row: number };

export type GlobalShortcut = 'ctrl-b' | 'ctrl-o' | 'ctrl-t';

const ENTER_ALT_SCREEN = '\x1b[?1049h\x1b[2J\x1b[H\x1b[?1000h\x1b[?1006h';
const LEAVE_ALT_SCREEN = '\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l';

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
const INCOMPLETE_SGR_RE = /\x1b(?:\[(?:<[\d;]*)?)?$/;

const SHORTCUT_BYTES: Record<string, GlobalShortcut> = {
  '\x02': 'ctrl-b',
  '\x0f': 'ctrl-o',
  '\x14': 'ctrl-t',
};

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
 * Splits incoming terminal stdin chunks into regular keystroke data, SGR mouse events,
 * and intercepted global Ctrl shortcuts (Ctrl+B/O/T) so neither mouse sequences nor
 * global shortcuts leak characters into ink-text-input.
 */
export function createMouseChunkSplitter(
  onMouse: (event: MouseEvent) => void,
  onShortcut?: (shortcut: GlobalShortcut) => void,
) {
  let pending = '';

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

  return {
    push(chunk: string): string {
      const data = pending + chunk;
      pending = '';

      let passthrough = '';
      let lastIndex = 0;
      SGR_MOUSE_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = SGR_MOUSE_RE.exec(data)) !== null) {
        passthrough += stripShortcuts(data.slice(lastIndex, match.index));
        const event = parseSgrMouse(Number(match[1]), Number(match[2]), Number(match[3]), match[4]);
        if (event) onMouse(event);
        lastIndex = match.index + match[0].length;
      }

      const tail = data.slice(lastIndex);
      const incomplete = INCOMPLETE_SGR_RE.exec(tail);
      if (incomplete && incomplete[0].startsWith('\x1b[<')) {
        passthrough += stripShortcuts(tail.slice(0, incomplete.index));
        pending = incomplete[0];
      } else {
        passthrough += stripShortcuts(tail);
      }
      return passthrough;
    },
    flush(): string {
      const rest = pending;
      pending = '';
      return stripShortcuts(rest);
    },
  };
}

export function createFilteredStdin(
  source: NodeJS.ReadStream,
  onMouse: (event: MouseEvent) => void,
  onShortcut?: (shortcut: GlobalShortcut) => void,
): { stdin: NodeJS.ReadStream; cleanup: () => void } {
  const proxy = new PassThrough();
  const splitter = createMouseChunkSplitter(onMouse, onShortcut);

  const onData = (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const clean = splitter.push(text);
    if (clean) proxy.write(clean);
  };
  const onEnd = () => {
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
      source.off('data', onData);
      source.off('end', onEnd);
      proxy.destroy();
    },
  };
}
