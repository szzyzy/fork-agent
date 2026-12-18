import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** 永远不纳入快照的目录/文件（与具体仓库无关的绝对排除项） */
export const ALWAYS_EXCLUDED = [
  ".git",
  ".forkagent",
  "node_modules",
  ".DS_Store",
];

/** 默认敏感文件排除项（避免密钥被写进快照目录，与 redactor.ts 对齐） */
export const DEFAULT_SENSITIVE_EXCLUDES = [
  "*.pem",
  "*.key",
  ".env",
  ".env.*",
  "forkagent.local.yml",
  "id_rsa",
  "id_ed25519",
  "credentials.json",
];

/** 工作区扫描上限：超过则拒绝快照，避免 fs 后端在超大目录上卡死 */
export const MAX_TRACKED_FILES = 50_000;

export function sha1(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

export function sha1File(filePath: string): string {
  return createHash("sha1").update(readFileSync(filePath)).digest("hex");
}

/** 把 glob 简化为正则（仅支持 * / ** / ? 三种通配，足够覆盖 exclude 配置） */
export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/**
 * 预编译 exclude 规则匹配器：
 * 扫描前一次性编译所有 glob 正则，避免遍历 5 万文件时重复构造数十万次 RegExp。
 */
export function compileExcludeMatcher(
  excludes: string[],
): (relPath: string) => boolean {
  const dirRules: string[] = [];
  const exactRules = new Set<string>();
  const regexRules: RegExp[] = [];

  for (const raw of excludes) {
    const pattern = raw.trim();
    if (!pattern) continue;
    if (pattern.endsWith("/")) {
      dirRules.push(pattern.slice(0, -1));
      continue;
    }
    exactRules.add(pattern);
    regexRules.push(globToRegExp(pattern));
  }

  return (relPath: string): boolean => {
    const normalized = relPath.split(sep).join("/");
    for (const dir of dirRules) {
      if (
        normalized === dir ||
        normalized.startsWith(`${dir}/`) ||
        normalized.includes(`/${dir}/`)
      ) {
        return true;
      }
    }
    if (exactRules.has(normalized)) return true;
    const base = normalized.slice(normalized.lastIndexOf("/") + 1);
    for (const re of regexRules) {
      if (re.test(normalized) || re.test(base)) return true;
    }
    return false;
  };
}

/**
 * 判断相对路径是否被 exclude 规则命中。
 * - 以 `/` 结尾表示目录（匹配其下所有内容）
 * - 其余按 glob 匹配文件名或完整相对路径
 */
export function isExcludedPath(relPath: string, excludes: string[]): boolean {
  return compileExcludeMatcher(excludes)(relPath);
}

/** 转换成 git pathspec 的 exclude 魔法串，供 `git add` 精确排除敏感文件 */
export function buildGitExcludePathspec(excludes: string[]): string[] {
  const specs: string[] = [];
  for (const raw of excludes) {
    const pattern = raw.trim();
    if (!pattern) continue;
    if (pattern.endsWith("/")) {
      const dir = pattern.slice(0, -1);
      specs.push(`:(exclude,glob)**/${dir}/**`);
      continue;
    }
    specs.push(`:(exclude,glob)**/${pattern}`);
    specs.push(`:(exclude,glob)${pattern}`);
  }
  return specs;
}

export interface ScannedFile {
  /** 相对工作区根的 posix 风格路径 */
  rel: string;
  size: number;
  mtimeMs: number;
}

/** 递归扫描工作区（跳过隐藏排除项与 exclude 规则；预编译正则零重复编译，不读取文件内容） */
export function scanWorkspace(root: string, excludes: string[]): ScannedFile[] {
  const out: ScannedFile[] = [];
  const isExcluded = compileExcludeMatcher(excludes);
  const walk = (dir: string): void => {
    let entries: ReturnType<typeof readdirSync>;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = join(dir, String(entry.name));
      const rel = relative(root, abs).split(sep).join("/");
      if (isExcluded(rel)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(abs);
        if (out.length > MAX_TRACKED_FILES) return;
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const st = statSync(abs);
        out.push({ rel, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // 文件在扫描瞬间被删除：忽略
      }
      if (out.length > MAX_TRACKED_FILES) return;
    }
  };
  walk(root);
  return out;
}

/** 用「路径 + 大小 + mtime」构造轻量工作区指纹（毫秒级，用于惰性去重探测） */
export function fingerprintFiles(files: ScannedFile[]): string {
  const lines = files
    .map((f) => `${f.rel}\u0001${f.size}\u0001${Math.round(f.mtimeMs)}`)
    .sort();
  return sha1(lines.join("\n"));
}
