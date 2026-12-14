import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { parseYaml } from "../config/yaml.ts";
import type { ChangedFileEntry } from "./goal-verifier.ts";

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
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__DOUBLE_STAR__/g, ".*");
  return new RegExp(`^${escaped}(?:/|$)`);
}

/**
 * 检查工作区实际变更文件是否越界触碰了 Spec 声明的 forbidden_paths
 */
export function findForbiddenPathViolations(
  changedFiles: ChangedFileEntry[],
  forbiddenPaths: string[],
): string[] {
  if (forbiddenPaths.length === 0 || changedFiles.length === 0) return [];
  const matchers = forbiddenPaths
    .map((p) => p.trim())
    .filter(Boolean)
    .map((pattern) => ({ pattern, re: globToRegExp(pattern) }));

  const violations: string[] = [];
  for (const f of changedFiles) {
    const cleanPath = f.path.replace(/^\.\//, "");
    const hit = matchers.find((m) => m.re.test(cleanPath));
    if (hit) {
      violations.push(
        `越界修改了 Spec 禁止路径 \`${cleanPath}\`（命中规则 \`${hit.pattern}\`）`,
      );
    }
  }
  return violations;
}
