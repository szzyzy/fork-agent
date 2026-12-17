import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parseYaml } from "../config/yaml.ts";
import { getBuiltinAssetsRoot } from "../embedded-assets.ts";

export interface SkillMeta {
  name: string;
  description: string;
  filePath: string;
  /** Skill 根目录，便于模型引用 scripts/、references/、assets/ 等附带资源 */
  dirPath: string;
  /** 技能目录下附带的资源相对路径（scripts/、references/、assets/） */
  resources: string[];
  /** 可选：Frontmatter 中声明的允许工具白名单（软约束提示） */
  allowedTools?: string[];
  /** 可选：Goal 自治模式默认硬验收命令（如 "bun test"） */
  verify?: string;
  /** 可选：Goal 自治模式默认最大接力轮数 */
  maxRounds?: number;
  /** 可选：Goal 自治模式软验收完成判定清单（DoD，由小脑模型核对） */
  doneCriteria?: string[];
  /** 可选：该技能推荐的默认执行范式（如 "plan-execute" | "reflexion" | "workflow"） */
  pattern?: string;
  /** 可选：仅允许用户显式调用（/skill、/技能名、$技能名），不进入默认索引与小脑自动路由 */
  disableModelInvocation?: boolean;
  /** 可选：是否经过验证准入（verified: true） */
  verified?: boolean;
  /** 可选：置信度评分（默认 1.0，范围 0.1~2.0；证伪衰减低于 0.35 时自动移出默认索引） */
  confidence?: number;
  /** 可选：正向命中次数 / 证伪次数 */
  hits?: number;
  fails?: number;
  source: "builtin" | "global" | "project";
}

export const MIN_SKILL_INDEX_CONFIDENCE = 0.35;

function getBuiltinSkillsDir(): string {
  return join(getBuiltinAssetsRoot(), "skills");
}
const RESOURCE_SUBDIRS = ["scripts", "references", "assets"];
const MAX_LISTED_RESOURCES = 20;

/**
 * 解析 SKILL.md 顶部的 YAML Frontmatter（复用手写零依赖 parseYaml）：
 * ---
 * name: my-skill
 * description: 什么时候触发这个技能
 * allowed_tools: [read, bash]
 * ---
 */
export function parseSkillFrontmatter(raw: string): {
  name?: string;
  description?: string;
  allowedTools?: string[];
  verify?: string;
  maxRounds?: number;
  doneCriteria?: string[];
  pattern?: string;
  disableModelInvocation?: boolean;
  verified?: boolean;
  confidence?: number;
  hits?: number;
  fails?: number;
  body: string;
} {
  // 剥离 Windows 编辑器可能写入的 UTF-8 BOM，避免首行 --- 匹配失败
  const cleanRaw = raw.replace(/^\uFEFF/, "");
  const match = cleanRaw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { body: cleanRaw.trim() };
  }

  try {
    const meta = parseYaml(match[1]!);
    const name = typeof meta.name === "string" ? meta.name.trim() : undefined;
    const description =
      typeof meta.description === "string"
        ? meta.description.trim()
        : undefined;

    const rawAllowed = meta.allowed_tools ?? meta["allowed-tools"];
    const allowedTools = Array.isArray(rawAllowed)
      ? rawAllowed
          .filter((x): x is string => typeof x === "string" && x.trim() !== "")
          .map((x) => x.trim())
      : undefined;

    const verify =
      typeof meta.verify === "string" && meta.verify.trim() !== ""
        ? meta.verify.trim()
        : undefined;

    const rawMaxRounds = meta.max_rounds ?? meta["max-rounds"];
    const maxRounds =
      typeof rawMaxRounds === "number" &&
      Number.isFinite(rawMaxRounds) &&
      rawMaxRounds >= 1
        ? Math.floor(rawMaxRounds)
        : undefined;

    const rawCriteria = meta.done_criteria ?? meta["done-criteria"];
    const doneCriteria = Array.isArray(rawCriteria)
      ? rawCriteria
          .filter((x): x is string => typeof x === "string" && x.trim() !== "")
          .map((x) => x.trim())
      : undefined;

    const pattern =
      typeof meta.pattern === "string" && meta.pattern.trim() !== ""
        ? meta.pattern.trim().toLowerCase()
        : undefined;

    const rawDisableModel =
      meta.disable_model_invocation ?? meta["disable-model-invocation"];
    const disableModelInvocation =
      typeof rawDisableModel === "boolean" ? rawDisableModel : undefined;

    const verified =
      typeof meta.verified === "boolean" ? meta.verified : undefined;
    const confidence =
      typeof meta.confidence === "number" && Number.isFinite(meta.confidence)
        ? Number(Math.max(0.1, Math.min(2.0, meta.confidence)).toFixed(2))
        : undefined;
    const hits =
      typeof meta.hits === "number" && Number.isFinite(meta.hits) && meta.hits >= 0
        ? Math.floor(meta.hits)
        : undefined;
    const fails =
      typeof meta.fails === "number" && Number.isFinite(meta.fails) && meta.fails >= 0
        ? Math.floor(meta.fails)
        : undefined;

    return {
      name,
      description,
      allowedTools:
        allowedTools && allowedTools.length > 0 ? allowedTools : undefined,
      verify,
      maxRounds,
      doneCriteria:
        doneCriteria && doneCriteria.length > 0 ? doneCriteria : undefined,
      pattern,
      disableModelInvocation,
      verified,
      confidence,
      hits,
      fails,
      body: (match[2] ?? "").trim(),
    };
  } catch {
    return { body: (match[2] ?? raw).trim() };
  }
}

