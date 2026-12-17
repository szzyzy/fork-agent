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
  /** 可选：静默停滞看门狗阈值（毫秒）。只要 stdout/stderr 持续产出新数据即自动续期不中断，仅连续静默超过该时长才判定卡死终止 */
  idleTimeoutMs?: number;
  /** 可选：配合 idleTimeoutMs 使用的绝对安全硬顶（毫秒，默认 max(timeoutMs, 600_000)） */
  maxTimeoutMs?: number;
  /** 可选：长耗时执行期间的实时活性进度回调（每 ~1s 上报已耗时、静默时长与最新一行输出） */
  onProgress?: (info: { elapsedMs: number; idleMs: number; lastLine?: string }) => void;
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
  /** true 表示因连续无输出静默停滞被看门狗中断（区别于绝对硬顶超时） */
  idleTimedOut?: boolean;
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
  const idleTimeoutMs =
    options.idleTimeoutMs && options.idleTimeoutMs > 0
      ? Math.max(100, options.idleTimeoutMs)
      : undefined;
  const hardTimeoutMs = idleTimeoutMs
    ? Math.max(timeoutMs, options.maxTimeoutMs ?? 600_000)
    : timeoutMs;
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
    let idleTimedOut = false;
    let aborted = false;
    let settled = false;
    let escalationTimer: ReturnType<typeof setTimeout> | null = null;
    let forceFinishTimer: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let progressTimer: ReturnType<typeof setInterval> | null = null;
    const startedAt = performance.now();
    let lastActivityAt = startedAt;
    let lastLine = "";

    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (progressTimer) clearInterval(progressTimer);
      if (escalationTimer) clearTimeout(escalationTimer);
      if (forceFinishTimer) clearTimeout(forceFinishTimer);
      options.signal?.removeEventListener("abort", onAbort);

      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
        stderr: Buffer.concat(stderrChunks).toString("utf-8"),
        exitCode,
        timedOut,
        ...(idleTimedOut ? { idleTimedOut: true } : {}),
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

    const armIdleWatchdog = () => {
      if (!idleTimeoutMs) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        idleTimedOut = true;
        killWithEscalation();
      }, idleTimeoutMs);
    };

    const recordOutputActivity = (chunk: Buffer) => {
      lastActivityAt = performance.now();
      armIdleWatchdog();
      const text = chunk.toString("utf-8").replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
      const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (lines.length > 0) {
        lastLine = lines[lines.length - 1]!.slice(0, 100);
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes = appendBounded(stdoutChunks, stdoutBytes, chunk);
      recordOutputActivity(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes = appendBounded(stderrChunks, stderrBytes, chunk);
      recordOutputActivity(chunk);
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
    }, hardTimeoutMs);
    armIdleWatchdog();

    if (options.onProgress) {
      progressTimer = setInterval(() => {
        if (settled) return;
        const now = performance.now();
        options.onProgress?.({
          elapsedMs: Math.round(now - startedAt),
          idleMs: Math.round(now - lastActivityAt),
          lastLine: lastLine || undefined,
        });
      }, 1000);
    }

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
