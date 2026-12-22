import { Ajv } from 'ajv';
import { abortable } from '../abort.js';
import type { ToolError, ToolResult, ToolSchema } from '../domain.js';

type Failure = Extract<ToolResult, { ok: false }>;

export function failure(code: string, message: string, details: Partial<Omit<ToolError, 'code' | 'message'>> = {}): Failure {
  return { ok: false, summary: message, error: { code, message, retryable: false, ...details } };
}

interface ToolContext { signal?: AbortSignal }
interface ExecutionOptions extends ToolContext { timeoutMs?: number }
type Handler<T> = (args: T, context?: ToolContext) => ToolResult | Promise<ToolResult>;
type ValidatedCall = {
  ok: true;
  risk: ToolSchema['risk'];
  execute: (options?: ExecutionOptions) => Promise<ToolResult>;
};

export class ToolRegistry {
  private readonly ajv = new Ajv();
  private readonly entries = new Map<string, { schema: ToolSchema; validate: (args: unknown) => ValidatedCall | Failure }>();

  registerTool<T>({ handler, ...schema }: ToolSchema & { handler: Handler<T> }) {
    const validate = this.ajv.compile<T>(schema.parameters);
    this.entries.set(schema.name, {
      schema,
      validate: args => {
        if (!validate(args)) return failure('invalid_arguments', this.ajv.errorsText(validate.errors));
        return {
          ok: true, risk: schema.risk,
          execute: options => this.run(schema, signal => handler(args, { signal }), options),
        };
      },
    });
  }

  definitions() {
    return Array.from(this.entries.values(), entry => entry.schema);
  }

  validateCall(name: string, raw: string) {
    const entry = this.entries.get(name);
    if (!entry) return failure('unknown_tool', '未知工具 ' + name);
    let args: unknown;
    try {
      args = JSON.parse(raw);
    } catch {
      return failure('invalid_arguments', '工具参数必须是有效的 JSON');
    }
    return entry.validate(args);
  }

  executeCall(name: string, raw: string, options?: ExecutionOptions): Promise<ToolResult> | ToolResult {
    const call = this.validateCall(name, raw);
    return call.ok ? call.execute(options) : call;
  }

  async execute(name: string, args: unknown, options?: ExecutionOptions): Promise<ToolResult> {
    const entry = this.entries.get(name);
    if (!entry) return failure('unknown_tool', '未知工具 ' + name);
    const call = entry.validate(args);
    return call.ok ? call.execute(options) : call;
  }

  private async run(
    schema: ToolSchema, invoke: (signal: AbortSignal) => ToolResult | Promise<ToolResult>, options: ExecutionOptions = {},
  ): Promise<ToolResult> {
    const { timeoutMs } = options;
    const timeout = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal;
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => timeout.abort(), timeoutMs);
    try {
      return await abortable(signal, () => invoke(signal));
    } catch (error) {
      if (timeout.signal.aborted) {
        return failure('timeout', '工具执行超时（' + timeoutMs + ' ms）', { retryable: schema.kind === 'readonly' });
      }
      if (signal.aborted) return failure('interrupted', '工具执行已中断');
      return failure('tool_error', error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
    }
  }
}
