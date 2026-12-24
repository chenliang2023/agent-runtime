import { Chalk, type ColorSupportLevel } from 'chalk';
import type { ThemeName } from '../domain.js';

export interface ThemePalette {
  border: string;
  borderAccent: string;
  accent: string;
  primary: string;
  danger: string;
  warning: string;
  text: string;
  muted: string;
  thinking: string;
  userPrompt: string;
  selectionBg: string;
  fallback: {
    border: string;
    borderAccent: string;
    accent: string;
    primary: string;
    danger: string;
    warning: string;
    text: string;
    muted: string;
    thinking: string;
    userPrompt: string;
  };
}

export interface ThemeIcons {
  title: string;
  sidebar: string;
  input: string;
  hint: string;
  footer: string;
  active: string;
}

export interface Theme {
  name: ThemeName;
  label: string;
  description: string;
  palette: ThemePalette;
  icons: ThemeIcons;
}

export function detectColorLevel(env: NodeJS.ProcessEnv = process.env, isTTY = !!process.stdout?.isTTY): ColorSupportLevel {
  if (env.NO_COLOR !== undefined) return 0;
  if (env.FORCE_COLOR !== undefined) {
    const forced = env.FORCE_COLOR.trim();
    if (forced === '0' || forced === 'false') return 0;
    if (forced === '1') return 1;
    if (forced === '2') return 2;
    if (forced === '3' || forced === 'true' || forced === '') return 3;
  }
  const colorterm = (env.COLORTERM ?? '').toLowerCase();
  if (colorterm.includes('truecolor') || colorterm.includes('24bit')) return 3;
  if (env.WT_SESSION || env.TERM_PROGRAM === 'iTerm.app' || env.TERM_PROGRAM === 'WezTerm' || env.TERM_PROGRAM === 'vscode') {
    return 3;
  }
  const term = (env.TERM ?? '').toLowerCase();
  if (term.includes('256color')) return 2;
  if (isTTY || term) return 1;
  return 1;
}

export function createThemeChalk(level: ColorSupportLevel = detectColorLevel()) {
  return new Chalk({ level });
}

export function inkColor(
  theme: Theme,
  role: keyof ThemePalette['fallback'],
  level: ColorSupportLevel = detectColorLevel(),
): string {
  return level >= 2 ? theme.palette[role] : theme.palette.fallback[role];
}

export const themes: Record<ThemeName, Theme> = {
  christmas: {
    name: 'christmas',
    label: '圣诞主题',
    description: '松针绿边框、圣诞红与暖金高亮、霜雪白正文',
    palette: {
      border: '#2E8B57',
      borderAccent: '#E05252',
      accent: '#F2C94C',
      primary: '#3FB950',
      danger: '#E05252',
      warning: '#F2C94C',
      text: '#E6EDF3',
      muted: '#8B949E',
      thinking: '#C9B48C',
      userPrompt: '#F2C94C',
      selectionBg: '#1F4D36',
      fallback: {
        border: 'green',
        borderAccent: 'red',
        accent: 'yellow',
        primary: 'green',
        danger: 'red',
        warning: 'yellow',
        text: 'white',
        muted: 'gray',
        thinking: 'yellow',
        userPrompt: 'yellow',
      },
    },
    icons: {
      title: '🎄',
      sidebar: '❄️',
      input: '🎅',
      hint: '🎁',
      footer: '❄',
      active: '★',
    },
  },
  classic: {
    name: 'classic',
    label: '经典深色',
    description: '青蓝高亮与中性石板灰，专注极简终端风格',
    palette: {
      border: '#4B5563',
      borderAccent: '#38BDF8',
      accent: '#38BDF8',
      primary: '#22C55E',
      danger: '#EF4444',
      warning: '#F59E0B',
      text: '#F3F4F6',
      muted: '#9CA3AF',
      thinking: '#A78BFA',
      userPrompt: '#38BDF8',
      selectionBg: '#1E3A5F',
      fallback: {
        border: 'gray',
        borderAccent: 'cyan',
        accent: 'cyan',
        primary: 'green',
        danger: 'red',
        warning: 'yellow',
        text: 'white',
        muted: 'gray',
        thinking: 'magenta',
        userPrompt: 'cyan',
      },
    },
    icons: {
      title: '◆',
      sidebar: '◇',
      input: '›',
      hint: '⌘',
      footer: '·',
      active: '●',
    },
  },
};

export function getTheme(name: ThemeName): Theme {
  return themes[name] ?? themes.christmas;
}
