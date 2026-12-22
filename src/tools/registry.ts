import { Ajv } from 'ajv';
import type { ToolResult, ToolSchema } from '../domain.js';

export function failure(code: string, message: string): ToolResult {
  return { ok: false, summary: message, error: { code, message, retryable: false } };
}

type Handler<T> = (args: T) => ToolResult | Promise<ToolResult>;

export class ToolRegistry {
  private readonly ajv = new Ajv();
  private readonly entries = new Map<string, { schema: ToolSchema; run: Handler<unknown> }>();

  registerTool<T>({ handler, ...schema }: ToolSchema & { handler: Handler<T> }) {
    const validate = this.ajv.compile<T>(schema.parameters);
    this.entries.set(schema.name, {
      schema,
      run: args => validate(args)
        ? handler(args)
        : failure('invalid_arguments', this.ajv.errorsText(validate.errors)),
    });
  }

  definitions() {
    return Array.from(this.entries.values(), entry => entry.schema);
  }

  getSchema(name: string) {
    return this.entries.get(name)?.schema;
  }

  executeCall(name: string, raw: string): Promise<ToolResult> | ToolResult {
    try {
      return this.execute(name, JSON.parse(raw));
    } catch {
      return failure('invalid_arguments', '工具参数必须是有效的 JSON');
    }
  }

  async execute(name: string, args: unknown): Promise<ToolResult> {
    const entry = this.entries.get(name);
    if (!entry) return failure('unknown_tool', '未知工具 ' + name);
    try {
      return await entry.run(args);
    } catch (error) {
      return failure('tool_error', error instanceof Error ? error.message : String(error));
    }
  }
}
