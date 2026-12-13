import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const DEFAULT_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface VersionInfo {
  version: string;
  commit: string | null;
  branch: string | null;
  latestTag: string | null;
  isGitRepo: boolean;
  repoRoot: string;
}

export interface UpdateCheckResult {
  mode: "git" | "release";
  checkedAt: number;
  hasUpdate: boolean;
  currentVersion: string;
  currentCommit?: string | null;
  latestVersion?: string;
  latestCommit?: string;
  behindCount: number;
  aheadCount: number;
  branch?: string | null;
  commits: string[];
  releaseUrl?: string;
  error?: string;
}

export interface UpgradeState {
  repoRoot: string;
  prevCommit: string;
  newCommit: string;
  branch: string;
  upgradedAt: string;
}

export interface UpgradeApplyResult {
  ok: boolean;
  message: string;
  fromCommit?: string;
  toCommit?: string;
  behindCount?: number;
  commits?: string[];
  stashRestored?: boolean;
}

export function getUpdateCachePath(): string {
  return join(homedir(), ".forkagent", "update-check.json");
}

export function getUpgradeStatePath(): string {
  return join(homedir(), ".forkagent", "upgrade-state.json");
}

/**
 * 纯函数：SemVer 版本比较（a > b 返回 1，a < b 返回 -1，相等返回 0）
 */
export function compareSemver(a: string, b: string): number {
  const norm = (s: string) =>
    s
      .trim()
      .replace(/^v/i, "")
      .split("-")[0]!
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = norm(a);
  const pb = norm(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

async function runGit(
  cwd: string,
  args: string[],
  timeoutMs = 15_000,
): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }, timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return {
      ok: !timedOut && exitCode === 0,
      stdout: stdout.trim(),
      stderr: timedOut ? `git ${args[0]} 超时 (${timeoutMs}ms)` : stderr.trim(),
      exitCode: timedOut ? -1 : exitCode,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 获取 ForkAgent 当前安装版本与 Git 坐标
 */
export async function getCurrentVersionInfo(
  repoRoot: string = resolve(import.meta.dir, "..", ".."),
): Promise<VersionInfo> {
  let version = "0.0.0";
  const pkgPath = join(repoRoot, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version?: string };
      if (typeof pkg.version === "string" && pkg.version.trim()) {
        version = pkg.version.trim();
      }
    } catch {
      // ignore
    }
  }

  const isGitRepo = existsSync(join(repoRoot, ".git"));
  if (!isGitRepo) {
    return {
      version,
      commit: null,
      branch: null,
      latestTag: null,
      isGitRepo: false,
      repoRoot,
    };
  }

  const [rev, br, tag] = await Promise.all([
    runGit(repoRoot, ["rev-parse", "--short", "HEAD"], 3000),
    runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"], 3000),
    runGit(repoRoot, ["describe", "--tags", "--abbrev=0"], 3000),
  ]);

  return {
    version,
    commit: rev.ok ? rev.stdout : null,
    branch: br.ok ? br.stdout : null,
    latestTag: tag.ok ? tag.stdout : null,
    isGitRepo: true,
    repoRoot,
  };
}

function saveUpdateCache(result: UpdateCheckResult, cachePath: string): void {
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, `${JSON.stringify(result, null, 2)}\n`, "utf-8");
  } catch {
    // 忽略缓存写失败
  }
}

export function loadCachedUpdateCheck(
  cachePath: string = getUpdateCachePath(),
): UpdateCheckResult | null {
  if (!existsSync(cachePath)) return null;
  try {
    return JSON.parse(readFileSync(cachePath, "utf-8")) as UpdateCheckResult;
  } catch {
    return null;
  }
}

/**
 * 检查更新（支持 Git 源码模式 + 可选 Release API 模式，并将结果写入本地缓存）
 */
