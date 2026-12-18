import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { EMBEDDED_VERSION } from "../embedded-assets.ts";
import { runExecProcess } from "../tools/shell-exec.ts";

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
  mode: "git" | "github" | "release";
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
  githubRepo?: string;
  releaseUrl?: string;
  assetName?: string;
  assetUrl?: string;
  error?: string;
}

export interface UpgradeState {
  mode?: "git" | "binary";
  repoRoot: string;
  prevCommit?: string;
  newCommit?: string;
  branch?: string;
  binaryPath?: string;
  backupPath?: string;
  prevVersion?: string;
  newVersion?: string;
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
 * 从 git remote URL 解析 GitHub `owner/repo`（兼容 HTTPS 与 SSH 格式）
 */
export function parseGitHubRepoFromRemote(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  const httpsMatch = trimmed.match(
    /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i,
  );
  if (httpsMatch) return httpsMatch[1]!;
  const sshMatch = trimmed.match(
    /^git@github\.com:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i,
  );
  if (sshMatch) return sshMatch[1]!;
  return null;
}

/**
 * 返回当前操作系统与架构对应的 GitHub Release 预编译二进制产物名
 */
export function getPlatformAssetName(
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  const os =
    platform === "darwin"
      ? "darwin"
      : platform === "win32"
        ? "windows"
        : "linux";
  const cpu = arch === "arm64" ? "arm64" : "x64";
  return os === "windows"
    ? `forkagent-${os}-${cpu}.exe`
    : `forkagent-${os}-${cpu}`;
}

export function getGitHubLatestReleaseUrl(githubRepo: string): string {
  return `https://api.github.com/repos/${githubRepo.replace(/^\/+|\/+$/g, "")}/releases/latest`;
}

/**
 * 判断当前是否以 `bun build --compile` 产出的独立可执行二进制运行
 */
export function isCompiledBinary(): boolean {
  const execName = basename(process.execPath).toLowerCase();
  return !execName.startsWith("bun") && !execName.startsWith("node");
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
  const execRes = await runExecProcess("git", args, { cwd, timeoutMs });
  return {
    ok: !execRes.timedOut && !execRes.aborted && execRes.exitCode === 0,
    stdout: execRes.stdout.trim(),
    stderr: execRes.timedOut
      ? `git ${args[0]} 超时 (${timeoutMs}ms)`
      : execRes.stderr.trim(),
    exitCode: execRes.timedOut || execRes.aborted ? -1 : execRes.exitCode,
  };
}

/**
 * 获取 ForkAgent 当前安装版本与 Git 坐标
 */
export async function getCurrentVersionInfo(
  repoRoot: string = resolve(import.meta.dir, "..", ".."),
): Promise<VersionInfo> {
  let version = EMBEDDED_VERSION;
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
  githubRepo?: string;
  releaseApiUrl?: string;
  cachePath?: string;
  skipFetch?: boolean;
}): Promise<UpdateCheckResult> {
  const repoRoot = options?.repoRoot ?? resolve(import.meta.dir, "..", "..");
  const cachePath = options?.cachePath ?? getUpdateCachePath();
  const info = await getCurrentVersionInfo(repoRoot);
  const now = Date.now();
  const remote = options?.remote ?? "origin";

  // 优先解析 GitHub 仓库（显式参数 > 环境变量 > git remote 自动识别 github.com）
  let githubRepo =
    options?.githubRepo?.trim() ||
    process.env.FORKAGENT_GITHUB_REPO?.trim() ||
    undefined;
  if (!githubRepo && !options?.releaseApiUrl && info.isGitRepo) {
    const remoteUrl = await runGit(repoRoot, ["remote", "get-url", remote], 3000);
    if (remoteUrl.ok) {
      githubRepo = parseGitHubRepoFromRemote(remoteUrl.stdout) ?? undefined;
    }
  }

  const releaseUrlTarget =
    options?.releaseApiUrl ??
    (githubRepo ? getGitHubLatestReleaseUrl(githubRepo) : undefined);

  // 模式 A（开源推荐）：GitHub Releases API 检查
  if (releaseUrlTarget) {
    try {
      const headers: Record<string, string> = {
        "User-Agent": "ForkAgent-Updater",
        Accept: "application/vnd.github+json",
      };
      if (process.env.GITHUB_TOKEN) {
        headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
      }
      const res = await fetch(releaseUrlTarget, {
        headers,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        return {
          mode: githubRepo ? "github" : "release",
          checkedAt: now,
          hasUpdate: false,
          currentVersion: info.version,
          currentCommit: info.commit,
          githubRepo,
          behindCount: 0,
          aheadCount: 0,
          commits: [],
          error: `GitHub Releases 请求失败 (HTTP ${res.status})`,
        };
      }
      const data = (await res.json()) as {
        tag_name?: string;
        html_url?: string;
        body?: string;
        assets?: Array<{ name?: string; browser_download_url?: string }>;
      };
      const latestVersion = (data.tag_name ?? "").trim() || info.version;
      const hasUpdate = compareSemver(latestVersion, info.version) > 0;
      const expectedAsset = getPlatformAssetName();
      const matchedAsset = Array.isArray(data.assets)
        ? data.assets.find((a) => a.name === expectedAsset)
        : undefined;

      const result: UpdateCheckResult = {
        mode: githubRepo ? "github" : "release",
        checkedAt: now,
        hasUpdate,
        currentVersion: info.version,
        currentCommit: info.commit,
        latestVersion,
        githubRepo,
        behindCount: hasUpdate ? 1 : 0,
        aheadCount: 0,
        commits: data.body
          ? data.body
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean)
              .slice(0, 8)
          : [],
        releaseUrl: data.html_url,
        assetName: matchedAsset?.name,
        assetUrl: matchedAsset?.browser_download_url,
      };
      saveUpdateCache(result, cachePath);
      return result;
    } catch (err) {
      return {
        mode: githubRepo ? "github" : "release",
        checkedAt: now,
        hasUpdate: false,
        currentVersion: info.version,
        currentCommit: info.commit,
        githubRepo,
        behindCount: 0,
        aheadCount: 0,
        commits: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // 模式 B：非 GitHub 源时回退标准 Git 远端分支检查
  if (!info.isGitRepo) {
    return {
      mode: "git",
      checkedAt: now,
      hasUpdate: false,
      currentVersion: info.version,
      behindCount: 0,
      aheadCount: 0,
      commits: [],
      error: "当前目录既非 Git 仓库，也未配置 FORKAGENT_GITHUB_REPO / update.github_repo。",
    };
  }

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
    if (
      (cached.mode === "github" || cached.mode === "release") &&
      cached.latestVersion
    ) {
      return `⬆ GitHub 发现新版本 ${cached.latestVersion}（当前 v${cached.currentVersion}），运行 /upgrade 或 bun start -- --upgrade 升级`;
    }
    if (cached.behindCount > 0) {
      return `⬆ 远端有 ${cached.behindCount} 个新提交待更新（${cached.currentCommit ?? "?"} → ${cached.latestCommit ?? "latest"}），运行 /upgrade 查看与升级`;
    }
  }
  return null;
}

/**
 * 执行独立二进制原子替换升级（供 GitHub Releases 分发产物使用，失败自动保留旧版）
 */
export async function applyBinaryUpgrade(params: {
  assetUrl: string;
  targetBinaryPath: string;
  prevVersion: string;
  newVersion: string;
  statePath?: string;
  /** 可选期望 SHA-256 十六进制校验和（若提供则强制核验防篡改/截断） */
  expectedSha256?: string;
  /** 下载超时毫秒数（默认 120000ms） */
  downloadTimeoutMs?: number;
}): Promise<UpgradeApplyResult> {
  const statePath = params.statePath ?? getUpgradeStatePath();
  const tmpPath = `${params.targetBinaryPath}.${process.pid}.new`;
  const backupPath = `${params.targetBinaryPath}.bak`;
  const timeoutMs = Math.max(1_000, params.downloadTimeoutMs ?? 120_000);

  try {
    const parsedUrl = new URL(params.assetUrl);
    const isLocalMock =
      parsedUrl.protocol === "http:" &&
      (parsedUrl.hostname === "127.0.0.1" || parsedUrl.hostname === "localhost");
    if (parsedUrl.protocol !== "https:" && !isLocalMock) {
      return {
        ok: false,
        message: `拒绝从非 HTTPS 地址下载升级产物: ${params.assetUrl}`,
      };
    }
    const res = await fetch(params.assetUrl, {
      headers: { "User-Agent": "ForkAgent-Updater" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return {
        ok: false,
        message: `下载 GitHub Release 二进制失败 (HTTP ${res.status}): ${params.assetUrl}`,
      };
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength === 0) {
      return {
        ok: false,
        message: `下载产物为空 (0 字节)，已中止替换以保护原二进制`,
      };
    }
    const contentLenHeader = res.headers.get("content-length");
    if (contentLenHeader) {
      const expectedLen = Number.parseInt(contentLenHeader, 10);
      if (Number.isFinite(expectedLen) && expectedLen > 0 && bytes.byteLength !== expectedLen) {
        return {
          ok: false,
          message: `下载产物不完整（期望 ${expectedLen} 字节，实收 ${bytes.byteLength} 字节），已中止替换`,
        };
      }
    }
    if (params.expectedSha256) {
      const actualSha256 = createHash("sha256").update(bytes).digest("hex").toLowerCase();
      const expected = params.expectedSha256.trim().toLowerCase();
      if (actualSha256 !== expected) {
        return {
          ok: false,
          message: `SHA-256 校验失败（期望 ${expected.slice(0, 12)}…，实得 ${actualSha256.slice(0, 12)}…），已中止替换`,
        };
      }
    }
    writeFileSync(tmpPath, bytes);
    if (process.platform !== "win32") {
      chmodSync(tmpPath, 0o755);
    }

    if (existsSync(params.targetBinaryPath)) {
      copyFileSync(params.targetBinaryPath, backupPath);
    }
    renameSync(tmpPath, params.targetBinaryPath);

    const state: UpgradeState = {
      mode: "binary",
      repoRoot: dirname(params.targetBinaryPath),
      binaryPath: params.targetBinaryPath,
      backupPath,
      prevVersion: params.prevVersion,
      newVersion: params.newVersion,
      upgradedAt: new Date().toISOString(),
    };
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf-8");

    return {
      ok: true,
      message: `已从 GitHub Release 升级至 ${params.newVersion}（原版本已备份，随时可用 --upgrade rollback 回退）`,
      fromCommit: params.prevVersion,
      toCommit: params.newVersion,
    };
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    return {
      ok: false,
      message: `二进制升级失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * 执行安全升级（GitHub Release 二进制原子替换 或 Git 源码 --ff-only 升级，均支持回滚）
 */
export async function applyUpgrade(options?: {
  repoRoot?: string;
  remote?: string;
  githubRepo?: string;
  releaseApiUrl?: string;
  autoStash?: boolean;
  binaryTargetPath?: string;
  statePath?: string;
  cachePath?: string;
}): Promise<UpgradeApplyResult> {
  const repoRoot = options?.repoRoot ?? resolve(import.meta.dir, "..", "..");
  const remote = options?.remote ?? "origin";
  const statePath = options?.statePath ?? getUpgradeStatePath();
  const cachePath = options?.cachePath ?? getUpdateCachePath();

  const check = await checkForUpdates({
    repoRoot,
    remote,
    githubRepo: options?.githubRepo,
    releaseApiUrl: options?.releaseApiUrl,
    cachePath,
  });
  if (check.error) {
    return { ok: false, message: check.error };
  }
  if (!check.hasUpdate) {
    return {
      ok: true,
      message: `当前已是最新版本 (v${check.currentVersion}${check.currentCommit ? ` @ ${check.currentCommit}` : ""})，无需升级。`,
      fromCommit: check.currentCommit ?? undefined,
      toCommit: check.currentCommit ?? undefined,
      behindCount: 0,
    };
  }

  // 若以编译后的独立二进制运行且 GitHub Release 存在对应平台产物，直接原子替换二进制
  const binaryTarget =
    options?.binaryTargetPath ?? (isCompiledBinary() ? process.execPath : undefined);
  if (binaryTarget && check.assetUrl && check.latestVersion) {
    return applyBinaryUpgrade({
      assetUrl: check.assetUrl,
      targetBinaryPath: binaryTarget,
      prevVersion: check.currentVersion,
      newVersion: check.latestVersion,
      statePath,
    });
  }

  // 若当前并非 Git 仓库（例如源码压缩包），直接给出 GitHub Release 链接
  if (!existsSync(join(repoRoot, ".git"))) {
    return {
      ok: false,
      message: check.releaseUrl
        ? `发现 GitHub 新版本 ${check.latestVersion ?? ""}，请前往下载更新: ${check.releaseUrl}`
        : "当前目录不是 Git 仓库且未匹配到本机预编译二进制资产。",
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
      mode: "git",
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

  if (state.mode === "binary" && state.binaryPath && state.backupPath) {
    if (!existsSync(state.backupPath)) {
      return { ok: false, message: `找不到备份文件 ${state.backupPath}，无法回退。` };
    }
    try {
      const rollbackTmp = `${state.binaryPath}.${process.pid}.rollback`;
      copyFileSync(state.backupPath, rollbackTmp);
      if (process.platform !== "win32") {
        chmodSync(rollbackTmp, 0o755);
      }
      renameSync(rollbackTmp, state.binaryPath);
      return {
        ok: true,
        message: `已安全回退二进制到上一版本 v${state.prevVersion ?? "previous"}（原升级时间: ${state.upgradedAt}）`,
        restoredCommit: state.prevVersion,
      };
    } catch (err) {
      return {
        ok: false,
        message: `二进制回退失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  if (!state.prevCommit) {
    return { ok: false, message: "升级记录缺少上一版本 commit，无法回退。" };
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
