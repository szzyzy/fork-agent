import { readFileSync } from "node:fs";
import { completeText } from "../llm/complete.ts";
import type { AdaptiveLearner } from "./adaptive-learner.ts";
import { isFastModelFatallyUnhealthy } from "../llm/health.ts";
import type { LLMClient } from "../llm/types.ts";
import { parseSkillFrontmatter, type SkillMeta } from "./skills.ts";

export type SkillRouterMode = "auto" | "always" | "off";

export interface RouteSkillsOptions {
  client: LLMClient;
  fastModel: string;
  skills: SkillMeta[];
  userQuery: string;
  /** 最近 1~2 轮简短对话摘要，避免追问“好的继续”时丢失意图 */
  recentContext?: string;
  maxCandidates?: number;
  maxSelected?: number;
  timeoutMs?: number;
  /** 可选：持久化自适应学习器，用于历史技能偏好加权 */
  adaptiveLearner?: AdaptiveLearner;
}

export interface RouteSkillsResult {
  selected: SkillMeta[];
  candidateCount: number;
  durationMs: number;
  usedFastModel: boolean;
}

const DEFAULT_MAX_SKILL_BODY_CHARS = 6_000;

/**
 * 判断当前是否应启用「小脑技能路由」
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
 * 行内快捷点名（$skill-name / @skill-name / @skill:skill-name）：
 * 识别用户输入中的显式技能点名，0ms 精准匹配跳过小脑。
 */
export function extractInlineSkillMentions(
  userMessage: string,
  skills: SkillMeta[],
): SkillMeta[] {
  if (skills.length === 0) return [];
  if (!userMessage.includes("$") && !userMessage.includes("@")) return [];

  const byLower = new Map(skills.map((s) => [s.name.toLowerCase(), s]));
  const matched: SkillMeta[] = [];
  const seen = new Set<string>();

  const pushIfHit = (rawName: string) => {
    const hit = byLower.get(rawName.toLowerCase());
    if (hit && !seen.has(hit.name)) {
      seen.add(hit.name);
      matched.push(hit);
    }
  };

  for (const m of userMessage.matchAll(/\$([a-zA-Z0-9][a-zA-Z0-9_-]*)/g)) {
    pushIfHit(m[1]!);
  }
  for (const m of userMessage.matchAll(/(?:^|\s)@(?:skill:)?([a-zA-Z0-9][a-zA-Z0-9_-]*)(?=\s|$|[，。！？,.;:])/gi)) {
    pushIfHit(m[1]!);
  }

  return matched;
}

/**
 * 零依赖中英文混合分词（英文按词、中文按二元切片 bigram），用于毫秒级本地粗筛
 */
function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();

  for (const m of lower.matchAll(/[a-z0-9][a-z0-9_-]{1,}/g)) {
    tokens.add(m[0]);
  }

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
  adaptiveLearner?: AdaptiveLearner,
): SkillMeta[] {
  const autoRoutable = skills.filter((s) => !s.disableModelInvocation);
  if (autoRoutable.length <= maxCandidates) {
    return adaptiveLearner
      ? adaptiveLearner.rankSkills(autoRoutable, query)
      : [...autoRoutable];
  }

  const lowerQuery = query.toLowerCase();
  const queryTokens = tokenize(query);

  const scored = autoRoutable.map((skill) => {
    const nameLower = skill.name.toLowerCase();
    const descLower = skill.description.toLowerCase();
    let score = adaptiveLearner ? adaptiveLearner.scoreSkill(skill, query) * 0.25 : 0;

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
 */
export async function routeSkillsWithFastModel(
  options: RouteSkillsOptions,
): Promise<RouteSkillsResult> {
  const start = performance.now();
  const maxSelected = options.maxSelected ?? 3;
  const searchBasis = options.recentContext
    ? `${options.recentContext}\n${options.userQuery}`
    : options.userQuery;
  const candidates = prefilterSkills(
    options.skills,
    searchBasis,
    options.maxCandidates ?? 15,
    options.adaptiveLearner,
  );

  if (candidates.length === 0 || isFastModelFatallyUnhealthy(options.client)) {
    return {
      selected: [],
      candidateCount: candidates.length,
      durationMs: Math.round(performance.now() - start),
      usedFastModel: false,
    };
  }

  const catalogText = candidates
    .map((s) => `- ${s.name}: ${s.description}`)
    .join("\n");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 4500);

  const promptParts = [
    options.recentContext
      ? `最近对话摘要：\n${options.recentContext.slice(0, 400)}\n`
      : "",
    `用户当前输入：\n${options.userQuery.slice(0, 600)}`,
    `\n候选技能：\n${catalogText}`,
  ].filter(Boolean);

  try {
    const { text } = await completeText({
      client: options.client,
      model: options.fastModel,
      systemPrompt: [
        "你是一个精准的 Skill 路由分类器。",
        `根据用户的当前任务（及最近对话摘要），从候选技能清单中选出最直接相关的 0 到 ${maxSelected} 个技能名。`,
        '严格只返回一个 JSON 字符串数组（例如 ["git-commit-review"] 或 []），不要输出任何解释或多余文字。',
        "如果用户只是闲聊或没有任何候选技能明显匹配，必须返回 []。",
      ].join("\n"),
      prompt: promptParts.join("\n"),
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
 * 1. 不修改 messages[0]（保 Prompt Cache）
 * 2. 附带 skill_dir 与同目录 scripts/、references/、assets/ 资源清单
 * 3. 单技能正文施加字符上限保护，防止超大 SKILL.md 撑爆上下文
 * 4. 若技能声明了 allowed_tools，显式注入工具白名单约束提示
 */
export function formatAssembledSkillsForTurn(
  selectedSkills: SkillMeta[],
  userMessage: string,
  options?: { maxBodyCharsPerSkill?: number },
): string {
  if (selectedSkills.length === 0) return userMessage;

  const maxChars = options?.maxBodyCharsPerSkill ?? DEFAULT_MAX_SKILL_BODY_CHARS;
  const blocks: string[] = [];

  for (const skill of selectedSkills) {
    let bodyText: string;
    try {
      const raw = readFileSync(skill.filePath, "utf-8");
      const { body } = parseSkillFrontmatter(raw);
      bodyText = body || skill.description;
    } catch {
      bodyText = skill.description;
    }

    if (bodyText.length > maxChars) {
      bodyText = `${bodyText.slice(0, maxChars)}\n\n... [正文超过 ${maxChars} 字符已截断，如需后续步骤请用 read 读取 ${skill.filePath}]`;
    }

    const metaLines = [
      `### Skill: ${skill.name}`,
      `- skill_dir: ${skill.dirPath}`,
      `- skill_file: ${skill.filePath}`,
    ];
    if (skill.resources.length > 0) {
      metaLines.push(
        `- 附带资源（相对 skill_dir）: ${skill.resources.join(", ")}`,
      );
    }
    if (skill.allowedTools && skill.allowedTools.length > 0) {
      metaLines.push(
        `- 工具约束（allowed_tools）: 执行本技能时请仅使用 [${skill.allowedTools.join(", ")}]`,
      );
    }

    blocks.push(`${metaLines.join("\n")}\n\n${bodyText}`);
  }

  return [
    "<assembled_skills>",
    "以下技能已为当前任务激活装配，请严格遵循其步骤与路径/工具约束：",
    "",
    blocks.join("\n\n---\n\n"),
    "</assembled_skills>",
    "",
    userMessage,
  ].join("\n");
}
