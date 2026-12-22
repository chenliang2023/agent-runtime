import { useState } from 'react';
import { Box, Static, Text, render, useApp, useInput } from 'ink';
import Spinner from 'ink-spinner';
import TextInput from 'ink-text-input';
import { formatEvent, formatStatus } from '../render/events.js';
import { createMarkdownStreamRenderer } from '../render/stream.js';
import type { Runtime, RuntimeEvent } from '../runtime/index.js';

type CreateRuntime = (onEvent: (event: RuntimeEvent) => void) => Runtime;

function App({ createRuntime, model }: { createRuntime: CreateRuntime; model: string }) {
  const { exit } = useApp();
  const [input, setInput] = useState('');
  const [lines, setLines] = useState<string[]>([]);
  const [draft, setDraft] = useState('');
  const [stream] = useState(createMarkdownStreamRenderer);
  const [activity, setActivity] = useState('');
  const [tool, setTool] = useState<string>();

  function append(line: string) {
    setLines(previous => [...previous, line]);
  }

  function onEvent(event: RuntimeEvent) {
    switch (event.type) {
      case 'model.delta': setDraft(stream.push(event.delta)); break;
      case 'approval.requested':
      case 'approval.decided':
        setActivity(formatEvent(event));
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
        setDraft('');
        setActivity('');
        setTool(undefined);
        if (event.error) append(formatEvent(event));
    }
  }

  const [runtime] = useState(() => createRuntime(onEvent));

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
    const result = await runtime.turn(prompt);
    if ('answer' in result) append(stream.finish(result.answer));
  }

  return <Box flexDirection="column">
    <Static items={lines}>{(line, index) => <Text key={index}>{line}</Text>}</Static>
    {draft && <Text>{draft}</Text>}
    {activity ? <Text color="cyan"><Spinner /> {activity}</Text> : <Box>
      <Text color="cyan">› </Text>
      <TextInput value={input} onChange={setInput} onSubmit={submit} placeholder="输入问题，/exit 退出" />
    </Box>}
    <Text dimColor>{formatStatus(model, runtime.state.recentMessages.length, tool, runtime.watermark())}</Text>
  </Box>;
}

export async function startTui(createRuntime: CreateRuntime, model: string) {
  await render(<App createRuntime={createRuntime} model={model} />, { exitOnCtrlC: false }).waitUntilExit();
}
