import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { getProjectDataDir } from "../paths.ts";
import { runExecProcess } from "../tools/shell-exec.ts";

export interface WorktreeHandle {
  /** worktree 独立工作目录绝对路径 */
  path: string;
  /** 自动创建的隔离分支名（如 subagent/coder-1734000000-a1b2） */
  branch: string;
  /** 所属主仓库根目录 */
  repoRoot: string;
  /** 创建 worktree 时的基准 commit SHA（用于检测子代理是否在分支内提交了新 commit） */
  baseCommit?: string;
}

export interface WorktreeChanges {
  dirty: boolean;
  statusShort: string;
  diffStat: string;
  commitsAhead?: number;
}

export interface WorktreeListItem {
  path: string;
  head: string;
  branch?: string;
}

const GIT_WORKTREE_TIMEOUT_MS = 20_000;

async function runGit(
  cwd: string,
  args: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const res = await runExecProcess("git", args, {
    cwd,
    timeoutMs: GIT_WORKTREE_TIMEOUT_MS,
  });
  return {
    exitCode: res.exitCode,
    stdout: res.stdout.trim(),
    stderr: res.stderr.trim(),
  };
}

/** 过滤子代理执行期自动落盘的 .forkagent/ 内部产物（如超大输出 spill 文件），避免将纯只读 worktree 误判为 dirty */
function filterOutInternalStatusLines(rawStatus: string): string {
  if (!rawStatus) return "";
  return rawStatus
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      const target = trimmed.slice(2).trim().replace(/^"|"$/g, "");
      return target !== ".forkagent" && !target.startsWith(".forkagent/");
    })
    .join("\n");
}

/**
 * 检测目录是否位于有效的 Git 仓库内，返回仓库顶层路径；否则返回 null
 */
export async function findGitRoot(cwd: string): Promise<string | null> {
  const res = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  return res.exitCode === 0 && res.stdout ? res.stdout : null;
}

/**
 * 检测仓库是否已有初始提交（非 unborn HEAD）
 */
export async function hasGitHead(cwd: string): Promise<boolean> {
  const res = await runGit(cwd, ["rev-parse", "--verify", "HEAD"]);
  return res.exitCode === 0 && res.stdout.length > 0;
}

/**
 * 为子代理创建一个基于当前 HEAD 的独立 git worktree 与专属分支
 */
export async function createSubagentWorktree(
  cwd: string,
  agentName: string,
): Promise<WorktreeHandle> {
  const repoRoot = await findGitRoot(cwd);
  if (!repoRoot) {
    throw new Error("当前目录不是 Git 仓库，无法开启 git worktree 隔离");
  }

  const safeName = agentName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24) || "agent";
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const branch = `subagent/${safeName}-${suffix}`;
  const worktreesBase = getProjectDataDir(repoRoot, "worktrees");
  mkdirSync(worktreesBase, { recursive: true });
  const worktreePath = join(worktreesBase, `${safeName}-${suffix}`);

  const baseRes = await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  const baseCommit = baseRes.exitCode === 0 ? baseRes.stdout : undefined;
  if (!baseCommit) {
    throw new Error(
      "当前 Git 仓库尚无任何提交（unborn HEAD），无法创建 worktree 隔离分支；请先执行一次初始 commit，或改用 worktree: false",
    );
  }

  const res = await runGit(repoRoot, [
    "worktree",
    "add",
    "-b",
    branch,
    worktreePath,
    "HEAD",
  ]);
  if (res.exitCode !== 0) {
    throw new Error(
      `创建 git worktree 失败: ${res.stderr || res.stdout || `exit=${res.exitCode}`}`,
    );
  }

  return { path: worktreePath, branch, repoRoot, baseCommit };
}

/**
 * 检查 worktree 内是否有未提交变更、新增文件或相对基准的新 commit
 */
export async function inspectWorktreeChanges(
  worktreePath: string,
  baseCommit?: string,
): Promise<WorktreeChanges> {
  const statusRes = await runGit(worktreePath, ["status", "--short"]);
  const diffRes = await runGit(worktreePath, ["diff", "--stat"]);
  let commitsAhead = 0;
  let commitLog = "";
  if (baseCommit) {
    const revRes = await runGit(worktreePath, [
      "rev-list",
      "--count",
      `${baseCommit}..HEAD`,
    ]);
    commitsAhead = revRes.exitCode === 0 ? Number(revRes.stdout) || 0 : 0;
    if (commitsAhead > 0) {
      const logRes = await runGit(worktreePath, [
        "log",
        "--oneline",
        `${baseCommit}..HEAD`,
      ]);
      commitLog = logRes.stdout ? `[新增 ${commitsAhead} 个提交]\n${logRes.stdout}` : "";
    }
  }
  const statusShort = filterOutInternalStatusLines(statusRes.stdout);
  const diffStat = [diffRes.stdout, commitLog].filter(Boolean).join("\n");
  return {
    dirty: statusShort.length > 0 || commitsAhead > 0,
    statusShort,
    diffStat,
    commitsAhead,
  };
}

/**
 * 销毁子代理 worktree（并删除对应临时分支）
 */
export async function removeSubagentWorktree(
  handle: WorktreeHandle,
): Promise<void> {
  const rmRes = await runGit(handle.repoRoot, [
    "worktree",
    "remove",
    "--force",
    handle.path,
  ]);
  if (rmRes.exitCode !== 0) {
    // 若目录已被外部手动删除，prune 清理残留元数据，确保后续 branch -D 成功
    await runGit(handle.repoRoot, ["worktree", "prune"]);
  }
  await runGit(handle.repoRoot, ["branch", "-D", handle.branch]);
}

/**
 * 列出当前仓库中由 ForkAgent 创建的 subagent worktree
 */
export async function listSubagentWorktrees(
  cwd: string,
): Promise<WorktreeListItem[]> {
  const repoRoot = await findGitRoot(cwd);
  if (!repoRoot) return [];

  const res = await runGit(repoRoot, ["worktree", "list", "--porcelain"]);
  if (res.exitCode !== 0 || !res.stdout) return [];

  const items: WorktreeListItem[] = [];
  const blocks = res.stdout.split(/\n\n+/);
  for (const block of blocks) {
    let path = "";
    let head = "";
    let branch: string | undefined;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice(9).trim();
      else if (line.startsWith("HEAD ")) head = line.slice(5).trim();
      else if (line.startsWith("branch ")) {
        branch = line.slice(7).trim().replace(/^refs\/heads\//, "");
      }
    }
    const projectWtDir = getProjectDataDir(repoRoot, "worktrees").replace(/\\/g, "/");
    const normPath = path.replace(/\\/g, "/");
    if (
      path &&
      (branch?.startsWith("subagent/") ||
        normPath.startsWith(`${projectWtDir}/`) ||
        normPath.includes(".forkagent/worktrees/"))
    ) {
      items.push({ path, head, branch });
    }
  }
  return items;
}

/**
 * 清理当前仓库下所有残留的 subagent worktree 及分支
 */
export async function cleanSubagentWorktrees(cwd: string): Promise<number> {
  const repoRoot = await findGitRoot(cwd);
  if (!repoRoot) return 0;
  const list = await listSubagentWorktrees(repoRoot);
  let removed = 0;
  for (const item of list) {
    await runGit(repoRoot, ["worktree", "remove", "--force", item.path]);
    if (item.branch) {
      await runGit(repoRoot, ["branch", "-D", item.branch]);
    }
    removed++;
  }
  await runGit(repoRoot, ["worktree", "prune"]);
  return removed;
}
