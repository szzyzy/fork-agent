import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { completeText } from "../llm/complete.ts";
import { resolveHealthyFastModel } from "../llm/health.ts";
import type { LLMClient, Message } from "../llm/types.ts";
import { parseSkillFrontmatter, type SkillMeta } from "./skills.ts";

export interface LearnSkillOptions {
  client: LLMClient;
  fastModel: string;
  /** 可选：小脑硬故障时的兜底主大脑模型 */
  fallbackModel?: string;
  messages: Message[];
  cwd: string;
  scope: "project" | "global";
  /** 可选：显式指定要更新的已有技能名（对应 /learn -u <name>） */
  targetSkill?: string;
  /** 可选：当前会话分支正在激活的技能名（引导小脑优先增量更新而非重复造新技能） */
  activeSkillNames?: string[];
  topic?: string;
  existingSkills?: SkillMeta[];
  /** 是否强制跳过验证准入门禁（对应 /learn --force） */
  force?: boolean;
  /** 可选：显式覆盖验证准入状态 */
  verified?: boolean;
  timeoutMs?: number;
}

export interface LearnReadinessResult {
  ready: boolean;
  verified: boolean;
  reason?: string;
}

export interface LearnSkillResult {
  name: string;
  description: string;
  filePath: string;
  updated: boolean;
  verified: boolean;
  changeSummary?: string;
  durationMs: number;
}

interface RawSkillDraft {
  name: string;
  description: string;
  allowed_tools?: string[];
  verified?: boolean;
  confidence?: number;
  body: string;
  change_summary?: string;
}

const TOOL_ERROR_PREFIX_RE =
  /^(错误:|Error:|安全护栏|exit_code=[1-9]\d*|FAILED\b|✗)/i;

/**
 * 验证准入阀门（正向增强回路准入门禁）：
 * 检查当前会话尾部工具执行状态——若末尾仍停留在未修复的工具报错上，阻止把未验证的“半成品补丁”沉淀为长期 Skill。
 */
export function evaluateLearnReadiness(
  messages: Message[],
  options?: { force?: boolean; hasTopic?: boolean },
): LearnReadinessResult {
  const toolMsgs = messages.filter((m) => m.role === "tool");
  if (toolMsgs.length === 0) {
    return { ready: true, verified: Boolean(options?.hasTopic) };
  }
  const lastTool = toolMsgs[toolMsgs.length - 1]!;
  const endedWithError = TOOL_ERROR_PREFIX_RE.test(lastTool.content.trim());
  if (!endedWithError) {
    return { ready: true, verified: true };
  }
  if (options?.force) {
    return {
      ready: true,
      verified: false,
      reason: "末尾工具仍处于报错状态，已通过 --force 强制写入并标记 verified=false",
    };
  }
  return {
    ready: false,
    verified: false,
    reason:
      "当前会话最近一次工具执行仍处于报错状态（未经过成功验证）。为防止将失效补丁沉淀为脏技能，请先验证通过后再执行 /learn，或显式传入 --force 强制保存。",
  };
}

/**
 * 技能正负反馈闭环：原地无损更新 SKILL.md Frontmatter 的 confidence / hits / fails / verified。
 */
export function recordSkillFeedback(
  skillFilePath: string,
  outcome: "positive" | "negative",
): { confidence: number; verified: boolean; hits: number; fails: number } | null {
  if (!existsSync(skillFilePath)) return null;
  const raw = readFileSync(skillFilePath, "utf-8");
  const parsed = parseSkillFrontmatter(raw);
  const curConfidence = parsed.confidence ?? 1.0;
  const nextConfidence = Number(
    Math.max(
      0.1,
      Math.min(2.0, outcome === "positive" ? curConfidence + 0.15 : curConfidence - 0.3),
    ).toFixed(2),
  );
  const nextVerified = outcome === "positive" ? true : Boolean(parsed.verified);
  const nextHits = (parsed.hits ?? 0) + (outcome === "positive" ? 1 : 0);
  const nextFails = (parsed.fails ?? 0) + (outcome === "negative" ? 1 : 0);

  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const existingLines = fmMatch
    ? fmMatch[1]!
        .split(/\r?\n/)
        .filter((l) => !/^(verified|confidence|hits|fails)\s*:/i.test(l.trim()))
    : [`name: ${parsed.name ?? "unnamed-skill"}`, `description: ${parsed.description ?? "(无描述)"}`];
  const body = fmMatch ? fmMatch[2]! : raw;

  existingLines.push(
    `verified: ${nextVerified}`,
    `confidence: ${nextConfidence}`,
    `hits: ${nextHits}`,
    `fails: ${nextFails}`,
  );
  writeFileSync(
    skillFilePath,
    `---\n${existingLines.join("\n")}\n---\n\n${body.trim()}\n`,
    "utf-8",
  );
  return {
    confidence: nextConfidence,
    verified: nextVerified,
    hits: nextHits,
    fails: nextFails,
  };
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
    change_summary:
      typeof parsed.change_summary === "string"
        ? parsed.change_summary.trim()
        : undefined,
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
  if (typeof draft.verified === "boolean") {
    frontmatterLines.push(`verified: ${draft.verified}`);
  }
  if (typeof draft.confidence === "number") {
    frontmatterLines.push(`confidence: ${draft.confidence}`);
  }
  frontmatterLines.push("---", "", draft.body.trim(), "");
  return frontmatterLines.join("\n");
}

