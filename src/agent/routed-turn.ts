import { FallbackLLMClient, type FallbackEventInfo } from "../llm/fallback-client.ts";
import { isFastModelFatallyUnhealthy } from "../llm/health.ts";
import type { ModelProfile } from "../llm/model-probe.ts";
import type { ModelPricing } from "../llm/pricing.ts";
import {
  getModelSupportedReasoningLevels,
  resolveEffortForModel,
  type LLMClient,
  type Message,
  type ModelInfo,
  type ReasoningEffort,
  type ReasoningEffortSetting,
} from "../llm/types.ts";
import type { ToolRegistry } from "../tools/types.ts";
import type { AdaptiveLearner } from "./adaptive-learner.ts";
import type { BudgetGuard } from "./budget-guard.ts";
import type { HookManager } from "./hooks.ts";
import { runAgentLoop } from "./loop.ts";
import {
  applyModelPromptHints,
  lookupModelProfile,
  mergeCapabilityWithProfile,
  resolveModelTuning,
} from "./model-adapter.ts";
import {
  classifyRoute,
  resolveRouteDecision,
  shouldEscalateFastLane,
  type RouteDecision,
  type RoutingConfig,
} from "./model-router.ts";
import type { AgentPattern, PatternEvent } from "./patterns/types.ts";
import type { PermissionMode } from "./permission.ts";
import type { RouteLane, TraceRecorder } from "./trace.ts";
import {
  DIRECT_WRITE_TOOL_NAMES,
  resolveWriteGuardDecision,
  type WriteGuardDecision,
  type WriteGuardMode,
} from "./turn-posture.ts";

export interface PrepareRoutedTurnOptions {
  userQuery: string;
  hasImages?: boolean;
  /** 当上游已经明确跳过/完成分类或希望避免额外小脑往返时，仅用 0ms 规则快路径 */
  rulesOnly?: boolean;
  client: LLMClient;
  mainModel: string;
  fastModel: string;
  routing: RoutingConfig;
  /** 可选：兜底思考级别（auto 时按快慢车道自动决定） */
  reasoningEffort?: ReasoningEffortSetting;
  /** 可选：按模型 ID 固定的思考级别映射 */
  modelReasoning?: Record<string, ReasoningEffortSetting>;
  /** 可选：网关真实模型能力映射（reasoningLevels / supportsReasoning） */
  modelCapabilities?: Record<
    string,
    Pick<ModelInfo, "supportsReasoning" | "reasoningLevels">
  >;
  /** 可选：实测模型档案映射（按纯模型名索引；省略时自动读取本地持久化档案） */
  modelProfiles?: Record<string, ModelProfile>;
  budgetGuard?: BudgetGuard;
  tools: ToolRegistry;
  /** 可选：激活技能声明的 allowed_tools 白名单（硬裁剪） */
  skillAllowedTools?: string[];
  /** 可选：自适应学习器（用于快慢车道历史偏置） */
  adaptiveLearner?: AdaptiveLearner;
  /** 可选：防越权写护栏模式（auto / ask / off，默认 auto） */
  writeGuardMode?: WriteGuardMode;
  /** 可选：当前全局权限模式（auto / plan / ask） */
  permissionMode?: PermissionMode;
  /**
   * 可选：是否保持 tools Schema 列表恒定以保护 Prompt Cache（需上游已挂载 permission-guard 运行时硬拦截）；
   * 为 true 时讨论态不物理增删写工具，避免打穿 tools->system->messages 最前段缓存。
   */
  preserveToolSchemaForCache?: boolean;
}

export interface PreparedRoutedTurn {
  decision: RouteDecision;
  /** 经技能白名单、防越权护栏与快车道只读策略裁剪后的本轮工具视图 */
  turnTools: ToolRegistry;
  /** 本轮防越权护栏判定结果 */
  writeGuard: WriteGuardDecision;
  /** 是否因保缓存而保留了完整 tools Schema（写操作由运行时 permission-guard 拦截） */
  toolSchemaPreservedForCache?: boolean;
}

/**
 * 统一路由准备阶段（供 REPL / `-p` / `AgentRuntime` 共用）：
 * 1) 读取持久化 BudgetGuard 预算状态（保留 5 分钟防抖锁）；
 * 2) 执行 0ms 规则快路径 / 小脑分类 → 产出 RouteDecision；
 * 3) 对 ToolRegistry 执行无副作用硬裁剪（Skill allowed_tools + 快车道 readonly）。
 */
