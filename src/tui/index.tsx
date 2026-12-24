import { basename } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, render, useApp, useInput, useStdout } from 'ink';
import Spinner from 'ink-spinner';
import TextInput from 'ink-text-input';
import stringWidth from 'string-width';
import type { ApprovalDecision, ApprovalRequest, ThemeName } from '../domain.js';
import { formatEvent, formatRail, formatWatermarkBar } from '../render/events.js';
import { sessionLabel } from '../render/listings.js';
import { createMarkdownStreamRenderer } from '../render/stream.js';
import { detectColorLevel, getTheme, inkColor, type Theme, type ThemeContext } from '../render/theme.js';
import type { RuntimeEvent } from '../runtime/index.js';
import { nextThinkingLevel } from '../user-config.js';
import { approvalKey, approvalLayout } from './approval.js';
import { createSessionCommands, parseInput, type PanelName, type SessionOptions } from './commands.js';
import { EndpointPanel, ModelPanel, ThemePanel, ThinkingPanel } from './panels.js';
import { createFilteredStdin, enterAlternateScreen, type GlobalShortcut, type MouseEvent } from './screen.js';
import { completeSlashCommand, filterSlashCommands, type SlashCommandSpec } from './slash-menu.js';
import {
  buildViewportLines,
  expandPastedTokens,
  historyToTranscript,
  hitTestCollapsible,
  makePasteToken,
  maskSensitiveCommandEcho,
  sliceViewport,
  splitAssistantContent,
  type ToolGroupEntry,
  type TranscriptItem,
  type ViewportLine,
} from './viewport.js';

export type TuiOptions = Omit<SessionOptions, 'onEvent' | 'requestApproval'>;

interface PendingApproval {
  request: ApprovalRequest;
  decide: (choice: ApprovalDecision) => void;
}

interface InputEvents {
  subscribeMouse: (listener: (event: MouseEvent) => void) => () => void;
  subscribeShortcut: (listener: (shortcut: GlobalShortcut) => void) => () => void;
  subscribePaste: (listener: (text: string, forwardToInput: (raw: string) => void) => void) => () => void;
}

const PANEL_HEIGHT: Record<PanelName, number> = {
  endpoint: 10,
  model: 10,
  thinking: 10,
  theme: 6,
};

const STREAM_THROTTLE_MS = 50;

function truncateLine(text: string, maxWidth: number): string {
  const width = Math.max(4, maxWidth);
  if (stringWidth(text) <= width) return text;
  let out = '';
  let used = 0;
  for (const ch of Array.from(text)) {
    const w = stringWidth(ch);
    if (used + w + 1 > width) break;
    out += ch;
    used += w;
  }
  return out + '…';
}

function ApprovalPrompt({
  request, decide, columns, theme, colorLevel,
}: PendingApproval & ThemeContext & { columns: number }) {
  const { options, direction } = approvalLayout(request.dangerous, columns);
  const accent = request.dangerous
    ? inkColor(theme, 'danger', colorLevel)
    : inkColor(theme, 'warning', colorLevel);
  const [selected, setSelected] = useState(0);
  useInput((input, key) => {
    // Ink marks a bare Esc as Meta too.
    const action = approvalKey(options, selected, input, key.escape ? { ...key, meta: false } : key);
    if (typeof action === 'number') setSelected(action);
    else if (action) decide(action);
  });
  return <Box flexDirection="column" borderStyle="round" borderColor={accent} paddingX={1}>
    <Text color={accent}>{formatEvent({ type: 'approval.requested', ...request })}</Text>
    <Box flexDirection={direction} columnGap={2}>
      {options.map(({ choice, label }, index) => <Text key={choice} color={accent} inverse={selected === index}>
        {label}
      </Text>)}
    </Box>
    <Text dimColor>↑↓ / ←→ 选择，Enter 确定，Esc 拒绝</Text>
  </Box>;
}

