/**
 * 统一零依赖 Shell 命令执行内核（支持进程组级联终止、超时/中断防挂死与有界输出缓冲）
 *
 * 解决直接 Bun.spawn(["bash", "-lc", ...]) + proc.kill() 的经典痛点：
 * - 子命令派生孙进程（如 sleep / dev server / 测试子进程）时，仅杀 bash 会导致孙进程继承 stdout/stderr 管道，
 *   造成主进程在超时或 Ctrl+C 后永久挂死并残留孤儿进程。
 * - 通过 POSIX 独立进程组（detached: true）+ process.kill(-pid) + SIGKILL 兜底，确保整棵进程树秒级回收。
 * - stdout / stderr 各自施加字节上限，防止失控命令（如 yes / 无限日志）撑爆内存。
 */

import { spawn, type ChildProcess } from "node:child_process";
import {
  resolveEnvOsSandboxMode,
  wrapCommandWithOsSandbox,
  type OsSandboxMode,
  type OsSandboxPolicy,
} from "./os-sandbox.ts";

export type { OsSandboxMode, OsSandboxPolicy };

export interface ShellExecOptions {
  cwd: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 单路（stdout 或 stderr）最大采集字节数，默认 2MB */
  maxOutputBytes?: number;
  env?: NodeJS.ProcessEnv;
  /** 可选写入子进程 stdin 的文本（写入后自动关闭 EOF） */
  stdinText?: string;
  /** 可选 OS 级内核沙箱策略（未传时自动读取 FORKAGENT_OS_SANDBOX=off|workspace|strict） */
  sandbox?: OsSandboxMode | OsSandboxPolicy;
}

export interface ShellExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
}

const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const KILL_ESCALATION_MS = 300;

function terminateProcessTree(child: ChildProcess, sig: NodeJS.Signals): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform !== "win32") {
    try {
      // 负 PID 向整个独立进程组广播信号，连同 bash 派生的所有孙进程一并清理
      process.kill(-pid, sig);
      return;
    } catch {
      // 进程组已退出或不支持时回退单进程 kill
    }
  }
  try {
    child.kill(sig);
  } catch {
    // 忽略已退出进程
  }
}

export function runExecProcess(
  command: string,
  args: string[],
  options: ShellExecOptions,
): Promise<ShellExecResult> {
  const timeoutMs = Math.max(100, options.timeoutMs ?? 30_000);
  const maxBytes = Math.max(4096, options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);

  if (options.signal?.aborted) {
    return Promise.resolve({
      stdout: "",
      stderr: "",
      exitCode: -1,
      timedOut: false,
      aborted: true,
      truncated: false,
    });
  }

  const sandboxPolicy: OsSandboxPolicy | undefined = (() => {
    if (typeof options.sandbox === "object" && options.sandbox) {
      return options.sandbox;
    }
    const mode =
      typeof options.sandbox === "string"
        ? options.sandbox
        : resolveEnvOsSandboxMode(options.env ?? process.env);
    return mode === "off" ? undefined : { mode, cwd: options.cwd };
  })();
  const wrapped = wrapCommandWithOsSandbox(command, args, sandboxPolicy);

  return new Promise<ShellExecResult>((resolve) => {
    const child = spawn(wrapped.command, wrapped.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      detached: process.platform !== "win32",
      stdio: [options.stdinText !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });

    if (options.stdinText !== undefined && child.stdin) {
      child.stdin.on("error", () => {
        // 子进程提前退出关闭管道时忽略 EPIPE
      });
      child.stdin.write(options.stdinText);
      child.stdin.end();
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let escalationTimer: ReturnType<typeof setTimeout> | null = null;
    let forceFinishTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (escalationTimer) clearTimeout(escalationTimer);
      if (forceFinishTimer) clearTimeout(forceFinishTimer);
      options.signal?.removeEventListener("abort", onAbort);

      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
        stderr: Buffer.concat(stderrChunks).toString("utf-8"),
        exitCode,
        timedOut,
        aborted,
        truncated,
      });
    };

    const killWithEscalation = () => {
      terminateProcessTree(child, "SIGTERM");
      if (!escalationTimer) {
        escalationTimer = setTimeout(() => {
          terminateProcessTree(child, "SIGKILL");
        }, KILL_ESCALATION_MS);
      }
      // 极端情况下若有未关闭 FD 阻塞 close 事件，兜底在 800ms 内结束 Promise 绝不永久挂死
      if (!forceFinishTimer) {
        forceFinishTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(-1);
        }, KILL_ESCALATION_MS + 500);
      }
    };

    const appendBounded = (
      chunks: Buffer[],
      currentBytes: number,
      chunk: Buffer,
    ): number => {
      if (currentBytes >= maxBytes) {
        truncated = true;
        return currentBytes;
      }
      const remain = maxBytes - currentBytes;
      if (chunk.byteLength > remain) {
        chunks.push(chunk.subarray(0, remain));
        truncated = true;
        return maxBytes;
      }
      chunks.push(chunk);
      return currentBytes + chunk.byteLength;
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes = appendBounded(stdoutChunks, stdoutBytes, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes = appendBounded(stderrChunks, stderrBytes, chunk);
    });

    child.on("error", (err) => {
      stderrChunks.push(Buffer.from(err.message, "utf-8"));
      finish(-1);
    });

    child.on("close", (code) => {
      finish(typeof code === "number" ? code : -1);
    });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killWithEscalation();
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      killWithEscalation();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function runShellCommand(
  command: string,
  options: ShellExecOptions,
): Promise<ShellExecResult> {
  return runExecProcess("bash", ["-lc", command], options);
}
