import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createLogger } from "../../logger.ts";
import {
  createSubagentWorktree,
  findGitRoot,
  inspectWorktreeChanges,
  removeSubagentWorktree,
  type WorktreeHandle,
} from "../../subagent/worktree.ts";
import { runExecProcess } from "../../tools/shell-exec.ts";
import type { GraphWaveContext } from "./engine.ts";
import type { GraphArtifactItem, GraphNodeDef, WorkspaceIsolationMode } from "./types.ts";

const log = createLogger("graph-isolation");

export type ResolvedIsolationMode = Exclude<WorkspaceIsolationMode, "auto">;

export interface IsolationLease {
  mode: ResolvedIsolationMode;
  workingCwd: string;
  worktree?: WorktreeHandle;
  /** 退出时收尾（提取变更产物并在无脏改动时清理 worktree） */
  finalize(): Promise<{
    artifacts: GraphArtifactItem[];
    summary?: string;
  }>;
}

/**
 * 基于写能力 × 同波次并发度的自动隔离决策函数：
 * - 显式指定非 auto 时尊重声明（非 Git 仓库自动降级 direct）
 * - 只读节点（mutates !== true）→ readonly（零开销共享基准视图）
 * - 并行波次中的写节点（waveSize > 1 && mutates）→ worktree（防脏读与覆盖竞态）
 * - 串行独占写节点 → direct（配合 SnapshotManager 事务快照）
 */
export function resolveIsolationMode(
  node: GraphNodeDef,
  wave: GraphWaveContext,
  isGitRepo: boolean,
): ResolvedIsolationMode {
  const requested = node.isolation ?? node.loop?.isolation ?? "auto";
  if (requested === "readonly") return "readonly";
  if (requested === "direct") return "direct";
  if (requested === "worktree") {
    return isGitRepo ? "worktree" : "direct";
  }

  // auto 策略：按写能力 × 并发度判定
  const mutates = Boolean(node.mutates);
  if (!mutates) return "readonly";
  if (wave.waveSize > 1 && isGitRepo) return "worktree";
  return "direct";
}

async function isMainWorktreeDirty(cwd: string): Promise<boolean> {
  const res = await runExecProcess("git", ["status", "--porcelain"], {
    cwd,
    timeoutMs: 10_000,
  });
  if (res.exitCode !== 0) return false;
  return res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.endsWith(".forkagent/") && !l.includes(" .forkagent/"))
    .length > 0;
}

async function captureWorktreePatch(wt: WorktreeHandle): Promise<string> {
  const base = wt.baseCommit || "HEAD";
  const res = await runExecProcess("git", ["diff", base], {
    cwd: wt.path,
    timeoutMs: 15_000,
  });
  return res.exitCode === 0 ? res.stdout : "";
}

/**
 * 为节点申请工作区隔离租约
 */
