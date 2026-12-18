/**
 * 零第三方依赖统一运行态路径解析内核（src/paths.ts）
 *
 * 设计原则：
 * 1. 所有 ForkAgent 运行态数据统一收口在 `~/.forkagent/` 下，绝不在用户项目目录自动创建 `.forkagent/`；
 * 2. 项目级运行态数据（sessions / snapshots / memory.db / traces / goals / plans / graphs / runs /
 *    bg-jobs / tool-outputs / tool-results / attachments / cerebellum / eval / worktrees 等）按项目隔离在
 *    `~/.forkagent/projects/<目录名-8位sha256>/` 下，互不串扰；
 * 3. 全局共享目录（logs / config.yml / provider.yml / preferences.yml / USER.md / skills 等）位于 `~/.forkagent/`；
 * 4. 支持环境变量 `FORKAGENT_HOME` 覆盖根目录（便于单测、CI 与多环境隔离）；
 * 5. 零向上依赖：位于 src/ 根层，供所有分层无环复用。
 */

import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export function getForkAgentHome(): string {
  const override = process.env.FORKAGENT_HOME?.trim();
  return override ? resolve(override) : join(homedir(), ".forkagent");
}

export function getProjectKey(cwd: string): string {
  let canonical = resolve(cwd);
  try {
    canonical = realpathSync.native(canonical);
  } catch {
    // 目标目录尚未创建时回退 resolve 规范路径
  }
  const slug =
    basename(canonical)
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 40) || "workspace";
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 8);
  return `${slug}-${hash}`;
}

export function getProjectDataDir(cwd: string, ...segments: string[]): string {
  return join(getForkAgentHome(), "projects", getProjectKey(cwd), ...segments);
}

export function getGlobalDataPath(...segments: string[]): string {
  return join(getForkAgentHome(), ...segments);
}

export interface ProjectMeta {
  id: string;
  name: string;
  cwd: string;
  updatedAt: string;
}

export interface ProjectBreakdownItem {
  name: string;
  kind: "dir" | "file";
  bytes: number;
  fileCount: number;
}

export interface ProjectSummary {
  id: string;
  name: string;
  cwd: string | null;
  cwdExists: boolean;
  dirPath: string;
  updatedAt: string;
  totalBytes: number;
  sessionCount: number;
  isCurrent: boolean;
  items: string[];
}

export type ProjectResolveResult =
  | { ok: true; project: ProjectSummary }
  | { ok: false; error: string; candidates?: ProjectSummary[] };

const PROJECT_META_FILE = "project.json";

export function formatStorageBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function measurePathStats(targetPath: string): { bytes: number; fileCount: number } {
  try {
    const st = statSync(targetPath);
    if (!st.isDirectory()) {
      return { bytes: st.size, fileCount: 1 };
    }
    let bytes = 0;
    let fileCount = 0;
    for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
      const sub = measurePathStats(join(targetPath, entry.name));
      bytes += sub.bytes;
      fileCount += sub.fileCount;
    }
    return { bytes, fileCount };
  } catch {
    return { bytes: 0, fileCount: 0 };
  }
}

function readProjectMetaFile(projectDir: string): Partial<ProjectMeta> | null {
  const metaPath = join(projectDir, PROJECT_META_FILE);
  if (!existsSync(metaPath)) return null;
  try {
    return JSON.parse(readFileSync(metaPath, "utf-8")) as Partial<ProjectMeta>;
  } catch {
    return null;
  }
}

/**
 * 记录当前工作区元信息到 `~/.forkagent/projects/<id>/project.json`，供 `/projects` 与 `/project-show` 展示。
 */
export function recordProjectMeta(cwd: string): ProjectMeta {
  const canonical = (() => {
    try {
      return realpathSync.native(resolve(cwd));
    } catch {
      return resolve(cwd);
    }
  })();
  const id = getProjectKey(canonical);
  const meta: ProjectMeta = {
    id,
    name: basename(canonical) || id,
    cwd: canonical,
    updatedAt: new Date().toISOString(),
  };
  try {
    const dir = getProjectDataDir(canonical);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, PROJECT_META_FILE), `${JSON.stringify(meta, null, 2)}\n`, "utf-8");
  } catch {
    // 元数据写入失败不阻断启动
  }
  return meta;
}

