import { completeText } from "../llm/complete.ts";
import { isFastModelFatallyUnhealthy } from "../llm/health.ts";
import type { LLMClient } from "../llm/types.ts";

/** 意图清晰度门禁模式：auto=智能分档 / off=关闭 / strict=严格对齐 */
export type IntentGateMode = "auto" | "off" | "strict";

/** 三档判定结果：clear=明确放行 / ambiguous=疑似宽泛(1 题澄清) / vague-risky=高模糊或高风险(升级多轮对齐) */
export type IntentTier = "clear" | "ambiguous" | "vague-risky";

export interface IntentGateResult {
  tier: IntentTier;
  /** ambiguous / vague-risky 时的意图复述（2~3 句），回显给用户确认 */
  restatedIntent: string;
  /** 澄清题（每次仅 1 题，保持轻量） */
  clarifyQuestion: string;
  /** 2~4 个澄清选项，推荐项标注「(推荐)」 */
  options: string[];
  durationMs: number;
  usedFastModel: boolean;
  /** true 表示小脑超时/报错/脏输出兜底放行 */
  fallback?: boolean;
}

export interface ClassifyIntentOptions {
  client: LLMClient;
  fastModel: string;
  userQuery: string;
  /** 最近对话摘要，帮助小脑判断是否为宽泛新需求 */
  recentContext?: string;
  /** 可选：当前可用技能名称摘要，帮助小脑生成直接绑定技能的澄清选项 */
  availableSkills?: string[];
  mode?: IntentGateMode;
  timeoutMs?: number;
}

/** 判定为「琐碎明确」的输入：过短且不含无目标模糊表达的命令式短句，直接放行不调小脑 */
export function isTrivialInput(userQuery: string): boolean {
  const t = userQuery.trim();
  if (/(?:用什么|用哪个|用\s*skill|什么技能|搞一下|做一下|帮我做)/.test(t)) {
    return false;
  }
  if (t.length < 12) return true;
  if (/^(跑一下|运行|执行|继续|好的|重试|退出|看看|查看|列出)[\s\S]{0,10}$/.test(t)) {
    return true;
  }
  if (/^(run|test|continue|retry|exit|ls|list|go|ok|yes|y)\b[\s\S]{0,10}$/i.test(t)) {
    return true;
  }
  return false;
}

/**
 * 0ms 本地快路径（仅 auto 模式）：
 * 对带明确文件/只读意图或简短直接问答且无高风险信号的输入，直接判定为明确放行，
 * 避免对「加载一下 index.ts 看看颜色」「这个函数干嘛的」这类明显只读/问答白白阻塞 1~2s 调小脑。
 */
export function isClearlyAnchoredQuery(userQuery: string): boolean {
  const t = userQuery.trim();
  if (!t || hasHighRiskSignals(t)) return false;
  // 含破坏性/大规模改动动词时绝不走快路径
  if (/重构|重写|迁移|架构|设计一个|从零实现|大改|全面优化/.test(t)) {
    return false;
  }
  const hasFileAnchor =
    /\b[\w./-]+\.(ts|tsx|js|jsx|mjs|cjs|json|yml|yaml|md|py|go|rs|css|html|sh)\b/i.test(
      t,
    );
  const isReadOrInspect =
    /加载|查看|看看|读一下|读取|打开|展示|解释|分析|检查|对比|搜一下|找一下|打印|输出/.test(
      t,
    );
  if (hasFileAnchor && isReadOrInspect && t.length <= 80) {
    return true;
  }
  const isDirectQuestion =
    t.length <= 45 &&
    (/[?？]$/.test(t) || /是什么|为什么|怎么用|啥用|区别|准吗|支持吗/.test(t)) &&
    !/帮我写|帮我做|实现一个|新增一个|改造/.test(t);
  return isDirectQuestion;
}

/** 输入中包含高风险动作信号（删除/重置/强制推送/重构等），strict 语义下提升对齐强度 */
export function hasHighRiskSignals(userQuery: string): boolean {
  return (
    /删除|清空|重置|强制|格式化|rm -rf|git reset --hard|git push -f|force push|drop table|truncate/i.test(
      userQuery,
    )
  );
}

/** strict 模式语义：所有非琐碎输入至少按 ambiguous 处理（模块保持纯分类，档位提升在调用方实现） */
export function elevateTier(
  tier: IntentTier,
  mode: IntentGateMode,
  userQuery: string,
): IntentTier {
  if (mode === "off") return "clear";
  if (tier === "clear") {
    if (hasHighRiskSignals(userQuery)) return "vague-risky";
    if (mode === "strict") return "ambiguous";
  }
  return tier;
}

