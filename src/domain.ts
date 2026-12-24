export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  kind: 'readonly' | 'mutating';
  risk: 'read' | 'write' | 'exec';
  outputBudget?: number;
}

export interface ToolError {
  code: string;
  message: string;
  retryable: boolean;
  hint?: string;
  validRange?: string;
}

export type ToolResult =
  | { ok: true; summary: string; content: string; spillPath?: string }
  | { ok: false; summary: string; error: ToolError; spillPath?: string };

export const approvalLevels = ['read-only', 'ask', 'auto-edit', 'full-auto'] as const;
export type ApprovalLevel = typeof approvalLevels[number];
export type ApprovalDecision = 'allow_once' | 'allow_session' | 'deny';

export const thinkingLevels = ['auto', 'off', 'low', 'medium', 'high', 'xhigh'] as const;
export type ThinkingLevel = typeof thinkingLevels[number];

export const themeNames = ['christmas', 'classic'] as const;
export type ThemeName = typeof themeNames[number];

export interface AttemptRef {
  turn: number;
  attemptId: string;
  toolName: string;
}

export interface ApprovalRequest extends AttemptRef {
  args: unknown;
  risk: ToolSchema['risk'];
  level: ApprovalLevel;
  dangerous: boolean;
}

export interface Checkpoint {
  turn: number;
  toolName: string;
  args: unknown;
}

export interface ToolCallSummary {
  toolName: string;
  status: 'success' | 'failed' | 'interrupted' | 'circuit_open';
  abstractResult: string;
  timestamp: number;
}

export interface ExperienceEntry {
  id: string;
  projectId: string;
  toolName?: string;
  errorPattern: string;
  avoidanceRule: string;
  status: 'recorded' | 'injectable';
  hitCount: number;
  seenSessions: string[];
  lastSeen: number;
}

export interface ExperienceUpdate {
  type: 'experience.updated';
  id: string;
  status: ExperienceEntry['status'];
  toolName?: string;
  errorPattern?: string;
  reason?: 'created' | 'hit' | 'promoted' | 'demoted';
}

export const defaultPolicy = {
  maxStepsPerTurn: 0,
  maxRetriesPerFingerprint: 3,
  maxRetriesPerSession: 20,
  windowTokens: 128_000,
  outputReserveTokens: 8_000,
  pruneWatermark: 0.55,
  compactionWatermark: 0.75,
  keepTurns: 3,
  defaultOutputBudget: 4_000,
  maxInjectedExperiences: 5,
  approvalLevel: 'ask' as ApprovalLevel,
  toolTimeoutMs: 30_000,
  traceMaxBytes: 1_048_576,
  traceMaxFiles: 5,
};

export type RuntimePolicy = typeof defaultPolicy;