export async function prepareRoutedTurn(
  options: PrepareRoutedTurnOptions,
): Promise<PreparedRoutedTurn> {
  const budgetOverride = options.budgetGuard?.toRouteOverride();
  // 若小脑已确认硬故障（如 404/401/402），跳过小脑分类并把快车道安全回退到主模型，避免每轮白撞墙浪费 TTFT
  const fastModelBroken = isFastModelFatallyUnhealthy(options.client);
  const effectiveFastModel = fastModelBroken
    ? options.mainModel
    : options.fastModel;
  const fastTuning = resolveModelTuning(
    lookupModelProfile(effectiveFastModel, options.modelProfiles),
  );
  const classification = await classifyRoute({
    userQuery: options.userQuery,
    routing: options.routing,
    client: options.client,
    fastModel: effectiveFastModel,
    hasImages: options.hasImages,
    rulesOnly:
      options.rulesOnly ||
      fastModelBroken ||
      fastTuning.preferRulesOverFastClassifier,
    adaptiveLearner: options.adaptiveLearner,
  });
  const decision = resolveRouteDecision({
    classification,
    mainModel: options.mainModel,
    fastModel: effectiveFastModel,
    routing: options.routing,
    budget: budgetOverride,
    reasoningOverride: options.reasoningEffort,
    modelReasoning: options.modelReasoning,
    modelCapabilities: options.modelCapabilities,
    modelProfiles: options.modelProfiles,
  });

  const mainTuning = resolveModelTuning(
    lookupModelProfile(options.mainModel, options.modelProfiles),
  );
  const writeGuard = resolveWriteGuardDecision({
    userQuery: options.userQuery,
    mode: options.writeGuardMode,
    permissionMode: options.permissionMode,
    strictModelPolicy: mainTuning.strictWriteGuard,
  });

  let turnTools = options.tools;
  let toolSchemaPreservedForCache = false;
  if (options.skillAllowedTools && options.skillAllowedTools.length > 0) {
    const subset = turnTools.subset(options.skillAllowedTools);
    if (subset.list().length > 0) turnTools = subset;
  }
  if (writeGuard.trimWriteTools) {
    if (options.preserveToolSchemaForCache) {
      toolSchemaPreservedForCache = true;
    } else {
      turnTools = turnTools.filter(
        (t) => !DIRECT_WRITE_TOOL_NAMES.has(t.definition.name),
      );
    }
  }
  if (decision.toolFilter === "none") {
    turnTools = turnTools.filter(() => false);
  } else if (decision.toolFilter === "readonly") {
    const ro = turnTools.filter((t) => Boolean(t.readOnly));
    if (ro.list().length > 0) turnTools = ro;
  }

  return {
    decision,
    turnTools,
    writeGuard,
    ...(toolSchemaPreservedForCache ? { toolSchemaPreservedForCache: true } : {}),
  };
}

export interface ExecuteRoutedTurnOptions {
  client: LLMClient;
  prepared: PreparedRoutedTurn;
  mainModel: string;
  fastModel: string;
  routing: RoutingConfig;
  /** 可选：兜底思考级别 */
  reasoningEffort?: ReasoningEffortSetting;
  /** 可选：按模型 ID 固定的思考级别映射 */
  modelReasoning?: Record<string, ReasoningEffortSetting>;
  /** 可选：网关真实模型能力映射 */
  modelCapabilities?: Record<
    string,
    Pick<ModelInfo, "supportsReasoning" | "reasoningLevels">
  >;
  /** 可选：实测模型档案映射（按纯模型名索引；省略时自动读取本地持久化档案） */
  modelProfiles?: Record<string, ModelProfile>;
  messages: Message[];
  /** 全量工具注册表（升档至慢车道时恢复完整工具集） */
  fullTools: ToolRegistry;
  cwd: string;
  maxTurnTokens?: number;
  hooks?: HookManager;
  signal?: AbortSignal;
  pattern?: AgentPattern;
  patternArgs?: string;
  trace?: TraceRecorder;
  pricingOverrides?: Record<string, ModelPricing>;
  onFallback?: (info: FallbackEventInfo) => void;
  onEscalate?: (info: { reason: "error" | "insufficient"; toModel: string }) => void;
}

/**
 * 统一双控路由执行事件流（协议无关内核，供 REPL / `-p` / RPC / Web UI 共用）：
 * - 自动用 FallbackLLMClient 包装容灾备胎链；
 * - 快车道异常或模型明确表示无法完成时，自动回滚消息检查点并单次升档至慢车道；
 * - 升档期间暂缓发射快车道 `done`，确保 TraceRecorder 只写 1 条 `turn_end` 且两段 Token/费用全量准确入账。
 */
