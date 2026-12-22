import { stripVTControlCharacters } from 'node:util';
import { useEffect, useRef, useState } from 'react';
import { Box, Static, Text, render, useApp, useInput, useStdout } from 'ink';
import Spinner from 'ink-spinner';
import TextInput from 'ink-text-input';
import type { ApprovalRequest, ApprovalDecision } from '../domain.js';
import { formatEvent, formatHeader, formatHistory, formatRail, formatStatusBar } from '../render/events.js';
import { createMarkdownStreamRenderer } from '../render/stream.js';
import type { RuntimeEvent } from '../runtime/index.js';
import { approvalKey, approvalLayout } from './approval.js';
import { createSessionCommands, parseInput, type SessionOptions } from './commands.js';

type TuiOptions = Omit<SessionOptions, 'onEvent' | 'requestApproval'>;

interface PendingApproval {
  request: ApprovalRequest;
  decide: (choice: ApprovalDecision) => void;
}

function ApprovalPrompt({ request, decide, columns }: PendingApproval & { columns: number }) {
  const { options, direction } = approvalLayout(request.dangerous, columns);
  const accent = request.dangerous ? 'red' : 'yellow';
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

function useColumns() {
  const { stdout } = useStdout();
  const [columns, setColumns] = useState(stdout.columns || 80);
  useEffect(() => {
    const resize = () => setColumns(stdout.columns || 80);
    stdout.on('resize', resize);
    return () => { stdout.off('resize', resize); };
  }, [stdout]);
  return columns;
}

function App(options: TuiOptions) {
  const { exit } = useApp();
  const columns = useColumns();
  const [input, setInput] = useState('');
  const [draft, setDraft] = useState('');
  const [stream] = useState(createMarkdownStreamRenderer);
  const [activity, setActivity] = useState('');
  const [tool, setTool] = useState<string>();
  const [pending, setPending] = useState<PendingApproval>();
  const submitting = useRef(false);

  function append(...lines: string[]) {
    setScreen(previous => ({ ...previous, lines: [...previous.lines, ...lines] }));
  }

  function resetTurn() {
    stream.reset();
    setDraft('');
    setActivity('');
    setTool(undefined);
    setPending(undefined);
  }

  function onEvent(event: RuntimeEvent) {
    switch (event.type) {
      case 'model.delta': setDraft(stream.push(event.delta)); break;
      case 'approval.requested': break;
      case 'turn.start':
      case 'model.retry':
      case 'attempt.start':
        stream.reset();
        setDraft('');
        if (event.type === 'attempt.start') setTool(event.toolName);
        setActivity(formatRail(event));
        break;
      case 'approval.decided':
      case 'repair.start':
      case 'repair.end':
      case 'circuit.open':
      case 'attempt.end':
        append(formatRail(event));
        if (event.type === 'attempt.end') setTool(undefined);
        setActivity(event.type === 'approval.decided' && event.decision !== 'deny'
          ? formatRail({ type: 'attempt.start', turn: event.turn, attemptId: event.attemptId, toolName: event.toolName })
          : formatRail({ type: 'turn.start', turn: event.turn }));
        break;
      case 'turn.end':
        resetTurn();
        if (event.error) append(formatRail(event));
        break;
      default: append(formatRail(event));
    }
  }

  const [session] = useState(() => createSessionCommands({
    ...options, onEvent, requestApproval: request => new Promise(resolve => {
      setPending({ request, decide: decision => {
        setPending(undefined);
        resolve(decision);
      } });
    }),
  }));
  const { runtime } = session;
  const { state } = runtime;
  const [screen, setScreen] = useState(() => ({
    epoch: 0, resumed: !!options.initial, lines: formatHistory(state.globalSummary, state.recentMessages),
  }));
  useEffect(() => () => session.runtime.close(), [session]);

  useInput((value, key) => {
    if (!key.ctrl || value !== 'c') return;
    if (activity || pending) runtime.interrupt();
    else {
      runtime.close();
      exit();
    }
  });

  async function submit(value: string) {
    if (!value.trim() || submitting.current) return;
    submitting.current = true;
    setInput('');
    const parsed = parseInput(value);
    const previousName = state.name;
    function refreshHeader() {
      if (screen.lines.length && state.name !== previousName) {
        append(formatHeader(state, options.workspace, screen.resumed, false));
      }
    }

    try {
      if ('prompt' in parsed) {
        append('› ' + stripVTControlCharacters(parsed.prompt));
        const turn = runtime.turn(parsed.prompt);
        refreshHeader();
        const result = await turn;
        if ('answer' in result) append(stream.finish(result.answer));
        return;
      }
      const result = await session.execute(parsed);
      if (typeof result === 'string') {
        append('› ' + stripVTControlCharacters(value.trim()), result);
        refreshHeader();
      } else if ('exit' in result) {
        exit();
      } else {
        resetTurn();
        const { globalSummary, recentMessages } = session.runtime.state;
        setScreen({ epoch: screen.epoch + 1, resumed: result.resumed, lines: formatHistory(globalSummary, recentMessages) });
      }
    } finally {
      submitting.current = false;
    }
  }

  const header = formatHeader(state, options.workspace, screen.resumed);
  const status = formatStatusBar({
    model: state.model, messages: state.recentMessages.length, watermark: runtime.watermarkStatus(),
    tool, approval: runtime.getApprovalLevel(), active: !!activity || !!pending,
  }, columns);
  return <Box flexDirection="column">
    <Static key={screen.epoch} items={screen.lines.length ? [header, ...screen.lines] : []}>
      {(line, index) => <Text key={index}>{line}</Text>}
    </Static>
    {!screen.lines.length && <Text>{header}</Text>}
    {draft && <Text>{draft}</Text>}
    {pending ? <ApprovalPrompt key={pending.request.attemptId} columns={columns} {...pending} />
      : activity ? <Text>{activity} <Spinner /></Text> : <Box>
        <Text color="cyan">› </Text>
        <TextInput value={input} onChange={setInput} onSubmit={submit} placeholder="输入问题或 /help" />
      </Box>}
    <Text dimColor>{'─'.repeat(columns)}</Text>
    <Text>{status}</Text>
  </Box>;
}

export async function startTui(options: TuiOptions) {
  await render(<App {...options} />, { exitOnCtrlC: false }).waitUntilExit();
}
