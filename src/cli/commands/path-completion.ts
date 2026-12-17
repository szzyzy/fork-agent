import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { CommandCompletionCandidate } from "../../command/tree.ts";
import type { CompletionCandidate, CompletionResult } from "./types.ts";

const IGNORED_PATH_NAMES = new Set(["node_modules", ".git", ".DS_Store"]);
export const PATH_AWARE_TOOLS = new Set(["write", "edit", "read", "glob", "grep"]);
const IGNORED_AT_FILE_DIRS = new Set([
  "node_modules",
  ".git",
  ".forkagent",
  "dist",
  "build",
  "coverage",
  ".next",
  ".turbo",
]);
const WORKSPACE_FILE_CACHE_TTL_MS = 5_000;
const MAX_WORKSPACE_FILES_SCAN = 1000;

interface WorkspacePathEntry {
  rel: string;
  isDir: boolean;
}

let workspacePathCache: {
  cwd: string;
  ts: number;
  entries: WorkspacePathEntry[];
} | null = null;

/** 主动失效工作区路径扫描缓存（工具改写文件后调用，确保新建文件立即可被 @ 补全） */
export function invalidateWorkspacePathCache(): void {
  workspacePathCache = null;
}

/** 扫描当前工作区目录与文件列表（带 5s TTL 缓存与上限保护） */
export function getCachedWorkspacePaths(cwd: string): WorkspacePathEntry[] {
  const now = Date.now();
  if (
    workspacePathCache &&
    workspacePathCache.cwd === cwd &&
    now - workspacePathCache.ts < WORKSPACE_FILE_CACHE_TTL_MS
  ) {
    return workspacePathCache.entries;
  }
  const entries: WorkspacePathEntry[] = [];
  const walk = (dir: string, relPrefix: string, depth: number): void => {
    if (depth > 5 || entries.length >= MAX_WORKSPACE_FILES_SCAN) return;
    let items;
    try {
      items = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (entries.length >= MAX_WORKSPACE_FILES_SCAN) break;
      if (IGNORED_AT_FILE_DIRS.has(item.name) || item.name === ".DS_Store") {
        continue;
      }
      const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        entries.push({ rel: `${rel}/`, isDir: true });
        walk(join(dir, item.name), rel, depth + 1);
      } else if (item.isFile()) {
        entries.push({ rel, isDir: false });
      }
    }
  };
  walk(cwd, "", 0);
  entries.sort((a, b) => a.rel.localeCompare(b.rel));
  workspacePathCache = { cwd, ts: now, entries };
  return entries;
}

/** 扫描当前工作区文件列表（兼容旧调用方） */
export function getCachedWorkspaceFiles(cwd: string): string[] {
  return getCachedWorkspacePaths(cwd)
    .filter((e) => !e.isDir)
    .map((e) => e.rel);
}

function isSubsequenceMatch(needle: string, haystack: string): boolean {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] === needle[ni]) ni++;
  }
  return ni === needle.length;
}

function scorePathMatch(relLower: string, queryLower: string): number {
  if (!queryLower) return 10;
  const trimmed = relLower.endsWith("/") ? relLower.slice(0, -1) : relLower;
  const base = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  if (base.startsWith(queryLower)) return 40;
  if (relLower.startsWith(queryLower)) return 30;
  if (base.includes(queryLower)) return 25;
  if (relLower.includes(queryLower)) return 20;
  if (isSubsequenceMatch(queryLower, base)) return 15;
  if (isSubsequenceMatch(queryLower, relLower)) return 10;
  return 0;
}

