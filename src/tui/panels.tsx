import { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import Spinner from 'ink-spinner';
import TextInput from 'ink-text-input';
import stringWidth from 'string-width';
import { themeNames, thinkingLevels, type ThemeName, type ThinkingLevel } from '../domain.js';
import { getTheme, inkColor, type ThemeContext } from '../render/theme.js';
import {
  loadCredentials,
  maskApiKey,
  type ConnectivityResult,
  type EndpointConfig,
  type EndpointUpsertInput,
  type UserConfigOptions,
} from '../user-config.js';

interface PanelCommonProps extends ThemeContext {
  maxWidth: number;
  onClose: (notice?: string) => void;
}

function clampLine(text: string, maxWidth: number): string {
  const width = Math.max(8, maxWidth);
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

function windowSlice<T>(items: readonly T[], selected: number, maxRows: number) {
  const start = Math.max(0, Math.min(selected - Math.floor(maxRows / 2), items.length - maxRows));
  return { start, visible: items.slice(start, start + maxRows) };
}

interface EndpointDraft {
  name: string;
  baseURL: string;
  apiKey: string;
  defaultModel: string;
}

interface EndpointMutationResult {
  endpoint: EndpointConfig;
  warning?: string;
}

export interface EndpointPanelProps extends PanelCommonProps {
  endpoints: EndpointConfig[];
  activeEndpoint?: string;
  userConfig?: UserConfigOptions;
  onSaveEndpoint: (input: EndpointUpsertInput) => EndpointMutationResult;
  onActivateEndpoint: (id: string) => EndpointMutationResult;
  onUpdateUrl: (id: string, url: string) => EndpointMutationResult;
  onUpdateKey: (id: string, key: string) => EndpointMutationResult;
  onUpdateModels: (id: string, models: string[]) => EndpointMutationResult;
  onToggleReasoning: (id: string) => EndpointMutationResult;
  onDeleteEndpoint: (id: string) => { removed: EndpointConfig; warning?: string };
  onTestEndpoint: (id?: string) => Promise<ConnectivityResult & { label: string; baseURL: string }>;
}

type EndpointMode =
  | { kind: 'list' }
  | { kind: 'add-name' | 'add-url' | 'add-key' | 'add-model'; draft: EndpointDraft }
  | { kind: 'edit-url' | 'edit-key' | 'edit-models'; id: string; name: string };

export function EndpointPanel({
  theme,
  colorLevel,
  maxWidth,
  endpoints,
  activeEndpoint,
  userConfig,
  onSaveEndpoint,
  onActivateEndpoint,
  onUpdateUrl,
  onUpdateKey,
  onUpdateModels,
  onToggleReasoning,
  onDeleteEndpoint,
  onTestEndpoint,
  onClose,
}: EndpointPanelProps) {
  const [selected, setSelected] = useState(() => {
    const idx = endpoints.findIndex(ep => ep.id === activeEndpoint);
    return idx >= 0 ? idx : 0;
  });
  const [mode, setMode] = useState<EndpointMode>({ kind: 'list' });
  const [fieldValue, setFieldValue] = useState('');
  const [fieldKey, setFieldKey] = useState(0);
  const [feedback, setFeedback] = useState<string>();
  const [testing, setTesting] = useState(false);

  const creds = loadCredentials(userConfig);
  const env = userConfig?.env ?? process.env;
  const safeIndex = endpoints.length ? Math.min(selected, endpoints.length - 1) : 0;
  const current = endpoints[safeIndex];
  const innerWidth = Math.max(16, maxWidth - 4);

  const border = inkColor(theme, 'accent', colorLevel);
  const primary = inkColor(theme, 'primary', colorLevel);
  const danger = inkColor(theme, 'danger', colorLevel);
  const muted = inkColor(theme, 'muted', colorLevel);

  function setField(value: string) {
    setFieldValue(value);
    setFieldKey(k => k + 1);
  }

  function startAdd() {
    setFeedback(undefined);
    setField('');
    setMode({ kind: 'add-name', draft: { name: '', baseURL: '', apiKey: '', defaultModel: 'deepseek-chat' } });
  }

  async function runTest(id?: string, label?: string) {
    setTesting(true);
    setFeedback(`正在测试 ${label ?? '当前端点'} 连通性…`);
    try {
      const res = await onTestEndpoint(id);
      const extra = res.ok && res.models?.length ? '，已同步模型列表' : '';
      setFeedback(`${res.ok ? '✓' : '×'} ${res.label}：${res.message}${extra}（${res.latencyMs} ms）`);
    } catch (error) {
      setFeedback('× ' + (error instanceof Error ? error.message : String(error)));
    } finally {
      setTesting(false);
    }
  }

  useInput((input, key) => {
    if (key.escape) {
      if (mode.kind === 'list') onClose();
      else {
        setMode({ kind: 'list' });
        setField('');
        setFeedback(undefined);
      }
      return;
    }
    if (mode.kind !== 'list' || testing || key.ctrl || key.meta) return;

    if (key.upArrow && endpoints.length) {
      setSelected((safeIndex + endpoints.length - 1) % endpoints.length);
      return;
    }
    if (key.downArrow && endpoints.length) {
      setSelected((safeIndex + 1) % endpoints.length);
      return;
    }
    if (key.return && current) {
      try {
        const { endpoint, warning } = onActivateEndpoint(current.id);
        const notice = warning
          ? `已切换至端点 ${endpoint.name}，但暂未就绪：${warning}`
          : `已切换至端点 ${endpoint.name}（${endpoint.baseURL} · 模型 ${endpoint.defaultModel}）`;
        onClose(notice);
      } catch (error) {
        setFeedback('× ' + (error instanceof Error ? error.message : String(error)));
      }
      return;
    }
    const lower = input.toLowerCase();
    if (lower === 'a') {
      startAdd();
    } else if (lower === 'u' && current) {
      setFeedback(undefined);
      setField(current.baseURL);
      setMode({ kind: 'edit-url', id: current.id, name: current.name });
    } else if (lower === 'k' && current) {
      setFeedback(undefined);
      setField('');
      setMode({ kind: 'edit-key', id: current.id, name: current.name });
    } else if (lower === 'm' && current) {
      setFeedback(undefined);
      setField(current.models.join(', '));
      setMode({ kind: 'edit-models', id: current.id, name: current.name });
    } else if (lower === 'r' && current) {
      try {
        const { endpoint } = onToggleReasoning(current.id);
        setFeedback(`✓ ${endpoint.name} 思考参数透传已${endpoint.sendReasoningEffort ? '开启' : '关闭'}`);
      } catch (error) {
        setFeedback('× ' + (error instanceof Error ? error.message : String(error)));
      }
    } else if (lower === 't') {
      void runTest(current?.id, current?.name);
    } else if (lower === 'd' && current) {
      try {
        const { removed, warning } = onDeleteEndpoint(current.id);
        setSelected(Math.max(0, safeIndex - 1));
        setFeedback(warning ? `✓ 已删除端点 ${removed.name}（${warning}）` : `✓ 已删除端点 ${removed.name}`);
      } catch (error) {
        setFeedback('× ' + (error instanceof Error ? error.message : String(error)));
      }
    }
  });

  function submitField(value: string) {
    const trimmed = value.trim();
    try {
      if (mode.kind === 'add-name') {
        if (!trimmed) { setFeedback('× 端点名称不能为空'); return; }
        setFeedback(undefined);
        setField('');
        setMode({ kind: 'add-url', draft: { ...mode.draft, name: trimmed } });
        return;
      }
      if (mode.kind === 'add-url') {
        if (!trimmed) { setFeedback('× baseURL 不能为空'); return; }
        setFeedback(undefined);
        setField('');
        setMode({ kind: 'add-key', draft: { ...mode.draft, baseURL: trimmed } });
        return;
      }
      if (mode.kind === 'add-key') {
        setFeedback(undefined);
        setField(mode.draft.defaultModel);
        setMode({ kind: 'add-model', draft: { ...mode.draft, apiKey: trimmed } });
        return;
      }
      if (mode.kind === 'add-model') {
        const defaultModel = trimmed || 'deepseek-chat';
        const { endpoint, warning } = onSaveEndpoint({
          name: mode.draft.name,
          baseURL: mode.draft.baseURL,
          apiKey: mode.draft.apiKey,
          defaultModel,
          activate: true,
        });
        const notice = warning
          ? `已新增端点 ${endpoint.name}，但暂未就绪：${warning}`
          : `已新增并启用端点 ${endpoint.name}（${endpoint.baseURL} · 模型 ${endpoint.defaultModel}）`;
        onClose(notice);
        return;
      }
      if (mode.kind === 'edit-url') {
        const { endpoint, warning } = onUpdateUrl(mode.id, trimmed);
        setMode({ kind: 'list' });
        setField('');
        setFeedback(warning
          ? `✓ ${endpoint.name} baseURL 已更新（注意：${warning}）`
          : `✓ ${endpoint.name} baseURL 已更新为 ${endpoint.baseURL}`);
        return;
      }
      if (mode.kind === 'edit-key') {
        const { endpoint, warning } = onUpdateKey(mode.id, trimmed);
        setMode({ kind: 'list' });
        setField('');
        setFeedback(warning
          ? `✓ ${endpoint.name} API Key 已更新，但暂未就绪：${warning}`
          : `✓ ${endpoint.name} API Key 已更新（${maskApiKey(trimmed, env)}）`);
        return;
      }
      if (mode.kind === 'edit-models') {
        const models = trimmed.split(/[,\s]+/).map(item => item.trim()).filter(Boolean);
        const { endpoint } = onUpdateModels(mode.id, models);
        setMode({ kind: 'list' });
        setField('');
        setFeedback(`✓ ${endpoint.name} 模型列表已更新（${endpoint.models.length} 个）`);
      }
    } catch (error) {
      setFeedback('× ' + (error instanceof Error ? error.message : String(error)));
    }
  }

  const { start, visible } = windowSlice(endpoints, safeIndex, 5);

  return <Box flexDirection="column" borderStyle="round" borderColor={border} paddingX={1}>
    <Text color={border} bold>{clampLine(`${theme.icons.title} 端点管理 (/endpoint)`, innerWidth)}</Text>
    {mode.kind === 'list' ? (
      <>
        {endpoints.length === 0 ? (
          <Text color={muted}>{clampLine('尚未配置自定义端点（当前回退到环境变量）。按 a 新增中转站端点。', innerWidth)}</Text>
        ) : (
          visible.map((ep, idx) => {
            const realIndex = start + idx;
            const isSelected = realIndex === safeIndex;
            const isActive = ep.id === activeEndpoint;
            const masked = maskApiKey(creds[ep.id], env);
            const param = ep.sendReasoningEffort ? '思考:开' : '思考:关';
            const row = `${isSelected ? '▸' : ' '} ${isActive ? theme.icons.active + ' ' : '  '}${ep.name} · ${ep.baseURL} · ${masked} · ${ep.defaultModel} · ${param}`;
            return <Text key={ep.id} color={isSelected ? primary : undefined} inverse={isSelected}>
              {clampLine(row, innerWidth)}
            </Text>;
          })
        )}
        <Text color={muted}>{clampLine('↑↓ 选 · Enter 启用 · a 新增 · u URL · k Key · m 模型 · r 思考 · t 测连通 · d 删 · Esc 关', innerWidth)}</Text>
      </>
    ) : (
      <Box flexDirection="column">
        {mode.kind === 'add-name' && <Text color={primary}>{clampLine('步骤 1/4 · 输入端点名称（例如 my-relay）：', innerWidth)}</Text>}
        {mode.kind === 'add-url' && <Text color={primary}>{clampLine('步骤 2/4 · 输入 Base URL（例如 https://api.example.com/v1）：', innerWidth)}</Text>}
        {mode.kind === 'add-key' && <Text color={primary}>{clampLine('步骤 3/4 · 输入 API Key（支持 ${ENV_VAR}，掩码不回显）：', innerWidth)}</Text>}
        {mode.kind === 'add-model' && <Text color={primary}>{clampLine('步骤 4/4 · 输入默认模型 ID（回车默认 deepseek-chat）：', innerWidth)}</Text>}
        {mode.kind === 'edit-url' && <Text color={primary}>{clampLine(`修改 ${mode.name} 的 Base URL：`, innerWidth)}</Text>}
        {mode.kind === 'edit-key' && <Text color={primary}>{clampLine(`修改 ${mode.name} 的 API Key（支持 \${ENV_VAR}，掩码不回显）：`, innerWidth)}</Text>}
        {mode.kind === 'edit-models' && <Text color={primary}>{clampLine(`修改 ${mode.name} 的模型列表（逗号分隔）：`, innerWidth)}</Text>}
        <Box>
          <Text color={border}>› </Text>
          <TextInput
            key={fieldKey}
            value={fieldValue}
            onChange={setFieldValue}
            onSubmit={submitField}
            mask={mode.kind === 'add-key' || mode.kind === 'edit-key' ? '*' : undefined}
          />
        </Box>
        <Text color={muted}>{clampLine('Enter 确认 · Esc 返回', innerWidth)}</Text>
      </Box>
    )}
    {testing && <Text color={border}><Spinner /> {clampLine(feedback ?? '', innerWidth - 2)}</Text>}
    {!testing && feedback && <Text color={feedback.startsWith('×') ? danger : primary}>{clampLine(feedback, innerWidth)}</Text>}
  </Box>;
}

export interface ModelPanelProps extends PanelCommonProps {
  models: string[];
  currentModel: string;
  onSelectModel: (modelSpec: string) => { model: string; thinking?: ThinkingLevel; warning?: string };
}

export function ModelPanel({ theme, colorLevel, maxWidth, models, currentModel, onSelectModel, onClose }: ModelPanelProps) {
  const options = Array.from(new Set([currentModel, ...models]));
  const [selected, setSelected] = useState(0);
  const [customMode, setCustomMode] = useState(false);
  const [customValue, setCustomValue] = useState('');
  const [errorText, setErrorText] = useState<string>();

  const innerWidth = Math.max(16, maxWidth - 4);
  const border = inkColor(theme, 'accent', colorLevel);
  const primary = inkColor(theme, 'primary', colorLevel);
  const danger = inkColor(theme, 'danger', colorLevel);
  const muted = inkColor(theme, 'muted', colorLevel);

  const allEntries = [
    ...options.map(model => ({ kind: 'model' as const, model })),
    { kind: 'custom' as const, model: '__custom__' },
  ];

  useInput((_, key) => {
    if (key.escape) {
      if (customMode) {
        setCustomMode(false);
        setErrorText(undefined);
      } else {
        onClose();
      }
      return;
    }
    if (customMode || key.ctrl || key.meta) return;
    if (key.upArrow) setSelected((selected + allEntries.length - 1) % allEntries.length);
    else if (key.downArrow) setSelected((selected + 1) % allEntries.length);
    else if (key.return) {
      const entry = allEntries[selected];
      if (entry.kind === 'custom') {
        setCustomMode(true);
        setCustomValue('');
      } else {
        try {
          const picked = onSelectModel(entry.model);
          const base = `模型已切换为 ${picked.model}（已保存为全局默认）`;
          onClose(picked.warning ? `${base}；注意：${picked.warning}` : base);
        } catch (error) {
          setErrorText(error instanceof Error ? error.message : String(error));
        }
      }
    }
  });

  function submitCustom(value: string) {
    try {
      const picked = onSelectModel(value);
      const base = picked.thinking
        ? `模型已切换为 ${picked.model}，思考强度设为 ${picked.thinking}（已保存为全局默认）`
        : `模型已切换为 ${picked.model}（已保存为全局默认）`;
      onClose(picked.warning ? `${base}；注意：${picked.warning}` : base);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : String(error));
    }
  }

  const { start, visible } = windowSlice(allEntries, selected, 6);

  return <Box flexDirection="column" borderStyle="round" borderColor={border} paddingX={1}>
    <Text color={border} bold>{clampLine(`${theme.icons.title} 选择模型 (/model)`, innerWidth)}</Text>
    {customMode ? (
      <Box flexDirection="column">
        <Text color={primary}>{clampLine('输入自定义模型 ID（可选 #auto|#low|#medium|#high|#xhigh）：', innerWidth)}</Text>
        <Box>
          <Text color={border}>› </Text>
          <TextInput value={customValue} onChange={setCustomValue} onSubmit={submitCustom} placeholder="例如 claude-sonnet-4#high" />
        </Box>
        <Text color={muted}>{clampLine('Enter 确认 · Esc 返回列表', innerWidth)}</Text>
      </Box>
    ) : (
      <>
        {visible.map((entry, idx) => {
          const realIndex = start + idx;
          const isSelected = realIndex === selected;
          if (entry.kind === 'custom') {
            return <Text key="__custom__" color={isSelected ? border : muted} inverse={isSelected}>
              {clampLine(`${isSelected ? '▸' : ' '}   ✎ 输入自定义模型 ID（支持 模型#档位）`, innerWidth)}
            </Text>;
          }
          const isCurrent = entry.model === currentModel;
          return <Text key={entry.model} color={isSelected ? primary : undefined} inverse={isSelected}>
            {clampLine(`${isSelected ? '▸' : ' '} ${isCurrent ? theme.icons.active + ' ' : '  '}${entry.model}`, innerWidth)}
          </Text>;
        })}
        <Text color={muted}>{clampLine('↑↓ 选择 · Enter 确认 · Esc 关闭', innerWidth)}</Text>
      </>
    )}
    {errorText && <Text color={danger}>{clampLine('× ' + errorText, innerWidth)}</Text>}
  </Box>;
}

interface ChoiceItem<T extends string> {
  value: T;
  label: string;
}

function ChoicePanel<T extends string>({
  theme,
  colorLevel,
  maxWidth,
  title,
  items,
  current,
  onPick,
  onClose,
}: PanelCommonProps & {
  title: string;
  items: readonly ChoiceItem<T>[];
  current: T;
  onPick: (value: T) => string;
}) {
  const [selected, setSelected] = useState(() => Math.max(0, items.findIndex(item => item.value === current)));
  const innerWidth = Math.max(16, maxWidth - 4);
  const border = inkColor(theme, 'accent', colorLevel);
  const primary = inkColor(theme, 'primary', colorLevel);
  const muted = inkColor(theme, 'muted', colorLevel);

  useInput((_, key) => {
    if (key.escape) { onClose(); return; }
    if (key.ctrl || key.meta) return;
    if (key.upArrow) setSelected((selected + items.length - 1) % items.length);
    else if (key.downArrow) setSelected((selected + 1) % items.length);
    else if (key.return) onClose(onPick(items[selected].value));
  });

  return <Box flexDirection="column" borderStyle="round" borderColor={border} paddingX={1}>
    <Text color={border} bold>{clampLine(`${theme.icons.title} ${title}`, innerWidth)}</Text>
    {items.map((item, index) => {
      const isSelected = index === selected;
      const isCurrent = item.value === current;
      const line = `${isSelected ? '▸' : ' '} ${isCurrent ? theme.icons.active + ' ' : '  '}${item.label}`;
      return <Text key={item.value} color={isSelected ? primary : undefined} inverse={isSelected}>
        {clampLine(line, innerWidth)}
      </Text>;
    })}
    <Text color={muted}>{clampLine('↑↓ 选择 · Enter 确认 · Esc 关闭', innerWidth)}</Text>
  </Box>;
}

const thinkingDescriptions: Record<ThinkingLevel, string> = {
  auto: '跟随模型默认行为（不额外透传 reasoning_effort）',
  off: '关闭额外思考强度透传',
  low: '轻量思考，响应更快',
  medium: '均衡思考强度，适合常规任务',
  high: '深度思考，适合复杂推理与排错',
  xhigh: '最高思考强度，充分展开推理',
};

export interface ThinkingPanelProps extends PanelCommonProps {
  current: ThinkingLevel;
  onSelect: (level: ThinkingLevel) => void;
}

export function ThinkingPanel({ current, onSelect, ...common }: ThinkingPanelProps) {
  const items = thinkingLevels.map(level => ({
    value: level,
    label: `${level.padEnd(7)} ${thinkingDescriptions[level]}`,
  }));
  return <ChoicePanel
    {...common}
    title="模型思考强度 (/thinking · 快捷键 Ctrl+T)"
    items={items}
    current={current}
    onPick={level => {
      onSelect(level);
      return `思考强度已设为 ${level}（已保存为全局默认）`;
    }}
  />;
}

export interface ThemePanelProps extends PanelCommonProps {
  current: ThemeName;
  onSelect: (themeName: ThemeName) => void;
}

export function ThemePanel({ current, onSelect, ...common }: ThemePanelProps) {
  const items = themeNames.map(name => {
    const info = getTheme(name);
    return { value: name, label: `${info.icons.title} ${info.label} (${name}) · ${info.description}` };
  });
  return <ChoicePanel
    {...common}
    title="切换主题 (/theme)"
    items={items}
    current={current}
    onPick={chosen => {
      onSelect(chosen);
      return `主题已切换为 ${getTheme(chosen).label} (${chosen})（已保存为全局默认）`;
    }}
  />;
}
