import { Ajv } from 'ajv';
import type { ToolError, ToolResult, ToolSchema } from '../domain.js';

export function failure(code: string, message: string, details: Pick<ToolError, 'hint' | 'validRange'> = {}) {
  return { ok: false as const, summary: message, error: { code, message, retryable: false, ...details } };
}

export interface ToolExecutionContext { requestId: string }

type Handler<T> = (args: T, context?: ToolExecutionContext) => ToolResult | Promise<ToolResult>;

type PreparedCall =
  | { ok: true; args: unknown; execute: (context?: ToolExecutionContext) => Promise<ToolResult> }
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
          async execute(context) {
            try {
              return await handler(args, context);
            } catch (error) {
              return failure('tool_error', error instanceof Error ? error.message : String(error));
            }
          },
        };
      },
    });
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

  executeCall(name: string, raw: string, context?: ToolExecutionContext): Promise<ToolResult> | ToolResult {
    const call = this.prepareCall(name, raw);
    return call.ok ? call.execute(context) : call;
  }

  async execute(name: string, args: unknown, context?: ToolExecutionContext): Promise<ToolResult> {
    const call = this.prepare(name, args);
    return call.ok ? call.execute(context) : call;
  }
}
