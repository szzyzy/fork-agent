import { completeText } from "../../llm/complete.ts";
import {
  hasHighRiskSignals,
  isClearlyAnchoredQuery,
  isTrivialInput,
  type IntentTier,
} from "../intent-gate.ts";
import { classifyByRules } from "../model-router.ts";
import type { RouteLane } from "../trace.ts";
import type { CerebellumHub } from "./hub.ts";
import type { CerebellumTask } from "./types.ts";

/** 任务 ID 常量（方便内置模块与插件统一引用） */
export const CEREBELLUM_TASKS = {
  PREFLIGHT_BUNDLE: "preflight.bundle",
  TOOL_DISTILL: "tool.distill",
  WATCHDOG_COACH: "watchdog.coach",
  SAFETY_EXPLAIN: "safety.explain",
} as const;

// ─── 1. preflight.bundle（P1：意图 + 快慢车道 + 技能召回 单次联合预判） ─────────

export interface PreflightBundleInput {
  userQuery: string;
  hasImages?: boolean;
  skills?: Array<{ name: string; description: string }>;
  maxSkills?: number;
  recentContext?: string;
  /** 可选：来自 AdaptiveLearner 的历史稳定路由偏置（命中时 0ms 免模型返回，实现小脑自我消解） */
  learnedBias?: RouteLane | null;
}

export interface PreflightBundleOutput {
  clarity: IntentTier;
  lane: RouteLane;
  skills: string[];
  reason: string;
}

