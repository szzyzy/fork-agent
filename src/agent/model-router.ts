import { completeText } from "../llm/complete.ts";
import type { ModelProfile } from "../llm/model-probe.ts";
import {
  getModelSupportedReasoningLevels,
  resolveEffortForModel,
  type LLMClient,
  type ModelInfo,
  type ReasoningEffort,
  type ReasoningEffortSetting,
} from "../llm/types.ts";
import type { AdaptiveLearner } from "./adaptive-learner.ts";
import {
  lookupModelProfile,
  mergeCapabilityWithProfile,
  resolveModelTuning,
} from "./model-adapter.ts";
import type { RouteLane } from "./trace.ts";

export type RoutingMode = "auto" | "off";
export type TaskTier = "simple" | "complex";
export type ToolFilterMode = "readonly" | "all" | "none";

export interface RoutingConfig {
  /** 双控路由开关：auto=智能分流快慢车道 / off=关闭（全部走默认大脑慢车道） */
  mode: RoutingMode;
  /** 快车道推理深度（默认 "none"，即 thinking=off） */
  fastReasoning: ReasoningEffort;
  /** 慢车道推理深度（默认 "high"） */
  slowReasoning: ReasoningEffort;
  /** 快车道单轮步数上限（默认 10） */
  fastMaxSteps: number;
  /** 慢车道单轮步数上限（默认继承 agent.max_steps） */
  slowMaxSteps: number;
  /** 慢车道旗舰备用模型链（旗舰故障时只切备用旗舰，绝不静默降级到轻量模型） */
  fallbackModels: string[];
  /** 快车道轻量备用模型链（为空时自动默认升档到主大脑旗舰） */
  fastFallbackModels: string[];
  /** 快车道且 readonly=true 时是否硬裁剪工具列表为只读子集（默认 true） */
  readonlyToolTrim: boolean;
  /** 小脑分类超时毫秒数（默认 1200ms，超时兜底 complex） */
  classifierTimeoutMs: number;
  /** 小脑置信度阈值（低于该值默认走 complex，宁贵不错，默认 0.7） */
  confidenceThreshold: number;
}

export const DEFAULT_ROUTING_CONFIG: RoutingConfig = {
  mode: "auto",
  fastReasoning: "none",
  slowReasoning: "high",
  fastMaxSteps: 10,
  slowMaxSteps: 50,
  fallbackModels: [],
  fastFallbackModels: [],
  readonlyToolTrim: true,
  classifierTimeoutMs: 1200,
  confidenceThreshold: 0.7,
};

export interface RouteClassification {
  tier: TaskTier;
  readonly: boolean;
  /** true 表示纯概念问答/翻译/元咨询，快车道下直接传空工具集（消灭无意义工具惯性） */
  noTools?: boolean;
  /** true 表示查询中显式包含文件/路径/git/目录等工作区锚点（避免 aggressiveNoTools 误剥只读工具） */
  hasFileAnchor?: boolean;
  confidence: number;
  source: "rule" | "classifier" | "fallback" | "off";
  reason: string;
  durationMs: number;
}

export interface BudgetOverride {
  status: "normal" | "degraded" | "exhausted";
  reason?: string;
}

export interface RouteDecision {
  lane: RouteLane;
  tier: TaskTier;
  readonly: boolean;
  model: string;
  /** 经目标模型真实 reasoningLevels 校验后的合法思考级别（不支持思考的模型为 undefined） */
  reasoningEffort?: ReasoningEffort;
  maxSteps: number;
  toolFilter: ToolFilterMode;
  fallbackModels: string[];
  routerFallback: boolean;
  degraded: boolean;
  blocked: boolean;
  blockReason?: string;
  reason: string;
  classificationMs: number;
}

interface RuleSpec {
  id: string;
  match: (query: string) => boolean;
  tier: TaskTier;
  readonly: boolean;
  reason: string;
}

/** 写操作/执行/跨文件复杂任务强信号：命中即强制走慢车道（readonly=false） */
const COMPLEX_WRITE_PATTERNS: RegExp[] = [
  /(?:修改|改一下|改下|重写|重构|实现|新增|添加|创建|编写|写一个|写个|补齐|补全|修复|修一下|排查并修|删掉|删除|移除|清理|升级|迁移|改造|优化代码|落地|开发|弄好|搞定|解决|顺便)/,
  /(?:报错|异常|崩溃|白屏|泄漏|超时的问题)/,
  /\b(?:implement|refactor|rewrite|create|add|edit|modify|update|fix|patch|delete|remove|migrate|build|deploy|push|merge|rebase)\b/i,
  /(?:跑一下测试并修|设计架构|从零实现|完整方案|全量|多文件|跨模块|git\s+(?:commit|push|reset|checkout|rebase|merge))/i,
];

