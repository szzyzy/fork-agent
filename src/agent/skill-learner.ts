import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { completeText } from "../llm/complete.ts";
import type { LLMClient, Message } from "../llm/types.ts";
import type { SkillMeta } from "./skills.ts";

export interface LearnSkillOptions {
  client: LLMClient;
  fastModel: string;
  messages: Message[];
  cwd: string;
  scope: "project" | "global";
  topic?: string;
  existingSkills?: SkillMeta[];
  timeoutMs?: number;
}

export interface LearnSkillResult {
  name: string;
  description: string;
  filePath: string;
  updated: boolean;
  durationMs: number;
}

interface RawSkillDraft {
  name: string;
  description: string;
  allowed_tools?: string[];
  body: string;
}

/**
 * 将技能名规范化为 kebab-case（仅小写字母、数字、连字符）
 */
export function normalizeSkillName(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
  return cleaned || `learned-skill-${Date.now().toString(36)}`;
}

/**
 * 将会话历史浓缩为给小脑提炼的精简对话文本（跳过 system，截断过长工具输出）
 */
function buildTranscriptForLearner(messages: Message[]): string {
  const lines: string[] = [];
  const relevant = messages.filter((m) => m.role !== "system").slice(-20);

  for (const m of relevant) {
    if (m.role === "user") {
      lines.push(`[USER]\n${m.content.slice(0, 800)}`);
    } else if (m.role === "assistant") {
      const calls =
        m.toolCalls && m.toolCalls.length > 0
          ? ` (tools: ${m.toolCalls.map((c) => `${c.name}(${c.arguments.slice(0, 120)})`).join(", ")})`
          : "";
      lines.push(`[ASSISTANT${calls}]\n${m.content.slice(0, 800)}`);
    } else if (m.role === "tool") {
      lines.push(`[TOOL:${m.name}]\n${m.content.slice(0, 500)}`);
    }
  }

  return lines.join("\n\n").slice(-10_000);
}

/**
 * 容错提取小脑输出的 JSON 对象（兼容 ```json 代码块）
 */
function parseSkillDraftJson(raw: string): RawSkillDraft {
  const cleaned = raw
    .replace(/```json\s*/gi, "")
    .replace(/```/g, "")
    .trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error("小脑未能生成有效的 JSON Skill 草案，请稍后重试或补充主题。");
  }
  const parsed = JSON.parse(match[0]) as Partial<RawSkillDraft>;
  if (!parsed.description || !parsed.body) {
    throw new Error("生成的 Skill 草案缺少 description 或 body 字段。");
  }
  return {
    name: normalizeSkillName(String(parsed.name || "")),
    description: String(parsed.description).trim(),
    allowed_tools: Array.isArray(parsed.allowed_tools)
      ? parsed.allowed_tools.filter(
          (x): x is string => typeof x === "string" && x.trim() !== "",
        )
      : undefined,
    body: String(parsed.body).trim(),
  };
}

/**
 * 生成带标准 YAML Frontmatter 的 SKILL.md 文本
 */
export function renderSkillMarkdown(draft: RawSkillDraft): string {
  const safeDesc = draft.description.replace(/\r?\n/g, " ").trim();
  const frontmatterLines = [
    "---",
    `name: ${draft.name}`,
    `description: ${safeDesc}`,
  ];
  if (draft.allowed_tools && draft.allowed_tools.length > 0) {
    frontmatterLines.push(
      `allowed_tools: [${draft.allowed_tools.join(", ")}]`,
    );
  }
  frontmatterLines.push("---", "", draft.body.trim(), "");
  return frontmatterLines.join("\n");
}

/**
 * 核心入口：由小脑模型（fastModel）从当前会话分支提炼可复用的 SKILL.md。
 * 若同名 Skill 已存在，则读取旧版并与新经验增量融合，避免覆盖丢失已有步骤。
 */
export async function learnSkillFromSession(
  options: LearnSkillOptions,
): Promise<LearnSkillResult> {
  const start = performance.now();
  const transcript = buildTranscriptForLearner(options.messages);
  if (!transcript.trim()) {
    throw new Error("当前分支还没有对话内容，请先完成一次任务后再执行 /learn。");
  }

  const existingSummary =
    options.existingSkills && options.existingSkills.length > 0
      ? options.existingSkills
          .map((s) => `- ${s.name}: ${s.description}`)
          .join("\n")
      : "(无)";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 25_000);

  try {
    const { text } = await completeText({
      client: options.client,
      model: options.fastModel,
      systemPrompt: [
        "你是一位资深 Agent Skill 提炼专家。",
        "你的任务是从一段真实对话与工具执行记录中，提炼出一个**通用、去敏、可复用**的 SKILL.md 草案。",
        "要求：",
        "1. 严格只输出一个 JSON 对象，字段：name（简短英文 kebab-case，如 fix-bun-test）、description（一句话写清何时触发，中文）、allowed_tools（可选字符串数组，仅在需要限制工具时填写）、body（Markdown 正文，包含分步 SOP、关键命令与避坑提示）。",
        "2. 去除一次性的临时路径、敏感密钥、无意义闲聊，提炼可复用步骤。",
        "3. 如果本次经验是对已有某个技能的补充，请复用该已有技能的 name。",
      ].join("\n"),
      prompt: [
        options.topic ? `用户指定学习主题：${options.topic}\n` : "",
        `当前已有技能列表：\n${existingSummary}\n`,
        `本次会话记录：\n${transcript}`,
      ]
        .filter(Boolean)
        .join("\n"),
      temperature: 0.2,
      signal: controller.signal,
    });

    let draft = parseSkillDraftJson(text);

    const targetBaseDir =
      options.scope === "global"
        ? join(homedir(), ".forkagent", "skills")
        : resolve(options.cwd, "skills");
    const targetDir = join(targetBaseDir, draft.name);
    const targetFile = join(targetDir, "SKILL.md");
    const updated = existsSync(targetFile);

    // 若同名 Skill 已存在，执行增量融合，避免丢掉旧版有效步骤
    if (updated) {
      const oldContent = readFileSync(targetFile, "utf-8");
      const merged = await completeText({
        client: options.client,
        model: options.fastModel,
        systemPrompt: [
          "你是 Skill 融合专家。请将【旧版 SKILL.md】与【新提炼草案】合并为一份更完整、无重复、无冲突的 Skill JSON。",
          "保留旧版仍有效的步骤，吸收新草案的改进与避坑点。",
          "严格只输出 JSON：{ name, description, allowed_tools?, body }。",
        ].join("\n"),
        prompt: `【旧版 SKILL.md】\n${oldContent.slice(0, 6000)}\n\n【新提炼草案】\n${JSON.stringify(draft, null, 2)}`,
        temperature: 0.2,
        signal: controller.signal,
      });
      draft = {
        ...parseSkillDraftJson(merged.text),
        name: draft.name, // 保持原名一致
      };
    }

    mkdirSync(targetDir, { recursive: true });
    writeFileSync(targetFile, renderSkillMarkdown(draft), "utf-8");

    return {
      name: draft.name,
      description: draft.description,
      filePath: targetFile,
      updated,
      durationMs: Math.round(performance.now() - start),
    };
  } finally {
    clearTimeout(timer);
  }
}