function parseJsonObjectLoose(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const VALID_CLARITY = new Set<IntentTier>(["clear", "ambiguous", "vague-risky"]);

export const preflightBundleTask: CerebellumTask<
  PreflightBundleInput,
  PreflightBundleOutput
> = {
  id: CEREBELLUM_TASKS.PREFLIGHT_BUNDLE,
  priority: "P1",
  description: "单次小脑联合预判（意图清晰度 + 快慢车道 + 按需技能召回），消除串行 TTFT",
  timeoutMs: 2_000,
  cacheTtlMs: 60_000,
  degradePolicy: "rule-only",

  cacheKey(input) {
    const q = input.userQuery.trim().slice(0, 240);
    const skillSig = (input.skills ?? []).map((s) => s.name).sort().join(",");
    return `${input.hasImages ? "img:" : ""}${q}|${skillSig}`;
  },

  tryRule(input) {
    const q = input.userQuery.trim();
    if (!q) {
      return { clarity: "clear", lane: "fast", skills: [], reason: "empty_rule" };
    }
    if (isTrivialInput(q)) {
      return { clarity: "clear", lane: "fast", skills: [], reason: "trivial_rule" };
    }
    const routeRule = input.hasImages ? null : classifyByRules(q);
    const hasSkills = (input.skills?.length ?? 0) > 0;
    // 只有当规则已明确快慢车道且无需技能语义匹配时，0ms 直接命中
    if (routeRule && !hasSkills) {
      const clarity: IntentTier = isClearlyAnchoredQuery(q)
        ? "clear"
        : hasHighRiskSignals(q)
          ? "vague-risky"
          : "clear";
      return {
        clarity,
        lane: routeRule.tier === "simple" ? "fast" : "slow",
        skills: [],
        reason: `rule:${routeRule.reason}`,
      };
    }
    // 小脑自我消解闭环：历史样本已沉淀出稳定路由偏置时，直接 0ms 免模型命中
    if (input.learnedBias && !hasSkills && !input.hasImages) {
      return {
        clarity: "clear",
        lane: input.learnedBias,
        skills: [],
        reason: `adaptive_rule:${input.learnedBias}`,
      };
    }
    return null;
  },

  async execute(input, ctx) {
    const maxSkills = Math.max(0, input.maxSkills ?? 3);
    const skillList = (input.skills ?? [])
      .slice(0, 24)
      .map((s) => `- ${s.name}: ${s.description.slice(0, 80)}`)
      .join("\n");

    const prompt = [
      `用户输入: ${input.userQuery.slice(0, 600)}`,
      input.recentContext ? `近期上下文: ${input.recentContext.slice(0, 300)}` : "",
      skillList ? `可用技能(最多选 ${maxSkills} 个，无匹配返回 []):\n${skillList}` : "可用技能: 无",
      `请只输出严格 JSON: {"clarity":"clear|ambiguous|vague-risky","lane":"fast|slow","skills":["name"],"reason":"简短中文原因"}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const { text } = await completeText({
      client: ctx.client,
      model: ctx.model,
      systemPrompt:
        "你是高精简路由分类器。仅输出一行合法 JSON，不要解释。fast 仅用于简单问答/概念解释；涉及改代码/多步排查/写操作一律 slow。",
      prompt,
      temperature: 0,
      maxTokens: 160,
      signal: ctx.signal,
    });

    const parsed = parseJsonObjectLoose(text);
    if (!parsed) {
      throw new Error("preflight_invalid_json");
    }

    const clarity: IntentTier = VALID_CLARITY.has(parsed.clarity as IntentTier)
      ? (parsed.clarity as IntentTier)
      : "clear";
    const lane: RouteLane = parsed.lane === "fast" ? "fast" : "slow";
    const allowedSkillNames = new Set((input.skills ?? []).map((s) => s.name));
    const skills = Array.isArray(parsed.skills)
      ? parsed.skills
          .filter((s): s is string => typeof s === "string" && allowedSkillNames.has(s))
          .slice(0, maxSkills)
      : [];
    const reason =
      typeof parsed.reason === "string" && parsed.reason.trim()
        ? parsed.reason.trim().slice(0, 80)
        : "cerebellum_preflight";

    return {
      value: { clarity, lane, skills, reason },
      // 相比 3 次独立分类（intent + route + skill）节省约 2 次往返上下文开销
      estimatedSavedTokens: (input.skills?.length ?? 0) > 0 ? 450 : 200,
      summary: `${reason} → ${lane}`,
    };
  },
};

// ─── 2. tool.distill（P2：超大工具输出感官降噪，保护大脑上下文寿命） ────────────

export interface ToolDistillInput {
  toolName: string;
  rawOutput: string;
  userGoal?: string;
  /** 若原文已溢出落盘，附带路径供大脑按需回溯 */
  overflowFilePath?: string;
  /** 触发提纯的最小字符阈值（默认 4000） */
  minChars?: number;
  /** 提纯后目标上限字符数（默认 1600） */
  targetMaxChars?: number;
}

export interface ToolDistillOutput {
  distilled: string;
  compressed: boolean;
  originalChars: number;
  distilledChars: number;
}

const DEFAULT_DISTILL_MIN_CHARS = 4_000;
const DEFAULT_DISTILL_TARGET_CHARS = 1_600;
const MAX_INPUT_FOR_DISTILL = 18_000;

export const toolDistillTask: CerebellumTask<ToolDistillInput, ToolDistillOutput> = {
  id: CEREBELLUM_TASKS.TOOL_DISTILL,
  priority: "P2",
  description: "超大工具/日志输出感官降噪提纯（保留报错行号、关键路径与落盘指针）",
  timeoutMs: 3_500,
  degradePolicy: "rule-only",

  tryRule(input) {
    const threshold = input.minChars ?? DEFAULT_DISTILL_MIN_CHARS;
    if (input.rawOutput.length < threshold) {
      return {
        distilled: input.rawOutput,
        compressed: false,
        originalChars: input.rawOutput.length,
        distilledChars: input.rawOutput.length,
      };
    }
    return null;
  },

  async execute(input, ctx) {
    const targetMax = input.targetMaxChars ?? DEFAULT_DISTILL_TARGET_CHARS;
    const sample =
      input.rawOutput.length > MAX_INPUT_FOR_DISTILL
        ? `${input.rawOutput.slice(0, 10_000)}\n... [中段省略 ${input.rawOutput.length - 16_000} 字符] ...\n${input.rawOutput.slice(-6_000)}`
        : input.rawOutput;

    const prompt = [
      `工具名: ${input.toolName}`,
      input.userGoal ? `当前任务目标: ${input.userGoal.slice(0, 300)}` : "",
      `原始输出（总计 ${input.rawOutput.length} 字符）:\n${sample}`,
      `请将上述输出提纯为不超过 ${targetMax} 字符的高密度技术要点：`,
      `1. 必须原样保留关键报错信息、退出码、文件路径、函数名与行号；`,
      `2. 去除重复日志、进度条与无关噪声；`,
      `3. 绝不编造原文中不存在的内容。`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const { text } = await completeText({
      client: ctx.client,
      model: ctx.model,
      systemPrompt:
        "你是代码 Agent 的感官预处理小脑。只输出提纯后的事实摘要，不要客套或额外解释。",
      prompt,
      temperature: 0.1,
      maxTokens: 600,
      signal: ctx.signal,
    });

    const cleaned = text.trim();
    if (!cleaned || cleaned.length >= input.rawOutput.length * 0.9) {
      return {
        value: {
          distilled: input.rawOutput,
          compressed: false,
          originalChars: input.rawOutput.length,
          distilledChars: input.rawOutput.length,
        },
      };
    }

    const pointer = input.overflowFilePath
      ? `\n[完整原文已保存: ${input.overflowFilePath}，如需逐行核查请用 read_file/grep 定向读取]`
      : "";
    const finalText = `[小脑感官提纯 · 原 ${input.rawOutput.length} 字符 → ${cleaned.length} 字符]\n${cleaned}${pointer}`;
    const savedChars = Math.max(0, input.rawOutput.length - finalText.length);

    return {
      value: {
        distilled: finalText,
        compressed: true,
        originalChars: input.rawOutput.length,
        distilledChars: finalText.length,
      },
      estimatedSavedTokens: Math.round(savedChars / 3.5),
      summary: `${input.toolName} ${(input.rawOutput.length / 1000).toFixed(1)}k → ${(cleaned.length / 1000).toFixed(1)}k`,
    };
  },
};

// ─── 3. watchdog.coach（P2：异常触发式伴随监工，防大脑原地打转） ──────────────

export interface WatchdogCoachInput {
  userGoal: string;
  signalKind: "repeated_error" | "edit_oscillation" | "no_progress_warning";
  recentSteps: Array<{
    toolName: string;
    argsPreview: string;
    ok: boolean;
    outputPreview: string;
  }>;
}

export interface WatchdogCoachOutput {
  advice: string;
  shouldPivot: boolean;
}

export const watchdogCoachTask: CerebellumTask<
  WatchdogCoachInput,
  WatchdogCoachOutput
> = {
  id: CEREBELLUM_TASKS.WATCHDOG_COACH,
  priority: "P2",
  description: "异常触发式伴随监工（检测连续报错或改写震荡时，生成简短纠偏建议）",
  timeoutMs: 3_000,
  degradePolicy: "rule-only",

  tryRule(input) {
    if (input.recentSteps.length < 2) {
      return { advice: "", shouldPivot: false };
    }
    return null;
  },

  async execute(input, ctx) {
    const trace = input.recentSteps
      .slice(-5)
      .map(
        (s, i) =>
          `${i + 1}. ${s.toolName}(${s.argsPreview.slice(0, 120)}) -> ${s.ok ? "OK" : "ERR"}: ${s.outputPreview.slice(0, 200)}`,
      )
      .join("\n");

    const prompt = [
      `任务目标: ${input.userGoal.slice(0, 300)}`,
      `触发预警类型: ${input.signalKind}`,
      `最近工具调用轨迹:\n${trace}`,
      `请用 1~2 句极简中文指出卡点根因，并给出一个明确不同的下一步切入方向（不要复述轨迹）。`,
    ].join("\n\n");

    const { text } = await completeText({
      client: ctx.client,
      model: ctx.model,
      systemPrompt:
        "你是代码 Agent 的旁观纠偏小脑。直击卡点根因，给出简洁、可执行的换路建议，不超过 120 字。",
      prompt,
      temperature: 0.2,
      maxTokens: 180,
      signal: ctx.signal,
    });

    const advice = text.trim().slice(0, 260);
    return {
      value: {
        advice,
        shouldPivot: advice.length > 0,
      },
      // 成功纠偏通常可避免 1~2 轮无效大脑重试
      estimatedSavedTokens: advice.length > 0 ? 1_200 : 0,
      summary: advice ? advice.slice(0, 36) : "无需纠偏",
    };
  },
};

// ─── 4. safety.explain（P1：高危审批弹窗前 1s 人话影响面摘要，失败静默跳过） ────

export interface SafetyExplainInput {
  toolName: string;
  rawArgs: string;
  matchedRule?: string;
}

export interface SafetyExplainOutput {
  summary: string;
  riskLevel: "low" | "medium" | "high";
}

const COMPLEX_OR_RISKY_RE =
  /[|;&><`]|\$\(|\b(rm|chmod|chown|mv|dd|kill|pkill|curl|wget|git\s+(reset|clean|push|rebase|checkout)|sudo|npm\s+publish|docker|kubectl)\b/i;

export const safetyExplainTask: CerebellumTask<
  SafetyExplainInput,
  SafetyExplainOutput
> = {
  id: CEREBELLUM_TASKS.SAFETY_EXPLAIN,
  priority: "P1",
  description: "高危工具/复杂 Shell 审批前生成 1 句人话影响面摘要（硬超时 1.2s）",
  timeoutMs: 1_200,
  cacheTtlMs: 60_000,
  degradePolicy: "rule-only",

  cacheKey(input) {
    return `${input.toolName}:${input.rawArgs.slice(0, 200)}`;
  },

  tryRule(input) {
    // 简单短命令不打扰审批体验，0ms 静默跳过
    if (
      !input.matchedRule &&
      input.rawArgs.length < 70 &&
      !COMPLEX_OR_RISKY_RE.test(input.rawArgs)
    ) {
      return { summary: "", riskLevel: "low" };
    }
    return null;
  },

  async execute(input, ctx) {
    const prompt = [
      `工具: ${input.toolName}`,
      input.matchedRule ? `命中规则: ${input.matchedRule}` : "",
      `参数: ${input.rawArgs.slice(0, 800)}`,
      `请用 1 句极简中文（不超过 42 字）说明这个操作的真实影响范围与潜在风险（如是否删文件、改配置、发外网）。只输出这一句话。`,
    ]
      .filter(Boolean)
      .join("\n");

    const { text } = await completeText({
      client: ctx.client,
      model: ctx.model,
      systemPrompt: "你是终端安全审批助手。只输出一句简洁中文影响摘要，不客套。",
      prompt,
      temperature: 0,
      maxTokens: 90,
      signal: ctx.signal,
    });

    const summary = text.replace(/\s+/g, " ").trim().slice(0, 60);
    const riskLevel: SafetyExplainOutput["riskLevel"] =
      /删|清空|覆盖|外传|强制|不可逆|权限/.test(summary)
        ? "high"
        : summary
          ? "medium"
          : "low";
    return {
      value: { summary, riskLevel },
      summary: summary || "无额外风险",
    };
  },
};

/** 一次性向 CerebellumHub 注册全部内置小脑协作任务 */
export function registerBuiltinCerebellumTasks(hub: CerebellumHub): Array<() => void> {
  return [
    hub.registerTask(preflightBundleTask),
    hub.registerTask(toolDistillTask),
    hub.registerTask(watchdogCoachTask),
    hub.registerTask(safetyExplainTask),
  ];
}
