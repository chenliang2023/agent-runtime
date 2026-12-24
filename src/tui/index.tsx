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
import { detectColorLevel, getTheme, inkColor, type Theme } from '../render/theme.js';
import type { RuntimeEvent } from '../runtime/index.js';
import { nextThinkingLevel } from '../user-config.js';
import { approvalKey, approvalLayout } from './approval.js';
import { createSessionCommands, parseInput, type PanelName, type SessionOptions } from './commands.js';
import { EndpointPanel, ModelPanel, ThemePanel, ThinkingPanel } from './panels.js';
import { createFilteredStdin, enterAlternateScreen, type MouseEvent } from './screen.js';
import { completeSlashCommand, filterSlashCommands, type SlashCommandSpec } from './slash-menu.js';
import {
  buildViewportLines,
  historyToTranscript,
  hitTestThinking,
  maskSensitiveCommandEcho,
  sliceViewport,
  type TranscriptItem,
  type ViewportLine,
} from './viewport.js';

export type TuiOptions = Omit<SessionOptions, 'onEvent' | 'requestApproval'>;

interface PendingApproval {
  request: ApprovalRequest;
  decide: (choice: ApprovalDecision) => void;
}

interface MouseRegistrar {
  subscribe: (listener: (event: MouseEvent) => void) => () => void;
}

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
}: PendingApproval & { columns: number; theme: Theme; colorLevel: 0 | 1 | 2 | 3 }) {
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
}: {
  matches: SlashCommandSpec[];
  selectedIndex: number;
  theme: Theme;
  colorLevel: 0 | 1 | 2 | 3;
  maxWidth: number;
}) {
  const border = inkColor(theme, 'accent', colorLevel);
  const primary = inkColor(theme, 'primary', colorLevel);
  const muted = inkColor(theme, 'muted', colorLevel);

  const visibleCount = 8;
  const start = Math.max(0, Math.min(selectedIndex - Math.floor(visibleCount / 2), matches.length - visibleCount));
  const slice = matches.slice(start, start + visibleCount);

  return <Box flexDirection="column" borderStyle="round" borderColor={border} paddingX={1}>
    <Text color={border} bold>{theme.icons.hint} 斜杠命令 ({matches.length})</Text>
    {slice.length === 0 ? (
      <Text color={muted}>无匹配命令，按 Enter 本地提示或 Esc 关闭</Text>
    ) : (
      slice.map((spec, idx) => {
        const realIndex = start + idx;
        const isSelected = realIndex === selectedIndex;
        const cmdLabel = spec.name + (spec.argsHint ? ' ' + spec.argsHint : '');
        const line = `${isSelected ? '▸' : ' '} ${cmdLabel.padEnd(28)} ${spec.description}`;
        return <Text key={spec.name} color={isSelected ? primary : undefined} inverse={isSelected}>
          {truncateLine(line, Math.max(20, maxWidth - 4))}
        </Text>;
      })
    )}
    <Text color={muted}>↑↓ 选择 · Tab 补全 · Enter 执行 · Esc 关闭</Text>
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

function App({ mouse, ...options }: TuiOptions & { mouse: MouseRegistrar }) {
  const { exit } = useApp();
  const { columns, rows } = useTerminalSize();
  const colorLevel = useMemo(() => detectColorLevel(), []);

  const [input, setInput] = useState('');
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
  const activeThinkingId = useRef<string | undefined>(undefined);

  function nextId(prefix: string) {
    return `${prefix}-${++itemSeq.current}`;
  }

  function appendItem(item: TranscriptItem) {
    setItems(prev => [...prev, item]);
    setScrollFromBottom(0);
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

  function resetTurn() {
    finalizeActiveThinking();
    stream.reset();
    setDraft('');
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
          appendItem({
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
        setDraft(stream.push(event.delta));
        break;
      case 'approval.requested':
        break;
      case 'turn.start':
      case 'model.retry':
      case 'attempt.start':
        finalizeActiveThinking();
        stream.reset();
        setDraft('');
        if (event.type === 'attempt.start') setTool(event.toolName);
        setActivity(formatRail(event));
        break;
      case 'approval.decided':
      case 'repair.start':
      case 'repair.end':
      case 'circuit.open':
      case 'attempt.end': {
        const line = formatRail(event);
        if (line) appendItem({ id: nextId('rail'), kind: 'rail', text: line });
        if (event.type === 'attempt.end') setTool(undefined);
        setActivity(event.type === 'approval.decided' && event.decision !== 'deny'
          ? formatRail({ type: 'attempt.start', turn: event.turn, attemptId: event.attemptId, toolName: event.toolName })
          : formatRail({ type: 'turn.start', turn: event.turn }));
        break;
      }
      case 'turn.end':
        resetTurn();
        if (event.error) {
          const line = formatRail(event);
          if (line) appendItem({ id: nextId('rail'), kind: 'rail', text: line });
        }
        break;
      default: {
        const line = formatRail(event);
        if (line) appendItem({ id: nextId('rail'), kind: 'rail', text: line });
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

  useEffect(() => () => session.runtime.close(), [session]);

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

  function toggleThinkingBlock(id?: string) {
    setItems(prev => {
      const targetId = id ?? [...prev].reverse().find(item => item.kind === 'thinking')?.id;
      if (!targetId) return prev;
      return prev.map(item =>
        item.id === targetId && item.kind === 'thinking'
          ? { ...item, expanded: !item.expanded }
          : item,
      );
    });
  }

  // Layout geometry calculation for viewport & accurate mouse hit testing.
  const showSidebar = columns >= 100 && sidebarOpen;
  const sidebarWidth = showSidebar ? 32 : 0;
  const mainOuterWidth = Math.max(30, columns - sidebarWidth);
  const mainInnerWidth = Math.max(16, mainOuterWidth - 4);

  const headerHeight = 3;
  const footerHeight = 1;
  const menuHeight = slashMatches !== null ? Math.min(8, Math.max(1, slashMatches.length)) + 4 : 0;
  const bottomAreaHeight = pending
    ? 6
    : activePanel === 'endpoint'
      ? 11
      : activePanel === 'model'
        ? 11
        : activePanel === 'thinking'
          ? 10
          : activePanel === 'theme'
            ? 6
            : 3 + menuHeight;
  const middleOuterHeight = Math.max(5, rows - headerHeight - bottomAreaHeight - footerHeight);
  const baseViewportHeight = Math.max(2, middleOuterHeight - 2);

  const combinedItems = useMemo<TranscriptItem[]>(() => {
    if (!draft) return items;
    return [...items, { id: 'live-draft', kind: 'assistant', text: draft }];
  }, [items, draft]);

  const allLines = useMemo<ViewportLine[]>(() => {
    if (!combinedItems.length) {
      return [
        { text: `${theme.icons.title} 欢迎来到 agent-runtime · ${theme.label}`, kind: 'system' },
        { text: '直接输入问题开始对话，输入 / 弹出全部命令菜单（/endpoint 配中转站，/thinking 调思考强度）。', kind: 'system' },
        { text: '快捷键：Ctrl+T 切换思考强度 · Ctrl+O 展开/收起思考 · Ctrl+B 开关侧栏 · PgUp/PgDn 或滚轮翻页。', kind: 'system' },
      ];
    }
    return buildViewportLines(combinedItems, mainInnerWidth);
  }, [combinedItems, mainInnerWidth, theme.icons.title, theme.label]);

  const prelimSlice = sliceViewport(allLines, baseViewportHeight, scrollFromBottom);
  const hasScrollBanner = prelimSlice.clampedScroll > 0;
  const effectiveViewportHeight = Math.max(1, baseViewportHeight - (hasScrollBanner ? 1 : 0));
  const viewport = sliceViewport(allLines, effectiveViewportHeight, scrollFromBottom);
  // Header is rows 1..3; main box top border is row 4; first inner content row is 5 (+1 if scroll banner shown).
  const contentTopRow = headerHeight + 2 + (hasScrollBanner ? 1 : 0);

  const mouseContextRef = useRef({
    visible: viewport.visible,
    contentTopRow,
    mainOuterWidth,
    maxScroll: viewport.maxScroll,
  });
  mouseContextRef.current = {
    visible: viewport.visible,
    contentTopRow,
    mainOuterWidth,
    maxScroll: viewport.maxScroll,
  };

  useEffect(() => {
    return mouse.subscribe(event => {
      const ctx = mouseContextRef.current;
      if (event.type === 'wheel') {
        setScrollFromBottom(prev => {
          const delta = event.direction === 'up' ? 3 : -3;
          return Math.max(0, Math.min(ctx.maxScroll, prev + delta));
        });
        return;
      }
      if (event.type === 'click' && event.col <= ctx.mainOuterWidth) {
        const hitId = hitTestThinking(ctx.visible, event.row, ctx.contentTopRow);
        if (hitId) toggleThinkingBlock(hitId);
      }
    });
  }, [mouse]);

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

    if (key.ctrl && value === 'b') {
      setSidebarOpen(prev => !prev);
      return;
    }
    if (key.ctrl && value === 'o') {
      toggleThinkingBlock();
      return;
    }
    if (key.ctrl && value === 't') {
      const next = nextThinkingLevel(runtime.getThinkingLevel());
      session.selectThinking(next);
      appendItem({ id: nextId('sys'), kind: 'system', text: `思考强度已切换为 ${next}（已保存为全局默认）` });
      return;
    }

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
          setInput(completed);
          if (completed.endsWith(' ')) setMenuDismissed(true);
          return;
        }
      }
    }
  });

  async function submit(rawValue: string) {
    if (submitting.current) return;
    let value = rawValue;

    // Intercept Enter while the slash popup menu has a highlighted command.
    if (slashMatches && slashMatches.length > 0) {
      const picked = slashMatches[clampedMenuIndex];
      const trimmed = value.trim();
      const exactMatch = trimmed === picked.name || (picked.aliases?.includes(trimmed) ?? false);
      if (!exactMatch) {
        if (picked.requiresArgs) {
          setInput(completeSlashCommand(picked));
          setMenuDismissed(true);
          return;
        }
        value = picked.name;
      }
    }

    if (!value.trim()) return;
    submitting.current = true;
    setInput('');
    setMenuDismissed(false);
    setMenuIndex(0);

    const parsed = parseInput(value);
    try {
      if ('prompt' in parsed) {
        appendItem({ id: nextId('user'), kind: 'user', text: '› ' + stripVTControlCharacters(parsed.prompt) });
        const result = await runtime.turn(parsed.prompt);
        if ('answer' in result) {
          appendItem({ id: nextId('asst'), kind: 'assistant', text: stream.finish(result.answer) });
        }
        return;
      }

      const result = await session.execute(parsed);
      if (typeof result === 'string') {
        appendItem({ id: nextId('user'), kind: 'user', text: '› ' + maskSensitiveCommandEcho(value) });
        appendItem({ id: nextId('sys'), kind: 'system', text: result });
      } else if ('exit' in result) {
        exit();
      } else if ('clear' in result) {
        setItems([]);
        setScrollFromBottom(0);
      } else if ('panel' in result) {
        setActivePanel(result.panel);
      } else {
        resetTurn();
        setResumed(result.resumed);
        const { globalSummary, recentMessages } = session.runtime.state;
        setItems(historyToTranscript(globalSummary, recentMessages, nextId('hist')));
        setScrollFromBottom(0);
      }
    } finally {
      submitting.current = false;
    }
  }

  function closePanel(notice?: string) {
    setActivePanel(undefined);
    if (notice) appendItem({ id: nextId('sys'), kind: 'system', text: notice });
  }

  const border = inkColor(theme, 'border', colorLevel);
  const borderAccent = inkColor(theme, 'borderAccent', colorLevel);
  const accent = inkColor(theme, 'accent', colorLevel);
  const primary = inkColor(theme, 'primary', colorLevel);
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
  const footerRight = `/ 命令 · Ctrl+T 思考 · Ctrl+O 折叠 · Ctrl+B 侧栏 · Ctrl+C ${activity || pending ? '中断' : '退出'}`;

  return <Box flexDirection="column" width={columns} height={rows}>
    {/* Top Christmas / Theme Header Bar */}
    <Box borderStyle="round" borderColor={border} paddingX={1} justifyContent="space-between" height={headerHeight}>
      <Text color={primary} bold>{headerLeftStr}</Text>
      <Text color={accent}>{headerRightStr}</Text>
    </Box>

    {/* Middle Row: Main Scrollable Conversation + Optional Right Sidebar */}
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
          if (line.kind === 'user') {
            return <Text key={key} color={userColor} bold>{line.text}</Text>;
          }
          if (line.kind === 'system') {
            return <Text key={key} color={muted}>{line.text}</Text>;
          }
          return <Text key={key}>{line.text}</Text>;
        })}
      </Box>

      {showSidebar && (
        <Box flexDirection="column" borderStyle="round" borderColor={border} paddingX={1} width={sidebarWidth} height={middleOuterHeight}>
          <Text color={borderAccent} bold>{theme.icons.sidebar} 会话与端点</Text>
          <Text>{truncateLine('端点: ' + target.endpointName, sidebarWidth - 4)}</Text>
          <Text color={muted}>{truncateLine('Key:  ' + target.maskedKey, sidebarWidth - 4)}</Text>
          <Text color={primary}>{truncateLine('模型: ' + state.model, sidebarWidth - 4)}</Text>
          <Text color={accent}>{truncateLine('思考: ' + thinkingLevel + ' (Ctrl+T)', sidebarWidth - 4)}</Text>
          <Text>{truncateLine('审批: ' + approvalLevel, sidebarWidth - 4)}</Text>
          <Text color={muted}>{'─'.repeat(Math.max(4, sidebarWidth - 4))}</Text>
          <Text color={borderAccent} bold>📊 上下文水位</Text>
          <Text color={watermark.level === 'compaction' ? borderAccent : primary}>
            {truncateLine(formatWatermarkBar(watermark, 10), sidebarWidth - 4)}
          </Text>
          <Text color={muted}>{truncateLine(`消息 ${state.recentMessages.length} 条 · 窗口 ${Math.round(runtime.policy.windowTokens / 1000)}K`, sidebarWidth - 4)}</Text>
          {middleOuterHeight >= 15 && <>
            <Text color={muted}>{'─'.repeat(Math.max(4, sidebarWidth - 4))}</Text>
            <Text color={borderAccent} bold>{theme.icons.hint} 快捷键</Text>
            <Text color={muted}>/       命令菜单</Text>
            <Text color={muted}>Ctrl+T  切换思考强度</Text>
            <Text color={muted}>Ctrl+O  展开/收起思考</Text>
            <Text color={muted}>Ctrl+B  开关信息栏</Text>
            <Text color={muted}>PgUp/Dn 滚屏浏览</Text>
          </>}
        </Box>
      )}
    </Box>

    {/* Floating Slash Command Menu */}
    {slashMatches !== null && (
      <SlashCommandMenu
        matches={slashMatches}
        selectedIndex={clampedMenuIndex}
        theme={theme}
        colorLevel={colorLevel}
        maxWidth={columns}
      />
    )}

    {/* Interactive Modal / Approval / Input Box */}
    {pending ? (
      <ApprovalPrompt key={pending.request.attemptId} columns={columns} theme={theme} colorLevel={colorLevel} {...pending} />
    ) : activePanel === 'endpoint' ? (
      <EndpointPanel
        theme={theme}
        colorLevel={colorLevel}
        endpoints={settings.endpoints}
        activeEndpoint={settings.activeEndpoint}
        userConfig={options.userConfig}
        onSaveEndpoint={session.saveAndApplyEndpoint}
        onActivateEndpoint={session.activateEndpoint}
        onUpdateUrl={session.changeEndpointUrl}
        onUpdateKey={session.changeEndpointKey}
        onToggleReasoning={session.toggleEndpointReasoningParam}
        onDeleteEndpoint={session.removeEndpointById}
        onTestEndpoint={session.testEndpoint}
        onClose={closePanel}
      />
    ) : activePanel === 'model' ? (
      <ModelPanel
        theme={theme}
        colorLevel={colorLevel}
        models={target.models}
        currentModel={state.model}
        onSelectModel={session.selectModel}
        onClose={closePanel}
      />
    ) : activePanel === 'thinking' ? (
      <ThinkingPanel
        theme={theme}
        colorLevel={colorLevel}
        current={thinkingLevel}
        onSelect={session.selectThinking}
        onClose={closePanel}
      />
    ) : activePanel === 'theme' ? (
      <ThemePanel
        theme={theme}
        colorLevel={colorLevel}
        current={settings.theme}
        onSelect={(name: ThemeName) => session.selectTheme(name)}
        onClose={closePanel}
      />
    ) : activity ? (
      <Box borderStyle="round" borderColor={accent} paddingX={1} height={3}>
        <Text color={accent}><Spinner /> </Text>
        <Text>{truncateLine(activity, Math.max(10, columns - 8))}</Text>
      </Box>
    ) : (
      <Box borderStyle="round" borderColor={borderAccent} paddingX={1} height={3}>
        <Text color={accent}>{theme.icons.input} </Text>
        <TextInput value={input} onChange={handleInputChange} onSubmit={submit} placeholder="输入问题或 / 调出命令菜单" />
      </Box>
    )}

    {/* Footer Status Bar */}
    <Box justifyContent="space-between" paddingX={1} height={footerHeight}>
      <Text color={primary}>{truncateLine(footerLeft, Math.max(10, Math.floor(columns * 0.55)))}</Text>
      <Text color={muted}>{truncateLine(footerRight, Math.max(10, columns - Math.floor(columns * 0.55) - 3))}</Text>
    </Box>
  </Box>;
}

export async function startTui(options: TuiOptions) {
  const restoreScreen = enterAlternateScreen(process.stdout);
  const listeners = new Set<(event: MouseEvent) => void>();
  const mouse: MouseRegistrar = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const { stdin, cleanup } = process.stdout.isTTY
    ? createFilteredStdin(process.stdin, event => { for (const fn of listeners) fn(event); })
    : { stdin: process.stdin, cleanup: () => {} };

  try {
    await render(<App {...options} mouse={mouse} />, {
      stdin,
      exitOnCtrlC: false,
    }).waitUntilExit();
  } finally {
    cleanup();
    restoreScreen();
  }
}
