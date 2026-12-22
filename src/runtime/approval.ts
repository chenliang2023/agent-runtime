import type { ApprovalRequest } from '../domain.js';

function commandText(args: unknown): string {
  if (typeof args === 'string') return args;
  if (!args || typeof args !== 'object') return '';
  return Object.values(args).map(commandText).join(' ');
}

export function dangerousCommand(args: unknown) {
  const commands = commandText(args).replace(/['"]/g, '').split(/[;&|\n]/);
  return commands.some(command => {
    if (/\bmkfs\b|\bdd\s+.*\bif\s*=/i.test(command)) return true;
    if (/\bgit\s+push\b.*\s(?:--force|-f)\b/i.test(command)) return true;
    if (/\bgit\s+reset\s+.*--hard\b/i.test(command)) return true;
    const rm = /\brm\s+(.+)/i.exec(command);
    if (!rm) return false;
    const flags = rm[1].split(/\s+/);
    return flags.some(flag => /^(-[a-z]*r|--recursive$)/i.test(flag))
      && flags.some(flag => /^(-[a-z]*f|--force$)/i.test(flag));
  });
}

export type ApprovalOutcome = 'auto' | 'ask' | 'deny';

export function approvalOutcome(
  { level, risk, dangerous }: Pick<ApprovalRequest, 'level' | 'risk' | 'dangerous'>,
  granted: boolean,
): ApprovalOutcome {
  if (risk === 'read') return 'auto';
  if (level === 'read-only') return 'deny';
  if (dangerous) return 'ask';
  if (level === 'full-auto') return 'auto';
  if (level === 'auto-edit' && risk === 'write') return 'auto';
  return granted ? 'auto' : 'ask';
}
