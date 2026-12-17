import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createLogger } from "../logger.ts";
import { runExecProcess, type ShellExecResult } from "./shell-exec.ts";

const log = createLogger("exec-backend");

export type ExecBackendName = "auto" | "local" | "bun-sandbox" | "docker";
export type ConcreteExecBackendName = Exclude<ExecBackendName, "auto">;

export interface ExecSpawnOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** 是否允许访问外网（沙箱默认 false 断网） */
  network?: boolean;
  /** 允许访问的白名单域名（留作策略透传与审计） */
  allowedDomains?: string[];
  timeoutMs?: number;
  idleTimeoutMs?: number;
  maxTimeoutMs?: number;
  onProgress?: (info: { elapsedMs: number; idleMs: number; lastLine?: string }) => void;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  stdinText?: string;
}

export interface ExecBackend {
  readonly name: ConcreteExecBackendName;
  isAvailable(): boolean;
  spawn(cmd: string, options: ExecSpawnOptions): Promise<ShellExecResult>;
}

export interface ShellSandboxConfig {
  backend: ExecBackendName;
  network: boolean;
  allowedDomains: string[];
  dockerImage?: string;
}

export const DEFAULT_SHELL_SANDBOX_CONFIG: ShellSandboxConfig = {
  backend: "local",
  network: false,
  allowedDomains: [],
};

function hasNativeBunSandbox(): boolean {
  const bunGlobal = (globalThis as { Bun?: Record<string, unknown> }).Bun;
  return typeof bunGlobal?.sandbox === "function";
}

function hasOsKernelSandbox(): boolean {
  if (process.platform === "darwin") {
    return existsSync("/usr/bin/sandbox-exec");
  }
  if (process.platform === "linux") {
    return (
      existsSync("/usr/bin/bwrap") ||
      existsSync("/bin/bwrap") ||
      existsSync("/usr/local/bin/bwrap")
    );
  }
  return false;
}

let cachedDockerBin: string | null | undefined;
function detectDockerBinary(): string | null {
  if (cachedDockerBin !== undefined) return cachedDockerBin;
  const bunWhich = (globalThis as { Bun?: { which?: (bin: string) => string | null } })
    .Bun?.which;
  cachedDockerBin = bunWhich ? bunWhich("docker") : null;
  return cachedDockerBin;
}

/**
 * 本地直跑后端（与历史行为 100% 一致）
 */
export class LocalExecBackend implements ExecBackend {
  readonly name = "local" as const;

  isAvailable(): boolean {
    return true;
  }

  spawn(cmd: string, options: ExecSpawnOptions): Promise<ShellExecResult> {
    return runExecProcess("bash", ["-lc", cmd], {
      cwd: options.cwd,
      env: options.env,
      timeoutMs: options.timeoutMs,
      idleTimeoutMs: options.idleTimeoutMs,
      maxTimeoutMs: options.maxTimeoutMs,
      onProgress: options.onProgress,
      signal: options.signal,
      maxOutputBytes: options.maxOutputBytes,
      stdinText: options.stdinText,
      sandbox: "off",
    });
  }
}

/**
 * 零外部依赖沙箱后端（`bun-sandbox`）：
 * - 若当前 Bun 运行时提供原生 `Bun.sandbox()` 则优先调用；
 * - 否则在 macOS / Linux 上无缝桥接操作系统内核沙箱（Seatbelt `sandbox-exec` / `bwrap`）：
 *   仅挂载 `cwd` 可读写，默认 `network: false` 内核级断网。
 */
export class BunSandboxExecBackend implements ExecBackend {
  readonly name = "bun-sandbox" as const;

  isAvailable(): boolean {
    return hasNativeBunSandbox() || hasOsKernelSandbox();
  }