/** 复杂只读分析信号：虽为只读但需多步深度归因，走慢车道但标记 readonly=true */
const COMPLEX_READONLY_PATTERNS: RegExp[] = [
  /(?:全面审查|架构评估|深度排查|根因分析|对比分析|安全审计|性能剖析|review\s+pr|audit|architecture)/i,
];

/** 纯问答/翻译/元咨询信号（不含本地文件锚点）：快车道直接传空工具集，0 工具惯性秒答 */
const CHAT_ONLY_PATTERNS: RegExp[] = [
  /^(?:请|帮我|帮忙|给我|麻烦)?(?:什么是|解释一下|解释下|介绍一下|简述|翻译|如何理解|区别是什么|啥意思)/,
  /^(?:what\s+is|explain|translate|define)\b.{0,80}$/i,
  /^(?:你好|您好|hi|hello|hey|在吗|谢谢|感谢|辛苦了)[!！。.？?\s]*$/i,
  /(?:有哪些|有什么|用什么|推荐什么|用哪个)(?:技能|skill|命令|模式)/i,
];

const HAS_FILE_OR_CODE_ANCHOR =
  /(?:@[^\s]+|\b[\w./-]+\.(?:ts|tsx|js|jsx|json|yml|yaml|md|py|go|rs|css|html|sh)\b|git\s+|目录|文件|仓库|代码里|项目里)/i;

/** 明显单步只读查询/概念问答/单文件查看：0ms 命中快车道（readonly=true） */
const SIMPLE_READONLY_PATTERNS: RegExp[] = [
  /^(?:请|帮我|帮忙|给我|麻烦)?(?:什么是|解释一下|解释下|介绍一下|简述|总结一下|翻译|如何理解|区别是什么|怎么用|啥意思)/,
  /^(?:请|帮我|帮忙|给我|麻烦)?(?:看看|查看|读一下|读取|打开|列出|找一下|搜一下|查一下|显示|展示)(?!.*(?:怎么回事|原因|为什么慢|排查|定位)).{0,60}$/,
  /^(?:what\s+is|explain|summarize|translate|show\s+me|list|read|find|check|describe)\b.{0,80}$/i,
  /^(?:git\s+(?:status|diff|log|branch|show|blame))\b.{0,60}$/i,
  /(?:有哪些|有什么|用什么|推荐什么|用哪个)(?:技能|skill|工具|命令|模式)/i,
  /^.{2,45}[?？]$/,
];

const ROUTING_RULES: RuleSpec[] = [
  {
    id: "explicit-write-or-build",
    match: (q) => COMPLEX_WRITE_PATTERNS.some((re) => re.test(q)),
    tier: "complex",
    readonly: false,
    reason: "规则命中写操作/代码改动信号",
  },
  {
    id: "complex-readonly-analysis",
    match: (q) => COMPLEX_READONLY_PATTERNS.some((re) => re.test(q)),
    tier: "complex",
    readonly: true,
    reason: "规则命中深度归因/审查信号",
  },
  {
    id: "long-prompt-complex",
    match: (q) => q.length >= 220 || q.split(/\r?\n/).length >= 5,
    tier: "complex",
    readonly: false,
    reason: "长输入/多行需求默认走慢车道",
  },
  {
    id: "simple-readonly-query",
    match: (q) => q.length <= 100 && SIMPLE_READONLY_PATTERNS.some((re) => re.test(q)),
    tier: "simple",
    readonly: true,
    reason: "规则命中简短只读/问答信号",
  },
];

/**
 * 0ms 本地规则分类器（表驱动，无长 if/else 链）：
 * - 命中强信号直接返回；
 * - 无法确定返回 null，交由小脑分类器或兜底 complex。
 */
