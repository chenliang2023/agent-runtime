import { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import Spinner from 'ink-spinner';
import TextInput from 'ink-text-input';
import { themeNames, thinkingLevels, type ThemeName, type ThinkingLevel } from '../domain.js';
import { getTheme, inkColor, type Theme } from '../render/theme.js';
import {
  loadCredentials,
  maskApiKey,
  type ConnectivityResult,
  type EndpointConfig,
  type EndpointUpsertInput,
  type UserConfigOptions,
} from '../user-config.js';

interface PanelCommonProps {
  theme: Theme;
  colorLevel: 0 | 1 | 2 | 3;
  onClose: (notice?: string) => void;
}

export interface EndpointPanelProps extends PanelCommonProps {
  endpoints: EndpointConfig[];
  activeEndpoint?: string;
  userConfig?: UserConfigOptions;
  onSaveEndpoint: (input: EndpointUpsertInput) => EndpointConfig;
  onActivateEndpoint: (id: string) => EndpointConfig;
  onUpdateUrl: (id: string, url: string) => EndpointConfig;
  onUpdateKey: (id: string, key: string) => EndpointConfig;
  onToggleReasoning: (id: string) => EndpointConfig;
  onDeleteEndpoint: (id: string) => EndpointConfig;
  onTestEndpoint: (id?: string) => Promise<ConnectivityResult>;
}

type EndpointMode =
  | { kind: 'list' }
  | { kind: 'add-name'; draft: { name: string; baseURL: string; apiKey: string; defaultModel: string } }
  | { kind: 'add-url'; draft: { name: string; baseURL: string; apiKey: string; defaultModel: string } }
  | { kind: 'add-key'; draft: { name: string; baseURL: string; apiKey: string; defaultModel: string } }
  | { kind: 'add-model'; draft: { name: string; baseURL: string; apiKey: string; defaultModel: string } }
  | { kind: 'edit-url'; id: string; name: string }
  | { kind: 'edit-key'; id: string; name: string };

export function EndpointPanel({
  theme,
  colorLevel,
  endpoints,
  activeEndpoint,
  userConfig,
  onSaveEndpoint,
  onActivateEndpoint,
  onUpdateUrl,
  onUpdateKey,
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
  const [feedback, setFeedback] = useState<string>();
  const [testing, setTesting] = useState(false);

  const creds = loadCredentials(userConfig);
  const env = userConfig?.env ?? process.env;
  const safeIndex = endpoints.length ? Math.min(selected, endpoints.length - 1) : 0;
  const current = endpoints[safeIndex];

  const border = inkColor(theme, 'accent', colorLevel);
  const primary = inkColor(theme, 'primary', colorLevel);
  const danger = inkColor(theme, 'danger', colorLevel);
  const muted = inkColor(theme, 'muted', colorLevel);

  function startAdd() {
    setFeedback(undefined);
    setFieldValue('');
    setMode({ kind: 'add-name', draft: { name: '', baseURL: '', apiKey: '', defaultModel: 'deepseek-chat' } });
  }

  async function runTest(id?: string, label?: string) {
    setTesting(true);
    setFeedback(`正在测试 ${label ?? '当前端点'} 连通性…`);
    try {
      const res = await onTestEndpoint(id);
      setFeedback(`${res.ok ? '✓' : '×'} ${label ?? '当前端点'}：${res.message}（${res.latencyMs} ms）`);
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
        setFieldValue('');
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
        const ep = onActivateEndpoint(current.id);
        onClose(`已切换至端点 ${ep.name}（${ep.baseURL} · 模型 ${ep.defaultModel}）`);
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
      setFieldValue(current.baseURL);
      setMode({ kind: 'edit-url', id: current.id, name: current.name });
    } else if (lower === 'k' && current) {
      setFeedback(undefined);
      setFieldValue('');
      setMode({ kind: 'edit-key', id: current.id, name: current.name });
    } else if (lower === 'r' && current) {
      try {
        const updated = onToggleReasoning(current.id);
        setFeedback(`✓ ${updated.name} 思考参数透传已${updated.sendReasoningEffort ? '开启' : '关闭'}`);
      } catch (error) {
        setFeedback('× ' + (error instanceof Error ? error.message : String(error)));
      }
    } else if (lower === 't') {
      void runTest(current?.id, current?.name);
    } else if (lower === 'd' && current) {
      try {
        const removed = onDeleteEndpoint(current.id);
        setSelected(Math.max(0, safeIndex - 1));
        setFeedback(`✓ 已删除端点 ${removed.name}`);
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
        setFieldValue('');
        setMode({ kind: 'add-url', draft: { ...mode.draft, name: trimmed } });
        return;
      }
      if (mode.kind === 'add-url') {
        if (!trimmed) { setFeedback('× baseURL 不能为空'); return; }
        setFeedback(undefined);
        setFieldValue('');
        setMode({ kind: 'add-key', draft: { ...mode.draft, baseURL: trimmed } });
        return;
      }
      if (mode.kind === 'add-key') {
        setFeedback(undefined);
        setFieldValue(mode.draft.defaultModel);
        setMode({ kind: 'add-model', draft: { ...mode.draft, apiKey: trimmed } });
        return;
      }
      if (mode.kind === 'add-model') {
        const defaultModel = trimmed || 'deepseek-chat';
        const ep = onSaveEndpoint({
          name: mode.draft.name,
          baseURL: mode.draft.baseURL,
          apiKey: mode.draft.apiKey,
          defaultModel,
          activate: true,
        });
        onClose(`已新增并启用端点 ${ep.name}（${ep.baseURL} · 模型 ${ep.defaultModel}）`);
        return;
      }
      if (mode.kind === 'edit-url') {
        const updated = onUpdateUrl(mode.id, trimmed);
        setMode({ kind: 'list' });
        setFieldValue('');
        setFeedback(`✓ ${updated.name} baseURL 已更新为 ${updated.baseURL}`);
        return;
      }
      if (mode.kind === 'edit-key') {
        const updated = onUpdateKey(mode.id, trimmed);
        setMode({ kind: 'list' });
        setFieldValue('');
        setFeedback(`✓ ${updated.name} API Key 已更新（${maskApiKey(trimmed, env)}）`);
      }
    } catch (error) {
      setFeedback('× ' + (error instanceof Error ? error.message : String(error)));
    }
  }

  return <Box flexDirection="column" borderStyle="round" borderColor={border} paddingX={1}>
    <Text color={border} bold>{theme.icons.title} 端点管理 (/endpoint)</Text>
    {mode.kind === 'list' ? (
      <>
        {endpoints.length === 0 ? (
          <Text color={muted}>尚未配置自定义端点（当前回退到环境变量）。按 a 新增中转站端点。</Text>
        ) : (
          endpoints.slice(0, 6).map((ep, index) => {
            const isSelected = index === safeIndex;
            const isActive = ep.id === activeEndpoint;
            const masked = maskApiKey(creds[ep.id], env);
            const param = ep.sendReasoningEffort ? '思考参数:开' : '思考参数:关';
            return <Text key={ep.id} color={isSelected ? primary : undefined} inverse={isSelected}>
              {`${isSelected ? '▸' : ' '} ${isActive ? theme.icons.active + ' ' : '  '}${ep.name} · ${ep.baseURL} · ${masked} · ${ep.defaultModel} · ${param}`}
            </Text>;
          })
        )}
        <Text color={muted}>↑↓ 选择 · Enter 启用 · a 新增 · u 改URL · k 改Key · r 思考参数 · t 测连通 · d 删除 · Esc 关闭</Text>
      </>
    ) : (
      <Box flexDirection="column">
        {mode.kind === 'add-name' && <Text color={primary}>步骤 1/4 · 输入端点名称（例如 my-relay）：</Text>}
        {mode.kind === 'add-url' && <Text color={primary}>步骤 2/4 · 输入 Base URL（例如 https://api.example.com/v1）：</Text>}
        {mode.kind === 'add-key' && <Text color={primary}>步骤 3/4 · 输入 API Key（支持 {'${ENV_VAR}'}，掩码不回显）：</Text>}
        {mode.kind === 'add-model' && <Text color={primary}>步骤 4/4 · 输入默认模型 ID（回车默认 deepseek-chat）：</Text>}
        {mode.kind === 'edit-url' && <Text color={primary}>修改 {mode.name} 的 Base URL：</Text>}
        {mode.kind === 'edit-key' && <Text color={primary}>修改 {mode.name} 的 API Key（支持 {'${ENV_VAR}'}，掩码不回显）：</Text>}
        <Box>
          <Text color={border}>› </Text>
          <TextInput
            value={fieldValue}
            onChange={setFieldValue}
            onSubmit={submitField}
            mask={mode.kind === 'add-key' || mode.kind === 'edit-key' ? '*' : undefined}
          />
        </Box>
        <Text color={muted}>Enter 确认 · Esc 返回</Text>
      </Box>
    )}
    {testing && <Text color={border}><Spinner /> {feedback}</Text>}
    {!testing && feedback && <Text color={feedback.startsWith('×') ? danger : primary}>{feedback}</Text>}
  </Box>;
}

export interface ModelPanelProps extends PanelCommonProps {
  models: string[];
  currentModel: string;
  onSelectModel: (modelSpec: string) => { model: string; thinking?: ThinkingLevel };
}

export function ModelPanel({ theme, colorLevel, models, currentModel, onSelectModel, onClose }: ModelPanelProps) {
  const options = Array.from(new Set([currentModel, ...models]));
  const [selected, setSelected] = useState(0);
  const [customMode, setCustomMode] = useState(false);
  const [customValue, setCustomValue] = useState('');
  const [errorText, setErrorText] = useState<string>();

  const border = inkColor(theme, 'accent', colorLevel);
  const primary = inkColor(theme, 'primary', colorLevel);
  const danger = inkColor(theme, 'danger', colorLevel);
  const muted = inkColor(theme, 'muted', colorLevel);

  const totalOptions = options.length + 1;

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
    if (key.upArrow) setSelected((selected + totalOptions - 1) % totalOptions);
    else if (key.downArrow) setSelected((selected + 1) % totalOptions);
    else if (key.return) {
      if (selected === options.length) {
        setCustomMode(true);
        setCustomValue('');
      } else {
        try {
          const picked = onSelectModel(options[selected]);
          onClose(`模型已切换为 ${picked.model}（已保存为全局默认）`);
        } catch (error) {
          setErrorText(error instanceof Error ? error.message : String(error));
        }
      }
    }
  });

  function submitCustom(value: string) {
    try {
      const picked = onSelectModel(value);
      const notice = picked.thinking
        ? `模型已切换为 ${picked.model}，思考强度设为 ${picked.thinking}（已保存为全局默认）`
        : `模型已切换为 ${picked.model}（已保存为全局默认）`;
      onClose(notice);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : String(error));
    }
  }

  return <Box flexDirection="column" borderStyle="round" borderColor={border} paddingX={1}>
    <Text color={border} bold>{theme.icons.title} 选择模型 (/model)</Text>
    {customMode ? (
      <Box flexDirection="column">
        <Text color={primary}>输入自定义模型 ID（可选 #auto|#low|#medium|#high|#xhigh）：</Text>
        <Box>
          <Text color={border}>› </Text>
          <TextInput value={customValue} onChange={setCustomValue} onSubmit={submitCustom} placeholder="例如 claude-sonnet-4#high" />
        </Box>
        <Text color={muted}>Enter 确认 · Esc 返回列表</Text>
      </Box>
    ) : (
      <>
        {options.slice(0, 7).map((model, index) => {
          const isSelected = index === selected;
          const isCurrent = model === currentModel;
          return <Text key={model} color={isSelected ? primary : undefined} inverse={isSelected}>
            {`${isSelected ? '▸' : ' '} ${isCurrent ? theme.icons.active + ' ' : '  '}${model}`}
          </Text>;
        })}
        <Text color={selected === options.length ? border : muted} inverse={selected === options.length}>
          {`${selected === options.length ? '▸' : ' '}   ✎ 输入自定义模型 ID（支持 模型#档位）`}
        </Text>
        <Text color={muted}>↑↓ 选择 · Enter 确认 · Esc 关闭</Text>
      </>
    )}
    {errorText && <Text color={danger}>× {errorText}</Text>}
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

export function ThinkingPanel({ theme, colorLevel, current, onSelect, onClose }: ThinkingPanelProps) {
  const [selected, setSelected] = useState(() => Math.max(0, thinkingLevels.indexOf(current)));
  const border = inkColor(theme, 'accent', colorLevel);
  const primary = inkColor(theme, 'primary', colorLevel);
  const muted = inkColor(theme, 'muted', colorLevel);

  useInput((_, key) => {
    if (key.escape) { onClose(); return; }
    if (key.ctrl || key.meta) return;
    if (key.upArrow) setSelected((selected + thinkingLevels.length - 1) % thinkingLevels.length);
    else if (key.downArrow) setSelected((selected + 1) % thinkingLevels.length);
    else if (key.return) {
      const level = thinkingLevels[selected];
      onSelect(level);
      onClose(`思考强度已设为 ${level}（已保存为全局默认）`);
    }
  });

  return <Box flexDirection="column" borderStyle="round" borderColor={border} paddingX={1}>
    <Text color={border} bold>{theme.icons.title} 模型思考强度 (/thinking · 快捷键 Ctrl+T)</Text>
    {thinkingLevels.map((level, index) => {
      const isSelected = index === selected;
      const isCurrent = level === current;
      return <Text key={level} color={isSelected ? primary : undefined} inverse={isSelected}>
        {`${isSelected ? '▸' : ' '} ${isCurrent ? theme.icons.active + ' ' : '  '}${level.padEnd(7)} ${thinkingDescriptions[level]}`}
      </Text>;
    })}
    <Text color={muted}>↑↓ 选择 · Enter 确认 · Esc 关闭</Text>
  </Box>;
}

export interface ThemePanelProps extends PanelCommonProps {
  current: ThemeName;
  onSelect: (themeName: ThemeName) => void;
}

export function ThemePanel({ theme, colorLevel, current, onSelect, onClose }: ThemePanelProps) {
  const [selected, setSelected] = useState(() => Math.max(0, themeNames.indexOf(current)));
  const border = inkColor(theme, 'accent', colorLevel);
  const primary = inkColor(theme, 'primary', colorLevel);
  const muted = inkColor(theme, 'muted', colorLevel);

  useInput((_, key) => {
    if (key.escape) { onClose(); return; }
    if (key.ctrl || key.meta) return;
    if (key.upArrow) setSelected((selected + themeNames.length - 1) % themeNames.length);
    else if (key.downArrow) setSelected((selected + 1) % themeNames.length);
    else if (key.return) {
      const chosen = themeNames[selected];
      onSelect(chosen);
      onClose(`主题已切换为 ${getTheme(chosen).label} (${chosen})（已保存为全局默认）`);
    }
  });

  return <Box flexDirection="column" borderStyle="round" borderColor={border} paddingX={1}>
    <Text color={border} bold>{theme.icons.title} 切换主题 (/theme)</Text>
    {themeNames.map((name, index) => {
      const item = getTheme(name);
      const isSelected = index === selected;
      const isCurrent = name === current;
      return <Text key={name} color={isSelected ? primary : undefined} inverse={isSelected}>
        {`${isSelected ? '▸' : ' '} ${isCurrent ? theme.icons.active + ' ' : '  '}${item.icons.title} ${item.label} (${name}) · ${item.description}`}
      </Text>;
    })}
    <Text color={muted}>↑↓ 选择 · Enter 确认 · Esc 关闭</Text>
  </Box>;
}
