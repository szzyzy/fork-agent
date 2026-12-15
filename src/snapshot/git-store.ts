import { existsSync, mkdirSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { buildGitExcludePathspec } from "./hash.ts";
import {
  EMPTY_TREE_SHA,
  type CaptureResult,
  type DiffFile,
  type DiffResult,
  type FileChangeStatus,
  type RestoreResult,
  type SnapshotRef,
  type SnapshotStats,
  type SnapshotStore,
} from "./types.ts";

const REF_PREFIX = "refs/forkagent/snap/";
const PATCH_MAX_CHARS = 400_000;
const CHECKOUT_BATCH = 200;

export interface GitExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/**
 * git 后端快照存储。
 *
 * 关键安全约束（绝不触碰用户仓库状态）：
 * - 所有写 index 的操作都指向独立临时索引文件（`GIT_INDEX_FILE=.forkagent/snapshots/.tmp-index`）
 * - 只做 `add / write-tree / commit-tree / update-ref / read-tree / checkout-index`
 * - 永不执行 `git commit` / `checkout` / `reset` / `stash`，不动真实 index 与 HEAD
 */
export class GitSnapshotStore implements SnapshotStore {
  readonly backend = "git" as const;
  readonly root: string;

  private readonly snapshotDir: string;
  private readonly excludeSpecs: string[];

  constructor(root: string, snapshotDir: string, excludes: string[]) {
    this.root = root;
    this.snapshotDir = snapshotDir;
    this.excludeSpecs = buildGitExcludePathspec(excludes);
  }

  /** 探测该目录是否属于 git 仓库；返回仓库根路径，失败返回 null */
  static detect(cwd: string): string | null {
    try {
      const proc = Bun.spawnSync({
        cmd: ["git", "rev-parse", "--show-toplevel"],
        cwd,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (proc.exitCode !== 0) return null;
      const top = proc.stdout.toString().trim();
      return top || null;
    } catch {
      return null;
    }
  }

  private exec(args: string[], extraEnv?: Record<string, string>): GitExecResult {
    try {
      const proc = Bun.spawnSync({
        // 强制禁用 core.quotepath，确保中文/UTF-8 文件名在 diff-tree/ls-tree/restore 中不被八进制转义
        cmd: ["git", "-c", "core.quotepath=false", ...args],
        cwd: this.root,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, ...(extraEnv ?? {}) } as Record<string, string>,
      });
      return {
        ok: proc.exitCode === 0,
        stdout: proc.stdout.toString().trim(),
        stderr: proc.stderr.toString().trim(),
      };
    } catch (err) {
      return {
        ok: false,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private allocTmpIndexPath(): string {
    mkdirSync(this.snapshotDir, { recursive: true });
    return join(
      this.snapshotDir,
      `.tmp-index-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    );
  }

  /** 清理临时索引，避免残留文件被用户看到 */
  private cleanupIndex(indexPath: string): void {
    try {
      if (existsSync(indexPath)) unlinkSync(indexPath);
    } catch {
      // 忽略：临时文件清理失败不影响主流程
    }
  }

  /** 用每次调用独立的临时索引把当前工作区写成 tree 对象（防并发冲突，不落 ref、不改 HEAD） */
  private computeTree(): string | null {
    const tmpIndex = this.allocTmpIndexPath();
    const env = { GIT_INDEX_FILE: tmpIndex };
    try {
      const add = this.exec(["add", "-A", "--", ".", ...this.excludeSpecs], env);
      if (!add.ok) return null;
      const wt = this.exec(["write-tree"], env);
      return wt.ok && /^[0-9a-f]{40,64}$/.test(wt.stdout) ? wt.stdout : null;
    } finally {
      this.cleanupIndex(tmpIndex);
    }
  }

  /** 把 commit / tree sha 统一解析成 tree sha（对 tree sha 幂等） */
  private resolveTree(ref: string): string | null {
    const res = this.exec(["rev-parse", `${ref}^{tree}`]);
    if (!res.ok) return null;
    return /^[0-9a-f]{40,64}$/.test(res.stdout) ? res.stdout : null;
  }

  private listChanges(fromTree: string, toTree: string): DiffFile[] {
    if (fromTree === toTree) return [];
    const res = this.exec([
      "diff-tree",
      "-r",
      "--no-commit-id",
      "--name-status",
      "--no-renames",
      fromTree,
      toTree,
    ]);
    if (!res.ok || !res.stdout) return [];
    const files: DiffFile[] = [];
    for (const line of res.stdout.split("\n")) {
      const [statusRaw, ...rest] = line.split("\t");
      if (!statusRaw || rest.length === 0) continue;
      const status = statusRaw[0] as FileChangeStatus;
      if (status !== "A" && status !== "M" && status !== "D") {
        // 类型变更 / 复制等一律按修改处理
        files.push({ path: rest[rest.length - 1]!, status: "M" });
        continue;
      }
      files.push({ path: rest[rest.length - 1]!, status });
    }
    return files;
  }

  private countFiles(tree: string): number {
    const res = this.exec(["ls-tree", "-r", "--name-only", tree]);
    if (!res.ok || !res.stdout) return 0;
    return res.stdout.split("\n").filter((l) => l.trim() !== "").length;
  }

  async currentManifest(): Promise<string> {
    return this.computeTree() ?? "";
  }

  async capture(
    id: string,
    parent: SnapshotRef | null,
  ): Promise<CaptureResult | null> {
    const parentManifest = parent?.manifestHash ?? null;
    const tree = this.computeTree();
    if (!tree) return null;
    // 惰性去重：工作区 tree 与上一个快照完全一致 -> 不产生新快照
    if (parentManifest && tree === parentManifest) return null;

    const base = parentManifest || EMPTY_TREE_SHA;
    const changes = this.listChanges(base, tree);
    if (parentManifest && changes.length === 0) return null;

    const stats: SnapshotStats = { added: 0, modified: 0, deleted: 0 };
    // 首个快照是「基线点」，不把整个仓库都算成新增
    if (parentManifest) {
      for (const f of changes) {
        if (f.status === "A") stats.added++;
        else if (f.status === "D") stats.deleted++;
        else stats.modified++;
      }
    }

    // 用 commit-tree 包一层，保证隐藏 ref 指向标准 commit（git log/show 均可读）
    const commit = this.exec(
      ["commit-tree", tree, "-m", `forkagent snapshot ${id}`],
      {
        GIT_AUTHOR_NAME: "ForkAgent",
        GIT_AUTHOR_EMAIL: "forkagent@localhost",
        GIT_COMMITTER_NAME: "ForkAgent",
        GIT_COMMITTER_EMAIL: "forkagent@localhost",
      },
    );
    const refTarget = commit.ok && commit.stdout ? commit.stdout : tree;
    const update = this.exec(["update-ref", `${REF_PREFIX}${id}`, refTarget]);
    if (!update.ok) {
      // ref 写失败也不影响还原能力：直接把 tree sha 作为 treeRef 使用
      return {
        treeRef: tree,
        manifestHash: tree,
        stats,
        fileCount: this.countFiles(tree),
      };
    }
    return {
      treeRef: refTarget,
      manifestHash: tree,
      stats,
      fileCount: this.countFiles(tree),
    };
  }

  async diff(from: SnapshotRef | null, to: SnapshotRef | null): Promise<DiffResult> {
    const fromTree = from
      ? this.resolveTree(from.treeRef ?? from.manifestHash) ?? EMPTY_TREE_SHA
      : EMPTY_TREE_SHA;
    let toTree = to ? this.resolveTree(to.treeRef ?? to.manifestHash) : null;
    if (!toTree) toTree = this.computeTree() ?? EMPTY_TREE_SHA;

    const files = this.listChanges(fromTree, toTree);
    const patchRes = fromTree === toTree
      ? { ok: true, stdout: "", stderr: "" }
      : this.exec([
          "diff",
          "--no-color",
          "--no-ext-diff",
          "--no-renames",
          fromTree,
          toTree,
        ]);

    let patch = patchRes.stdout;
    let truncated = false;
    if (patch.length > PATCH_MAX_CHARS) {
      patch = `${patch.slice(0, PATCH_MAX_CHARS)}\n... [diff 已截断，共 ${files.length} 个文件]`;
      truncated = true;
    }
    return { files, patch, totalFiles: files.length, truncated };
  }

  async restore(target: SnapshotRef): Promise<RestoreResult> {
    const targetTree = this.resolveTree(target.treeRef ?? target.manifestHash);
    if (!targetTree) {
      throw new Error("目标快照的 tree 对象已丢失，无法还原");
    }
    const currentTree = this.computeTree();
    if (!currentTree) {
      throw new Error("无法读取当前工作区快照状态，已中止还原");
    }
    // 方向：current -> target；A 表示目标有新文件需写回，D 表示目标没有需删除
    const changes = this.listChanges(currentTree, targetTree);
    if (changes.length === 0) {
      return { restored: 0, deleted: 0, paths: [] };
    }

    const toWrite = changes
      .filter((c) => c.status !== "D")
      .map((c) => c.path);
    const toDelete = changes.filter((c) => c.status === "D").map((c) => c.path);

    if (toWrite.length > 0) {
      const tmpIndex = this.allocTmpIndexPath();
      const env = { GIT_INDEX_FILE: tmpIndex };
      try {
        const readTree = this.exec(["read-tree", targetTree], env);
        if (!readTree.ok) {
          throw new Error(`read-tree 失败: ${readTree.stderr || "未知错误"}`);
        }
        for (let i = 0; i < toWrite.length; i += CHECKOUT_BATCH) {
          const batch = toWrite.slice(i, i + CHECKOUT_BATCH);
          const co = this.exec(["checkout-index", "-f", "--", ...batch], env);
          if (!co.ok) {
            throw new Error(`checkout-index 失败: ${co.stderr || "未知错误"}`);
          }
        }
      } finally {
        this.cleanupIndex(tmpIndex);
      }
    }

    for (const rel of toDelete) {
      const abs = join(this.root, rel);
      try {
        if (existsSync(abs)) unlinkSync(abs);
      } catch {
        // 文件可能已被并发删除，忽略
      }
    }

    return {
      restored: toWrite.length,
      deleted: toDelete.length,
      paths: changes.map((c) => c.path),
    };
  }

  dispose(entry: { id?: string; treeRef?: string }): void {
    if (!entry.id) return;
    this.exec(["update-ref", "-d", `${REF_PREFIX}${entry.id}`]);
    void entry.treeRef;
  }

  /** 彻底清空本仓库所有 ForkAgent 隐藏 ref（/snapshots clean 使用） */
  purgeAllRefs(ids: string[]): void {
    for (const id of ids) {
      this.exec(["update-ref", "-d", `${REF_PREFIX}${id}`]);
    }
    try {
      if (existsSync(this.snapshotDir)) {
        for (const name of readdirSync(this.snapshotDir)) {
          if (name.startsWith(".tmp-index")) {
            rmSync(join(this.snapshotDir, name), { force: true });
          }
        }
      }
    } catch {
      // 忽略
    }
  }
}
