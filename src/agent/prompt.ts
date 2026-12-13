import { existsSync, readFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { resolve } from "node:path";

export interface SystemPromptContext {
  cwd: string;
  os?: string;
  extraInstructions?: string;
  /** Markdown 模板文件路径（默认 prompts/system.md） */
  templatePath?: string;
}

export const DEFAULT_PROMPT_TEMPLATE_FILE = "prompts/system.md";

/** ForkAgent 自身内置的 prompts/system.md 绝对路径（在其他目录运行时自动回退到这里） */
const BUILTIN_PROMPT_TEMPLATE_PATH = resolve(
  import.meta.dir,
  "../../prompts/system.md",
);

/** 当外部模板文件不存在时的兜底 Markdown 模板 */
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
 * 1. 支持条件块：{{#if key}}...{{/if}}（当 vars[key] 非空时保留块内容，否则整体移除）
 * 2. 支持变量插值：{{key}}
 */
export function renderTemplate(
  template: string,
  vars: Record<string, string | undefined>,
): string {
  // 先处理 {{#if key}}...{{/if}} 条件块
  const withConditionals = template.replace(
    /\{\{#if\s+([a-zA-Z0-9_]+)\s*\}\}([\s\S]*?)\{\{\/if\}\}/g,
    (_match, key: string, body: string) => {
      const val = vars[key]?.trim();
      return val ? body : "";
    },
  );

  // 再替换 {{key}} 变量占位符
  const rendered = withConditionals.replace(
    /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g,
    (_match, key: string) => vars[key] ?? "",
  );

  // 清理多余连续空行，保持 Markdown 整洁
  return rendered.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * 解析 Markdown Prompt 模板文件路径：
 * 1. 若显式指定 templatePath -> 按 cwd 解析
 * 2. 优先查找当前项目目录下的 prompts/system.md（允许项目级覆盖）
 * 3. 回退到 ForkAgent 内置的 prompts/system.md
 */
export function resolvePromptTemplatePath(
  cwd: string,
  templatePath?: string,
): string {
  if (templatePath) {
    const explicit = resolve(cwd, templatePath);
    if (existsSync(explicit)) return explicit;
  }
  const projectLocal = resolve(cwd, DEFAULT_PROMPT_TEMPLATE_FILE);
  if (existsSync(projectLocal)) return projectLocal;
  return BUILTIN_PROMPT_TEMPLATE_PATH;
}

/**
 * 从 Markdown 模板文件读取并渲染最终 System Prompt：
 * 静态指令段落位于文件前半部分（利于 Prompt Cache），动态变量 {{cwd}}/{{os}} 置于末尾。
 */
export function buildSystemPrompt(ctx: SystemPromptContext): string {
  const absPath = resolvePromptTemplatePath(ctx.cwd, ctx.templatePath);
  const template = existsSync(absPath)
    ? readFileSync(absPath, "utf-8")
    : FALLBACK_TEMPLATE;

  return renderTemplate(template, {
    cwd: ctx.cwd,
    os: ctx.os ?? `${platform()} (${arch()})`,
    extra_instructions: ctx.extraInstructions?.trim() || undefined,
  });
}
