import { existsSync, readdirSync, readFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { getBuiltinAssetsRoot } from "../embedded-assets.ts";

export interface SystemPromptContext {
  cwd: string;
  os?: string;
  agentsMd?: string;
  skillsIndex?: string;
  extraInstructions?: string;
  /** 可选：来自 ~/.forkagent/USER.md 的全局用户画像块（静态注入，保 Prompt Cache） */
  userProfile?: string;
  /** 预设名称（如 "coding" / "research" / "review"）或自定义 .md 路径 */
  prompt?: string;
}

export interface PromptProfileInfo {
  name: string;
  filePath: string;
  summary: string;
  source: "project" | "builtin";
}

export const DEFAULT_PROMPT_PROFILE = "coding";

/** ForkAgent 内置 prompts/ 目录（兼容源码模式与单文件二进制内嵌解包目录） */
function getBuiltinPromptsDir(): string {
  return join(getBuiltinAssetsRoot(), "prompts");
}

const FALLBACK_TEMPLATE = `# 角色

你是 **ForkAgent**，一个运行在终端里的务实 Coding Agent。

# 运行环境

- 工作目录 (cwd): {{cwd}}
- 操作系统: {{os}}
{{#if extra_instructions}}

# 附加指令

{{extra_instructions}}
{{/if}}`;

/**
 * 零依赖轻量模板渲染器（面向 Markdown Prompt 模板）：
 * 1. 条件块：{{#if key}}...{{/if}}（vars[key] 非空时保留，否则移除）
 * 2. 变量插值：{{key}}
 */
export function renderTemplate(
  template: string,
  vars: Record<string, string | undefined>,
): string {
  const withConditionals = template.replace(
    /\{\{#if\s+([a-zA-Z0-9_]+)\s*\}\}([\s\S]*?)\{\{\/if\}\}/g,
    (_match, key: string, body: string) => {
      const val = vars[key]?.trim();
      return val ? body : "";
    },
  );

  const rendered = withConditionals.replace(
    /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g,
    (_match, key: string) => vars[key] ?? "",
  );

  return rendered.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * 解析 Prompt 预设名或文件路径：
 * - 若传入包含 "/" 或以 ".md" 结尾 -> 视为路径（优先按 cwd 解析，其次按内置目录解析）
 * - 若传入预设名（如 "review"）-> 优先查 <cwd>/prompts/review.md，再回退内置 prompts/review.md
 */
export function resolvePromptTemplatePath(
  cwd: string,
  promptSpec?: string,
): { name: string; filePath: string } {
  const spec = (promptSpec || DEFAULT_PROMPT_PROFILE).trim();
  const isPathLike = spec.includes("/") || spec.endsWith(".md");

  if (isPathLike) {
    const byCwd = resolve(cwd, spec);
    const name = basename(spec, extname(spec));
    if (existsSync(byCwd)) return { name, filePath: byCwd };
    const byBuiltin = resolve(getBuiltinPromptsDir(), basename(spec));
    if (existsSync(byBuiltin)) return { name, filePath: byBuiltin };
    return { name, filePath: byCwd };
  }

  const projectCandidate = join(cwd, "prompts", `${spec}.md`);
  if (existsSync(projectCandidate)) {
    return { name: spec, filePath: projectCandidate };
  }

  const builtinCandidate = join(getBuiltinPromptsDir(), `${spec}.md`);
  return { name: spec, filePath: builtinCandidate };
}

/**
 * 扫描所有可用 Prompt 预设（合并项目级 prompts/*.md 与内置 prompts/*.md，同名时项目级覆盖内置）
 */
export function listPromptProfiles(cwd: string): PromptProfileInfo[] {
  const map = new Map<string, PromptProfileInfo>();

  const scanDir = (dir: string, source: "project" | "builtin") => {
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".md")) continue;
      const name = file.slice(0, -3);
      const filePath = join(dir, file);
      const firstLine =
        readFileSync(filePath, "utf-8")
          .split(/\r?\n/)
          .find((l) => l.trim().length > 0)
          ?.replace(/^#+\s*/, "")
          .trim() || "(无标题)";
      map.set(name, { name, filePath, summary: firstLine, source });
    }
  };

  const builtinDir = getBuiltinPromptsDir();
  scanDir(builtinDir, "builtin");
  const projectPromptsDir = join(cwd, "prompts");
  if (resolve(projectPromptsDir) !== resolve(builtinDir)) {
    scanDir(projectPromptsDir, "project");
  }

  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 从 Markdown 模板文件读取并渲染最终 System Prompt
 */
export function buildSystemPrompt(ctx: SystemPromptContext): string {
  const { filePath } = resolvePromptTemplatePath(ctx.cwd, ctx.prompt);
  const template = existsSync(filePath)
    ? readFileSync(filePath, "utf-8")
    : FALLBACK_TEMPLATE;

  const base = renderTemplate(template, {
    cwd: ctx.cwd,
    os: ctx.os ?? `${platform()} (${arch()})`,
    agents_md: ctx.agentsMd?.trim() || undefined,
    skills_index: ctx.skillsIndex?.trim() || undefined,
    extra_instructions: ctx.extraInstructions?.trim() || undefined,
  });
  const profileBlock = ctx.userProfile?.trim();
  return profileBlock ? `${base}\n\n${profileBlock}` : base;
}