/**
 * 定位已有技能的实际写入路径：
 * - 若已有技能属于 project/global，或 builtin 且就在当前 cwd 下 -> 原位更新
 * - 若已有技能属于外部安装目录的 builtin -> 写到当前作用域做安全覆盖（不破坏安装目录）
 */
function resolveWritePathForExisting(
  existing: SkillMeta,
  cwd: string,
  scope: "project" | "global",
): string {
  if (existing.source === "project" || existing.source === "global") {
    return existing.filePath;
  }
  const absCwd = resolve(cwd);
  if (resolve(existing.filePath).startsWith(absCwd)) {
    return existing.filePath;
  }
  const baseDir =
    scope === "global"
      ? join(homedir(), ".forkagent", "skills")
      : resolve(cwd, "skills");
  return join(baseDir, existing.name, "SKILL.md");
}

/**
 * 核心入口：由小脑模型（fastModel）从当前会话分支提炼新 Skill，或精准增量更新旧 Skill。
 *
 * 更新旧 Skill 的两条路径：
 * 1. 显式指定 targetSkill（/learn -u <name>）：直接读旧版 SKILL.md + 本轮经验原位融合修订
 * 2. 自动识别：传入 activeSkillNames 与 existingSkills，小脑判定本次属于对旧技能的改进时自动复用旧名并融合
 */
