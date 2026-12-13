import { readFileSync } from "node:fs";
import { completeText } from "../llm/complete.ts";
import type { LLMClient } from "../llm/types.ts";
import { parseSkillFrontmatter, type SkillMeta } from "./skills.ts";

export type SkillRouterMode = "auto" | "always" | "off";

export interface RouteSkillsOptions {
  client: LLMClient;
  fastModel: string;
  skills: SkillMeta[];
  userQuery: string;
  maxCandidates?: number;
  maxSelected?: number;
  timeoutMs?: number;
}

export interface RouteSkillsResult {
  selected: SkillMeta[];
  candidateCount: number;
  durationMs: number;
  usedFastModel: boolean;
}

/**
 * 判断当前是否应启用「小脑技能路由」：
 * - always: 始终由小脑动态装配（不在 System Prompt 注入全量索引）
 * - off:    始终静态全量注入索引
 * - auto:   当技能总数 > threshold 时自动切换为小脑路由
 */
export function shouldUseSkillRouter(
  skillCount: number,
  mode: SkillRouterMode,
  threshold: number,
): boolean {
  if (skillCount === 0) return false;
  if (mode === "always") return true;
  if (mode === "off") return false;
  return skillCount > threshold;
}

/**
 * 零依赖中英文混合分词（英文按词、中文按二元切片 bigram + 单字），用于毫秒级本地粗筛
 */
function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();

  // 英文/数字/连字符词项
  for (const m of lower.matchAll(/[a-z0-9][a-z0-9_-]{1,}/g)) {
    tokens.add(m[0]);
  }

  // 中文连续片段切 bigram（如 "提交前自检" -> "提交", "交前", "前自", "自检"）
  for (const m of lower.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const seg = m[0];
    for (let i = 0; i < seg.length - 1; i++) {
      tokens.add(seg.slice(i, i + 2));
    }
  }

  return [...tokens];
}

/**
 * 第一阶段：0ms 本地关键词粗筛（从海量 Skills 中挑出最相关的 Top-K 候选给小脑）
 */
export function prefilterSkills(
  skills: SkillMeta[],
  query: string,
  maxCandidates = 15,
): SkillMeta[] {
  if (skills.length <= maxCandidates) return [...skills];

  const lowerQuery = query.toLowerCase();
  const queryTokens = tokenize(query);

  const scored = skills.map((skill) => {
    const nameLower = skill.name.toLowerCase();
    const descLower = skill.description.toLowerCase();
    let score = 0;

    // 显式点名技能名直接给最高分
    if (lowerQuery.includes(nameLower)) {
      score += 100;
    }

    for (const tok of queryTokens) {
      if (nameLower.includes(tok)) score += 3;
      if (descLower.includes(tok)) score += 1;
    }

    return { skill, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxCandidates).map((s) => s.skill);
}

/**
 * 容错提取小脑返回的 JSON 字符串数组（兼容 Markdown 代码块或前后多余文字）
 */
function parseSelectedNames(raw: string): string[] {
  const cleaned = raw
    .replace(/```json\s*/gi, "")
    .replace(/```/g, "")
    .trim();

  const arrayMatch = cleaned.match(/\[[\s\S]*\]/);
  if (!arrayMatch) return [];

  try {
    const parsed = JSON.parse(arrayMatch[0]);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string");
  } catch {
    return [];
  }
}

/**
 * 第二阶段：调用小脑模型（fastModel）从 Top-K 候选中精准挑选 0~N 个最匹配当前任务的技能。
 * 带超时与容错：任何异常或超时均降级返回空数组，绝不阻塞主 AgentLoop。
 */
export async function routeSkillsWithFastModel(
  options: RouteSkillsOptions,
): Promise<RouteSkillsResult> {
  const start = performance.now();
  const maxSelected = options.maxSelected ?? 3;
  const candidates = prefilterSkills(
    options.skills,
    options.userQuery,
    options.maxCandidates ?? 15,
  );

  if (candidates.length === 0) {
    return {
      selected: [],
      candidateCount: 0,
      durationMs: Math.round(performance.now() - start),
      usedFastModel: false,
    };
  }

  const catalogText = candidates
    .map((s) => `- ${s.name}: ${s.description}`)
    .join("\n");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 4500);

  try {
    const { text } = await completeText({
      client: options.client,
      model: options.fastModel,
      systemPrompt: [
        "你是一个精准的 Skill 路由分类器。",
        `根据用户的任务，从候选技能清单中选出最直接相关的 0 到 ${maxSelected} 个技能名。`,
        "严格只返回一个 JSON 字符串数组（例如 [\"git-commit-review\"] 或 []），不要输出任何解释或多余文字。",
        "如果用户只是闲聊或没有任何候选技能明显匹配，必须返回 []。",
      ].join("\n"),
      prompt: `用户任务：\n${options.userQuery.slice(0, 600)}\n\n候选技能：\n${catalogText}`,
      temperature: 0,
      signal: controller.signal,
    });

    const chosenNames = parseSelectedNames(text);
    const candidateMap = new Map(candidates.map((s) => [s.name, s]));
    const selected: SkillMeta[] = [];
    const seen = new Set<string>();

    for (const name of chosenNames) {
      const hit = candidateMap.get(name);
      if (hit && !seen.has(hit.name)) {
        seen.add(hit.name);
        selected.push(hit);
        if (selected.length >= maxSelected) break;
      }
    }

    return {
      selected,
      candidateCount: candidates.length,
      durationMs: Math.round(performance.now() - start),
      usedFastModel: true,
    };
  } catch {
    return {
      selected: [],
      candidateCount: candidates.length,
      durationMs: Math.round(performance.now() - start),
      usedFastModel: true,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 保 Prompt Cache 的动态装配块：
 * 不去修改 messages[0]（System Prompt 前缀缓存保持 100% 命中），
 * 而是将小脑选出的 1~3 个技能正文直接拼装在当前轮次的 user 消息前。
 */
export function formatAssembledSkillsForTurn(
  selectedSkills: SkillMeta[],
  userMessage: string,
): string {
  if (selectedSkills.length === 0) return userMessage;

  const blocks: string[] = [];
  for (const skill of selectedSkills) {
    try {
      const raw = readFileSync(skill.filePath, "utf-8");
      const { body } = parseSkillFrontmatter(raw);
      blocks.push(
        `### Skill: ${skill.name} (${skill.filePath})\n${body || skill.description}`,
      );
    } catch {
      blocks.push(`### Skill: ${skill.name}\n${skill.description}`);
    }
  }

  return [
    "<assembled_skills>",
    "以下技能已由前置路由器根据本轮任务自动装配，请严格遵循其步骤：",
    "",
    blocks.join("\n\n---\n\n"),
    "</assembled_skills>",
    "",
    userMessage,
  ].join("\n");
}
