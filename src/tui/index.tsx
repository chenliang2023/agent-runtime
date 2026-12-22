import { useEffect, useState } from 'react';
import { Box, Static, Text, render, useApp } from 'ink';
import Spinner from 'ink-spinner';
import TextInput from 'ink-text-input';
import { formatEvent, formatHistory, formatStatus } from '../render/events.js';
import { renderMarkdown } from '../render/markdown.js';
import type { Runtime, RuntimeEvent } from '../runtime/index.js';

type CreateRuntime = (onEvent: (event: RuntimeEvent) => void) => Runtime;

function App({ createRuntime, model }: { createRuntime: CreateRuntime; model: string }) {
  const { exit } = useApp();
  const [input, setInput] = useState('');
  const [runtime] = useState(() => createRuntime(onEvent));
  const [lines, setLines] = useState(() => formatHistory(runtime.state.globalSummary, runtime.state.recentMessages));
  useEffect(() => () => runtime.close(), [runtime]);
  const [draft, setDraft] = useState('');
  const [activity, setActivity] = useState('');
  const [tool, setTool] = useState<string>();

  function append(line: string) {
    setLines(previous => [...previous, line]);
  }

  function onEvent(event: RuntimeEvent) {
    switch (event.type) {
      case 'model.delta': setDraft(previous => previous + event.delta); break;
      case 'experience.injected':
      case 'experience.updated':
        append(formatEvent(event));
        break;
      case 'attempt.start':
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
        setDraft('');
        setActivity(formatEvent(event));
        break;
      case 'turn.end':
        setDraft('');
        setActivity('');
        setTool(undefined);
        if (event.error) append(formatEvent(event));
    }
  }

  async function submit(value: string) {
    const prompt = value.trim();
    if (!prompt || activity) return;
    if (prompt === '/exit' || prompt === 'exit') return exit();
    setInput('');
    append('› ' + prompt);
    const result = await runtime.turn(prompt);
    if ('answer' in result) append(renderMarkdown(result.answer));
  }

  return <Box flexDirection="column">
    <Static items={lines}>{(line, index) => <Text key={index}>{line}</Text>}</Static>
    {draft && <Text>{renderMarkdown(draft)}</Text>}
    {activity ? <Text color="cyan"><Spinner /> {activity}</Text> : <Box>
      <Text color="cyan">› </Text>
      <TextInput value={input} onChange={setInput} onSubmit={submit} placeholder="输入问题，/exit 退出" />
    </Box>}
    <Text dimColor>{formatStatus(model, runtime.state.recentMessages.length, tool)}</Text>
  </Box>;
}

export async function startTui(createRuntime: CreateRuntime, model: string) {
  await render(<App createRuntime={createRuntime} model={model} />).waitUntilExit();
}