export async function learnSkillFromSession(
  options: LearnSkillOptions,
): Promise<LearnSkillResult> {
  const start = performance.now();
  const transcript = buildTranscriptForLearner(options.messages);
  if (!transcript.trim() && !options.topic?.trim()) {
    throw new Error("当前分支还没有对话内容，请先完成一次任务后再执行 /learn。");
  }

  const readiness = evaluateLearnReadiness(options.messages, {
    force: options.force,
    hasTopic: Boolean(options.topic?.trim()),
  });
  if (!readiness.ready) {
    throw new Error(readiness.reason!);
  }
  const effectiveVerified = options.verified ?? readiness.verified;
  const effectiveConfidence = effectiveVerified ? 1.1 : 0.8;

  const existingList = options.existingSkills ?? [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 25_000);

  try {
    // 路径 1：显式定向更新旧 Skill（/learn -u <name> [补充说明]）
    if (options.targetSkill) {
      const targetMeta = existingList.find(
        (s) => s.name.toLowerCase() === options.targetSkill!.toLowerCase(),
      );
      if (!targetMeta) {
        throw new Error(
          `未找到要更新的旧技能 "${options.targetSkill}"，请先用 /skills 确认名称。`,
        );
      }

      const targetLearnModel = resolveHealthyFastModel(
        options.client,
        options.fastModel,
        options.fallbackModel ?? options.fastModel,
      );
      const oldContent = readFileSync(targetMeta.filePath, "utf-8");
      const merged = await completeText({
        client: options.client,
        model: targetLearnModel,
        systemPrompt: [
          "你是 Skill 迭代维护专家。请基于【旧版 SKILL.md】和【本次会话新经验/用户补充说明】，对旧技能做精准增量修订。",
          "要求：",
          "1. 保留旧版中仍然有效的步骤与结构，修正已过时或出错的部分，补充本次新发现的避坑点或命令。",
          "2. 严格只输出一个 JSON 对象：{ name, description, allowed_tools?, body, change_summary }，其中 change_summary 用一句话总结本次改了什么。",
          "3. name 必须保持与旧技能一致。",
        ].join("\n"),
        prompt: [
          `【旧版 SKILL.md (${targetMeta.name})】\n${oldContent.slice(0, 6000)}`,
          options.topic ? `\n【用户补充修改要求】\n${options.topic}` : "",
          transcript ? `\n【本次会话记录】\n${transcript}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
        temperature: 0.2,
        signal: controller.signal,
      });

      const draft = {
        ...parseSkillDraftJson(merged.text),
        name: targetMeta.name,
        verified: effectiveVerified,
        confidence: Math.max(targetMeta.confidence ?? 1.0, effectiveConfidence),
      };
      const writePath = resolveWritePathForExisting(
        targetMeta,
        options.cwd,
        options.scope,
      );
      mkdirSync(dirname(writePath), { recursive: true });
      writeFileSync(writePath, renderSkillMarkdown(draft), "utf-8");

      return {
        name: draft.name,
        description: draft.description,
        filePath: writePath,
        updated: true,
        verified: effectiveVerified,
        changeSummary: draft.change_summary,
        durationMs: Math.round(performance.now() - start),
      };
    }

    // 路径 2：自动提炼（若命中已有技能或当前激活技能，自动进入融合更新）
    const existingSummary =
      existingList.length > 0
        ? existingList.map((s) => `- ${s.name}: ${s.description}`).join("\n")
        : "(无)";
    const activeHint =
      options.activeSkillNames && options.activeSkillNames.length > 0
        ? `当前会话正在激活的技能：${options.activeSkillNames.join(", ")}（若本轮经验是对这些技能的修正或补充，请直接复用其 name 做增量更新，不要另起新名）。\n`
        : "";

    const targetLearnModel = resolveHealthyFastModel(
      options.client,
      options.fastModel,
      options.fallbackModel ?? options.fastModel,
    );
    const { text } = await completeText({
      client: options.client,
      model: targetLearnModel,
      systemPrompt: [
        "你是一位资深 Agent Skill 提炼专家。",
        "你的任务是从一段真实对话与工具执行记录中，提炼出一个**通用、去敏、可复用**的 SKILL.md 草案。",
        "要求：",
        "1. 严格只输出一个 JSON 对象，字段：name（简短英文 kebab-case，如 fix-bun-test）、description（一句话写清何时触发，中文）、allowed_tools（可选字符串数组）、body（Markdown 正文，包含分步 SOP 与避坑提示）、change_summary（一句话总结核心内容）。",
        "2. 去除一次性的临时路径、敏感密钥、无意义闲聊，提炼可复用步骤。",
        "3. 如果本次经验是对已有某个技能的修正、完善或补充，请直接复用该已有技能的 name。",
      ].join("\n"),
      prompt: [
        options.topic ? `用户指定学习主题：${options.topic}\n` : "",
        activeHint,
        `当前已有技能列表：\n${existingSummary}\n`,
        `本次会话记录：\n${transcript}`,
      ]
        .filter(Boolean)
        .join("\n"),
      temperature: 0.2,
      signal: controller.signal,
    });

    let draft = parseSkillDraftJson(text);
    const matchedExisting = existingList.find(
      (s) => s.name.toLowerCase() === draft.name.toLowerCase(),
    );

    const targetBaseDir =
      options.scope === "global"
        ? join(homedir(), ".forkagent", "skills")
        : resolve(options.cwd, "skills");
    const targetFile = matchedExisting
      ? resolveWritePathForExisting(matchedExisting, options.cwd, options.scope)
      : join(targetBaseDir, draft.name, "SKILL.md");
    const updated = Boolean(matchedExisting) || existsSync(targetFile);

    if (updated && existsSync(matchedExisting?.filePath ?? targetFile)) {
      const oldContent = readFileSync(
        matchedExisting?.filePath ?? targetFile,
        "utf-8",
      );
      const merged = await completeText({
        client: options.client,
        model: targetLearnModel,
        systemPrompt: [
          "你是 Skill 融合专家。请将【旧版 SKILL.md】与【新提炼草案】合并为一份更完整、无重复、无冲突的 Skill JSON。",
          "保留旧版仍有效的步骤，修正过时内容，吸收新草案的改进与避坑点。",
          "严格只输出 JSON：{ name, description, allowed_tools?, body, change_summary }。",
        ].join("\n"),
        prompt: `【旧版 SKILL.md】\n${oldContent.slice(0, 6000)}\n\n【新提炼草案】\n${JSON.stringify(draft, null, 2)}`,
        temperature: 0.2,
        signal: controller.signal,
      });
      draft = {
        ...parseSkillDraftJson(merged.text),
        name: matchedExisting?.name ?? draft.name,
      };
    }

    draft = {
      ...draft,
      verified: effectiveVerified,
      confidence: Math.max(matchedExisting?.confidence ?? 0, effectiveConfidence),
    };
    mkdirSync(dirname(targetFile), { recursive: true });
    writeFileSync(targetFile, renderSkillMarkdown(draft), "utf-8");

    return {
      name: draft.name,
      description: draft.description,
      filePath: targetFile,
      updated,
      verified: effectiveVerified,
      changeSummary: draft.change_summary,
      durationMs: Math.round(performance.now() - start),
    };
  } finally {
    clearTimeout(timer);
  }
}
