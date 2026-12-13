import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseYaml } from "../config/yaml.ts";

export interface SkillMeta {
  name: string;
  description: string;
  filePath: string;
  source: "builtin" | "global" | "project";
}

const BUILTIN_SKILLS_DIR = resolve(import.meta.dir, "../../skills");

/**
 * 解析 SKILL.md 顶部的 YAML Frontmatter（复用手写零依赖 parseYaml）：
 * ---
 * name: my-skill
 * description: 什么时候触发这个技能
 * ---
 */
export function parseSkillFrontmatter(raw: string): {
  name?: string;
  description?: string;
  body: string;
} {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { body: raw.trim() };
  }

  try {
    const meta = parseYaml(match[1]!);
    const name = typeof meta.name === "string" ? meta.name.trim() : undefined;
    const description =
      typeof meta.description === "string"
        ? meta.description.trim()
        : undefined;
    return { name, description, body: (match[2] ?? "").trim() };
  } catch {
    return { body: (match[2] ?? raw).trim() };
  }
}

/**
 * 自动发现可用 Skills（三层合并，同名时后者覆盖前者）：
 * 1. ForkAgent 内置 skills/<name>/SKILL.md
 * 2. 全局用户 ~/.forkagent/skills/<name>/SKILL.md
 * 3. 当前项目 <cwd>/skills/<name>/SKILL.md
 */
export function discoverSkills(
  cwd: string,
  options?: { includeGlobal?: boolean; includeBuiltin?: boolean },
): SkillMeta[] {
  const map = new Map<string, SkillMeta>();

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

      const skillFile =
        existsSync(join(skillDir, "SKILL.md"))
          ? join(skillDir, "SKILL.md")
          : existsSync(join(skillDir, "skill.md"))
            ? join(skillDir, "skill.md")
            : null;
      if (!skillFile) continue;

      try {
        const raw = readFileSync(skillFile, "utf-8");
        const parsed = parseSkillFrontmatter(raw);
        const name = parsed.name || entry;
        const description =
          parsed.description ||
          parsed.body
            .split(/\r?\n/)
            .find((l) => l.trim().length > 0)
            ?.replace(/^#+\s*/, "")
            .trim() ||
          "(无描述)";

        map.set(name, {
          name,
          description,
          filePath: resolve(skillFile),
          source,
        });
      } catch {
        // 忽略不可读文件
      }
    }
  };

  if (options?.includeBuiltin !== false) {
    scanRoot(BUILTIN_SKILLS_DIR, "builtin");
  }
  if (options?.includeGlobal !== false) {
    scanRoot(join(homedir(), ".forkagent", "skills"), "global");
  }

  const projectSkillsDir = resolve(cwd, "skills");
  if (projectSkillsDir !== BUILTIN_SKILLS_DIR) {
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
  if (skills.length === 0) return undefined;

  const lines = [
    "以下技能采用**渐进式披露**：此处仅提供触发索引，**当用户任务明显匹配某项技能时，先用 `read` 工具读取其 `SKILL.md` 完整步骤再执行**。",
    "",
  ];
  for (const s of skills) {
    lines.push(`- **${s.name}**: ${s.description} (\`${s.filePath}\`)`);
  }
  return lines.join("\n");
}
