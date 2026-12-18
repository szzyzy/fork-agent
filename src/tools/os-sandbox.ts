/**
 * 零依赖 OS 级内核沙箱外壳（Controls sit outside the agent）：
 *
 * 将代码执行边界下沉至操作系统内核（而非仅靠 Prompt 或命令字符串正则）：
 * - macOS: 原生 `/usr/bin/sandbox-exec` Seatbelt Profile（内联 `-p` 零临时文件，0 SSD 写入）
 * - Linux: `bwrap` (Bubblewrap) 只读根挂载 + 仅放行 `cwd` 与 `/tmp` 写入
 *
 * 三档策略：
 * - `off`:       不启用 OS 沙箱（默认，保持 100% 兼容）
 * - `workspace`: 内核级禁止读取常见凭据目录（~/.ssh / ~/.aws / ~/.gnupg / ~/.kube 等），
 *                内核级锁定写权限仅限 cwd 与系统临时目录
 * - `strict`:    在 `workspace` 基础上增加内核级断网（deny network）
 */

import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

export type OsSandboxMode = "off" | "workspace" | "strict";

export interface OsSandboxPolicy {
  mode: OsSandboxMode;
  cwd: string;
  /** 额外允许写入的目录（绝对路径） */
  extraWritePaths?: string[];
  /** 额外禁止读取的敏感目录（绝对路径） */
  extraDenyReadPaths?: string[];
}

export interface WrappedSandboxCommand {
  command: string;
  args: string[];
  applied: boolean;
  backend: "seatbelt" | "bwrap" | "none";
  profile?: string;
}

const DEFAULT_SENSITIVE_HOME_SUBDIRS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".npmrc",
  ".netrc",
  ".git-credentials",
];

function safeRealpath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function escapeSeatbeltPath(p: string): string {
  return p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * 从环境变量解析默认 OS 沙箱档位（FORKAGENT_OS_SANDBOX=off|workspace|strict）
 */
export function resolveEnvOsSandboxMode(
  env: NodeJS.ProcessEnv = process.env,
): OsSandboxMode {
  const raw = (env.FORKAGENT_OS_SANDBOX ?? "").trim().toLowerCase();
  if (raw === "workspace" || raw === "strict") return raw;
  return "off";
}

/**
 * 构造 macOS Seatbelt (SBPL) 内核沙箱规则：
 * - 默认允许基础进程执行与普通系统库只读；
 * - 硬拒绝读取敏感凭据目录（~/.ssh、~/.aws 等）；
 * - 写操作默认拒绝，仅白名单放行工作区 cwd（含 realpath）、临时目录与 /dev/null；
 * - strict 模式额外硬拒绝所有网络系统调用。
 */
export function buildMacOsSeatbeltProfile(policy: OsSandboxPolicy): string {
  const home = homedir();
  const cwdAbs = resolve(policy.cwd);
  const cwdReal = safeRealpath(policy.cwd);
  const tmpReal = safeRealpath(tmpdir());

  const writeDirs = new Set<string>([
    cwdAbs,
    cwdReal,
    tmpReal,
    "/tmp",
    "/private/tmp",
    "/var/folders",
    "/private/var/folders",
  ]);
  for (const extra of policy.extraWritePaths ?? []) {
    if (extra.trim()) {
      writeDirs.add(resolve(extra));
      writeDirs.add(safeRealpath(extra));
    }
  }

  const denyReadPaths = new Set<string>();
  for (const sub of DEFAULT_SENSITIVE_HOME_SUBDIRS) {
    const p = join(home, sub);
    denyReadPaths.add(p);
    denyReadPaths.add(safeRealpath(p));
  }
  for (const extra of policy.extraDenyReadPaths ?? []) {
    if (extra.trim()) {
      denyReadPaths.add(resolve(extra));
      denyReadPaths.add(safeRealpath(extra));
    }
  }

  const rules: string[] = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    '(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))',
    '(allow file-write* (subpath "/dev/fd"))',
  ];

  for (const dir of writeDirs) {
    rules.push(`(allow file-write* (subpath "${escapeSeatbeltPath(dir)}"))`);
  }

  for (const secretPath of denyReadPaths) {
    rules.push(`(deny file-read* (subpath "${escapeSeatbeltPath(secretPath)}"))`);
  }

  if (policy.mode === "strict") {
    rules.push("(deny network*)");
  }

  return rules.join("\n");
}

let cachedBwrapPath: string | null | undefined;
function detectBwrapPath(): string | null {
  if (cachedBwrapPath !== undefined) return cachedBwrapPath;
  const candidates = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"];
  cachedBwrapPath = candidates.find((p) => existsSync(p)) ?? null;
  return cachedBwrapPath;
}

/**
 * 按当前操作系统将子进程命令包裹进内核级沙箱；不支持或 mode=off 时原样返回。
 */
export function wrapCommandWithOsSandbox(
  command: string,
  args: string[],
  policy?: OsSandboxPolicy,
): WrappedSandboxCommand {
  if (!policy || policy.mode === "off") {
    return { command, args, applied: false, backend: "none" };
  }

  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    const profile = buildMacOsSeatbeltProfile(policy);
    return {
      command: "/usr/bin/sandbox-exec",
      args: ["-p", profile, command, ...args],
      applied: true,
      backend: "seatbelt",
      profile,
    };
  }

  if (process.platform === "linux") {
    const bwrap = detectBwrapPath();
    if (bwrap) {
      const home = homedir();
      const cwdReal = safeRealpath(policy.cwd);
      const bwrapArgs = [
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--tmpfs",
        "/tmp",
        "--bind",
        cwdReal,
        cwdReal,
      ];
      for (const extra of policy.extraWritePaths ?? []) {
        if (!extra.trim()) continue;
        const p = safeRealpath(extra);
        if (existsSync(p)) bwrapArgs.push("--bind", p, p);
      }
      const denyRead = new Set<string>();
      for (const sub of DEFAULT_SENSITIVE_HOME_SUBDIRS) {
        const p = join(home, sub);
        if (existsSync(p)) denyRead.add(safeRealpath(p));
      }
      for (const extra of policy.extraDenyReadPaths ?? []) {
        if (!extra.trim()) continue;
        const p = safeRealpath(extra);
        if (existsSync(p)) denyRead.add(p);
      }
      for (const secretPath of denyRead) {
        bwrapArgs.push("--tmpfs", secretPath);
      }
      if (policy.mode === "strict") {
        bwrapArgs.push("--unshare-net");
      }
      bwrapArgs.push("--", command, ...args);
      return {
        command: bwrap,
        args: bwrapArgs,
        applied: true,
        backend: "bwrap",
      };
    }
  }

  return { command, args, applied: false, backend: "none" };
}