  async spawn(cmd: string, options: ExecSpawnOptions): Promise<ShellExecResult> {
    if (hasNativeBunSandbox()) {
      const bunGlobal = (
        globalThis as unknown as {
          Bun: {
            sandbox: (
              command: string[],
              opts: Record<string, unknown>,
            ) => Promise<{ stdout?: string; stderr?: string; exitCode?: number }>;
          };
        }
      ).Bun;
      const res = await bunGlobal.sandbox(["bash", "-lc", cmd], {
        cwd: resolve(options.cwd),
        env: options.env,
        network: options.network === true,
        allowedDomains: options.allowedDomains,
        timeout: options.timeoutMs,
      });
      return {
        stdout: res.stdout ?? "",
        stderr: res.stderr ?? "",
        exitCode: typeof res.exitCode === "number" ? res.exitCode : 0,
        timedOut: false,
        aborted: false,
        truncated: false,
      };
    }

    const mode = options.network === true ? "workspace" : "strict";
    return runExecProcess("bash", ["-lc", cmd], {
      cwd: options.cwd,
      env: options.env,
      timeoutMs: options.timeoutMs,
      idleTimeoutMs: options.idleTimeoutMs,
      maxTimeoutMs: options.maxTimeoutMs,
      onProgress: options.onProgress,
      signal: options.signal,
      maxOutputBytes: options.maxOutputBytes,
      stdinText: options.stdinText,
      sandbox: { mode, cwd: options.cwd },
    });
  }
}

/**
 * 可选 Docker 容器隔离后端：只挂载 cwd 到 `/workspace`，默认 `--network none`
 */
export class DockerExecBackend implements ExecBackend {
  readonly name = "docker" as const;

  constructor(private readonly image = "oven/bun:1-alpine") {}

  isAvailable(): boolean {
    return detectDockerBinary() !== null;
  }

  spawn(cmd: string, options: ExecSpawnOptions): Promise<ShellExecResult> {
    const absCwd = resolve(options.cwd);
    const args: string[] = [
      "run",
      "--rm",
      "-i",
      ...(options.network === true ? [] : ["--network", "none"]),
      "-v",
      `${absCwd}:/workspace`,
      "-w",
      "/workspace",
      this.image,
      "sh",
      "-lc",
      cmd,
    ];
    return runExecProcess("docker", args, {
      cwd: options.cwd,
      env: options.env,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      maxOutputBytes: options.maxOutputBytes,
      stdinText: options.stdinText,
      sandbox: "off",
    });
  }
}

/**
 * 按配置与宿主能力探测解析执行隔离后端（表驱动 + 零依赖优先）：
 * - `auto`: 优先 `bun-sandbox`（零外部依赖）→ `docker` → 回落 `local`
 * - 指定具体后端若不可用则记录告警并安全回落 `local`
 */
export function resolveExecBackend(
  preferred: ExecBackendName = "auto",
  opts?: { dockerImage?: string },
): ExecBackend {
  const local = new LocalExecBackend();
  const bunSandbox = new BunSandboxExecBackend();
  const docker = new DockerExecBackend(opts?.dockerImage);

  const probeOrderMap: Record<ExecBackendName, ExecBackend[]> = {
    auto: [bunSandbox, docker, local],
    "bun-sandbox": [bunSandbox, local],
    docker: [docker, local],
    local: [local],
  };

  const candidates = probeOrderMap[preferred] ?? [local];
  for (const candidate of candidates) {
    if (candidate.isAvailable()) {
      if (preferred !== "auto" && candidate.name !== preferred) {
        log.warn(`执行后端 ${preferred} 当前不可用，已自动回落至 ${candidate.name}`);
      }
      return candidate;
    }
  }
  return local;
}

let activeExecBackend: ExecBackend = new LocalExecBackend();
let activeShellSandboxConfig: ShellSandboxConfig = {
  ...DEFAULT_SHELL_SANDBOX_CONFIG,
};

export function getActiveExecBackend(): ExecBackend {
  return activeExecBackend;
}

export function setActiveExecBackend(backend: ExecBackend): void {
  activeExecBackend = backend;
}

export function getActiveShellSandboxConfig(): ShellSandboxConfig {
  return activeShellSandboxConfig;
}

export function setActiveShellSandboxConfig(config: ShellSandboxConfig): void {
  activeShellSandboxConfig = {
    ...config,
    allowedDomains: [...config.allowedDomains],
  };
}
