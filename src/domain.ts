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
  | { ok: true; summary: string; content: string }
  | { ok: false; summary: string; error: ToolError };

export interface ToolCallSummary {
  toolName: string;
  status: 'success' | 'failed' | 'interrupted';
  abstractResult: string;
  timestamp: number;
}

export interface ApprovalRequest {
  attemptId: string;
  turn: number;
  toolName: string;
  risk: ToolSchema['risk'];
  args: string;
}

export type ApprovalDecision = 'allow_once' | 'allow_session' | 'deny';
export type ApprovalEvent =
  | ({ type: 'approval.requested' } & ApprovalRequest)
  | ({ type: 'approval.decided'; decision: ApprovalDecision } & ApprovalRequest);

export const defaultPolicy = {
  maxRetriesPerFingerprint: 3,
  maxRetriesPerSession: 20,
  windowTokens: 128_000,
  outputReserveTokens: 8_000,
  pruneWatermark: 0.55,
  compactionWatermark: 0.75,
  keepTurns: 3,
  defaultOutputBudget: 4_000,
  maxInjectedExperiences: 5,
  approvalLevel: 'ask' as 'read-only' | 'ask' | 'auto-edit' | 'full-auto',
  toolTimeoutMs: 30_000,
  traceMaxBytes: 1_048_576,
  traceMaxFiles: 5,
};

export type RuntimePolicy = typeof defaultPolicy;