function SlashCommandMenu({
  matches, selectedIndex, theme, colorLevel, maxWidth,
}: ThemeContext & {
  matches: SlashCommandSpec[];
  selectedIndex: number;
  maxWidth: number;
}) {
  const border = inkColor(theme, 'accent', colorLevel);
  const primary = inkColor(theme, 'primary', colorLevel);
  const muted = inkColor(theme, 'muted', colorLevel);

  const visibleCount = 8;
  const start = Math.max(0, Math.min(selectedIndex - Math.floor(visibleCount / 2), matches.length - visibleCount));
  const slice = matches.slice(start, start + visibleCount);
  const innerWidth = Math.max(16, maxWidth - 4);

  return <Box flexDirection="column" borderStyle="round" borderColor={border} paddingX={1}>
    <Text color={border} bold>{truncateLine(`${theme.icons.hint} 斜杠命令 (${matches.length})`, innerWidth)}</Text>
    {slice.length === 0 ? (
      <Text color={muted}>{truncateLine('无匹配命令，按 Enter 本地提示或 Esc 关闭', innerWidth)}</Text>
    ) : (
      slice.map((spec, idx) => {
        const realIndex = start + idx;
        const isSelected = realIndex === selectedIndex;
        const cmdLabel = spec.name + (spec.argsHint ? ' ' + spec.argsHint : '');
        const line = `${isSelected ? '▸' : ' '} ${cmdLabel.padEnd(28)} ${spec.description}`;
        return <Text key={spec.name} color={isSelected ? primary : undefined} inverse={isSelected}>
          {truncateLine(line, innerWidth)}
        </Text>;
      })
    )}
    <Text color={muted}>{truncateLine('↑↓ 选择 · Tab 补全 · Enter 执行 · Esc 关闭', innerWidth)}</Text>
  </Box>;
}

function useTerminalSize() {
  const { stdout } = useStdout();
  const [size, setSize] = useState({
    columns: stdout.columns || 100,
    rows: stdout.rows || 30,
  });
  useEffect(() => {
    const resize = () => setSize({
      columns: stdout.columns || 100,
      rows: stdout.rows || 30,
    });
    stdout.on('resize', resize);
    return () => { stdout.off('resize', resize); };
  }, [stdout]);
  return size;
}

