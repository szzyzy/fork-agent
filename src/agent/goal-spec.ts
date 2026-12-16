import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseYaml } from "../config/yaml.ts";
import { tryParseToolArgsObject } from "../tools/types.ts";
import type { ChangedFileEntry } from "./goal-verifier.ts";
import { defineHook, type ContextHook } from "./hooks.ts";

export interface GoalSpecContract {
  title: string;
  goal: string;
  verifyCmds: string[];
  maxRounds?: number;
  doneCriteria: string[];
  forbiddenPaths: string[];
  nonGoals: string[];
  sourcePath?: string;
}

function toStringList(value: unknown): string[] {
  if (typeof value === "string") {
    const t = value.trim();
    return t ? [t] : [];
  }
  if (Array.isArray(value)) {
    return value
      .filter((x): x is string => typeof x === "string")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

export interface GoalSpecSummary {
  relPath: string;
  absPath: string;
  title: string;
  verifyCount: number;
  doneCriteriaCount: number;
  forbiddenCount: number;
}

const SPEC_FRONTMATTER_KEYS = [
  "verify",
  "verify_cmds",
  "done_criteria",
  "dod",
  "forbidden_paths",
  "readonly_paths",
  "non_goals",
] as const;

/**
 * 严格判定一段 Markdown 文本是否为 Goal Spec 契约文件：
 * 必须包含 YAML Frontmatter 且至少声明 1 项契约字段（verify / done_criteria / forbidden_paths / non_goals），
 * 避免将普通 Markdown 文档误判为 Spec。
 */
export function isGoalSpecText(raw: string): boolean {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return false;
  try {
    const meta = parseYaml(match[1]!);
    return SPEC_FRONTMATTER_KEYS.some((key) => toStringList(meta[key]).length > 0);
  } catch {
    return false;
  }
}

/**
 * 扫描工作区 specs/*.md 与 .forkagent/specs/*.md，发现所有合法 Spec 契约文件（供插件感知层渐进披露）
 */
export function discoverGoalSpecs(
  cwd: string,
  maxItems = 10,
): GoalSpecSummary[] {
  const roots = [join(cwd, "specs"), join(cwd, ".forkagent", "specs")];
  const found: GoalSpecSummary[] = [];

  for (const dir of roots) {
    if (!existsSync(dir)) continue;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      if (found.length >= maxItems) return found;
      if (!name.endsWith(".md")) continue;
      const absPath = join(dir, name);
      try {
        const raw = readFileSync(absPath, "utf-8");
        if (!isGoalSpecText(raw)) continue;
        const spec = parseGoalSpecText(raw, absPath);
        found.push({
          relPath: relative(cwd, absPath).replace(/\\/g, "/"),
          absPath,
          title: spec.title,
          verifyCount: spec.verifyCmds.length,
          doneCriteriaCount: spec.doneCriteria.length,
          forbiddenCount: spec.forbiddenPaths.length,
        });
      } catch {
        // 忽略单个文件读取或解析异常
      }
    }
  }
  return found;
}

/**
 * 解析 Spec-First 契约文本（YAML Frontmatter + Markdown 正文）
 */
export function parseGoalSpecText(
  raw: string,
  sourcePath?: string,
): GoalSpecContract {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const meta = match ? parseYaml(match[1]!) : {};
  const body = (match ? match[2]! : raw).trim();

  const headingLine = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0)
    ?.replace(/^#+\s*/, "");
  const title =
    (typeof meta.title === "string" && meta.title.trim()) ||
    headingLine ||
    "未命名 Spec 目标";

  const verifyCmds = [
    ...toStringList(meta.verify),
    ...toStringList(meta.verify_cmds),
  ];
  const doneCriteria = [
    ...toStringList(meta.done_criteria),
    ...toStringList(meta.dod),
  ];
  const forbiddenPaths = [
    ...toStringList(meta.forbidden_paths),
    ...toStringList(meta.readonly_paths),
  ];
  const nonGoals = toStringList(meta.non_goals);
  const rawMaxRounds = Number(meta.max_rounds);
  const maxRounds =
    Number.isInteger(rawMaxRounds) && rawMaxRounds >= 1 && rawMaxRounds <= 100
      ? rawMaxRounds
      : undefined;

  const nonGoalsBlock =
    nonGoals.length > 0
      ? `\n\n## 非目标边界（禁止越界）\n${nonGoals.map((g) => `- ${g}`).join("\n")}`
      : "";
  const forbiddenBlock =
    forbiddenPaths.length > 0
      ? `\n\n## 禁止修改路径\n${forbiddenPaths.map((p) => `- \`${p}\``).join("\n")}`
      : "";
  const goal = `${body || title}${nonGoalsBlock}${forbiddenBlock}`.trim();

  return {
    title,
    goal,
    verifyCmds,
    maxRounds,
    doneCriteria,
    forbiddenPaths,
    nonGoals,
    sourcePath,
  };
}

/**
 * 从磁盘加载 Spec-First 契约文件（相对路径按 cwd 解析）
 */
export function loadGoalSpecFile(
  filePath: string,
  cwd: string,
): GoalSpecContract {
  const absPath = isAbsolute(filePath) ? filePath : resolve(cwd, filePath);
  if (!existsSync(absPath)) {
    throw new Error(`未找到 Spec 契约文件: ${filePath}`);
  }
  const raw = readFileSync(absPath, "utf-8");
  return parseGoalSpecText(raw, absPath);
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.trim().replace(/^\.\//, "");
  if (normalized.endsWith("/")) {
    const escaped = normalized.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^${escaped}`);
  }
  const escaped = normalized
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "__DOUBLE_STAR_SLASH__")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/__DOUBLE_STAR_SLASH__/g, "(?:.*/)?")
    .replace(/__DOUBLE_STAR__/g, ".*");
  return new RegExp(`^${escaped}(?:/|$)`);
}

