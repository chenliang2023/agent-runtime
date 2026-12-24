export interface SlashCommandSpec {
  name: string;
  aliases?: string[];
  argsHint?: string;
  description: string;
  category: 'config' | 'control' | 'session';
  requiresArgs?: boolean;
  opensPanel?: boolean;
}

export const slashCommands: readonly SlashCommandSpec[] = [
  {
    name: '/endpoint',
    aliases: ['/connect'],
    argsHint: '[list|use|set-url|set-key|test|delete]',
    description: '管理中转站端点（baseURL / apiKey / 测试连通）',
    category: 'config',
    opensPanel: true,
  },
  {
    name: '/model',
    aliases: ['/models'],
    argsHint: '[模型ID[#思考档位]]',
    description: '切换预置或自定义模型 ID',
    category: 'config',
    opensPanel: true,
  },
  {
    name: '/thinking',
    aliases: ['/effort'],
    argsHint: '[auto|off|low|medium|high|xhigh]',
    description: '设置模型思考强度（快捷键 Ctrl+T）',
    category: 'config',
    opensPanel: true,
  },
  {
    name: '/theme',
    argsHint: '[christmas|classic]',
    description: '切换 TUI 主题（默认圣诞主题）',
    category: 'config',
    opensPanel: true,
  },
  {
    name: '/compact',
    description: '手动触发 L3 上下文压缩并更新背景摘要',
    category: 'control',
  },
  {
    name: '/status',
    description: '查看端点、脱敏 Key、模型、思考强度与水位状态',
    category: 'control',
  },
  {
    name: '/tools',
    description: '列出已注册工具及风险等级（read/write/exec）',
    category: 'control',
  },
  {
    name: '/clear',
    description: '清空屏幕显示（保留当前会话上下文）',
    category: 'control',
  },
  {
    name: '/approval',
    argsHint: '[read-only|ask|auto-edit|full-auto]',
    description: '查看或设置工具审批级别',
    category: 'control',
  },
  {
    name: '/sessions',
    description: '列出当前工作区的会话记录',
    category: 'session',
  },
  {
    name: '/resume',
    argsHint: '<序号|名称|ID前缀>',
    description: '恢复并切换到指定会话',
    category: 'session',
    requiresArgs: true,
  },
  {
    name: '/new',
    description: '关闭当前会话并新建空白会话',
    category: 'session',
  },
  {
    name: '/rename',
    argsHint: '<名称>',
    description: '重命名当前会话',
    category: 'session',
    requiresArgs: true,
  },
  {
    name: '/trace',
    argsHint: '[条数]',
    description: '查看当前会话最近的工具尝试（默认 20 条）',
    category: 'session',
  },
  {
    name: '/experience',
    aliases: ['/exp'],
    argsHint: '[list|clear]',
    description: '查看或清空避坑经验库',
    category: 'session',
  },
  {
    name: '/help',
    description: '显示所有命令与快捷键说明',
    category: 'session',
  },
  {
    name: '/exit',
    description: '退出当前 TUI',
    category: 'session',
  },
];

/**
 * Returns matching slash commands when the user is typing a command prefix,
 * or `null` when the popup menu should stay hidden (normal text, `//` escape,
 * file paths like `/etc/hosts`, or once arguments after a space have started).
 */
export function filterSlashCommands(input: string): SlashCommandSpec[] | null {
  if (!input.startsWith('/') || input.startsWith('//')) return null;
  if (/\s/.test(input)) return null;
  if (!/^\/[a-zA-Z0-9_-]*$/.test(input)) return null;
  const query = input.toLowerCase();
  if (query === '/') return [...slashCommands];
  const prefixMatches: SlashCommandSpec[] = [];
  const otherMatches: SlashCommandSpec[] = [];
  for (const spec of slashCommands) {
    const names = [spec.name, ...(spec.aliases ?? [])];
    if (names.some(name => name.startsWith(query))) {
      prefixMatches.push(spec);
    } else if (
      names.some(name => name.includes(query.slice(1)))
      || spec.description.toLowerCase().includes(query.slice(1))
    ) {
      otherMatches.push(spec);
    }
  }
  return [...prefixMatches, ...otherMatches];
}

export function completeSlashCommand(spec: SlashCommandSpec): string {
  return spec.requiresArgs ? spec.name + ' ' : spec.name;
}

export function formatSlashHelp(): string {
  const lines = slashCommands.map(spec => {
    const aliasText = spec.aliases?.length ? ` (${spec.aliases.join(', ')})` : '';
    const argsText = spec.argsHint ? ' ' + spec.argsHint : '';
    return `${spec.name}${aliasText}${argsText}  ${spec.description}`;
  });
  lines.push(
    '用 // 开头发送以 / 开头的原文    Ctrl+T 切换思考强度    Ctrl+O 展开/收起思考    Ctrl+B 开关侧栏    Ctrl+C 中断回合或退出',
  );
  return lines.join('\n');
}
