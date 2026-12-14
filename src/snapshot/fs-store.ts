import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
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

function manifestPath(root: string, dirPath: string): string {
  return join(root, dirPath, "manifest.json");
}

function filesDir(root: string, dirPath: string): string {
  return join(root, dirPath, "files");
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

/** 极简 unified diff：整文件替换式（非 git 目录只求可读，不求最小化 hunk） */
function renderSimplePatch(
  rel: string,
  oldText: string | null,
  newText: string | null,
): string {
  const oldLines = oldText === null ? [] : oldText.split("\n");
  const newLines = newText === null ? [] : newText.split("\n");
  const head = [
    `--- ${oldText === null ? "/dev/null" : `a/${rel}`}`,
    `+++ ${newText === null ? "/dev/null" : `b/${rel}`}`,
    `@@ -${oldText === null ? 0 : 1},${oldLines.length} +${newText === null ? 0 : 1},${newLines.length} @@`,
  ];
  const body = [
    ...oldLines.map((l) => `-${l}`),
    ...newLines.map((l) => `+${l}`),
  ];
  return [...head, ...body].join("\n");
}

/**
 * 文件副本后端（非 git 目录兜底）。
 *
 * 仅对「发生变化」的文件做副本，manifest.json 记录相对路径 → 大小/mtime/内容哈希，
 * 还原时按 manifest 反向拷贝并删除目标点不存在的文件。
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

  private copyInto(id: string, files: ScannedFile[]): string {
    const dirPath = join(this.snapshotDir, id);
    const dest = filesDir(this.root, this.relDirPath(id));
    for (const f of files) {
      const from = join(this.root, f.rel);
      const to = join(dest, f.rel);
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
    }
    return dirPath;
  }

  /** 快照目录相对工作区根的路径（存进 entry.dirPath，跨机器/跨目录依然可定位） */
  private relDirPath(id: string): string {
    const abs = join(this.snapshotDir, id);
    const prefix = this.root.endsWith("/") ? this.root : `${this.root}/`;
    return abs.startsWith(prefix) ? abs.slice(prefix.length) : abs;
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
    const toCopy: ScannedFile[] = [];
    const manifest: Manifest = { id, createdAt: Date.now(), files: {} };

    for (const f of files) {
      const prev = parent ? parentFiles[f.rel] : undefined;
      if (!prev) {
        if (parent) stats.added++;
        toCopy.push(f);
      } else if (prev.size !== f.size || prev.mtimeMs !== f.mtimeMs) {
        stats.modified++;
        toCopy.push(f);
      }
      const unchangedHash =
        prev && prev.size === f.size && prev.mtimeMs === f.mtimeMs
          ? prev.hash
          : null;
      manifest.files[f.rel] = {
        size: f.size,
        mtimeMs: f.mtimeMs,
        hash: unchangedHash ?? sha1File(join(this.root, f.rel)),
      };
    }
    for (const rel of Object.keys(parentFiles)) {
      if (!currentRel.has(rel)) stats.deleted++;
    }

    if (toCopy.length === 0 && !parent) {
      // 首次快照且工作区为空：仍然记录一个空基准点
    }

    const relDirPath = this.relDirPath(id);
    mkdirSync(join(this.root, relDirPath, "files"), { recursive: true });
    // 首次全量、后续仅复制变化文件；未复制的文件复用父快照中的副本
    this.copyInto(id, toCopy);
    for (const rel of Object.keys(manifest.files)) {
      const target = join(filesDir(this.root, relDirPath), rel);
      if (existsSync(target)) continue;
      const parentCopy = parent?.dirPath
        ? join(filesDir(this.root, parent.dirPath), rel)
        : null;
      if (parentCopy && existsSync(parentCopy)) {
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(parentCopy, target);
      } else {
        const src = join(this.root, rel);
        if (existsSync(src)) {
          mkdirSync(dirname(target), { recursive: true });
          copyFileSync(src, target);
        }
      }
    }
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

      const readOld =
        prev && from?.dirPath
          ? join(filesDir(this.root, from.dirPath), rel)
          : null;
      const readNew = next
        ? to?.dirPath
          ? join(filesDir(this.root, to.dirPath), rel)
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
    const srcDir = filesDir(this.root, target.dirPath);
    let restored = 0;
    let deleted = 0;
    const paths: string[] = [];

    for (const [rel, meta] of Object.entries(manifest.files)) {
      const cur = currentMap.get(rel);
      if (cur && cur.size === meta.size && cur.mtimeMs === meta.mtimeMs) continue;
      const src = join(srcDir, rel);
      if (!existsSync(src)) continue;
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

  dispose(entry: { dirPath?: string }): void {
    if (!entry.dirPath) return;
    try {
      rmSync(join(this.root, entry.dirPath), { recursive: true, force: true });
    } catch {
      // 忽略
    }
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