export function classifyByRules(userQuery: string): RouteClassification | null {
  const trimmed = userQuery.trim();
  if (!trimmed) {
    return {
      tier: "simple",
      readonly: true,
      confidence: 1,
      source: "rule",
      reason: "空输入默认快车道",
      durationMs: 0,
    };
  }
  const hasFileAnchor = HAS_FILE_OR_CODE_ANCHOR.test(trimmed);
  for (const rule of ROUTING_RULES) {
    if (rule.match(trimmed)) {
      const noTools =
        rule.tier === "simple" &&
        rule.readonly &&
        !hasFileAnchor &&
        CHAT_ONLY_PATTERNS.some((re) => re.test(trimmed));
      return {
        tier: rule.tier,
        readonly: rule.readonly,
        ...(noTools ? { noTools: true } : {}),
        ...(hasFileAnchor ? { hasFileAnchor: true } : {}),
        confidence: 1,
        source: "rule",
        reason: noTools ? `${rule.reason}（纯问答无工具极速档）` : rule.reason,
        durationMs: 0,
      };
    }
  }
  return null;
}

function parseRouteClassifierJson(raw: string): {
  tier: TaskTier;
  readonly: boolean;
  confidence: number;
  reason: string;
} | null {
  const cleaned = raw
    .replace(/```json\s*/gi, "")
    .replace(/```/g, "")
    .trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const obj = JSON.parse(match[0]) as Record<string, unknown>;
    const tier = obj.tier;
    if (tier !== "simple" && tier !== "complex") return null;
    const readonly = typeof obj.readonly === "boolean" ? obj.readonly : false;
    const confidence =
      typeof obj.confidence === "number" && Number.isFinite(obj.confidence)
        ? Math.max(0, Math.min(1, obj.confidence))
        : 0.8;
    const reason =
      typeof obj.reason === "string" && obj.reason.trim()
        ? obj.reason.trim()
        : "小脑意图分级";
    return { tier, readonly, confidence, reason };
  } catch {
    return null;
  }
}

export interface ClassifyRouteOptions {
  userQuery: string;
  routing: RoutingConfig;
  client?: LLMClient;
  fastModel?: string;
  /** 若当前已附带图片或多模态输入，默认走慢车道保证理解质量 */
  hasImages?: boolean;
  /** 若调用方强制只用规则不调小脑（如离线 Eval 基准），置 true */
  rulesOnly?: boolean;
  /** 可选：持久化自适应学习器，用于规则未命中时的历史快慢车道偏置 */
  adaptiveLearner?: AdaptiveLearner;
}

/**
 * 统一入口分级器：规则快路径 → 小脑轻量 JSON 分类 → 超时/低置信度兜底 complex
 */