/** 根据输入片段从工作区目录与文件中生成智能排序补全候选（支持隐藏项与跳字模糊） */
export function buildWorkspacePathCandidates(
  cwd: string,
  query: string,
  opts?: {
    prefix?: string;
    suffix?: string;
    dirSuffix?: string;
    limit?: number;
  },
): CommandCompletionCandidate[] {
  const normalizedQuery = query.trim().replace(/^\.\//, "").toLowerCase();
  const wantsHidden =
    normalizedQuery.startsWith(".") || normalizedQuery.includes("/.");
  const prefix = opts?.prefix ?? "";
  const suffix = opts?.suffix ?? "";
  const dirSuffix = opts?.dirSuffix ?? suffix;
  const limit = opts?.limit ?? 15;

  const entries = getCachedWorkspacePaths(cwd);
  const scored: Array<{ entry: WorkspacePathEntry; score: number }> = [];
  for (const e of entries) {
    const isHidden = e.rel.startsWith(".") || e.rel.includes("/.");
    if (isHidden && !wantsHidden) continue;
    const lower = e.rel.toLowerCase();
    // 当用户输入以 `/` 结尾（如 `src/`）时，优先展示该目录的直接子项，避免深层文件淹没当前层
    if (normalizedQuery.endsWith("/")) {
      if (!lower.startsWith(normalizedQuery) || lower === normalizedQuery) {
        continue;
      }
      const restPath = lower.slice(normalizedQuery.length);
      const isDirectChild = !restPath.replace(/\/$/, "").includes("/");
      scored.push({ entry: e, score: isDirectChild ? 50 : 20 });
      continue;
    }
    const score = scorePathMatch(lower, normalizedQuery);
    if (score > 0) {
      scored.push({ entry: e, score });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.entry.rel.length !== b.entry.rel.length) {
      return a.entry.rel.length - b.entry.rel.length;
    }
    return a.entry.rel.localeCompare(b.entry.rel);
  });

  return scored.slice(0, limit).map(({ entry: e }) => {
    const end = e.isDir ? dirSuffix : suffix;
    const val = `${prefix}${e.rel}${end}`;
    return {
      value: val,
      label: val,
      desc: e.isDir ? "📁 目录" : "📄 文件",
      submitOnEnter: false,
    };
  });
}
const IMAGE_EXT_REGEX = /\.(png|jpe?g|webp|gif)$/i;

/**
 * 纯函数：基于当前输入路径片段扫描文件系统，生成带 📁/📄/🖼 图标的路径补全候选
 */
export function computePathCompletions(
  token: string,
  cwd: string,
): CompletionResult {
  const lastSlash = token.lastIndexOf("/");
  if (lastSlash < 0) {
    return { completions: [], substring: token, candidates: [] };
  }

  const rawDirPart = token.slice(0, lastSlash + 1);
  const namePrefix = token.slice(lastSlash + 1);
  const showHidden = namePrefix.startsWith(".");

  let fsDir: string;
  if (rawDirPart === "~/") {
    fsDir = homedir();
  } else if (rawDirPart.startsWith("~/")) {
    fsDir = join(homedir(), rawDirPart.slice(2));
  } else {
    fsDir = resolve(cwd, rawDirPart);
  }

  if (!existsSync(fsDir)) {
    return { completions: [], substring: token, candidates: [] };
  }

  try {
    const entries = readdirSync(fsDir, { withFileTypes: true });
    const lowerPrefix = namePrefix.toLowerCase();
    const matched = entries
      .filter((ent) => {
        if (!showHidden && ent.name.startsWith(".")) return false;
        if (IGNORED_PATH_NAMES.has(ent.name)) return false;
        return ent.name.toLowerCase().startsWith(lowerPrefix);
      })
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .slice(0, 40);

    const candidates: CompletionCandidate[] = matched.map((ent) => {
      const isDir = ent.isDirectory();
      const value = `${rawDirPart}${ent.name}${isDir ? "/" : " "}`;
      const icon = isDir
        ? "📁"
        : IMAGE_EXT_REGEX.test(ent.name)
          ? "🖼"
          : "📄";
      let desc = isDir ? "目录" : "文件";
      if (!isDir) {
        try {
          const st = statSync(join(fsDir, ent.name));
          const kb =
            st.size < 1024
              ? `${st.size} B`
              : `${(st.size / 1024).toFixed(1)} KB`;
          desc = IMAGE_EXT_REGEX.test(ent.name) ? `图片 · ${kb}` : kb;
        } catch {
          // 忽略
        }
      }
      return {
        value,
        label: `${icon} ${ent.name}${isDir ? "/" : ""}`,
        desc,
        submitOnEnter: false,
      };
    });

    return {
      completions: candidates.map((c) => c.value),
      substring: token,
      candidates,
    };
  } catch {
    return { completions: [], substring: token, candidates: [] };
  }
}
