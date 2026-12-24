import { randomUUID } from 'node:crypto';
import { Ajv } from 'ajv';
import { abortable } from '../abort.js';
import type { ToolError, ToolResult, ToolSchema } from '../domain.js';

export function failure(code: string, message: string, details: Partial<Omit<ToolError, 'code' | 'message'>> = {}) {
  return { ok: false as const, summary: message, error: { code, message, retryable: false, ...details } };
}

export interface ToolExecutionContext {
  requestId: string;
  sessionId?: string;
  signal?: AbortSignal;
}

interface ExecutionOptions extends Partial<ToolExecutionContext> {
  timeoutMs?: number;
}

type Handler<T> = (args: T, context?: ToolExecutionContext) => ToolResult | Promise<ToolResult>;

type PreparedCall =
  | { ok: true; args: unknown; execute: (options?: ExecutionOptions) => Promise<ToolResult> }
  | Extract<ToolResult, { ok: false }>;

export class ToolRegistry {
  private readonly ajv = new Ajv();
  private readonly entries = new Map<string, { schema: ToolSchema; prepare: (args: unknown) => PreparedCall }>();

  registerTool<T>({ handler, ...schema }: ToolSchema & { handler: Handler<T> }) {
    const validate = this.ajv.compile<T>(schema.parameters);
    this.entries.set(schema.name, {
      schema,
      prepare: args => {
        if (!validate(args)) {
          return failure('invalid_arguments', this.ajv.errorsText(validate.errors), {
            hint: '请按工具定义检查必填字段和参数类型',
          });
        }
        return {
          ok: true, args,
          execute: options => this.run(schema, context => handler(args, context), options),
        };
      },
    });
  }

  private async run(
    schema: ToolSchema,
    invoke: (context: ToolExecutionContext) => ToolResult | Promise<ToolResult>,
    options: ExecutionOptions = {},
  ): Promise<ToolResult> {
    const { requestId = randomUUID(), sessionId, timeoutMs } = options;
    const timeout = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal;
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => timeout.abort(), timeoutMs);
    try {
      return await abortable(signal, () => invoke({ requestId, sessionId, signal }));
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

  definitions() {
    return Array.from(this.entries.values(), entry => entry.schema);
  }

  getSchema(name: string) {
    return this.entries.get(name)?.schema;
  }

  private prepare(name: string, args: unknown): PreparedCall {
    const entry = this.entries.get(name);
    return entry ? entry.prepare(args) : failure('unknown_tool', '未知工具 ' + name);
  }

  prepareCall(name: string, raw: string): PreparedCall {
    let args: unknown;
    try {
      args = JSON.parse(raw);
    } catch {
      return failure('invalid_arguments', '工具参数必须是有效的 JSON', { hint: '请只提供 JSON 参数对象' });
    }
    return this.prepare(name, args);
  }

  executeCall(name: string, raw: string, options?: ExecutionOptions): Promise<ToolResult> | ToolResult {
    const call = this.prepareCall(name, raw);
    return call.ok ? call.execute(options) : call;
  }

  async execute(name: string, args: unknown, options?: ExecutionOptions): Promise<ToolResult> {
    const call = this.prepare(name, args);
    return call.ok ? call.execute(options) : call;
  }
}