export async function acquireWorkspaceIsolation(
  node: GraphNodeDef,
  baseCwd: string,
  wave: GraphWaveContext,
): Promise<IsolationLease> {
  const gitRoot = await findGitRoot(baseCwd);
  const mode = resolveIsolationMode(node, wave, Boolean(gitRoot));

  if (mode !== "worktree") {
    return {
      mode,
      workingCwd: baseCwd,
      async finalize() {
        return { artifacts: [] };
      },
    };
  }

  // 主工作区存在未提交改动时，为防 worktree 丢失用户本地修改，安全回退为 direct
  if (await isMainWorktreeDirty(baseCwd)) {
    log.warn("主工作区存在未提交修改，并行写节点安全降级为 direct 模式以防丢失改动", {
      nodeId: node.id,
    });
    return {
      mode: "direct",
      workingCwd: baseCwd,
      async finalize() {
        return { artifacts: [] };
      },
    };
  }

  let wt: WorktreeHandle;
  try {
    wt = await createSubagentWorktree(baseCwd, `graph-${node.id}`);
  } catch (err) {
    log.warn("创建隔离 worktree 失败，降级为 direct 模式", {
      nodeId: node.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      mode: "direct",
      workingCwd: baseCwd,
      async finalize() {
        return { artifacts: [] };
      },
    };
  }

  return {
    mode: "worktree",
    workingCwd: wt.path,
    worktree: wt,
    async finalize() {
      const changes = await inspectWorktreeChanges(wt.path, wt.baseCommit);
      const artifacts: GraphArtifactItem[] = [];
      if (!changes.dirty) {
        await removeSubagentWorktree(wt);
        return { artifacts, summary: "worktree 无文件改动，已自动清理" };
      }

      const patch = await captureWorktreePatch(wt);
      artifacts.push({
        id: `worktree:${node.id}`,
        kind: "branch",
        value: wt.branch,
        meta: {
          path: wt.path,
          repoRoot: wt.repoRoot,
          baseCommit: wt.baseCommit,
          diffStat: changes.diffStat,
          statusShort: changes.statusShort,
        },
      });
      if (patch.trim()) {
        artifacts.push({
          id: `patch:${node.id}`,
          kind: "patch",
          value: patch,
          meta: {
            branch: wt.branch,
            path: wt.path,
            repoRoot: wt.repoRoot,
            applied: false,
          },
        });
      }
      return {
        artifacts,
        summary: `隔离分支 ${wt.branch} 产出改动:\n${changes.diffStat || changes.statusShort}`,
      };
    },
  };
}

export interface PatchApplySummary {
  ok: boolean;
  appliedIds: string[];
  conflicts: Array<{ artifactId: string; reason: string }>;
}

/**
 * 确定性 Reducer 合并器：将隔离 worktree 产出的未应用 patch 通过 `git apply --3way` 安全合入主工作区，
 * 合并成功后自动清理对应临时 worktree；如遇冲突则回退并上报，交由 Graph Router 决策。
 */
export async function applyWorktreePatchesToMain(
  cwd: string,
  artifacts: GraphArtifactItem[],
): Promise<PatchApplySummary> {
  const appliedIds: string[] = [];
  const conflicts: Array<{ artifactId: string; reason: string }> = [];

  for (const art of artifacts) {
    if (art.kind !== "patch" || !art.value.trim()) continue;
    if (art.meta?.applied === true) continue;

    // 先做 dry-run --check，避免半途污染主工作区
    const check = spawnSync("git", ["apply", "--check", "--3way", "--whitespace=nowarn", "-"], {
      cwd,
      input: art.value,
      encoding: "utf-8",
      timeout: 20_000,
    });
    if (check.status !== 0) {
      const reason = (check.stderr || check.stdout || "git apply --check 冲突").trim();
      conflicts.push({ artifactId: art.id, reason: reason.slice(0, 400) });
      continue;
    }

    const apply = spawnSync("git", ["apply", "--3way", "--whitespace=nowarn", "-"], {
      cwd,
      input: art.value,
      encoding: "utf-8",
      timeout: 20_000,
    });
    if (apply.status !== 0) {
      const reason = (apply.stderr || apply.stdout || "git apply 失败").trim();
      conflicts.push({ artifactId: art.id, reason: reason.slice(0, 400) });
      continue;
    }

    art.meta = { ...(art.meta ?? {}), applied: true };
    appliedIds.push(art.id);

    // 合并成功后立即回收对应临时 worktree 分支
    const branch = typeof art.meta.branch === "string" ? art.meta.branch : "";
    const wtPath = typeof art.meta.path === "string" ? art.meta.path : "";
    const repoRoot = typeof art.meta.repoRoot === "string" ? art.meta.repoRoot : cwd;
    if (branch && wtPath && existsSync(wtPath)) {
      try {
        await removeSubagentWorktree({ path: wtPath, branch, repoRoot });
      } catch (err) {
        log.warn("清理已合并的临时 worktree 失败", {
          branch,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return { ok: conflicts.length === 0, appliedIds, conflicts };
}

/**
 * 图执行终态收尾清理：回收仍残留的临时 worktree（paused_for_human 时跳过以保留恢复现场）
 */
export async function cleanupGraphWorktrees(
  artifacts: GraphArtifactItem[],
): Promise<void> {
  const seen = new Set<string>();
  for (const art of artifacts) {
    if (art.kind !== "branch") continue;
    const wtPath = typeof art.meta?.path === "string" ? art.meta.path : "";
    const repoRoot = typeof art.meta?.repoRoot === "string" ? art.meta.repoRoot : "";
    const branch = art.value;
    if (!wtPath || !repoRoot || !branch || seen.has(branch)) continue;
    seen.add(branch);
    if (!existsSync(wtPath)) continue;
    try {
      await removeSubagentWorktree({ path: wtPath, branch, repoRoot });
    } catch {
      // 忽略已删除的 worktree
    }
  }
}
