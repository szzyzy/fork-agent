import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
} from "node:fs";
import { join } from "node:path";
import { getProjectDataDir } from "../paths.ts";
import { pushAsyncCompletion } from "./async-inbox.ts";
import {
  getActiveExecBackend,
  getActiveShellSandboxConfig,
} from "./exec-backend.ts";
import {
  resolveEnvOsSandboxMode,
  wrapCommandWithOsSandbox,
  type OsSandboxMode,
} from "./os-sandbox.ts";
import type { Tool } from "./types.ts";

export type BackgroundJobStatus = "running" | "done" | "failed" | "stopped";

export interface BackgroundJobRecord {
  id: string;
  pid: number;
  command: string;
  cwd: string;
  logFile: string;
  status: BackgroundJobStatus;
  exitCode: number | null;
  startedAt: string;
  finishedAt?: string;
}

const jobs = new Map<string, BackgroundJobRecord>();
const jobWaiters = new Map<string, Array<() => void>>();

function notifyJobWaiters(id: string): void {
  const list = jobWaiters.get(id);
  if (!list || list.length === 0) return;
  jobWaiters.delete(id);
  for (const fn of list) fn();
}

function isPidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const MAX_LOG_TAIL_BYTES = 64 * 1024;

function readLogTail(logFile: string, tailLines = 40): string {
  if (!existsSync(logFile)) return "(尚无日志输出)";
  let fd: number | null = null;
  try {
    fd = openSync(logFile, "r");
    const size = fstatSync(fd).size;
    if (size === 0) return "(尚无日志输出)";
    const readLen = Math.min(size, MAX_LOG_TAIL_BYTES);
    const buf = Buffer.allocUnsafe(readLen);
    readSync(fd, buf, 0, readLen, size - readLen);
    const raw = buf.toString("utf-8");
    const lines = raw.split(/\r?\n/);
    const sliced = lines.slice(-Math.max(1, Math.min(200, tailLines)));
    const text = sliced.join("\n").trim();
    return text || "(尚无日志输出)";
  } catch (err) {
    return `(读取日志失败: ${err instanceof Error ? err.message : String(err)})`;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

/**
 * 以真正脱离父进程组的方式启动后台长任务（Gradle / Android / Docker / 编译 / dev server）：
 * - 使用 `detached: true` + 文件描述符直写日志 + `child.unref()`；
 * - 绝不被 `bashTool` 超时误杀，也不挂起父命令管道。
 */
export function startBackgroundJob(options: {
  command: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
}): BackgroundJobRecord {
  const jobsDir = getProjectDataDir(options.cwd, "bg-jobs");
  if (!existsSync(jobsDir)) {
    mkdirSync(jobsDir, { recursive: true });
  }
  const id = `bg_${Date.now().toString(36)}_${randomBytes(2).toString("hex")}`;
  const logFile = join(jobsDir, `${id}.log`);
  const outFd = openSync(logFile, "a");

  const activeBackend = getActiveExecBackend();
  const sandboxCfg = getActiveShellSandboxConfig();
  if (activeBackend.name === "docker") {
    throw new Error(
      "Docker 沙箱模式下禁止启动宿主机后台任务（background: true），请改用前台 bash 执行。",
    );
  }
  const osSandboxMode: OsSandboxMode =
    activeBackend.name === "bun-sandbox"
      ? sandboxCfg.network
        ? "workspace"
        : "strict"
      : resolveEnvOsSandboxMode(options.env ?? process.env);
  const wrapped = wrapCommandWithOsSandbox("bash", ["-lc", options.command], {
    mode: osSandboxMode,
    cwd: options.cwd,
  });

  const child = spawn(wrapped.command, wrapped.args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    detached: process.platform !== "win32",
    stdio: ["ignore", outFd, outFd],
  });
  closeSync(outFd);

  const record: BackgroundJobRecord = {
    id,
    pid: child.pid ?? -1,
    command: options.command,
    cwd: options.cwd,
    logFile,
    status: "running",
    exitCode: null,
    startedAt: new Date().toISOString(),
  };
  jobs.set(id, record);

  child.on("exit", (code) => {
    if (record.status === "stopped") return;
    record.exitCode = typeof code === "number" ? code : -1;
    record.status = record.exitCode === 0 ? "done" : "failed";
    record.finishedAt = new Date().toISOString();
    pushAsyncCompletion({
      id: record.id,
      kind: "bash",
      label: record.command.slice(0, 80),
      status: record.status === "done" ? "done" : "failed",
      summary: `exitCode=${record.exitCode} · log=${record.logFile}\n${readLogTail(record.logFile, 12)}`,
      completedAt: record.finishedAt,
    });
    notifyJobWaiters(record.id);
  });

  child.on("error", () => {
    if (record.status === "stopped") return;
    record.exitCode = -1;
    record.status = "failed";
    record.finishedAt = new Date().toISOString();
    pushAsyncCompletion({
      id: record.id,
      kind: "bash",
      label: record.command.slice(0, 80),
      status: "failed",
      summary: `进程启动异常 · log=${record.logFile}`,
      completedAt: record.finishedAt,
    });
    notifyJobWaiters(record.id);
  });

  child.unref();
  return record;
}

export function getBackgroundJob(id: string): BackgroundJobRecord | undefined {
  const rec = jobs.get(id);
  if (!rec) return undefined;
  if (rec.status === "running" && !isPidAlive(rec.pid)) {
    rec.status = rec.exitCode === 0 ? "done" : "failed";
    rec.finishedAt ??= new Date().toISOString();
  }
  return rec;
}

export function listBackgroundJobs(): BackgroundJobRecord[] {
  return [...jobs.keys()]
    .map((id) => getBackgroundJob(id)!)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

export function stopBackgroundJob(id: string): {
  ok: boolean;
  message: string;
} {
  const rec = getBackgroundJob(id);
  if (!rec) {
    return { ok: false, message: `未找到后台任务: ${id}` };
  }
  if (rec.status !== "running") {
    return {
      ok: true,
      message: `任务 ${id} 已处于终态 (${rec.status}, exit=${rec.exitCode})`,
    };
  }
  rec.status = "stopped";
  rec.finishedAt = new Date().toISOString();
  notifyJobWaiters(rec.id);
  if (rec.pid > 0) {
    try {
      if (process.platform !== "win32") {
        process.kill(-rec.pid, "SIGTERM");
      } else {
        process.kill(rec.pid, "SIGTERM");
      }
    } catch {
      try {
        process.kill(rec.pid, "SIGTERM");
      } catch {
        // 进程可能已退出
      }
    }
  }
  return { ok: true, message: `已终止后台任务 ${id} (pid=${rec.pid})` };
}

export async function waitForBackgroundJob(
  id: string,
  timeoutMs = 60_000,
  signal?: AbortSignal,
): Promise<{ record?: BackgroundJobRecord; timedOut: boolean }> {
  const rec = getBackgroundJob(id);
  if (!rec) return { record: undefined, timedOut: false };
  if (rec.status !== "running") return { record: rec, timedOut: false };

  const clampedMs = Math.max(100, Math.min(300_000, timeoutMs));
  let timedOut = false;

  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => done();
    const timer = setTimeout(() => {
      timedOut = true;
      done();
    }, clampedMs);
    signal?.addEventListener("abort", onAbort, { once: true });

    const list = jobWaiters.get(id) ?? [];
    list.push(done);
    jobWaiters.set(id, list);
  });

  return { record: getBackgroundJob(id), timedOut };
}

