import type { Key } from 'ink';
import stringWidth from 'string-width';
import type { ApprovalDecision } from '../domain.js';
import { approvalLabels } from '../render/events.js';

const choices = [
  { choice: 'allow_once', shortcut: 'y' },
  { choice: 'allow_session', shortcut: 'a' },
  { choice: 'deny', shortcut: 'n' },
] as const;

export function approvalLayout(dangerous: boolean, columns: number) {
  const options = choices.filter(option => !dangerous || option.choice !== 'allow_session')
    .map(({ choice, shortcut }, index) => ({
      choice, shortcut, label: (index + 1) + '/' + shortcut + ' ' + approvalLabels[choice],
    }));
  // Two columns on each side for the border and padding, two between options.
  const width = 4 + stringWidth(options.map(option => option.label).join('  '));
  return { options, direction: columns >= width ? 'row' : 'column' } as const;
}

export function approvalKey(
  options: ReturnType<typeof approvalLayout>['options'], selected: number, input: string, key: Partial<Key>,
): number | ApprovalDecision | undefined {
  if (key.ctrl || key.meta) return;
  if (key.escape) return 'deny';
  if (key.return) return options[selected].choice;
  if (key.upArrow || key.leftArrow) return (selected + options.length - 1) % options.length;
  if (key.downArrow || key.rightArrow) return (selected + 1) % options.length;
  return options.find((option, index) =>
    input.toLowerCase() === option.shortcut || input === String(index + 1))?.choice;
}