/**
 * 小脑意图清晰度分类器（复用 skill-router 的轻量调用模式）：
 * - 严格 JSON 输出 {tier, restatedIntent, clarifyQuestion, options[]}
 * - 任何失败（超时/解析失败/异常）一律兜底返回 tier: "clear"（宁漏勿扰，绝不阻塞日常使用）
 */
export async function classifyIntentClarity(
  opts: ClassifyIntentOptions,
): Promise<IntentGateResult> {
  const start = performance.now();
  const mode = opts.mode ?? "auto";

  const makePassthrough = (
    usedFastModel: boolean,
    fallback = false,
  ): IntentGateResult => ({
    tier: "clear",
    restatedIntent: "",
    clarifyQuestion: "",
    options: [],
    durationMs: Math.round(performance.now() - start),
    usedFastModel,
    ...(fallback ? { fallback: true } : {}),
  });

  if (mode === "off") return makePassthrough(false);
  if (mode === "auto" && isClearlyAnchoredQuery(opts.userQuery)) {
    return makePassthrough(false);
  }
  if (isFastModelFatallyUnhealthy(opts.client)) {
    return makePassthrough(false, true);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 2500);

  const skillHint =
    opts.availableSkills && opts.availableSkills.length > 0
      ? `当前可用技能（澄清选项可直接引用相关技能名）：${opts.availableSkills.slice(0, 16).join(", ")}\n`
      : "";
  const promptParts = [
    skillHint,
    opts.recentContext
      ? `最近对话摘要：\n${opts.recentContext.slice(0, 400)}\n`
      : "",
    `用户当前输入：\n${opts.userQuery.slice(0, 800)}`,
  ].filter(Boolean);

  try {
    const { text } = await completeText({
      client: opts.client,
      model: opts.fastModel,
      systemPrompt: [
        "你是一个精准的「需求意图清晰度」分类器，判断用户输入是否足够明确、可以直接开始执行。",
        "只输出一个 JSON 对象，不要输出任何解释或多余文字。格式：",
        '{"tier":"clear|ambiguous|vague-risky","restatedIntent":"...","clarifyQuestion":"...","options":["..."]}',
        "判定标准：",
        '- "clear"：目标、范围、验收都足够明确，可直接执行（如具体 bug、明确改动点、问答类）。',
        '- "ambiguous"：疑似宽泛，缺少关键取舍（如"优化一下""做个 X"未说明范围/偏好），但 1 个澄清题即可对齐。',
        '- "vague-risky"：高模糊（多轮才能问清）或高风险（大重构、删除数据、不可逆操作）。',
        "要求：",
        "- restatedIntent：用 2~3 句话复述你理解的目标与边界（clear 时可为空字符串）。",
        "- clarifyQuestion：仅设计 1 个最核心的问题，2~4 个精简选项，推荐项排第一并在文案中标注「(推荐)」。",
        "- 选项要具体可决策，不要出现「其他」「随便」等无效选项。",
      ].join("\n"),
      prompt: promptParts.join("\n"),
      temperature: 0,
      signal: controller.signal,
    });

    const parsed = parseIntentGateJson(text);
    if (!parsed) return makePassthrough(true, true);

    const options = parsed.options
      .filter((x) => typeof x === "string" && x.trim() !== "")
      .slice(0, 4);

    const tier = elevateTier(parsed.tier, mode, opts.userQuery);

    return {
      tier,
      restatedIntent: parsed.restatedIntent.trim(),
      clarifyQuestion: parsed.clarifyQuestion.trim(),
      options,
      durationMs: Math.round(performance.now() - start),
      usedFastModel: true,
    };
  } catch {
    return makePassthrough(true, true);
  } finally {
    clearTimeout(timer);
  }
}

/** 容错解析小脑返回的 JSON（兼容 Markdown 代码块或前后多余文字） */
function parseIntentGateJson(raw: string): {
  tier: IntentTier;
  restatedIntent: string;
  clarifyQuestion: string;
  options: string[];
} | null {
  const cleaned = raw
    .replace(/```json\s*/gi, "")
    .replace(/```/g, "")
    .trim();

  const objMatch = cleaned.match(/\{[\s\S]*\}/);
  if (!objMatch) return null;

  try {
    const parsed = JSON.parse(objMatch[0]) as Record<string, unknown>;
    const tier = parsed.tier;
    if (tier !== "clear" && tier !== "ambiguous" && tier !== "vague-risky") {
      return null;
    }
    const str = (v: unknown) =>
      typeof v === "string" ? v : "";

    return {
      tier,
      restatedIntent: str(parsed.restatedIntent),
      clarifyQuestion: str(parsed.clarifyQuestion),
      options: Array.isArray(parsed.options)
        ? parsed.options.filter((x): x is string => typeof x === "string")
        : [],
    };
  } catch {
    return null;
  }
}