export async function checkForUpdates(options?: {
  repoRoot?: string;
  remote?: string;
  releaseApiUrl?: string;
  cachePath?: string;
  skipFetch?: boolean;
}): Promise<UpdateCheckResult> {
  const repoRoot = options?.repoRoot ?? resolve(import.meta.dir, "..", "..");
  const cachePath = options?.cachePath ?? getUpdateCachePath();
  const info = await getCurrentVersionInfo(repoRoot);
  const now = Date.now();

  // 模式 B：显式配置了 Release API URL（兼容 Gitee / GitHub Releases JSON）
  if (options?.releaseApiUrl) {
    try {
      const res = await fetch(options.releaseApiUrl, {
        headers: { "User-Agent": "ForkAgent-Updater" },
      });
      if (!res.ok) {
        return {
          mode: "release",
          checkedAt: now,
          hasUpdate: false,
          currentVersion: info.version,
          behindCount: 0,
          aheadCount: 0,
          commits: [],
          error: `Release API 请求失败 (HTTP ${res.status})`,
        };
      }
      const data = (await res.json()) as {
        tag_name?: string;
        html_url?: string;
        body?: string;
      };
      const latestVersion = (data.tag_name ?? "").trim() || info.version;
      const hasUpdate = compareSemver(latestVersion, info.version) > 0;
      const result: UpdateCheckResult = {
        mode: "release",
        checkedAt: now,
        hasUpdate,
        currentVersion: info.version,
        currentCommit: info.commit,
        latestVersion,
        behindCount: hasUpdate ? 1 : 0,
        aheadCount: 0,
        commits: data.body
          ? data.body
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean)
              .slice(0, 6)
          : [],
        releaseUrl: data.html_url,
      };
      saveUpdateCache(result, cachePath);
      return result;
    } catch (err) {
      return {
        mode: "release",
        checkedAt: now,
        hasUpdate: false,
        currentVersion: info.version,
        behindCount: 0,
        aheadCount: 0,
        commits: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // 模式 A：Git 源码仓检查
  if (!info.isGitRepo) {
    return {
      mode: "git",
      checkedAt: now,
      hasUpdate: false,
      currentVersion: info.version,
      behindCount: 0,
      aheadCount: 0,
      commits: [],
      error: "当前安装目录不是 Git 仓库，且未配置 Release 更新源。",
    };
  }

  const remote = options?.remote ?? "origin";
  const branch = info.branch && info.branch !== "HEAD" ? info.branch : "main";

  if (!options?.skipFetch) {
    const fetched = await runGit(repoRoot, ["fetch", "--tags", remote], 12_000);
    if (!fetched.ok) {
      return {
        mode: "git",
        checkedAt: now,
        hasUpdate: false,
        currentVersion: info.version,
        currentCommit: info.commit,
        branch,
        behindCount: 0,
        aheadCount: 0,
        commits: [],
        error: `拉取远端 ${remote} 失败: ${fetched.stderr || "网络不可达"}`,
      };
    }
  }

  const remoteRef = `${remote}/${branch}`;
  const [counts, remoteRev, logRes] = await Promise.all([
    runGit(repoRoot, ["rev-list", "--left-right", "--count", `HEAD...${remoteRef}`], 5000),
    runGit(repoRoot, ["rev-parse", "--short", remoteRef], 5000),
    runGit(repoRoot, ["log", "--oneline", "-n", "10", `HEAD..${remoteRef}`], 5000),
  ]);

  if (!counts.ok) {
    return {
      mode: "git",
      checkedAt: now,
      hasUpdate: false,
      currentVersion: info.version,
      currentCommit: info.commit,
      branch,
      behindCount: 0,
      aheadCount: 0,
      commits: [],
      error: `无法对比远端分支 ${remoteRef}: ${counts.stderr}`,
    };
  }

  const [aheadStr, behindStr] = counts.stdout.split(/\s+/);
  const aheadCount = Number.parseInt(aheadStr ?? "0", 10) || 0;
  const behindCount = Number.parseInt(behindStr ?? "0", 10) || 0;
  const commits = logRes.ok && logRes.stdout
    ? logRes.stdout.split(/\r?\n/).filter(Boolean)
    : [];

  const result: UpdateCheckResult = {
    mode: "git",
    checkedAt: now,
    hasUpdate: behindCount > 0,
    currentVersion: info.version,
    currentCommit: info.commit,
    latestCommit: remoteRev.ok ? remoteRev.stdout : undefined,
    branch,
    behindCount,
    aheadCount,
    commits,
  };
  saveUpdateCache(result, cachePath);
  return result;
}

/**
 * 启动时读取缓存提示（零耗时）并按 24h 节流在后台静默刷新检查
 */
export function getUpdateNoticeAndScheduleCheck(options?: {
  repoRoot?: string;
  cachePath?: string;
  intervalMs?: number;
}): string | null {
  const cachePath = options?.cachePath ?? getUpdateCachePath();
  const intervalMs = options?.intervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
  const cached = loadCachedUpdateCheck(cachePath);
  const now = Date.now();

  if (!cached || now - cached.checkedAt >= intervalMs) {
    // 后台零阻塞静默检查，绝不拖慢 REPL 启动
    void checkForUpdates({
      repoRoot: options?.repoRoot,
      cachePath,
    }).catch(() => {
      // 忽略网络错误
    });
  }

  if (cached?.hasUpdate && !cached.error) {
    if (cached.mode === "release" && cached.latestVersion) {
      return `⬆ 发现新版本 ${cached.latestVersion}（当前 ${cached.currentVersion}），运行 /upgrade 或 bun start -- --upgrade 升级`;
    }
    if (cached.behindCount > 0) {
      return `⬆ 远端有 ${cached.behindCount} 个新提交待更新（${cached.currentCommit ?? "?"} → ${cached.latestCommit ?? "latest"}），运行 /upgrade 查看与升级`;
    }
  }
  return null;
}

/**
 * 执行安全升级（脏工作区保护 + 自动记录回滚点 + --ff-only 快进拉取）
 */
export async function applyUpgrade(options?: {
  repoRoot?: string;
  remote?: string;
  autoStash?: boolean;
  statePath?: string;
  cachePath?: string;
}): Promise<UpgradeApplyResult> {
  const repoRoot = options?.repoRoot ?? resolve(import.meta.dir, "..", "..");
  const remote = options?.remote ?? "origin";
  const statePath = options?.statePath ?? getUpgradeStatePath();
  const cachePath = options?.cachePath ?? getUpdateCachePath();

  const check = await checkForUpdates({ repoRoot, remote, cachePath });
  if (check.error) {
    return { ok: false, message: check.error };
  }
  if (!check.hasUpdate) {
    return {
      ok: true,
      message: `当前已是最新版本 (${check.currentVersion} @ ${check.currentCommit ?? "HEAD"})，无需升级。`,
      fromCommit: check.currentCommit ?? undefined,
      toCommit: check.currentCommit ?? undefined,
      behindCount: 0,
    };
  }

  const branch = check.branch || "main";
  const statusRes = await runGit(repoRoot, ["status", "--porcelain"], 5000);
  const isDirty = statusRes.ok && statusRes.stdout.length > 0;
  let didStash = false;

  if (isDirty) {
    if (!options?.autoStash) {
      return {
        ok: false,
        message:
          "检测到本地存在未提交改动，已中止升级防止覆盖。请先提交改动，或加 --stash 自动暂存并在升级后恢复。",
      };
    }
    const stashed = await runGit(
      repoRoot,
      ["stash", "push", "-u", "-m", `forkagent-upgrade-${Date.now()}`],
      10_000,
    );
    if (!stashed.ok) {
      return { ok: false, message: `自动 git stash 失败: ${stashed.stderr}` };
    }
    didStash = true;
  }

  const prevRev = await runGit(repoRoot, ["rev-parse", "HEAD"], 5000);
  const prevCommit = prevRev.stdout;

  const pullRes = await runGit(
    repoRoot,
    ["pull", "--ff-only", remote, branch],
    30_000,
  );
  if (!pullRes.ok) {
    if (didStash) {
      await runGit(repoRoot, ["stash", "pop"], 10_000);
    }
    return {
      ok: false,
      message: `快进升级失败 (git pull --ff-only): ${pullRes.stderr || pullRes.stdout}`,
    };
  }

  const newRev = await runGit(repoRoot, ["rev-parse", "HEAD"], 5000);
  const newCommit = newRev.stdout;

  // 记录回滚状态，支持 /upgrade rollback 一键退回
  try {
    const state: UpgradeState = {
      repoRoot,
      prevCommit,
      newCommit,
      branch,
      upgradedAt: new Date().toISOString(),
    };
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf-8");
  } catch {
    // 忽略状态写失败
  }

  let stashRestored = false;
  if (didStash) {
    const popped = await runGit(repoRoot, ["stash", "pop"], 10_000);
    stashRestored = popped.ok;
  }

  // 刷新缓存标记为最新
  await checkForUpdates({ repoRoot, remote, cachePath, skipFetch: true });

  return {
    ok: true,
    message: `升级完成: ${prevCommit.slice(0, 7)} → ${newCommit.slice(0, 7)}（合入 ${check.behindCount} 个提交；重启 ForkAgent 生效，随时可用 --upgrade rollback 回退）`,
    fromCommit: prevCommit.slice(0, 7),
    toCommit: newCommit.slice(0, 7),
    behindCount: check.behindCount,
    commits: check.commits,
    stashRestored,
  };
}

/**
 * 一键回退到上一次升级前的提交版本（仅在工作区干净时允许，避免丢失本地改动）
 */
export async function rollbackUpgrade(options?: {
  repoRoot?: string;
  statePath?: string;
}): Promise<{ ok: boolean; message: string; restoredCommit?: string }> {
  const statePath = options?.statePath ?? getUpgradeStatePath();
  if (!existsSync(statePath)) {
    return { ok: false, message: "没有找到可回退的升级记录。" };
  }

  let state: UpgradeState;
  try {
    state = JSON.parse(readFileSync(statePath, "utf-8")) as UpgradeState;
  } catch {
    return { ok: false, message: "升级状态文件已损坏，无法回退。" };
  }

  const repoRoot = options?.repoRoot ?? state.repoRoot;
  const statusRes = await runGit(repoRoot, ["status", "--porcelain"], 5000);
  if (statusRes.ok && statusRes.stdout.length > 0) {
    return {
      ok: false,
      message: "当前工作区有未提交改动，已中止回退以防数据丢失。请先清理或暂存改动后再试。",
    };
  }

  const resetRes = await runGit(
    repoRoot,
    ["reset", "--hard", state.prevCommit],
    10_000,
  );
  if (!resetRes.ok) {
    return { ok: false, message: `回退失败: ${resetRes.stderr}` };
  }

  return {
    ok: true,
    message: `已安全回退到升级前版本 ${state.prevCommit.slice(0, 7)}（原升级时间: ${state.upgradedAt}）`,
    restoredCommit: state.prevCommit.slice(0, 7),
  };
}