export async function* executeRoutedTurnStream(
  options: ExecuteRoutedTurnOptions,
): AsyncGenerator<PatternEvent> {
  const { decision, turnTools } = options.prepared;
  const checkpointLen = options.messages.length;

  const wrapClient = (fallbacks: string[]): LLMClient =>
    fallbacks.length > 0
      ? new FallbackLLMClient({
          inner: options.client,
          fallbackModels: fallbacks,
          onFallback: (info) => {
            options.trace?.annotateTurn({
              fallbackUsed: true,
              model: info.toModel,
            });
            options.onFallback?.(info);
          },
        })
      : options.client;

  const createStream = async function* (
    model: string,
    tools: ToolRegistry,
    reasoningEffort: ReasoningEffort | undefined,
    maxSteps: number,
    fallbacks: string[],
  ): AsyncGenerator<PatternEvent> {
    const tuning = resolveModelTuning(lookupModelProfile(model, options.modelProfiles));
    const stableHints = tuning.systemPromptHints;
    const dynamicHint = options.prepared.writeGuard?.promptHint?.trim();
    const origFirst = options.messages[0];
    let swappedSystem = false;
    if (stableHints.length > 0 && origFirst?.role === "system") {
      const hinted = applyModelPromptHints(options.messages, stableHints);
      if (hinted !== options.messages && hinted[0]?.role === "system") {
        options.messages[0] = hinted[0];
        swappedSystem = true;
      }
    }
    // 动态每轮提示（如 writeGuard）注入末尾 user 消息，绝不改动 messages[0]，保护 System Prompt Cache 前缀稳定
    let swappedTailIdx = -1;
    let origTailUser: Message | undefined;
    if (dynamicHint) {
      for (let i = options.messages.length - 1; i >= 0; i--) {
        const m = options.messages[i];
        if (m?.role === "user") {
          swappedTailIdx = i;
          origTailUser = m;
          options.messages[i] = {
            ...m,
            content: `${m.content}\n\n<turn_guard>\n${dynamicHint}\n</turn_guard>`,
          };
          break;
        }
      }
    }
    const ctx = {
      client: wrapClient(fallbacks),
      model,
      fastModel: options.fastModel,
      messages: options.messages,
      tools: tuning.disableTools ? tools.filter(() => false) : tools,
      cwd: options.cwd,
      maxSteps,
      maxTurnTokens: options.maxTurnTokens,
      reasoningEffort,
      hooks: options.hooks,
      signal: options.signal,
      patternArgs: options.patternArgs,
    };
    const stream = options.pattern ? options.pattern.run(ctx) : runAgentLoop(ctx);
    try {
      yield* stream;
    } finally {
      if (swappedSystem && origFirst) {
        options.messages[0] = origFirst;
      }
      if (swappedTailIdx >= 0 && origTailUser) {
        options.messages[swappedTailIdx] = origTailUser;
      }
    }
  };

  const canEscalate =
    decision.lane === "fast" &&
    !decision.degraded &&
    !options.signal?.aborted;

  const runSlowEscalation = async function* (
    reason: "error" | "insufficient",
  ): AsyncGenerator<PatternEvent> {
    options.trace?.annotateTurn({
      escalated: true,
      lane: "slow" as RouteLane,
      model: options.mainModel,
    });
    options.onEscalate?.({ reason, toModel: options.mainModel });
    // 回滚快车道追加的 assistant/tool 消息，保留原始 user 消息重跑慢车道
    options.messages.length = checkpointLen;
    const slowProfile = lookupModelProfile(options.mainModel, options.modelProfiles);
    const slowCap = mergeCapabilityWithProfile(
      options.modelCapabilities?.[options.mainModel],
      slowProfile,
    );
    const slowSupported = getModelSupportedReasoningLevels(slowCap);
    const slowSetting =
      options.modelReasoning?.[options.mainModel] ??
      options.reasoningEffort ??
      "auto";
    const slowEffort =
      resolveEffortForModel({
        setting: slowSetting,
        lane: "slow",
        supportedLevels: slowSupported,
        fallbackFast: options.routing.fastReasoning,
        fallbackSlow: options.routing.slowReasoning,
      }) ??
      resolveEffortForModel({
        setting: "auto",
        lane: "slow",
        supportedLevels: slowSupported,
        fallbackFast: options.routing.fastReasoning,
        fallbackSlow: options.routing.slowReasoning,
      });
    const slowTools =
      options.prepared.writeGuard?.trimWriteTools &&
      !options.prepared.toolSchemaPreservedForCache
        ? options.fullTools.filter(
            (t) => !DIRECT_WRITE_TOOL_NAMES.has(t.definition.name),
          )
        : options.fullTools;
    for await (const ev of createStream(
      options.mainModel,
      slowTools,
      slowEffort,
      options.routing.slowMaxSteps,
      options.routing.fallbackModels,
    )) {
      options.trace?.recordEvent(ev);
      yield ev;
    }
  };

  let assistantText = "";
  let deferredDone: Extract<PatternEvent, { type: "done" }> | null = null;

  try {
    for await (const ev of createStream(
      decision.model,
      turnTools,
      decision.reasoningEffort,
      decision.maxSteps,
      decision.fallbackModels,
    )) {
      if (ev.type === "text_delta") {
        assistantText += ev.text;
      }
      if (ev.type === "done" && canEscalate) {
        // 先暂存 done，等确认不需要升档后再统一落盘并下发，避免同一轮写出两条 turn_end
        deferredDone = ev;
        continue;
      }
      options.trace?.recordEvent(ev);
      yield ev;
    }
  } catch (err) {
    if (!canEscalate || options.signal?.aborted) {
      throw err;
    }
    yield* runSlowEscalation("error");
    return;
  }

  if (canEscalate && shouldEscalateFastLane(assistantText, false)) {
    yield* runSlowEscalation("insufficient");
    return;
  }

  if (deferredDone) {
    options.trace?.recordEvent(deferredDone);
    yield deferredDone;
  }
}
