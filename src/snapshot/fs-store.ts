import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { formatUnifiedPatch } from "../text/diff.ts";
import {
  fingerprintFiles,
  scanWorkspace,
  sha1,
  sha1File,
  type ScannedFile,
} from "./hash.ts";
import type {
  CaptureResult,
  DiffFile,
  DiffResult,
  FileChangeStatus,
  RestoreResult,
  SnapshotRef,
  SnapshotStats,
  SnapshotStore,
} from "./types.ts";

/** 单个文件参与 diff 展示的最大字节数（超过则只标注大小变化） */
const PATCH_FILE_MAX_BYTES = 256_000;

interface ManifestFile {
  size: number;
  mtimeMs: number;
  hash: string;
}

interface Manifest {
  id: string;
  createdAt: number;
  files: Record<string, ManifestFile>;
}

function resolveDir(root: string, dirPath: string): string {
  return isAbsolute(dirPath) ? dirPath : join(root, dirPath);
}

function manifestPath(root: string, dirPath: string): string {
  return join(resolveDir(root, dirPath), "manifest.json");
}

function filesDir(root: string, dirPath: string): string {
  return join(resolveDir(root, dirPath), "files");
}

function readManifest(root: string, dirPath: string): Manifest | null {
  const p = manifestPath(root, dirPath);
  if (!existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, "utf-8")) as Manifest;
    if (!parsed || typeof parsed.files !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

function isBinary(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8000);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function renderSimplePatch(
  rel: string,
  oldText: string | null,
  newText: string | null,
): string {
  return formatUnifiedPatch(rel, oldText, newText, 3);
}

/**
 * 内容寻址对象池后端（CAS, Content-Addressed Storage，非 git 目录兜底）：
 * - 所有文件内容按 SHA-1 去重存入 `<snapshotDir>/objects/<h[0..1]>/<hash>`，相同内容跨快照只写盘 1 次；
 * - 每次快照目录 `<snapshotId>/` 仅落盘轻量 `manifest.json`，彻底消除未变文件的全量物理拷贝，大幅降低 SSD 写入放大（TBW）；
 * - 100% 向后兼容旧版 `<snapshotId>/files/<rel>` 物理副本目录的读取与还原。
 */
export class FsSnapshotStore implements SnapshotStore {
  readonly backend = "fs" as const;
  readonly root: string;

  constructor(
    root: string,
    private readonly snapshotDir: string,
    private readonly excludes: string[],
  ) {
    this.root = root;
  }

  async currentManifest(): Promise<string> {
    return fingerprintFiles(scanWorkspace(this.root, this.excludes));
  }

  private objectsRoot(): string {
    return join(this.snapshotDir, "objects");
  }

  private casBlobPath(hash: string): string {
    const prefix = hash.slice(0, 2) || "00";
    return join(this.objectsRoot(), prefix, hash);
  }

  /** 将文件内容存入共享 CAS 对象池（若同哈希对象已存在则 0 磁盘写入直接复用） */
  private storeBlobIfAbsent(hash: string, srcAbsPath: string): void {
    const dest = this.casBlobPath(hash);
    if (existsSync(dest)) return;
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(srcAbsPath, dest);
  }

  /** 按优先级解析快照内文件实体：优先共享 CAS 对象池，兼容回退旧版 files/ 目录 */
  private resolveSnapshotFilePath(
    dirPath: string | undefined,
    rel: string,
    meta: ManifestFile,
  ): string | null {
    if (meta.hash) {
      const casPath = this.casBlobPath(meta.hash);
      if (existsSync(casPath)) return casPath;
    }
    if (dirPath) {
      const legacyPath = join(filesDir(this.root, dirPath), rel);
      if (existsSync(legacyPath)) return legacyPath;
    }
    return null;
  }

  /** 快照目录相对工作区根的路径（存进 entry.dirPath，跨机器/跨目录依然可定位） */
  private relDirPath(id: string): string {
    const abs = join(this.snapshotDir, id);
    const rel = relative(this.root, abs);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
      return rel.replace(/\\/g, "/");
    }
    return abs;
  }

  async capture(id: string, parent: SnapshotRef | null): Promise<CaptureResult | null> {
    const files = scanWorkspace(this.root, this.excludes);
    const fingerprint = fingerprintFiles(files);
    if (parent && fingerprint === parent.manifestHash) return null;

    const parentManifest =
      parent?.dirPath ? readManifest(this.root, parent.dirPath) : null;
    const parentFiles = parentManifest?.files ?? {};

    const currentRel = new Set(files.map((f) => f.rel));
    const stats: SnapshotStats = { added: 0, modified: 0, deleted: 0 };
    const manifest: Manifest = { id, createdAt: Date.now(), files: {} };

    for (const f of files) {
      const prev = parent ? parentFiles[f.rel] : undefined;
      const srcAbs = join(this.root, f.rel);
      const isUnchanged = Boolean(
        prev && prev.size === f.size && prev.mtimeMs === f.mtimeMs && prev.hash,
      );

      let hash: string;
      if (isUnchanged && prev) {
        hash = prev.hash;
        // 仅当共享 CAS 对象缺失时（如从旧版 files/ 迁移过渡期）补存一次，正常增量 0 读 0 写
        if (!existsSync(this.casBlobPath(hash))) {
          const fallbackSrc =
            parent?.dirPath && existsSync(join(filesDir(this.root, parent.dirPath), f.rel))
              ? join(filesDir(this.root, parent.dirPath), f.rel)
              : srcAbs;
          if (existsSync(fallbackSrc)) {
            this.storeBlobIfAbsent(hash, fallbackSrc);
          }
        }
      } else {
        if (!prev) {
          if (parent) stats.added++;
        } else {
          stats.modified++;
        }
        hash = sha1File(srcAbs);
        this.storeBlobIfAbsent(hash, srcAbs);
      }

      manifest.files[f.rel] = {
        size: f.size,
        mtimeMs: f.mtimeMs,
        hash,
      };
    }
    for (const rel of Object.keys(parentFiles)) {
      if (!currentRel.has(rel)) stats.deleted++;
    }

    const relDirPath = this.relDirPath(id);
    mkdirSync(resolveDir(this.root, relDirPath), { recursive: true });
    writeFileSync(
      manifestPath(this.root, relDirPath),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf-8",
    );

    return {
      dirPath: relDirPath,
      manifestHash: fingerprint,
      stats,
      fileCount: files.length,
    };
  }

  private resolveFiles(ref: SnapshotRef): Record<string, ManifestFile> | null {
    if (!ref.dirPath) return null;
    return readManifest(this.root, ref.dirPath)?.files ?? null;
  }

  async diff(from: SnapshotRef | null, to: SnapshotRef | null): Promise<DiffResult> {
    const fromFiles = from ? (this.resolveFiles(from) ?? {}) : {};
    let toFiles: Record<string, ManifestFile>;
    if (to) {
      toFiles = this.resolveFiles(to) ?? {};
    } else {
      const scanned = scanWorkspace(this.root, this.excludes);
      toFiles = {};
      for (const f of scanned) {
        toFiles[f.rel] = {
          size: f.size,
          mtimeMs: f.mtimeMs,
          hash: sha1File(join(this.root, f.rel)),
        };
      }
    }

    const allPaths = new Set([
      ...Object.keys(fromFiles),
      ...Object.keys(toFiles),
    ]);
    const files: DiffFile[] = [];
    const patches: string[] = [];

    for (const rel of [...allPaths].sort()) {
      const prev = fromFiles[rel];
      const next = toFiles[rel];
      let status: FileChangeStatus | null = null;
      if (!prev && next) status = "A";
      else if (prev && !next) status = "D";
      else if (prev && next && (prev.size !== next.size || prev.mtimeMs !== next.mtimeMs)) {
        status = prev.hash === next.hash ? null : "M";
      }
      if (!status) continue;
      files.push({ path: rel, status });

      const readOld = prev
        ? this.resolveSnapshotFilePath(from?.dirPath, rel, prev)
        : null;
      const readNew = next
        ? to
          ? this.resolveSnapshotFilePath(to.dirPath, rel, next)
          : join(this.root, rel)
        : null;
      const oldBuf = readOld && existsSync(readOld) ? readFileSync(readOld) : null;
      const newBuf = readNew && existsSync(readNew) ? readFileSync(readNew) : null;
      if (
        (oldBuf && isBinary(oldBuf)) ||
        (newBuf && isBinary(newBuf)) ||
        (oldBuf && oldBuf.length > PATCH_FILE_MAX_BYTES) ||
        (newBuf && newBuf.length > PATCH_FILE_MAX_BYTES)
      ) {
        patches.push(
          `Binary files ${prev ? `a/${rel}` : "/dev/null"} and ${next ? `b/${rel}` : "/dev/null"} differ`,
        );
        continue;
      }
      patches.push(
        renderSimplePatch(
          rel,
          oldBuf ? oldBuf.toString("utf-8") : null,
          newBuf ? newBuf.toString("utf-8") : null,
        ),
      );
    }

    return {
      files,
      patch: patches.join("\n"),
      totalFiles: files.length,
      truncated: false,
    };
  }

  async restore(target: SnapshotRef): Promise<RestoreResult> {
    if (!target.dirPath) throw new Error("快照缺少副本目录，无法还原");
    const manifest = readManifest(this.root, target.dirPath);
    if (!manifest) throw new Error("快照 manifest 丢失，无法还原");

    const current = scanWorkspace(this.root, this.excludes);
    const currentMap = new Map(current.map((f) => [f.rel, f]));
    let restored = 0;
    let deleted = 0;
    const paths: string[] = [];

    for (const [rel, meta] of Object.entries(manifest.files)) {
      const cur = currentMap.get(rel);
      if (cur && cur.size === meta.size && cur.mtimeMs === meta.mtimeMs) continue;
      const src = this.resolveSnapshotFilePath(target.dirPath, rel, meta);
      if (!src || !existsSync(src)) continue;
      const dest = join(this.root, rel);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(src, dest);
      restored++;
      paths.push(rel);
    }

    for (const rel of currentMap.keys()) {
      if (manifest.files[rel]) continue;
      const abs = join(this.root, rel);
      try {
        unlinkSync(abs);
        deleted++;
        paths.push(rel);
      } catch {
        // 已被并发删除，忽略
      }
    }

    return { restored, deleted, paths };
  }

  dispose(entry: { dirPath?: string }, opts?: { skipGc?: boolean }): void {
    if (!entry.dirPath) return;
    try {
      rmSync(resolveDir(this.root, entry.dirPath), { recursive: true, force: true });
    } catch {
      // 忽略
    }
    if (!opts?.skipGc) {
      this.gcUnreferencedObjects();
    }
  }

  /**
   * 回收 CAS 对象池中不再被任何现存快照 manifest 引用的孤立对象，避免磁盘空间无限增长。
   */
  gcUnreferencedObjects(): number {
    const objRoot = this.objectsRoot();
    if (!existsSync(objRoot) || !existsSync(this.snapshotDir)) return 0;

    const liveHashes = new Set<string>();
    try {
      for (const entry of readdirSync(this.snapshotDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === "objects") continue;
        const manifestFile = join(this.snapshotDir, entry.name, "manifest.json");
        if (!existsSync(manifestFile)) continue;
        try {
          const parsed = JSON.parse(readFileSync(manifestFile, "utf-8")) as Manifest;
          for (const meta of Object.values(parsed.files ?? {})) {
            if (meta?.hash) liveHashes.add(meta.hash);
          }
        } catch {
          // 忽略损坏 manifest
        }
      }
    } catch {
      return 0;
    }

    let removed = 0;
    try {
      for (const bucket of readdirSync(objRoot, { withFileTypes: true })) {
        if (!bucket.isDirectory()) continue;
        const bucketDir = join(objRoot, bucket.name);
        for (const obj of readdirSync(bucketDir, { withFileTypes: true })) {
          if (!obj.isFile() || liveHashes.has(obj.name)) continue;
          try {
            unlinkSync(join(bucketDir, obj.name));
            removed++;
          } catch {
            // 忽略并发删除
          }
        }
      }
    } catch {
      // 忽略
    }
    return removed;
  }
}

/** 供测试/诊断使用：读取某快照 manifest 中的文件数量 */
export function countManifestFiles(root: string, dirPath: string): number {
  const m = readManifest(root, dirPath);
  return m ? Object.keys(m.files).length : 0;
}

/** 计算单个文件内容哈希（测试辅助） */
export function hashOfFile(absPath: string): string {
  if (!existsSync(absPath)) return "";
  const st = statSync(absPath);
  return st.isFile() ? sha1File(absPath) : "";
}

export { sha1 };