/**
 * 扫描技能目录下的附带资源（scripts/、references/、assets/，最多 2 层、20 个文件）
 */
function listSkillResources(skillDir: string): string[] {
  const found: string[] = [];

  const walk = (dir: string, depth: number) => {
    if (depth > 2 || found.length >= MAX_LISTED_RESOURCES) return;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= MAX_LISTED_RESOURCES) break;
      if (entry.startsWith(".")) continue;
      const full = join(dir, entry);
      try {
        const st = statSync(full);
        if (st.isDirectory()) {
          walk(full, depth + 1);
        } else if (st.isFile()) {
          found.push(relative(skillDir, full).replace(/\\/g, "/"));
        }
      } catch {
        // 忽略不可读项
      }
    }
  };

  for (const sub of RESOURCE_SUBDIRS) {
    const subDir = join(skillDir, sub);
    if (existsSync(subDir)) {
      walk(subDir, 1);
    }
  }

  return found;
}

/**
 * 自动发现可用 Skills（三层合并，同名时后者覆盖前者，并支持 disabled 列表屏蔽）：
 * 1. ForkAgent 内置 skills/<name>/SKILL.md
 * 2. 全局用户 ~/.forkagent/skills/<name>/SKILL.md
 * 3. 当前项目 <cwd>/skills/<name>/SKILL.md
 */
export function discoverSkills(
  cwd: string,
  options?: {
    includeGlobal?: boolean;
    includeBuiltin?: boolean;
    disabled?: string[];
    /** 额外外部技能根目录（支持 ~ 展开与软链，如 ~/.agents/skills/tools） */
    extraDirs?: string[];
  },
): SkillMeta[] {
  const map = new Map<string, SkillMeta>();
  const disabledSet = new Set(
    (options?.disabled ?? []).map((n) => n.trim().toLowerCase()),
  );

  const scanRoot = (rootDir: string, source: SkillMeta["source"]) => {
    if (!existsSync(rootDir)) return;
    let entries: string[];
    try {
      entries = readdirSync(rootDir);
    } catch {
      return;
    }

    for (const entry of entries) {
      const skillDir = join(rootDir, entry);
      try {
        if (!statSync(skillDir).isDirectory()) continue;
      } catch {
        continue;
      }

      const skillFile = existsSync(join(skillDir, "SKILL.md"))
        ? join(skillDir, "SKILL.md")
        : existsSync(join(skillDir, "skill.md"))
          ? join(skillDir, "skill.md")
          : null;
      if (!skillFile) continue;

      try {
        const raw = readFileSync(skillFile, "utf-8");
        const parsed = parseSkillFrontmatter(raw);
        const name = parsed.name || entry;
        if (disabledSet.has(name.toLowerCase())) {
          map.delete(name);
          continue;
        }

        const description =
          parsed.description ||
          parsed.body
            .split(/\r?\n/)
            .find((l) => l.trim().length > 0)
            ?.replace(/^#+\s*/, "")
            .trim() ||
          "(无描述)";

        const absFile = resolve(skillFile);
        const absDir = dirname(absFile);

        map.set(name, {
          name,
          description,
          filePath: absFile,
          dirPath: absDir,
          resources: listSkillResources(absDir),
          allowedTools: parsed.allowedTools,
          verify: parsed.verify,
          maxRounds: parsed.maxRounds,
          doneCriteria: parsed.doneCriteria,
          pattern: parsed.pattern,
          disableModelInvocation: parsed.disableModelInvocation,
          verified: parsed.verified,
          confidence: parsed.confidence,
          hits: parsed.hits,
          fails: parsed.fails,
          source,
        });
      } catch {
        // 忽略不可读文件
      }
    }
  };

  const builtinDir = getBuiltinSkillsDir();
  if (options?.includeBuiltin !== false) {
    scanRoot(builtinDir, "builtin");
  }
  for (const rawDir of options?.extraDirs ?? []) {
    const trimmed = rawDir.trim();
    if (!trimmed) continue;
    const expanded =
      trimmed === "~"
        ? homedir()
        : trimmed.startsWith("~/")
          ? join(homedir(), trimmed.slice(2))
          : resolve(cwd, trimmed);
    scanRoot(expanded, "global");
  }
  if (options?.includeGlobal !== false) {
    scanRoot(join(homedir(), ".forkagent", "skills"), "global");
  }

  const projectSkillsDir = resolve(cwd, "skills");
  if (projectSkillsDir !== resolve(builtinDir)) {
    scanRoot(projectSkillsDir, "project");
  }

  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 渐进式披露（Progressive Disclosure）：
 * 启动时只把极轻量的「技能名 + 触发描述 + 文件路径」注入 System Prompt，
 * 绝不把所有 SKILL.md 正文全塞进上下文；任务命中时模型按需用 read 读取对应 SKILL.md 再执行。
 */
export function formatSkillsIndex(skills: SkillMeta[]): string | undefined {
  const eligible = skills.filter(
    (s) =>
      !s.disableModelInvocation &&
      (s.confidence ?? 1.0) >= MIN_SKILL_INDEX_CONFIDENCE,
  );
  if (eligible.length === 0) return undefined;

  const lines = [
    "以下技能采用**渐进式披露**：此处仅提供触发索引，**当用户任务明显匹配某项技能时，先用 `read` 工具读取其 `SKILL.md` 完整步骤再执行**。",
    "",
  ];
  for (const s of eligible) {
    const verifiedMark = s.verified ? " ✓" : "";
    lines.push(`- **${s.name}**${verifiedMark}: ${s.description} (\`${s.filePath}\`)`);
  }
  return lines.join("\n");
}
