import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import type { ToolResult } from '../domain.js';
import { failure, type ToolExecutionContext } from './registry.js';

const MAX_CAPTURE_BYTES = 256 * 1024;

function terminateProcessTree(pid: number | undefined, child: ReturnType<typeof spawn>) {
  if (!pid) {
    child.kill('SIGTERM');
    return;
  }
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    killer.on('error', () => { child.kill(); });
    child.kill();
  } else {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
  }
}

export async function runShell(
  workspace: string,
  args: { command: string },
  context?: ToolExecutionContext,
): Promise<ToolResult> {
  const command = args.command.trim();
  if (!command) return failure('invalid_arguments', '命令不能为空');
  const cwd = await realpath(workspace);

  return await new Promise<ToolResult>((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let capturedBytes = 0;
    let truncated = false;
    let settled = false;

    const finish = (result: ToolResult) => {
      if (settled) return;
      settled = true;
      context?.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const appendChunk = (chunk: Buffer, target: 'stdout' | 'stderr') => {
      if (capturedBytes >= MAX_CAPTURE_BYTES) {
        truncated = true;
        return;
      }
      const remaining = MAX_CAPTURE_BYTES - capturedBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      if (chunk.length > remaining) truncated = true;
      capturedBytes += slice.length;
      const text = slice.toString('utf8');
      if (target === 'stdout') stdout += text;
      else stderr += text;
    };

    child.stdout?.on('data', (chunk: Buffer) => appendChunk(chunk, 'stdout'));
    child.stderr?.on('data', (chunk: Buffer) => appendChunk(chunk, 'stderr'));

    const onAbort = () => {
      terminateProcessTree(child.pid, child);
      finish(failure('interrupted', '命令执行已中断'));
    };

    if (context?.signal?.aborted) {
      onAbort();
      return;
    }
    context?.signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', error => {
      finish(failure('tool_error', '命令启动失败：' + error.message));
    });

    child.on('close', code => {
      const parts: string[] = [];
      if (stdout.trimEnd()) parts.push(stdout.trimEnd());
      if (stderr.trimEnd()) parts.push('[stderr]\n' + stderr.trimEnd());
      if (truncated) parts.push('...(输出超过 256KB 已截断)');
      const combined = parts.join('\n') || '(无输出)';
      const firstLine = combined.split(/\r?\n/)[0]?.slice(0, 60) ?? '';
      if (code === 0) {
        finish({
          ok: true,
          summary: firstLine ? `退出码 0 · ${firstLine}` : '退出码 0',
          content: combined,
        });
      } else {
        finish(failure('command_failed', `命令退出码 ${code ?? -1}\n${combined}`));
      }
    });
  });
}