function App({ events, ...options }: TuiOptions & { events: InputEvents }) {
  const { exit } = useApp();
  const { columns, rows } = useTerminalSize();
  const colorLevel = useMemo(() => detectColorLevel(), []);

  const [input, setInput] = useState('');
  const [inputKey, setInputKey] = useState(0);
  const [menuIndex, setMenuIndex] = useState(0);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const [draft, setDraft] = useState('');
  const [stream] = useState(createMarkdownStreamRenderer);
  const [activity, setActivity] = useState('');
  const [tool, setTool] = useState<string>();
  const [pending, setPending] = useState<PendingApproval>();
  const [activePanel, setActivePanel] = useState<PanelName>();
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [scrollFromBottom, setScrollFromBottom] = useState(0);
  const [, setSettingsTick] = useState(0);

  const submitting = useRef(false);
  const itemSeq = useRef(0);
  const pasteSeq = useRef(0);
  const pastedMap = useRef(new Map<string, string>());
  const activeThinkingId = useRef<string | undefined>(undefined);
  const activeToolGroupId = useRef<string | undefined>(undefined);
  const turnStartedAtRef = useRef<number>(0);
  const turnToolCountRef = useRef<number>(0);
  const pendingDeltaRef = useRef('');
  const deltaTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  function nextId(prefix: string) {
    return `${prefix}-${++itemSeq.current}`;
  }

  function replaceInput(nextValue: string) {
    setInput(nextValue);
    setInputKey(k => k + 1);
  }

  function appendItems(...next: TranscriptItem[]) {
    if (!next.length) return;
    setItems(prev => [...prev, ...next]);
    setScrollFromBottom(0);
  }

  function clearDeltaTimer() {
    if (deltaTimerRef.current) {
      clearTimeout(deltaTimerRef.current);
      deltaTimerRef.current = undefined;
    }
    pendingDeltaRef.current = '';
  }

  function flushPendingDelta() {
    if (deltaTimerRef.current) {
      clearTimeout(deltaTimerRef.current);
      deltaTimerRef.current = undefined;
    }
    const chunk = pendingDeltaRef.current;
    if (!chunk) return;
    pendingDeltaRef.current = '';
    setDraft(stream.push(chunk));
  }

  function finalizeActiveThinking() {
    const id = activeThinkingId.current;
    if (!id) return;
    activeThinkingId.current = undefined;
    const now = Date.now();
    setItems(prev => prev.map(item =>
      item.id === id && item.kind === 'thinking'
        ? { ...item, active: false, durationMs: Math.max(0, now - item.startedAt) }
        : item,
    ));
  }

  function finalizeActiveToolGroup() {
    const id = activeToolGroupId.current;
    if (!id) return;
    activeToolGroupId.current = undefined;
    setItems(prev => prev.map(item =>
      item.id === id && item.kind === 'tool-group' ? { ...item, active: false } : item,
    ));
  }

  function recordToolEntry(entry: ToolGroupEntry, replaceRunningTool?: string) {
    const currentId = activeToolGroupId.current;
    if (!currentId) {
      const id = nextId('tools');
      activeToolGroupId.current = id;
      appendItems({ id, kind: 'tool-group', entries: [entry], expanded: false, active: entry.status === 'running' });
      return;
    }
    setItems(prev => prev.map(item => {
      if (item.id !== currentId || item.kind !== 'tool-group') return item;
      const entries = [...item.entries];
      if (replaceRunningTool) {
        const idx = entries.findLastIndex(e => e.toolName === replaceRunningTool && e.status === 'running');
        if (idx >= 0) entries[idx] = entry;
        else entries.push(entry);
      } else {
        entries.push(entry);
      }
      const stillRunning = entries.some(e => e.status === 'running');
      return { ...item, entries, active: stillRunning };
    }));
  }

  function resetTurn(clearDraft = true) {
    clearDeltaTimer();
    finalizeActiveThinking();
    finalizeActiveToolGroup();
    if (clearDraft) {
      stream.reset();
      setDraft('');
    }
    setActivity('');
    setTool(undefined);
    setPending(undefined);
  }

  function onEvent(event: RuntimeEvent) {
    switch (event.type) {
      case 'model.thinking': {
        const currentId = activeThinkingId.current;
        if (!currentId) {
          const id = nextId('think');
          activeThinkingId.current = id;
          appendItems({
            id,
            kind: 'thinking',
            text: event.delta,
            expanded: false,
            active: true,
            startedAt: Date.now(),
          });
        } else {
          setItems(prev => prev.map(item =>
            item.id === currentId && item.kind === 'thinking'
              ? { ...item, text: item.text + event.delta, durationMs: Date.now() - item.startedAt }
              : item,
          ));
        }
        break;
      }
      case 'model.delta':
        finalizeActiveThinking();
        finalizeActiveToolGroup();
        pendingDeltaRef.current += event.delta;
        if (!deltaTimerRef.current) {
          deltaTimerRef.current = setTimeout(flushPendingDelta, STREAM_THROTTLE_MS);
        }
        break;
      case 'approval.requested':
        break;
      case 'turn.start':
        turnStartedAtRef.current = Date.now();
        turnToolCountRef.current = 0;
        clearDeltaTimer();
        finalizeActiveThinking();
        finalizeActiveToolGroup();
        stream.reset();
        setDraft('');
        setActivity(formatRail(event));
        break;
      case 'model.retry':
        clearDeltaTimer();
        finalizeActiveThinking();
        stream.reset();
        setDraft('');
        setActivity(formatRail(event));
        break;
      case 'attempt.start':
        clearDeltaTimer();
        finalizeActiveThinking();
        stream.reset();
        setDraft('');
        setTool(event.toolName);
        setActivity(formatRail(event));
        recordToolEntry({
          text: formatRail(event),
          toolName: event.toolName,
          status: 'running',
        });
        break;
      case 'attempt.end': {
        turnToolCountRef.current += 1;
        setTool(undefined);
        recordToolEntry({
          text: formatRail(event),
          toolName: event.toolName,
          status: event.status,
          durationMs: event.durationMs,
          summary: event.abstractResult,
        }, event.toolName);
        setActivity(formatRail({ type: 'turn.start', turn: event.turn }));
        break;
      }
      case 'approval.decided':
      case 'repair.start':
      case 'repair.end':
      case 'circuit.open': {
        const line = formatRail(event);
        if (line) recordToolEntry({ text: line });
        setActivity(event.type === 'approval.decided' && event.decision !== 'deny'
          ? formatRail({ type: 'attempt.start', turn: event.turn, attemptId: event.attemptId, toolName: event.toolName })
          : formatRail({ type: 'turn.start', turn: event.turn }));
        break;
      }
      case 'spill': {
        const line = formatRail(event);
        if (line) recordToolEntry({ text: line });
        break;
      }
      case 'turn.end':
        // Keep streamed draft visible on success until submit() swaps in the final items atomically.
        resetTurn(!!event.error);
        if (event.error) {
          const line = formatRail(event);
          if (line) appendItems({ id: nextId('rail'), kind: 'rail', text: line });
        }
        break;
      default: {
        const line = formatRail(event);
        if (line) appendItems({ id: nextId('rail'), kind: 'rail', text: line });
      }
    }
  }

  const [session] = useState(() => createSessionCommands({
    ...options,
    onEvent,
    onSettingsChange: () => setSettingsTick(t => t + 1),
    requestApproval: request => new Promise(resolve => {
      setPending({
        request,
        decide: decision => {
          setPending(undefined);
          resolve(decision);
        },
      });
    }),
  }));

  const { runtime } = session;
  const { state } = runtime;
  const settings = session.getSettings();
  const target = session.getTarget();
  const theme: Theme = getTheme(settings.theme);

  const [resumed, setResumed] = useState(!!options.initial);
  const [items, setItems] = useState<TranscriptItem[]>(() =>
    historyToTranscript(state.globalSummary, state.recentMessages, 'init'),
  );

  useEffect(() => () => {
    clearDeltaTimer();
    session.runtime.close();
  }, [session]);

  const slashMatches = useMemo(() => {
    if (pending || activePanel || activity || menuDismissed) return null;
    return filterSlashCommands(input);
  }, [input, pending, activePanel, activity, menuDismissed]);

  const clampedMenuIndex = slashMatches?.length ? Math.min(menuIndex, slashMatches.length - 1) : 0;

  function handleInputChange(next: string) {
    setInput(next);
    setMenuDismissed(false);
    setMenuIndex(0);
  }

  function toggleCollapsible(id?: string, preferredKinds?: ReadonlyArray<'thinking' | 'tool-group' | 'code-block'>) {
    setItems(prev => {
      let targetId = id;
      if (!targetId && preferredKinds) {
        targetId = [...prev].reverse().find(item =>
          (preferredKinds as readonly string[]).includes(item.kind),
        )?.id;
      }
      if (!targetId) {
        targetId = [...prev].reverse().find(item =>
          item.kind === 'thinking' || item.kind === 'tool-group' || item.kind === 'code-block',
        )?.id;
      }
      if (!targetId) return prev;
      return prev.map(item =>
        item.id === targetId && (item.kind === 'thinking' || item.kind === 'tool-group' || item.kind === 'code-block')
          ? { ...item, expanded: !item.expanded }
          : item,
      );
    });
  }

  // Exact layout math ensuring header + middle + bottom + footer <= rows so Alternate Screen never scrolls.
  const showSidebar = columns >= 100 && sidebarOpen;
  const sidebarWidth = showSidebar ? 32 : 0;
  const mainOuterWidth = Math.max(24, columns - sidebarWidth);
  const mainInnerWidth = Math.max(12, mainOuterWidth - 4);

  const headerHeight = 3;
  const footerHeight = 1;
  const menuHeight = slashMatches !== null ? Math.min(8, Math.max(1, slashMatches.length)) + 4 : 0;
  const bottomAreaHeight = pending
    ? 6
    : activePanel
      ? PANEL_HEIGHT[activePanel]
      : 3 + menuHeight;
  const middleOuterHeight = Math.max(3, rows - headerHeight - bottomAreaHeight - footerHeight);
  const baseViewportHeight = Math.max(1, middleOuterHeight - 2);

  const combinedItems = useMemo<TranscriptItem[]>(() => {
    if (!draft) return items;
    return [...items, { id: 'live-draft', kind: 'assistant', text: draft }];
  }, [items, draft]);

  const allLines = useMemo<ViewportLine[]>(() => {
    if (!combinedItems.length) {
      return [
        { text: `${theme.icons.title} 欢迎来到 agent-runtime · ${theme.label}`, kind: 'system' },
        { text: '直接输入或粘贴多行问题开始对话，输入 / 弹出全部命令菜单（/endpoint 配中转站，/thinking 调思考强度）。', kind: 'system' },
        { text: '快捷键：Ctrl+T 思考强度 · Ctrl+O 展开思考 · Ctrl+E 展开工具/代码 · Ctrl+B 侧栏 · PgUp/PgDn 翻页。', kind: 'system' },
      ];
    }
    return buildViewportLines(combinedItems, mainInnerWidth);
  }, [combinedItems, mainInnerWidth, theme.icons.title, theme.label]);

  const prelimSlice = sliceViewport(allLines, baseViewportHeight, scrollFromBottom);
  const hasScrollBanner = prelimSlice.clampedScroll > 0 && baseViewportHeight >= 2;
  const effectiveViewportHeight = Math.max(1, baseViewportHeight - (hasScrollBanner ? 1 : 0));
  const viewport = sliceViewport(allLines, effectiveViewportHeight, scrollFromBottom);
  const contentTopRow = headerHeight + 2 + (hasScrollBanner ? 1 : 0);

  const liveRef = useRef({
    visible: viewport.visible,
    contentTopRow,
    mainOuterWidth,
    maxScroll: viewport.maxScroll,
    blocked: !!pending || !!activePanel,
    busy: !!activity || !!pending || !!activePanel,
    input,
  });
  liveRef.current = {
    visible: viewport.visible,
    contentTopRow,
    mainOuterWidth,
    maxScroll: viewport.maxScroll,
    blocked: !!pending || !!activePanel,
    busy: !!activity || !!pending || !!activePanel,
    input,
  };

  useEffect(() => {
    const offMouse = events.subscribeMouse(event => {
      const ctx = liveRef.current;
      if (event.type === 'wheel') {
        setScrollFromBottom(prev => {
          const delta = event.direction === 'up' ? 3 : -3;
          return Math.max(0, Math.min(ctx.maxScroll, prev + delta));
        });
        return;
      }
      if (event.type === 'click' && event.col <= ctx.mainOuterWidth) {
        const hitId = hitTestCollapsible(ctx.visible, event.row, ctx.contentTopRow);
        if (hitId) toggleCollapsible(hitId);
      }
    });
    const offShortcut = events.subscribeShortcut(shortcut => {
      if (liveRef.current.blocked) return;
      if (shortcut === 'ctrl-b') {
        setSidebarOpen(prev => !prev);
      } else if (shortcut === 'ctrl-o') {
        toggleCollapsible(undefined, ['thinking']);
      } else if (shortcut === 'ctrl-e') {
        toggleCollapsible(undefined, ['tool-group', 'code-block']);
      } else if (shortcut === 'ctrl-t') {
        const next = nextThinkingLevel(session.runtime.getThinkingLevel());
        session.selectThinking(next);
        appendItems({ id: nextId('sys'), kind: 'system', text: `思考强度已切换为 ${next}（已保存为全局默认）` });
      }
    });
    const offPaste = events.subscribePaste((text, forwardToInput) => {
      const ctx = liveRef.current;
      if (ctx.blocked) {
        // Inside modals (/endpoint URL/Key or /model custom input), forward single-line text to active TextInput.
        forwardToInput(text.replace(/\r?\n/g, ''));
        return;
      }
      if (ctx.busy) return;
      if (!text.includes('\n') && text.length <= 120) {
        replaceInput(ctx.input + text);
        return;
      }
      const token = makePasteToken(++pasteSeq.current, text);
      pastedMap.current.set(token, text);
      replaceInput(ctx.input + token);
    });
    return () => {
      offMouse();
      offShortcut();
      offPaste();
    };
  }, [events, session]);

  useInput((value, key) => {
    if (key.ctrl && value === 'c') {
      if (activePanel) {
        setActivePanel(undefined);
        return;
      }
      if (activity || pending) {
        runtime.interrupt();
      } else {
        runtime.close();
        exit();
      }
      return;
    }

    if (key.pageUp) {
      setScrollFromBottom(prev => Math.min(viewport.maxScroll, prev + Math.max(3, Math.floor(effectiveViewportHeight / 2))));
      return;
    }
    if (key.pageDown) {
      setScrollFromBottom(prev => Math.max(0, prev - Math.max(3, Math.floor(effectiveViewportHeight / 2))));
      return;
    }

    if (pending || activePanel) return;

    if (slashMatches !== null) {
      if (key.escape) {
        setMenuDismissed(true);
        return;
      }
      if (slashMatches.length > 0) {
        if (key.upArrow) {
          setMenuIndex((clampedMenuIndex + slashMatches.length - 1) % slashMatches.length);
          return;
        }
        if (key.downArrow) {
          setMenuIndex((clampedMenuIndex + 1) % slashMatches.length);
          return;
        }
        if (key.tab) {
          const completed = completeSlashCommand(slashMatches[clampedMenuIndex]);
          replaceInput(completed);
          if (completed.endsWith(' ')) setMenuDismissed(true);
          return;
        }
      }
    }
  });

  async function submit(rawValue: string) {
    if (submitting.current) return;
    let value = rawValue;

    if (slashMatches && slashMatches.length > 0) {
      const picked = slashMatches[clampedMenuIndex];
      const trimmed = value.trim();
      const exactMatch = trimmed === picked.name || (picked.aliases?.includes(trimmed) ?? false);
      if (!exactMatch) {
        if (picked.requiresArgs) {
          replaceInput(completeSlashCommand(picked));
          setMenuDismissed(true);
          return;
        }
        value = picked.name;
      }
    }

    const expanded = expandPastedTokens(value, pastedMap.current);
    if (!expanded.trim()) return;
    submitting.current = true;
    pastedMap.current.clear();
    replaceInput('');
    setMenuDismissed(false);
    setMenuIndex(0);

    const parsed = parseInput(expanded);
    const isLongCommand = !('prompt' in parsed) && parsed.command === '/compact';
    if (isLongCommand) setActivity('│ ≋ L3 正在手动压缩上下文…');
    try {
      if ('prompt' in parsed) {
        const displayPrompt = stripVTControlCharacters(parsed.prompt);
        appendItems({ id: nextId('user'), kind: 'user', text: '› ' + displayPrompt });
        const startedAt = Date.now();
        turnStartedAtRef.current = startedAt;
        turnToolCountRef.current = 0;
        const result = await runtime.turn(parsed.prompt);
        if ('answer' in result) {
          clearDeltaTimer();
          stream.reset();
          setDraft('');
          const elapsed = ((Date.now() - turnStartedAtRef.current) / 1000).toFixed(1);
          const toolsUsed = turnToolCountRef.current;
          const answerItems = splitAssistantContent(result.answer, nextId('asst'));
          const doneLine: TranscriptItem = {
            id: nextId('done'),
            kind: 'system',
            text: `✓ 回合完成 · 耗时 ${elapsed}s${toolsUsed ? ` · 工具 ${toolsUsed} 次` : ''}`,
          };
          appendItems(...answerItems, doneLine);
        }
        return;
      }

      const result = await session.execute(parsed);
      if (typeof result === 'string') {
        appendItems(
          { id: nextId('user'), kind: 'user', text: '› ' + maskSensitiveCommandEcho(expanded) },
          { id: nextId('sys'), kind: 'system', text: result },
        );
      } else if ('exit' in result) {
        exit();
      } else if ('clear' in result) {
        setItems([]);
        setScrollFromBottom(0);
      } else if ('panel' in result) {
        setActivePanel(result.panel);
      } else {
        resetTurn(true);
        setResumed(result.resumed);
        const { globalSummary, recentMessages } = session.runtime.state;
        setItems(historyToTranscript(globalSummary, recentMessages, nextId('hist')));
        setScrollFromBottom(0);
      }
    } finally {
      if (isLongCommand) setActivity('');
      submitting.current = false;
    }
  }

  function closePanel(notice?: string) {
    setActivePanel(undefined);
    if (notice) appendItems({ id: nextId('sys'), kind: 'system', text: notice });
  }

  const themeCtx: ThemeContext = { theme, colorLevel };
  const border = inkColor(theme, 'border', colorLevel);
  const borderAccent = inkColor(theme, 'borderAccent', colorLevel);
  const accent = inkColor(theme, 'accent', colorLevel);
  const primary = inkColor(theme, 'primary', colorLevel);
  const textColor = inkColor(theme, 'text', colorLevel);
  const muted = inkColor(theme, 'muted', colorLevel);
  const thinkingColor = inkColor(theme, 'thinking', colorLevel);
  const userColor = inkColor(theme, 'userPrompt', colorLevel);

  const folder = stripVTControlCharacters(basename(options.workspace) || options.workspace);
  const watermark = runtime.watermarkStatus();
  const thinkingLevel = runtime.getThinkingLevel();
  const approvalLevel = runtime.getApprovalLevel();
  const headerLeft = `${theme.icons.title} agent-runtime · ${sessionLabel(state)} · ${folder}${resumed ? ' [已恢复]' : ''}`;
  const headerRight = `[${target.endpointName} / ${state.model} · 思考: ${thinkingLevel}]`;
  const headerAvail = Math.max(10, columns - 4);
  const headerRightStr = truncateLine(headerRight, Math.max(12, Math.floor(headerAvail * 0.45)));
  const headerLeftStr = truncateLine(headerLeft, Math.max(10, headerAvail - stringWidth(headerRightStr) - 2));

  const footerLeft = `${theme.icons.footer} ${theme.label} · 审批 ${approvalLevel} · 水位 ${Math.round(watermark.ratio * 100)}%${tool ? ' · ' + tool : ''}`;
  const footerRight = `/ 命令 · Ctrl+T 思考 · Ctrl+O 思考块 · Ctrl+E 工具/代码 · Ctrl+C ${activity || pending ? '中断' : '退出'}`;

  return <Box flexDirection="column" width={columns} height={rows}>
    <Box borderStyle="round" borderColor={border} paddingX={1} justifyContent="space-between" height={headerHeight}>
      <Text color={primary} bold>{headerLeftStr}</Text>
      <Text color={accent}>{headerRightStr}</Text>
    </Box>

    <Box flexDirection="row" height={middleOuterHeight}>
      <Box flexDirection="column" borderStyle="round" borderColor={border} paddingX={1} width={mainOuterWidth} height={middleOuterHeight}>
        {hasScrollBanner && (
          <Text color={accent}>
            {truncateLine(`↑ 历史浏览 (${viewport.startIndex + 1}-${viewport.endIndex}/${viewport.total} 行 · PgDn 回到底部)`, mainInnerWidth)}
          </Text>
        )}
        {viewport.visible.map((line, index) => {
          const key = `${viewport.startIndex + index}`;
          if (line.kind === 'thinking') {
            return <Text key={key} color={thinkingColor} bold={line.isThinkingHeader}>{line.text}</Text>;
          }
          if (line.kind === 'tool-group') {
            return <Text key={key} color={line.isCollapsibleHeader ? primary : muted} bold={line.isCollapsibleHeader}>{line.text}</Text>;
          }
          if (line.kind === 'code-block') {
            return <Text key={key} color={line.isCollapsibleHeader ? accent : textColor} bold={line.isCollapsibleHeader}>{line.text}</Text>;
          }
          if (line.kind === 'user') {
            return <Text key={key} color={userColor} bold>{line.text}</Text>;
          }
          if (line.kind === 'system') {
            return <Text key={key} color={muted}>{line.text}</Text>;
          }
          return <Text key={key} color={textColor}>{line.text}</Text>;
        })}
      </Box>

      {showSidebar && (
        <Box flexDirection="column" borderStyle="round" borderColor={border} paddingX={1} width={sidebarWidth} height={middleOuterHeight}>
          <Text color={borderAccent} bold>{theme.icons.sidebar} 会话与端点</Text>
          <Text color={textColor}>{truncateLine('端点: ' + target.endpointName, sidebarWidth - 4)}</Text>
          <Text color={muted}>{truncateLine('Key:  ' + target.maskedKey, sidebarWidth - 4)}</Text>
          <Text color={primary}>{truncateLine('模型: ' + state.model, sidebarWidth - 4)}</Text>
          <Text color={accent}>{truncateLine('思考: ' + thinkingLevel + ' (Ctrl+T)', sidebarWidth - 4)}</Text>
          <Text color={textColor}>{truncateLine('审批: ' + approvalLevel, sidebarWidth - 4)}</Text>
          {middleOuterHeight >= 11 && <>
            <Text color={muted}>{'─'.repeat(Math.max(4, sidebarWidth - 4))}</Text>
            <Text color={borderAccent} bold>📊 上下文水位</Text>
            <Text color={watermark.level === 'compaction' ? borderAccent : primary}>
              {truncateLine(formatWatermarkBar(watermark, 10), sidebarWidth - 4)}
            </Text>
            <Text color={muted}>{truncateLine(`消息 ${state.recentMessages.length} 条 · 窗口 ${Math.round(runtime.policy.windowTokens / 1000)}K`, sidebarWidth - 4)}</Text>
          </>}
          {middleOuterHeight >= 19 && <>
            <Text color={muted}>{'─'.repeat(Math.max(4, sidebarWidth - 4))}</Text>
            <Text color={borderAccent} bold>{theme.icons.hint} 快捷键</Text>
            <Text color={muted}>/       命令菜单</Text>
            <Text color={muted}>Ctrl+T  切换思考强度</Text>
            <Text color={muted}>Ctrl+O  展开/收起思考</Text>
            <Text color={muted}>Ctrl+E  展开/收起工具</Text>
            <Text color={muted}>Ctrl+B  开关信息栏</Text>
            <Text color={muted}>PgUp/Dn 滚屏浏览</Text>
          </>}
        </Box>
      )}
    </Box>

    {slashMatches !== null && (
      <SlashCommandMenu
        {...themeCtx}
        matches={slashMatches}
        selectedIndex={clampedMenuIndex}
        maxWidth={columns}
      />
    )}

    {pending ? (
      <ApprovalPrompt key={pending.request.attemptId} columns={columns} {...themeCtx} {...pending} />
    ) : activePanel === 'endpoint' ? (
      <EndpointPanel
        {...themeCtx}
        maxWidth={columns}
        endpoints={settings.endpoints}
        activeEndpoint={settings.activeEndpoint}
        userConfig={options.userConfig}
        onSaveEndpoint={session.saveAndApplyEndpoint}
        onActivateEndpoint={session.activateEndpoint}
        onUpdateUrl={session.changeEndpointUrl}
        onUpdateKey={session.changeEndpointKey}
        onUpdateModels={session.changeEndpointModels}
        onToggleReasoning={session.toggleEndpointReasoningParam}
        onDeleteEndpoint={session.removeEndpointById}
        onTestEndpoint={session.testEndpoint}
        onClose={closePanel}
      />
    ) : activePanel === 'model' ? (
      <ModelPanel
        {...themeCtx}
        maxWidth={columns}
        models={target.models}
        currentModel={state.model}
        onSelectModel={session.selectModel}
        onClose={closePanel}
      />
    ) : activePanel === 'thinking' ? (
      <ThinkingPanel
        {...themeCtx}
        maxWidth={columns}
        current={thinkingLevel}
        onSelect={session.selectThinking}
        onClose={closePanel}
      />
    ) : activePanel === 'theme' ? (
      <ThemePanel
        {...themeCtx}
        maxWidth={columns}
        current={settings.theme}
        onSelect={(name: ThemeName) => session.selectTheme(name)}
        onClose={closePanel}
      />
    ) : activity ? (
      <Box borderStyle="round" borderColor={accent} paddingX={1} height={3}>
        <Text color={accent}><Spinner /> </Text>
        <Text color={textColor}>{truncateLine(activity, Math.max(10, columns - 8))}</Text>
      </Box>
    ) : (
      <Box borderStyle="round" borderColor={borderAccent} paddingX={1} height={3}>
        <Text color={accent}>{theme.icons.input} </Text>
        <TextInput
          key={inputKey}
          value={input}
          onChange={handleInputChange}
          onSubmit={submit}
          placeholder="输入问题或粘贴多行文本，输入 / 调出命令菜单"
        />
      </Box>
    )}

    <Box justifyContent="space-between" paddingX={1} height={footerHeight}>
      <Text color={primary}>{truncateLine(footerLeft, Math.max(10, Math.floor(columns * 0.55)))}</Text>
      <Text color={muted}>{truncateLine(footerRight, Math.max(10, columns - Math.floor(columns * 0.55) - 3))}</Text>
    </Box>
  </Box>;
}

export async function startTui(options: TuiOptions) {
  const restoreScreen = enterAlternateScreen(process.stdout);
  const mouseListeners = new Set<(event: MouseEvent) => void>();
  const shortcutListeners = new Set<(shortcut: GlobalShortcut) => void>();
  const pasteListeners = new Set<(text: string, forwardToInput: (raw: string) => void) => void>();
  const events: InputEvents = {
    subscribeMouse(listener) {
      mouseListeners.add(listener);
      return () => mouseListeners.delete(listener);
    },
    subscribeShortcut(listener) {
      shortcutListeners.add(listener);
      return () => shortcutListeners.delete(listener);
    },
    subscribePaste(listener) {
      pasteListeners.add(listener);
      return () => pasteListeners.delete(listener);
    },
  };
  const { stdin, cleanup } = createFilteredStdin(
    process.stdin,
    event => { for (const fn of mouseListeners) fn(event); },
    shortcut => { for (const fn of shortcutListeners) fn(shortcut); },
    (text, forward) => { for (const fn of pasteListeners) fn(text, forward); },
  );

  try {
    await render(<App {...options} events={events} />, {
      stdin,
      exitOnCtrlC: false,
    }).waitUntilExit();
  } finally {
    cleanup();
    restoreScreen();
  }
}