export function listProjects(currentCwd?: string): ProjectSummary[] {
  const projectsRoot = join(getForkAgentHome(), "projects");
  if (!existsSync(projectsRoot)) return [];
  const currentId = currentCwd ? getProjectKey(currentCwd) : null;
  const out: ProjectSummary[] = [];

  try {
    for (const entry of readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      const dirPath = join(projectsRoot, id);
      const meta = readProjectMetaFile(dirPath);
      const dirStat = statSync(dirPath);
      const childNames = readdirSync(dirPath).filter((n) => n !== PROJECT_META_FILE).sort();
      const sessionsDir = join(dirPath, "sessions");
      let sessionCount = 0;
      if (existsSync(sessionsDir)) {
        try {
          sessionCount = readdirSync(sessionsDir).filter((f) => f.endsWith(".jsonl")).length;
        } catch {
          sessionCount = 0;
        }
      }
      const { bytes } = measurePathStats(dirPath);
      const cwd = typeof meta?.cwd === "string" && meta.cwd.trim() ? meta.cwd : null;
      const name = typeof meta?.name === "string" && meta.name.trim() ? meta.name : id.replace(/-[0-9a-f]{8}$/, "");
      const updatedAt =
        typeof meta?.updatedAt === "string" && meta.updatedAt.trim()
          ? meta.updatedAt
          : dirStat.mtime.toISOString();

      out.push({
        id,
        name,
        cwd,
        cwdExists: cwd ? existsSync(cwd) : false,
        dirPath,
        updatedAt,
        totalBytes: bytes,
        sessionCount,
        isCurrent: id === currentId,
        items: childNames,
      });
    }
  } catch {
    return out;
  }

  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function resolveProjectById(
  query: string,
  currentCwd?: string,
): ProjectResolveResult {
  const q = query.trim();
  if (!q) {
    return { ok: false, error: "请提供项目 ID（先执行 /projects 查看列表）。" };
  }
  const all = listProjects(currentCwd);
  if (all.length === 0) {
    return { ok: false, error: "当前 ~/.forkagent/projects/ 下暂无任何项目记录。" };
  }
  const exact = all.find((p) => p.id === q);
  if (exact) return { ok: true, project: exact };

  const lower = q.toLowerCase();
  const prefixMatches = all.filter(
    (p) => p.id.toLowerCase().startsWith(lower) || p.id.toLowerCase().endsWith(lower),
  );
  if (prefixMatches.length === 1) return { ok: true, project: prefixMatches[0]! };
  if (prefixMatches.length > 1) {
    return {
      ok: false,
      error: `项目 ID "${q}" 匹配到多个项目，请补全更精确的 ID。`,
      candidates: prefixMatches,
    };
  }

  const subMatches = all.filter((p) => p.id.toLowerCase().includes(lower));
  if (subMatches.length === 1) return { ok: true, project: subMatches[0]! };
  if (subMatches.length > 1) {
    return {
      ok: false,
      error: `项目 ID "${q}" 匹配到多个项目，请补全更精确的 ID。`,
      candidates: subMatches,
    };
  }
  return { ok: false, error: `未找到项目 "${q}"（可用 /projects 查看全部项目 ID）。` };
}

export function inspectProject(
  query: string,
  currentCwd?: string,
):
  | { ok: true; project: ProjectSummary; breakdown: ProjectBreakdownItem[] }
  | { ok: false; error: string; candidates?: ProjectSummary[] } {
  const resolved = resolveProjectById(query, currentCwd);
  if (!resolved.ok) return resolved;

  const breakdown: ProjectBreakdownItem[] = [];
  try {
    for (const entry of readdirSync(resolved.project.dirPath, { withFileTypes: true })) {
      const fullPath = join(resolved.project.dirPath, entry.name);
      const stats = measurePathStats(fullPath);
      breakdown.push({
        name: entry.name,
        kind: entry.isDirectory() ? "dir" : "file",
        bytes: stats.bytes,
        fileCount: stats.fileCount,
      });
    }
  } catch {
    // 忽略读取异常
  }
  breakdown.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
  return { ok: true, project: resolved.project, breakdown };
}

export function cleanProject(
  query: string,
  currentCwd?: string,
):
  | { ok: true; project: ProjectSummary; freedBytes: number }
  | { ok: false; error: string; candidates?: ProjectSummary[] } {
  const resolved = resolveProjectById(query, currentCwd);
  if (!resolved.ok) return resolved;

  const projectsRoot = resolve(join(getForkAgentHome(), "projects"));
  const targetDir = resolve(resolved.project.dirPath);
  if (dirname(targetDir) !== projectsRoot) {
    return { ok: false, error: `安全拦截：目标路径不在 ${projectsRoot} 之内。` };
  }

  const freedBytes = resolved.project.totalBytes;
  rmSync(targetDir, { recursive: true, force: true });
  return { ok: true, project: resolved.project, freedBytes };
}

export interface OrphanCleanResult {
  removed: ProjectSummary[];
  freedBytes: number;
  dryRun: boolean;
}

/**
 * 一键清理所有原工作区目录已删除（cwdExists === false 且已记录 cwd）的僵尸项目运行态数据。
 */
export function cleanOrphanProjects(opts?: {
  dryRun?: boolean;
  currentCwd?: string;
}): OrphanCleanResult {
  const dryRun = Boolean(opts?.dryRun);
  const projectsRoot = resolve(join(getForkAgentHome(), "projects"));
  const orphans = listProjects(opts?.currentCwd).filter(
    (p) => !p.isCurrent && p.cwd !== null && !p.cwdExists,
  );
  let freedBytes = 0;
  const removed: ProjectSummary[] = [];

  for (const p of orphans) {
    const targetDir = resolve(p.dirPath);
    if (dirname(targetDir) !== projectsRoot) continue;
    if (!dryRun) {
      rmSync(targetDir, { recursive: true, force: true });
    }
    freedBytes += p.totalBytes;
    removed.push(p);
  }
  return { removed, freedBytes, dryRun };
}

/** 属于项目运行态的旧 .forkagent/ 子项（不含用户可提交到仓库的 workflows/specs/skills/plugins/hooks 等扩展目录） */
const LEGACY_RUNTIME_ENTRIES = new Set([
  "sessions",
  "snapshots",
  "memory.db",
  "memory.db-shm",
  "memory.db-wal",
  "traces",
  "goals",
  "plans",
  "graphs",
  "runs",
  "bg-jobs",
  "tool-outputs",
  "tool-results",
  "attachments",
  "cerebellum",
  "eval-captured",
  "eval-reports",
  "exports",
  "input-history.jsonl",
  "adaptive-routing.json",
  "subagents.yml",
  "logs",
]);

export interface LegacyMigrateResult {
  legacyDir: string;
  targetDir: string;
  migrated: string[];
  skipped: string[];
  removedLegacyDir: boolean;
  dryRun: boolean;
}

/**
 * 将当前工作区遗留的 `<cwd>/.forkagent/` 运行态数据无损合并迁移到 `~/.forkagent/projects/<id>/`；
 * 保留仓库级只读扩展目录（workflows/specs/skills/plugins/hooks 等），绝不覆盖目标已存在的同名文件。
 */
export function migrateLegacyProjectDir(
  cwd: string,
  opts?: { removeLegacy?: boolean; dryRun?: boolean },
): LegacyMigrateResult {
  const dryRun = Boolean(opts?.dryRun);
  const removeLegacy = Boolean(opts?.removeLegacy);
  const legacyDir = join(resolve(cwd), ".forkagent");
  const targetDir = getProjectDataDir(cwd);
  const migrated: string[] = [];
  const skipped: string[] = [];

  if (!existsSync(legacyDir)) {
    return { legacyDir, targetDir, migrated, skipped, removedLegacyDir: false, dryRun };
  }

  if (!dryRun) {
    mkdirSync(targetDir, { recursive: true });
    recordProjectMeta(cwd);
  }

  for (const entry of readdirSync(legacyDir, { withFileTypes: true })) {
    if (!LEGACY_RUNTIME_ENTRIES.has(entry.name)) {
      skipped.push(entry.name);
      continue;
    }
    const src = join(legacyDir, entry.name);
    const dst = join(targetDir, entry.name);
    migrated.push(entry.name);
    if (!dryRun) {
      cpSync(src, dst, { recursive: true, force: false, errorOnExist: false });
      if (removeLegacy) {
        rmSync(src, { recursive: true, force: true });
      }
    }
  }

  let removedLegacyDir = false;
  if (!dryRun && removeLegacy && existsSync(legacyDir)) {
    const remaining = readdirSync(legacyDir);
    if (remaining.length === 0) {
      rmSync(legacyDir, { recursive: true, force: true });
      removedLegacyDir = true;
    }
  }

  return { legacyDir, targetDir, migrated, skipped, removedLegacyDir, dryRun };
}

export interface ForkAgentDiskSummary {
  homeDir: string;
  totalBytes: number;
  items: ProjectBreakdownItem[];
  projectCount: number;
  orphanCount: number;
  orphanBytes: number;
  warnThresholdBytes: number;
  exceedsThreshold: boolean;
}

export const DEFAULT_DISK_WARN_BYTES = 500 * 1024 * 1024; // 500 MB

/**
 * 汇总整棵 `~/.forkagent/` 目录树磁盘占用（projects/、logs/、runtime-assets/、memory.db 等）及僵尸项目统计。
 */
export function inspectForkAgentDiskUsage(
  currentCwd?: string,
  warnThresholdBytes: number = DEFAULT_DISK_WARN_BYTES,
): ForkAgentDiskSummary {
  const homeDir = getForkAgentHome();
  const items: ProjectBreakdownItem[] = [];
  let totalBytes = 0;

  if (existsSync(homeDir)) {
    try {
      for (const entry of readdirSync(homeDir, { withFileTypes: true })) {
        const stats = measurePathStats(join(homeDir, entry.name));
        items.push({
          name: entry.name,
          kind: entry.isDirectory() ? "dir" : "file",
          bytes: stats.bytes,
          fileCount: stats.fileCount,
        });
        totalBytes += stats.bytes;
      }
    } catch {
      // 忽略读取异常
    }
  }
  items.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));

  const projects = listProjects(currentCwd);
  const orphans = projects.filter((p) => !p.isCurrent && p.cwd !== null && !p.cwdExists);
  const orphanBytes = orphans.reduce((sum, p) => sum + p.totalBytes, 0);

  return {
    homeDir,
    totalBytes,
    items,
    projectCount: projects.length,
    orphanCount: orphans.length,
    orphanBytes,
    warnThresholdBytes,
    exceedsThreshold: totalBytes >= warnThresholdBytes,
  };
}