type BashJobAction = "status" | "list" | "stop" | "wait";

const BASH_JOB_HANDLERS: Record<
  BashJobAction,
  (
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) =>
    | { output: string; isError?: boolean }
    | Promise<{ output: string; isError?: boolean }>
> = {
  list() {
    const all = listBackgroundJobs();
    if (all.length === 0) {
      return { output: "当前无后台任务记录。" };
    }
    const lines = all.map(
      (j) =>
        `- ${j.id} [${j.status}] pid=${j.pid} exit=${j.exitCode ?? "-"} log=${j.logFile} :: ${j.command.slice(0, 80)}`,
    );
    return { output: `后台任务列表（共 ${all.length} 条）：\n${lines.join("\n")}` };
  },
  status(args) {
    const jobId = String(args.jobId ?? args.id ?? "").trim();
    if (!jobId) {
      return { output: "Error: status 操作必须提供 jobId 参数", isError: true };
    }
    const rec = getBackgroundJob(jobId);
    if (!rec) {
      return { output: `Error: 未找到后台任务 "${jobId}"`, isError: true };
    }
    const tailLines = Number(args.tailLines) || 40;
    const tail = readLogTail(rec.logFile, tailLines);
    return {
      output: [
        `jobId: ${rec.id}`,
        `status: ${rec.status} (pid=${rec.pid}, exitCode=${rec.exitCode ?? "running"})`,
        `logFile: ${rec.logFile}`,
        `--- 最近 ${tailLines} 行日志 ---`,
        tail,
      ].join("\n"),
    };
  },
  async wait(args, signal) {
    const jobId = String(args.jobId ?? args.id ?? "").trim();
    if (!jobId) {
      return { output: "Error: wait 操作必须提供 jobId 参数", isError: true };
    }
    const timeoutMs = Number(args.timeoutMs) || 60_000;
    const tailLines = Number(args.tailLines) || 40;
    const { record, timedOut } = await waitForBackgroundJob(jobId, timeoutMs, signal);
    if (!record) {
      return { output: `Error: 未找到后台任务 "${jobId}"`, isError: true };
    }
    const tail = readLogTail(record.logFile, tailLines);
    return {
      output: [
        `jobId: ${record.id}`,
        `status: ${record.status}${timedOut ? " (等待超时仍在运行)" : ""} (pid=${record.pid}, exitCode=${record.exitCode ?? "running"})`,
        `logFile: ${record.logFile}`,
        `--- 最近 ${tailLines} 行日志 ---`,
        tail,
      ].join("\n"),
      isError: record.status === "failed",
    };
  },
  stop(args) {
    const jobId = String(args.jobId ?? args.id ?? "").trim();
    if (!jobId) {
      return { output: "Error: stop 操作必须提供 jobId 参数", isError: true };
    }
    const res = stopBackgroundJob(jobId);
    return { output: res.message, isError: !res.ok };
  },
};

