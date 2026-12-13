import { mkdirSync } from "node:fs";
import { join } from "node:path";

export interface WorktreeHandle {
  /** worktree 独立工作目录绝对路径 */
  path: string;
  /** 自动创建的隔离分支名（如 subagent/coder-1734000000-a1b2） */
  branch: string;
  /** 所属主仓库根目录 */
  repoRoot: string;
}

export interface WorktreeChanges {
  dirty: boolean;
  statusShort: string;
  diffStat: string;
}

export interface WorktreeListItem {
  path: string;
  head: string;
  branch?: string;
}

async function runGit(
  cwd: string,
  args: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
}

/**
 * 检测目录是否位于有效的 Git 仓库内，返回仓库顶层路径；否则返回 null
 */
export async function findGitRoot(cwd: string): Promise<string | null> {
  const res = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  return res.exitCode === 0 && res.stdout ? res.stdout : null;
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
  const worktreesBase = join(repoRoot, ".forkagent", "worktrees");
  mkdirSync(worktreesBase, { recursive: true });
  const worktreePath = join(worktreesBase, `${safeName}-${suffix}`);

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

  return { path: worktreePath, branch, repoRoot };
}

/**
 * 检查 worktree 内是否有未提交变更或新增文件
 */
export async function inspectWorktreeChanges(
  worktreePath: string,
): Promise<WorktreeChanges> {
  const statusRes = await runGit(worktreePath, ["status", "--short"]);
  const diffRes = await runGit(worktreePath, ["diff", "--stat"]);
  const statusShort = statusRes.stdout;
  const diffStat = diffRes.stdout;
  return {
    dirty: statusShort.length > 0,
    statusShort,
    diffStat,
  };
}

/**
 * 销毁子代理 worktree（并删除对应临时分支）
 */
export async function removeSubagentWorktree(
  handle: WorktreeHandle,
): Promise<void> {
  await runGit(handle.repoRoot, [
    "worktree",
    "remove",
    "--force",
    handle.path,
  ]);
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
    if (path && (branch?.startsWith("subagent/") || path.includes(".forkagent/worktrees/"))) {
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