export async function classifyRoute(
  options: ClassifyRouteOptions,
): Promise<RouteClassification> {
  const start = performance.now();

  if (options.routing.mode === "off") {
    return {
      tier: "complex",
      readonly: false,
      confidence: 1,
      source: "off",
      reason: "双控路由已关闭",
      durationMs: 0,
    };
  }

  if (options.hasImages) {
    return {
      tier: "complex",
      readonly: false,
      confidence: 1,
      source: "rule",
      reason: "包含图片附件走慢车道",
      durationMs: 0,
    };
  }

  const ruleHit = classifyByRules(options.userQuery);
  if (ruleHit) return ruleHit;

  const learnedBias = options.adaptiveLearner?.getRouteBias(options.userQuery);
  if (learnedBias === "fast") {
    return {
      tier: "simple",
      readonly: true,
      confidence: 0.82,
      source: "rule",
      reason: "命中历史自适应快车道偏置（同类查询多次 0 工具短答）",
      durationMs: 0,
    };
  }
  if (learnedBias === "slow") {
    return {
      tier: "complex",
      readonly: false,
      confidence: 0.85,
      source: "rule",
      reason: "命中历史自适应慢车道偏置（同类查询曾在快车道欠拟合）",
      durationMs: 0,
    };
  }

  if (options.rulesOnly || !options.client || !options.fastModel) {
    return {
      tier: "complex",
      readonly: false,
      confidence: 0.5,
      source: "fallback",
      reason: "未命中快路径规则，默认走慢车道（宁贵不错）",
      durationMs: Math.round(performance.now() - start),
    };
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("route_classifier_timeout"));
    }, options.routing.classifierTimeoutMs);
  });

  try {
    const { text } = await Promise.race([
      completeText({
        client: options.client,
        model: options.fastModel,
        systemPrompt: [
          "你是 AI Agent 请求复杂度分类器。只输出一个 JSON 对象，不要多余文字：",
          '{"tier":"simple|complex","readonly":true|false,"confidence":0.0~1.0,"reason":"简短中文原因"}',
          "判定标准：",
          '- simple: 单步查询、概念解释、摘要翻译、读取单个文件或简单命令查看（无需多步推理与代码修改）。',
          '- complex: 代码编写/修改/重构、调试修 Bug、多文件关联分析、架构设计、执行写操作。',
          '- readonly: 仅当请求明确不修改任何文件/状态时为 true；只要可能写入/执行变更就为 false。',
          '- 拿不准时倾向 complex 与 readonly=false。',
        ].join("\n"),
        prompt: options.userQuery.slice(0, 600),
        temperature: 0,
        signal: controller.signal,
      }),
      timeoutPromise,
    ]);

    const parsed = parseRouteClassifierJson(text);
    const elapsed = Math.round(performance.now() - start);
    if (!parsed) {
      return {
        tier: "complex",
        readonly: false,
        confidence: 0,
        source: "fallback",
        reason: "小脑输出解析失败，兜底慢车道",
        durationMs: elapsed,
      };
    }

    if (parsed.confidence < options.routing.confidenceThreshold) {
      return {
        tier: "complex",
        readonly: false,
        confidence: parsed.confidence,
        source: "fallback",
        reason: `置信度偏低 (${parsed.confidence.toFixed(2)})，兜底慢车道`,
        durationMs: elapsed,
      };
    }

    return {
      tier: parsed.tier,
      readonly: parsed.readonly,
      ...(HAS_FILE_OR_CODE_ANCHOR.test(options.userQuery)
        ? { hasFileAnchor: true }
        : {}),
      confidence: parsed.confidence,
      source: "classifier",
      reason: parsed.reason,
      durationMs: elapsed,
    };
  } catch {
    return {
      tier: "complex",
      readonly: false,
      confidence: 0,
      source: "fallback",
      reason: "小脑分类超时或异常，兜底慢车道",
      durationMs: Math.round(performance.now() - start),
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface ResolveRouteOptions {
  classification: RouteClassification;
  mainModel: string;
  fastModel: string;
  routing: RoutingConfig;
  budget?: BudgetOverride;
  /** 兜底全局思考级别覆盖（auto 时按车道自动选） */
  reasoningOverride?: ReasoningEffortSetting;
  /** 按模型 ID 固定的思考级别映射（优先级高于 reasoningOverride） */
  modelReasoning?: Record<string, ReasoningEffortSetting>;
  /** 网关 /v1/models 读取到的真实模型能力映射（按模型 ID 索引） */
  modelCapabilities?: Record<
    string,
    Pick<ModelInfo, "supportsReasoning" | "reasoningLevels">
  >;
  /** 可选：实测模型能力档案映射（按纯模型名索引；省略时自动读取本地持久化档案） */
  modelProfiles?: Record<string, ModelProfile>;
}

/**
 * 综合分级结果 + 预算状态 + 容灾配置 + 按模型固定的思考级别与真实能力，产出可执行的 RouteDecision
 */
export function resolveRouteDecision(options: ResolveRouteOptions): RouteDecision {
  const {
    classification,
    mainModel,
    fastModel,
    routing,
    budget,
    reasoningOverride,
    modelReasoning,
    modelCapabilities,
    modelProfiles,
  } = options;
  const routerFallback = classification.source === "fallback";
  const effectiveFastModel = fastModel.trim() || mainModel;
  const mainTuning = resolveModelTuning(lookupModelProfile(mainModel, modelProfiles));
  const fastTuning = resolveModelTuning(
    lookupModelProfile(effectiveFastModel, modelProfiles),
  );

  const pickEffortForModel = (
    targetModel: string,
    lane: RouteLane,
  ): ReasoningEffort | undefined => {
    const setting: ReasoningEffortSetting =
      modelReasoning?.[targetModel] ?? reasoningOverride ?? "auto";
    const profile = lookupModelProfile(targetModel, modelProfiles);
    const tuning = resolveModelTuning(profile);
    const cap = mergeCapabilityWithProfile(modelCapabilities?.[targetModel], profile);
    const supportedLevels = getModelSupportedReasoningLevels(cap);
    if (supportedLevels.length === 0) return undefined;
    const effectiveFallbackFast =
      !tuning.canDisableReasoning && routing.fastReasoning === "none"
        ? undefined
        : routing.fastReasoning;
    const resolved = resolveEffortForModel({
      setting,
      lane,
      supportedLevels,
      fallbackFast: effectiveFallbackFast,
      fallbackSlow: routing.slowReasoning,
    });
    if (resolved) return resolved;
    // 若配置值不在该模型真实合法列表中，安全回退为该模型在当前车道下的合法默认值
    return resolveEffortForModel({
      setting: "auto",
      lane,
      supportedLevels,
      fallbackFast: effectiveFallbackFast,
      fallbackSlow: routing.slowReasoning,
    });
  };

  // 预算耗尽（100%）：只放行 simple 快车道，拦截 complex
  if (budget?.status === "exhausted" && classification.tier === "complex") {
    return {
      lane: "slow",
      tier: "complex",
      readonly: classification.readonly,
      model: mainModel,
      reasoningEffort: pickEffortForModel(mainModel, "slow"),
      maxSteps: routing.slowMaxSteps,
      toolFilter: "all",
      fallbackModels: routing.fallbackModels,
      routerFallback,
      degraded: false,
      blocked: true,
      blockReason:
        budget.reason ?? "已达到每日费用预算上限（100%），仅允许轻量快车道请求。",
      reason: budget.reason ?? "每日预算耗尽拦截",
      classificationMs: classification.durationMs,
    };
  }

  // 预算告警降级（80%~99%）：complex 请求降级走轻量模型并标 degraded=true
  if (budget?.status === "degraded" && classification.tier === "complex") {
    return {
      lane: "fast",
      tier: "complex",
      readonly: classification.readonly,
      model: effectiveFastModel,
      reasoningEffort: pickEffortForModel(effectiveFastModel, "fast"),
      maxSteps: routing.slowMaxSteps,
      toolFilter: "all",
      fallbackModels: routing.fastFallbackModels,
      routerFallback,
      degraded: true,
      blocked: false,
      reason: budget.reason ?? "达到 80% 预算阈值，已自动降级为轻量模型",
      classificationMs: classification.durationMs,
    };
  }

  // 快车道：tier=simple 且 routing 开启
  if (routing.mode === "auto" && classification.tier === "simple") {
    const fastFallbacks =
      routing.fastFallbackModels.length > 0
        ? routing.fastFallbackModels
        : effectiveFastModel !== mainModel
          ? [mainModel, ...routing.fallbackModels]
          : routing.fallbackModels;

    const fastToolFilter: ToolFilterMode =
      fastTuning.disableTools ||
      classification.noTools ||
      (fastTuning.aggressiveNoTools &&
        classification.readonly &&
        !classification.hasFileAnchor)
        ? "none"
        : (routing.readonlyToolTrim || fastTuning.forceReadonlyToolTrim) &&
            classification.readonly
          ? "readonly"
          : "all";

    return {
      lane: "fast",
      tier: "simple",
      readonly: classification.readonly,
      model: effectiveFastModel,
      reasoningEffort: pickEffortForModel(effectiveFastModel, "fast"),
      maxSteps: routing.fastMaxSteps,
      toolFilter: fastToolFilter,
      fallbackModels: fastFallbacks,
      routerFallback,
      degraded: false,
      blocked: false,
      reason: classification.reason,
      classificationMs: classification.durationMs,
    };
  }

  // 慢车道：旗舰模型 + 高推理 + 只切备用旗舰（不静默降级轻量）
  const slowToolFilter: ToolFilterMode = mainTuning.disableTools
    ? "none"
    : mainTuning.forceReadonlyToolTrim && classification.readonly
      ? "readonly"
      : "all";

  return {
    lane: "slow",
    tier: "complex",
    readonly: classification.readonly,
    model: mainModel,
    reasoningEffort: pickEffortForModel(mainModel, "slow"),
    maxSteps: routing.slowMaxSteps,
    toolFilter: slowToolFilter,
    fallbackModels: routing.fallbackModels,
    routerFallback,
    degraded: false,
    blocked: false,
    reason: classification.reason,
    classificationMs: classification.durationMs,
  };
}

/** 快车道模型主动表达无法完成/需要写权限时的升档信号 */
const FAST_LANE_ESCALATE_PATTERNS: RegExp[] = [
  /(?:我无法直接修改|没有写入|缺少.*写.*工具|当前只读模式无法|需要更强.*模型|超出.*能力范围)/,
  /\b(?:cannot\s+modify|no\s+write\s+tool|read-only\s+tools?\s+only|unable\s+to\s+edit)\b/i,
];

/**
 * 判定快车道结果是否需要单次自动升档到慢车道（防抖：调用方最多触发 1 次）
 */
export function shouldEscalateFastLane(
  assistantText: string,
  hadError: boolean,
): boolean {
  if (hadError) return true;
  if (!assistantText.trim()) return false;
  return FAST_LANE_ESCALATE_PATTERNS.some((re) => re.test(assistantText));
}