/**
 * 后台长任务管理工具（与 `bash({ background: true })` 配套使用）
 */
export function createBashJobTool(): Tool {
  return {
    definition: {
      name: "bash_job",
      description:
        "管理通过 bash({ background: true }) 启动的后台长任务（Gradle/Android/Docker/编译/服务）：支持 wait 等待任务完成立刻唤醒（无需手写 sleep）、status 查状态与日志尾部、list 列出全部任务、stop 终止任务。",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["wait", "status", "list", "stop"],
            description: "操作类型：wait | status | list | stop",
          },
          jobId: {
            type: "string",
            description: "目标后台任务 ID（wait / status / stop 必填）",
          },
          timeoutMs: {
            type: "integer",
            description: "wait 最长等待毫秒数（默认 60000，最大 300000；任务提前结束会立刻返回）",
          },
          tailLines: {
            type: "integer",
            description: "wait / status 时读取的日志尾部行数（默认 40，最大 200）",
          },
        },
        required: ["action"],
      },
    },
    async execute(args, ctx) {
      const action = String(args.action ?? "list").trim().toLowerCase() as BashJobAction;
      const handler = BASH_JOB_HANDLERS[action];
      if (!handler) {
        return {
          output: `Error: 不支持的 action "${action}"，仅支持 wait | status | list | stop`,
          isError: true,
        };
      }
      return await handler(args, ctx.signal);
    },
  };
}
