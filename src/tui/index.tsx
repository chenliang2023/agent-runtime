import { useEffect, useState } from 'react';
import { Box, Static, Text, render, useApp, useInput } from 'ink';
import Spinner from 'ink-spinner';
import TextInput from 'ink-text-input';
import { approvalLevels, type ApprovalRequest, type ApprovalDecision } from '../domain.js';
import { approvalLabels, formatEvent, formatHistory, formatStatus } from '../render/events.js';
import { createMarkdownStreamRenderer } from '../render/stream.js';
import type { Runtime, RuntimeEvent } from '../runtime/index.js';

type CreateRuntime = (
  onEvent: (event: RuntimeEvent) => void,
  requestApproval: (request: ApprovalRequest) => Promise<ApprovalDecision>,
) => Runtime;

interface PendingApproval {
  request: ApprovalRequest;
  decide: (decision: ApprovalDecision) => void;
}

const approvalOptions = [
  { choice: 'allow_once' as const, shortcut: 'y' },
  { choice: 'allow_session' as const, shortcut: 'a' },
  { choice: 'deny' as const, shortcut: 'n' },
];

function ApprovalPrompt({ request, decide }: PendingApproval) {
  const options = request.dangerous
    ? approvalOptions.filter(option => option.choice !== 'allow_session')
    : approvalOptions;
  const [selected, setSelected] = useState(0);
  useInput((input, key) => {
    if (key.escape) return decide('deny');
    if (key.return) return decide(options[selected].choice);
    if (key.upArrow || key.downArrow) {
      const delta = key.upArrow ? -1 : 1;
      return setSelected(index => (index + delta + options.length) % options.length);
    }
    const index = options.findIndex((option, i) => input.toLowerCase() === option.shortcut || input === String(i + 1));
    if (index >= 0) decide(options[index].choice);
  });
  return <Box flexDirection="column">
    <Text color={request.dangerous ? 'red' : 'yellow'}>{formatEvent({ type: 'approval.requested', ...request })}</Text>
    {options.map((option, index) => <Text key={option.choice} inverse={selected === index}>
      {index + 1}/{option.shortcut} {approvalLabels[option.choice]}
    </Text>)}
    <Text dimColor>↑↓ 选择，Enter 确定，Esc 拒绝</Text>
  </Box>;
}

function App({ createRuntime, model }: { createRuntime: CreateRuntime; model: string }) {
  const { exit } = useApp();
  const [input, setInput] = useState('');
  const [draft, setDraft] = useState('');
  const [stream] = useState(createMarkdownStreamRenderer);
  const [activity, setActivity] = useState('');
  const [tool, setTool] = useState<string>();
  const [pending, setPending] = useState<PendingApproval>();

  function append(line: string) {
    setLines(previous => [...previous, line]);
  }

  function onEvent(event: RuntimeEvent) {
    switch (event.type) {
      case 'model.delta': setDraft(stream.push(event.delta)); break;
      case 'approval.requested':
      case 'repair.start':
        setActivity(formatEvent(event));
        break;
      case 'approval.decided':
      case 'repair.end':
      case 'circuit.open':
        append(formatEvent(event));
        setActivity(event.type === 'approval.decided' && event.decision !== 'deny'
          ? formatEvent({ type: 'attempt.start', turn: event.turn, attemptId: event.attemptId, toolName: event.toolName })
          : formatEvent({ type: 'turn.start', turn: event.turn }));
        break;
      case 'spill':
      case 'prune':
      case 'compaction':
      case 'anchor':
      case 'experience.injected':
      case 'experience.updated':
        append(formatEvent(event));
        break;
      case 'attempt.start':
        stream.reset();
        setTool(event.toolName);
        setActivity(formatEvent(event));
        setDraft('');
        break;
      case 'attempt.end':
        append(formatEvent(event));
        setTool(undefined);
        setActivity(formatEvent({ type: 'turn.start', turn: event.turn }));
        break;
      case 'turn.start':
      case 'model.retry':
        stream.reset();
        setDraft('');
        setActivity(formatEvent(event));
        break;
      case 'turn.end':
        setPending(undefined);
        setDraft('');
        setActivity('');
        setTool(undefined);
        if (event.error) append(formatEvent(event));
    }
  }

  const [runtime] = useState(() => createRuntime(onEvent, request => new Promise(resolve => {
    setPending({ request, decide: decision => {
      setPending(undefined);
      resolve(decision);
    } });
  })));
  const [lines, setLines] = useState(() => formatHistory(runtime.state.globalSummary, runtime.state.recentMessages));
  useEffect(() => () => runtime.close(), [runtime]);

  function quit() {
    runtime.close();
    exit();
  }

  useInput((value, key) => {
    if (!key.ctrl || value !== 'c') return;
    if (activity) runtime.interrupt();
    else quit();
  });

  async function submit(value: string) {
    const prompt = value.trim();
    if (!prompt || activity) return;
    if (prompt === '/exit' || prompt === 'exit') return quit();
    setInput('');
    append('› ' + prompt);
    const [command, valueText, extra] = prompt.split(/\s+/);
    if (command === '/approval') {
      const level = approvalLevels.find(option => option === valueText);
      const usage = '用法：/approval <' + approvalLevels.join('|') + '>';
      if (!valueText) append('当前审批级别：' + runtime.getApprovalLevel() + '\n' + usage);
      else if (!level || extra) append(usage);
      else {
        runtime.setApprovalLevel(level);
        append('审批级别已改为 ' + level);
      }
      return;
    }
    const result = await runtime.turn(prompt);
    if ('answer' in result) append(stream.finish(result.answer));
  }

  return <Box flexDirection="column">
    <Static items={lines}>{(line, index) => <Text key={index}>{line}</Text>}</Static>
    {draft && <Text>{draft}</Text>}
    {pending ? <ApprovalPrompt key={pending.request.attemptId} {...pending} />
      : activity ? <Text color="cyan"><Spinner /> {activity}</Text> : <Box>
      <Text color="cyan">› </Text>
      <TextInput value={input} onChange={setInput} onSubmit={submit} placeholder="输入问题，/exit 退出" />
    </Box>}
    <Text dimColor>{formatStatus(model, runtime.state.recentMessages.length, tool, runtime.watermarkStatus(), runtime.getApprovalLevel())}</Text>
  </Box>;
}

export async function startTui(createRuntime: CreateRuntime, model: string) {
  await render(<App createRuntime={createRuntime} model={model} />, { exitOnCtrlC: false }).waitUntilExit();
}
