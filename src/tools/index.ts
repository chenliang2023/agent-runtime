import { calculate } from './calculator.js';
import { readDocs } from './documents.js';
import { editFileTool, listDir, readFileTool, writeFileTool } from './files.js';
import { ToolRegistry } from './registry.js';
import { runShell } from './shell.js';
import { todo } from './todo.js';

interface Providers {
  search(query: string): Promise<{ title: string; url: string }[]>;
  weather(city: string): Promise<{ city: string; temperatureC: number; condition: string }>;
}

const mocks: Providers = {
  search: async query => [{ title: '模拟结果：' + query, url: 'https://example.com/?q=' + encodeURIComponent(query) }],
  weather: async city => ({ city, temperatureC: 22, condition: '晴（模拟）' }),
};

export function createTools(workspace: string, providers: Providers = mocks) {
  const tools = new ToolRegistry();
  tools.registerTool({
    name: 'calculator', description: '计算包含数字、括号和 + - * / 的算术表达式。',
    kind: 'readonly', risk: 'read',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { expression: { type: 'string', minLength: 1, maxLength: 1024 } },
      required: ['expression'],
    },
    handler: calculate,
  });
  tools.registerTool({
    name: 'search', description: '根据关键词检索，默认返回模拟结果。',
    kind: 'readonly', risk: 'read',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { query: { type: 'string', minLength: 1 } }, required: ['query'],
    },
    handler: async ({ query }: { query: string }) => {
      const results = await providers.search(query);
      return { ok: true, summary: '检索结果 ' + results.length + ' 条', content: JSON.stringify(results) };
    },
  });
  tools.registerTool({
    name: 'weather', description: '查询城市天气，默认返回模拟数据。',
    kind: 'readonly', risk: 'read',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { city: { type: 'string', minLength: 1 } }, required: ['city'],
    },
    handler: async ({ city }: { city: string }) => {
      const weather = await providers.weather(city);
      return { ok: true, summary: city + ' ' + weather.condition, content: JSON.stringify(weather) };
    },
  });
  tools.registerTool({
    name: 'read_docs', description: '不传参数列出根目录和 docs 下的文档，传入工作区路径读取文档。行号从 1 开始，含结束行。',
    kind: 'readonly', risk: 'read',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        path: { type: 'string', minLength: 1 },
        startLine: { type: 'integer', minimum: 1 },
        endLine: { type: 'integer', minimum: 1 },
      },
    },
    handler: readDocs.bind(null, workspace),
  });
  tools.registerTool({
    name: 'list_dir', description: '列出工作区内指定目录（默认根目录）的文件与子目录。',
    kind: 'readonly', risk: 'read',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { path: { type: 'string', minLength: 1 } },
    },
    handler: listDir.bind(null, workspace),
  });
  tools.registerTool({
    name: 'read_file', description: '读取工作区内任意文本文件，可指定 1 开始的起止行号（含结束行）。',
    kind: 'readonly', risk: 'read',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        path: { type: 'string', minLength: 1 },
        startLine: { type: 'integer', minimum: 1 },
        endLine: { type: 'integer', minimum: 1 },
      },
      required: ['path'],
    },
    handler: readFileTool.bind(null, workspace),
  });
  tools.registerTool({
    name: 'write_file', description: '在工作区内创建或覆盖写入文件（自动创建父目录），适用于生成 HTML、代码、配置等文件。',
    kind: 'mutating', risk: 'write',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        path: { type: 'string', minLength: 1 },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
    },
    handler: writeFileTool.bind(null, workspace),
  });
  tools.registerTool({
    name: 'edit_file', description: '精确查找并替换工作区内文件中的指定文本片段。',
    kind: 'mutating', risk: 'write',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        path: { type: 'string', minLength: 1 },
        target: { type: 'string', minLength: 1 },
        replacement: { type: 'string' },
        replaceAll: { type: 'boolean' },
      },
      required: ['path', 'target', 'replacement'],
    },
    handler: editFileTool.bind(null, workspace),
  });
  tools.registerTool({
    name: 'shell', description: '在工作区目录执行终端命令并返回标准输出与错误输出。',
    kind: 'mutating', risk: 'exec',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { command: { type: 'string', minLength: 1 } },
      required: ['command'],
    },
    handler: runShell.bind(null, workspace),
  });
  tools.registerTool({
    name: 'todo', description: '列出、新增、修改、完成或删除待办。用 list 获取 id，add 和 update 需要 text。',
    kind: 'mutating', risk: 'write',
    parameters: {
      type: 'object', additionalProperties: false, required: ['action'],
      properties: {
        action: { enum: ['list', 'add', 'update', 'complete', 'remove'] },
        id: { type: 'string', minLength: 1 },
        text: { type: 'string', minLength: 1 },
      },
      allOf: [
        { if: { properties: { action: { enum: ['add', 'update'] } } }, then: { required: ['text'] } },
        { if: { properties: { action: { enum: ['update', 'complete', 'remove'] } } }, then: { required: ['id'] } },
      ],
    },
    handler: todo.bind(null, workspace),
  });
  return tools;
}