/**
 * 判断相对/绝对路径是否命中 Spec `forbidden_paths` 禁改规则；命中时返回规则名，否则返回 null
 */
export function matchForbiddenPath(
  targetPath: string,
  forbiddenPaths: string[],
  cwd?: string,
): string | null {
  if (forbiddenPaths.length === 0 || !targetPath.trim()) return null;
  let cleanPath = targetPath.trim().replace(/\\/g, "/");
  if (cwd) {
    const abs = isAbsolute(cleanPath) ? resolve(cleanPath) : resolve(cwd, cleanPath);
    cleanPath = relative(resolve(cwd), abs).replace(/\\/g, "/");
  }
  cleanPath = cleanPath.replace(/^\.\//, "");
  for (const rawPattern of forbiddenPaths) {
    const pattern = rawPattern.trim();
    if (!pattern) continue;
    if (globToRegExp(pattern).test(cleanPath)) {
      return pattern;
    }
  }
  return null;
}

/**
 * GoalEngine 前置禁改护栏 Hook（L1 防线）：
 * 在 write / edit 真正写盘前 0ms 拦截对 Spec `forbidden_paths` 的修改，避免污染禁区文件后再浪费一整轮回退。
 */
export function createForbiddenPathsGuardHook(
  forbiddenPaths: string[],
  cwd: string,
): ContextHook {
  return defineHook({
    name: "goal-forbidden-paths-guard",
    description: "Spec forbidden_paths 写前实时硬拦截护栏",
    source: "runtime",
    beforeTool({ call }) {
      if (call.name !== "write" && call.name !== "edit") return;
      const parsed = tryParseToolArgsObject(call.arguments);
      if (!parsed) return;
      const rawPath =
        typeof parsed.path === "string"
          ? parsed.path
          : typeof parsed.file_path === "string"
            ? parsed.file_path
            : "";
      const hitRule = matchForbiddenPath(rawPath, forbiddenPaths, cwd);
      if (hitRule) {
        return {
          block: true,
          reason: `⛔ [Spec 禁改边界拦截] 契约禁止修改路径 "${rawPath}"（命中 forbidden_paths 规则 "${hitRule}"）。请保持该文件不变，仅在允许范围内完成目标。`,
        };
      }
    },
  });
}

/**
 * 检查工作区实际变更文件是否越界触碰了 Spec 声明的 forbidden_paths（L2 兜底防线，覆盖 bash 间接改动）
 */
export function findForbiddenPathViolations(
  changedFiles: ChangedFileEntry[],
  forbiddenPaths: string[],
): string[] {
  if (forbiddenPaths.length === 0 || changedFiles.length === 0) return [];
  const violations: string[] = [];
  for (const f of changedFiles) {
    const cleanPath = f.path.replace(/^\.\//, "");
    const hit = matchForbiddenPath(cleanPath, forbiddenPaths);
    if (hit) {
      violations.push(
        `越界修改了 Spec 禁止路径 \`${cleanPath}\`（命中规则 \`${hit}\`）`,
      );
    }
  }
  return violations;
}
