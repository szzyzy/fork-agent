import { getProjectDataDir } from "../paths.ts";
import type { CerebellumHub } from "./cerebellum/index.ts";
import { getModelProfile } from "../config/model-profiles.ts";
import { mergeCapabilityWithProfile } from "./model-adapter.ts";
import {
  loadModelCapabilitiesCache,
  loadModelContextCache,
  saveModelCapabilitiesCache,
  saveModelContextCache,
  type CachedModelCapabilities,
} from "../config/preferences.ts";
import type { ModelPricing } from "../llm/pricing.ts";
import { getPromptCacheManager } from "../llm/prompt-cache.ts";
import {
  getModelSupportedReasoningLevels,
  type ImageAttachment,
  type LLMClient,
  type Message,
  type ModelInfo,
  type ReasoningEffortSetting,
} from "../llm/types.ts";
import type { SessionTree } from "../session/tree.ts";
import type { ToolRegistry } from "../tools/types.ts";
import {
  BudgetGuard,
  DEFAULT_BUDGET_CONFIG,
  type BudgetConfig,
} from "./budget-guard.ts";
import { compactHistoryWithFastModel } from "./compactor.ts";
import {
  runContextPipeline,
  type ContextFileAttribution,
} from "./context-pipeline.ts";
import { collectToolProjectionRules } from "./result-projector.ts";
import type { ContextBudgetBreakdown } from "./context.ts";
import { classifyErrorByRules } from "./error-analyzer.ts";
import type { HookManager } from "./hooks.ts";
import {
  createHeadlessInteractionPort,
  type InteractionPort,
} from "./interaction.ts";
import {
  DEFAULT_ROUTING_CONFIG,
  type RoutingConfig,
} from "./model-router.ts";
import {
  createDefaultPatternRegistry,
  type PatternRegistry,
} from "./patterns/registry.ts";
import type { PatternEvent } from "./patterns/types.ts";
import type {
  createPermissionHook,
  PermissionMode,
} from "./permission.ts";
import {
  executeRoutedTurnStream,
  prepareRoutedTurn,
} from "./routed-turn.ts";
import {
  appendTurnMessagesWithWindowTokens,
  maybeAutoCompact,
  resolveContextWindowInfo,
} from "./session-runtime.ts";
import { SystemPromptFreezeTracker } from "./system-delta.ts";
import { TraceRecorder } from "./trace.ts";
import {
  DEFAULT_WRITE_GUARD_MODE,
  type WriteGuardMode,
} from "./turn-posture.ts";

export interface AgentRuntimeOptions {
  client: LLMClient;
  session: SessionTree;
  tools: ToolRegistry;
  hooks?: HookManager;
  patterns?: PatternRegistry;
  cwd: string;
  model: string;
  fastModel: string;
  systemPrompt: string;
  maxSteps: number;
  contextMaxTokens: number;
  contextCompactThreshold: number;
  contextKeepRecent: number;
  patternName?: string;
  interaction?: InteractionPort;
  /** 可选：Trace 落盘目录（默认 <cwd>/.forkagent/traces） */
  tracesDir?: string;
  /** 是否启用重复 read 折叠（默认 true） */
  foldDuplicateReads?: boolean;
  /** 可选：双控路由配置（未传时默认关闭以保持极简内核直通） */
  routing?: RoutingConfig;
  /** 可选：兜底思考级别（auto | 具体档位） */
  reasoningEffort?: ReasoningEffortSetting;
  /** 可选：按模型 ID 固定的思考级别映射 */
  modelReasoning?: Record<string, ReasoningEffortSetting>;
  /** 可选：每日费用与单轮 Token 预算配置 */
  budget?: BudgetConfig;
  /** 可选：模型单价覆盖表 */
  pricing?: Record<string, ModelPricing>;
  /** 可选：防越权写护栏模式（auto / ask / off，默认 auto） */
  writeGuardMode?: WriteGuardMode;
  /** 可选：当前权限模式（auto / plan / ask，默认 auto） */
  permissionMode?: PermissionMode;
  /** 可选：已挂载到 hooks 的权限引擎实例（用于在热缓存保 Schema 模式下同步单轮防越权覆写） */
  permissionHook?: ReturnType<typeof createPermissionHook>;
  /** 可选：统一小脑协作中枢（用于 P1 联合前哨缓存与背压治理） */
  cerebellum?: CerebellumHub;
  /** 可选：Tool RAG 单轮注入工具预算上限 */
  toolBudget?: number;
}

export interface RuntimeContextSnapshot {
  usedTokens: number;
  source: "api" | "estimate";
  maxTokens: number;
  ratio: number;
  budget: ContextBudgetBreakdown;
  foldedReadCount: number;
  savedTokens: number;
  topReadFiles: ContextFileAttribution[];
}

export interface RuntimeTurnParams {
  prompt: string;
  images?: ImageAttachment[];
  /** 落盘到 SessionTree 的用户消息内容（默认与 prompt 相同；含持久化图片路径时可单独传入） */
  persistedUserMessage?: Message;
  model?: string;
  pattern?: string;
  /** 可选：单轮思考级别覆盖（auto | none | low | medium | high） */
  reasoningEffort?: ReasoningEffortSetting;
  maxSteps?: number;
  signal?: AbortSignal;
  injectedSkillsText?: string;
}

export interface RuntimeTurnResult {
  sessionId: string;
  headId: string | null;
  steps: number;
  text: string;
  finishReason: string | null;
  hitMaxSteps: boolean;
  compacted: boolean;
  foldedReadCount: number;
  savedTokens: number;
  lastWindowTokens: number;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

/**
 * 协议无关的统一 Agent 运行时内核（AgentRuntime）：
 * 统一封装会话状态、模型上限缓存、上下文管线（重复 read 折叠 + Token 归因）、
 * 自动 Compaction、人在回路 InteractionPort、AgentLoop/Pattern 执行与 Trace 旁路落盘。
 * CLI REPL、Headless `-p`、JSON-RPC 与 Web UI 均可作为薄适配层复用同一内核。
 */
export class AgentRuntime {
  public session: SessionTree;
  public model: string;
  public fastModel: string;
  public reasoningEffort: ReasoningEffortSetting;
  public modelReasoning: Record<string, ReasoningEffortSetting>;
  public systemPrompt: string;
  public patternName: string;
  public permissionMode: PermissionMode;
  public readonly patterns: PatternRegistry;
  public readonly interaction: InteractionPort;

  private cachedModels: ModelInfo[] = [];
  private modelContextCache: Record<string, number> = loadModelContextCache();
  private modelCapabilitiesCache: Record<string, CachedModelCapabilities> =
    loadModelCapabilitiesCache();
  private lastReportedWindowTokens: number;
  private readonly tracesDir: string;
  private readonly foldDuplicateReads: boolean;
  private readonly routing: RoutingConfig;
  private readonly budget: BudgetConfig;
  private readonly pricing?: Record<string, ModelPricing>;
  private readonly writeGuardMode: WriteGuardMode;
  private readonly permissionHook?: ReturnType<typeof createPermissionHook>;
  private readonly systemPromptFreeze = new SystemPromptFreezeTracker();
  /** 持久化单例预算守卫（保留 5 分钟防抖锁，跨轮生效） */
  public readonly budgetGuard: BudgetGuard;

  constructor(private readonly opts: AgentRuntimeOptions) {
    this.session = opts.session;
    this.model = opts.model;
    this.fastModel = opts.fastModel;
    this.reasoningEffort = opts.reasoningEffort ?? "auto";
    this.modelReasoning = { ...(opts.modelReasoning ?? {}) };
    this.systemPrompt = opts.systemPrompt;
    this.patterns = opts.patterns ?? createDefaultPatternRegistry();
    this.patternName =
      opts.patternName && this.patterns.has(opts.patternName)
        ? opts.patternName
        : "react";
    this.interaction = opts.interaction ?? createHeadlessInteractionPort();
    this.lastReportedWindowTokens = this.session.getHeadWindowTokens();
    this.tracesDir = opts.tracesDir ?? getProjectDataDir(opts.cwd, "traces");
    this.foldDuplicateReads = opts.foldDuplicateReads ?? true;
    this.routing = opts.routing ?? { ...DEFAULT_ROUTING_CONFIG, mode: "off" };
    this.budget = opts.budget ?? DEFAULT_BUDGET_CONFIG;
    this.pricing = opts.pricing;
    this.writeGuardMode = opts.writeGuardMode ?? DEFAULT_WRITE_GUARD_MODE;
    this.permissionMode = opts.permissionMode ?? "auto";
    this.permissionHook = opts.permissionHook;
    this.budgetGuard = new BudgetGuard(
      this.tracesDir,
      this.budget,
      this.pricing,
    );
  }

  setSession(next: SessionTree): void {
    this.session = next;
    this.systemPromptFreeze.reset();
    this.syncWindowTokensFromSession();
  }

  /** 在切换会话、切换 Prompt 模板或手动压缩后重置冻结的 System Prompt 基线 */
  resetSystemPromptFreeze(nextBaseline?: string): void {
    this.systemPromptFreeze.reset(nextBaseline);
  }

  syncWindowTokensFromSession(): void {
    this.lastReportedWindowTokens = this.session.getHeadWindowTokens();
  }

  updateCachedModels(models: ModelInfo[]): void {
    if (models.length > 0) {
      this.cachedModels = models;
      this.modelContextCache = saveModelContextCache(models);
      this.modelCapabilitiesCache = saveModelCapabilitiesCache(models);
    }
  }

  getModelCapabilitiesMap(): Record<string, CachedModelCapabilities> {
    const merged: Record<string, CachedModelCapabilities> = {
      ...this.modelCapabilitiesCache,
    };
    for (const m of this.cachedModels) {
      if (
        m.supportsReasoning !== undefined ||
        (m.reasoningLevels && m.reasoningLevels.length > 0) ||
        m.pricing
      ) {
        merged[m.id] = {
          ...(merged[m.id] ?? {}),
          ...(m.supportsReasoning !== undefined
            ? { supportsReasoning: m.supportsReasoning }
            : {}),
          ...(m.reasoningLevels && m.reasoningLevels.length > 0
            ? { reasoningLevels: m.reasoningLevels }
            : {}),
          ...(m.pricing ? { pricing: m.pricing } : {}),
        };
      }
    }
    const activeProfile = getModelProfile(this.model);
    if (activeProfile) {
      const cap = mergeCapabilityWithProfile(merged[this.model], activeProfile);
      if (cap) merged[this.model] = { ...(merged[this.model] ?? {}), ...cap };
    }
    return merged;
  }

  getModelReasoningLevels(modelOverride?: string): string[] {
    const id = modelOverride || this.model;
    return getModelSupportedReasoningLevels(this.getModelCapabilitiesMap()[id]);
  }

  getEffectiveModelReasoning(): Record<string, ReasoningEffortSetting> {
    const merged: Record<string, ReasoningEffortSetting> = {
      ...this.modelReasoning,
    };
    for (const [mId, lvl] of Object.entries(this.session.reasoningOverrides)) {
      if (lvl) merged[mId] = lvl as ReasoningEffortSetting;
    }
    return merged;
  }

  getEffectiveReasoningSetting(modelOverride?: string): ReasoningEffortSetting {
    const id = modelOverride || this.model;
    const sessionLvl = this.session.reasoningOverrides[id];
    if (sessionLvl) return sessionLvl as ReasoningEffortSetting;
    return this.modelReasoning[id] ?? this.reasoningEffort ?? "auto";
  }

  getCachedModels(): ModelInfo[] {
    return this.cachedModels;
  }

  getEffectiveContextMaxTokens(modelOverride?: string): number {
    const targetModel = modelOverride || this.model;
    const meta = this.cachedModels.find((m) => m.id === targetModel);
    if (meta?.contextWindow && meta.contextWindow > 1000) {
      return meta.contextWindow;
    }
    const cached = this.modelContextCache[targetModel];
    if (cached && cached > 1000) {
      return cached;
    }
    return this.opts.contextMaxTokens;
  }

  /**
   * 获取统一上下文快照（窗口占用、实测/估算来源、重复 read 可省空间、Top 文件归因）
   */
  getContextSnapshot(): RuntimeContextSnapshot {
    const toolDefs = this.opts.tools.definitions();
    const pipe = runContextPipeline({
      messages: this.session.getActiveMessages(this.systemPrompt),
      toolDefinitions: toolDefs,
      cwd: this.opts.cwd,
      foldDuplicateReads: this.foldDuplicateReads,
      toolProjections: collectToolProjectionRules(this.opts.tools),
    });
    const win = resolveContextWindowInfo({
      session: this.session,
      systemPrompt: this.systemPrompt,
      toolDefinitions: toolDefs,
      lastReportedWindowTokens: this.lastReportedWindowTokens,
    });
    const maxTokens = this.getEffectiveContextMaxTokens();
    return {
      usedTokens: win.tokens,
      source: win.source,
      maxTokens,
      ratio: maxTokens > 0 ? Number((win.tokens / maxTokens).toFixed(3)) : 0,
      budget: pipe.budget,
      foldedReadCount: pipe.foldedReadCount,
      savedTokens: pipe.savedTokens,
      topReadFiles: pipe.topReadFiles,
    };
  }

  /**
   * 执行完整单轮推理：自动压缩 -> ContextPipeline 装配 -> Trace 记录 -> Loop/Pattern 执行 -> 持久化
   */
  async runTurn(
    params: RuntimeTurnParams,
    onEvent?: (event: PatternEvent) => void,
    retriedAfterOverflow = false,
  ): Promise<RuntimeTurnResult> {
    const model = params.model?.trim() || this.model;
    const maxSteps = params.maxSteps ?? this.opts.maxSteps;
    const toolDefs = this.opts.tools.definitions();

    const frozenSys = this.systemPromptFreeze.resolveForTurn(this.systemPrompt);

    const compactRes = await maybeAutoCompact({
      session: this.session,
      client: this.opts.client,
      fastModel: this.fastModel,
      systemPrompt: frozenSys.systemPrompt,
      toolDefinitions: toolDefs,
      lastReportedWindowTokens: this.lastReportedWindowTokens,
      maxTokens: this.getEffectiveContextMaxTokens(model),
      compactThreshold: this.opts.contextCompactThreshold,
      keepRecentMessages: this.opts.contextKeepRecent,
      cerebellum: this.opts.cerebellum,
    });
    let effectiveDeltaBlock = frozenSys.deltaBlock;
    if (compactRes.compacted) {
      this.syncWindowTokensFromSession();
      this.systemPromptFreeze.reset(this.systemPrompt);
      effectiveDeltaBlock = undefined;
    }
    const baseActiveMessages = compactRes.compacted
      ? this.session.getActiveMessages(this.systemPrompt)
      : compactRes.activeMessages;

    const userMsg: Message = {
      role: "user",
      content: params.prompt,
      ...(params.images && params.images.length > 0
        ? { images: params.images }
        : {}),
    };
    const cacheSnap = getPromptCacheManager(this.opts.client)?.getSnapshot();
    const cacheWarm = cacheSnap?.state === "warm";
    const ctxSnap = this.getContextSnapshot();
    const pipe = runContextPipeline({
      messages: [...baseActiveMessages, userMsg],
      toolDefinitions: toolDefs,
      cwd: this.opts.cwd,
      foldDuplicateReads: this.foldDuplicateReads,
      cacheWarm,
      contextPressureRatio: ctxSnap.ratio,
      injectedSkillsText: params.injectedSkillsText,
      contextDeltaText: effectiveDeltaBlock,
    });
    const activeMessages = pipe.messages;
    const prevLen = activeMessages.length;

    const targetPatternName = params.pattern?.trim() || this.patternName;
    const selectedPattern = this.patterns.get(targetPatternName);
    const effectiveRouting: RoutingConfig = {
      ...this.routing,
      slowMaxSteps: maxSteps,
    };
    const effectiveModelReasoning: Record<string, ReasoningEffortSetting> = {
      ...this.getEffectiveModelReasoning(),
      ...(params.reasoningEffort ? { [model]: params.reasoningEffort } : {}),
    };
    const modelCapabilities = this.getModelCapabilitiesMap();
    const prepared = await prepareRoutedTurn({
      userQuery: params.prompt,
      hasImages: Boolean(params.images && params.images.length > 0),
      client: this.opts.client,
      mainModel: model,
      fastModel: this.fastModel,
      routing: effectiveRouting,
      reasoningEffort: params.reasoningEffort ?? this.reasoningEffort,
      modelReasoning: effectiveModelReasoning,
      modelCapabilities,
      budgetGuard: this.budgetGuard,
      tools: this.opts.tools,
      cwd: this.opts.cwd,
      writeGuardMode: this.writeGuardMode,
      permissionMode: this.permissionMode,
      cerebellum: this.opts.cerebellum,
      preserveToolSchemaForCache: Boolean(cacheWarm && this.permissionHook),
    });

    if (prepared.decision.blocked) {
      const reason =
        prepared.decision.blockReason ?? "已达到每日费用预算上限（100%）。";
      return {
        sessionId: this.session.sessionId,
        headId: this.session.headId,
        steps: 0,
        text: `[预算熔断] ${reason}`,
        finishReason: "budget_exceeded",
        hitMaxSteps: false,
        compacted: compactRes.compacted,
        foldedReadCount: pipe.foldedReadCount,
        savedTokens: pipe.savedTokens,
        lastWindowTokens: this.lastReportedWindowTokens,
      };
    }

    const tracer = new TraceRecorder(
      this.session.sessionId,
      this.tracesDir,
      this.pricing,
    );
    tracer.startTurn({
      model: prepared.decision.model,
      pattern: selectedPattern?.name ?? "react",
      lane: prepared.decision.lane,
      readonly: prepared.decision.readonly,
      routerFallback: prepared.decision.routerFallback,
      degraded: prepared.decision.degraded,
      toolCount: prepared.turnTools.list().length,
      foldedReadCount: pipe.foldedReadCount,
      savedTokens: pipe.savedTokens,
    });

    let steps = 0;
    let finishReason: string | null = null;
    let hitMaxSteps = false;
    let lastAssistantText = "";
    let stepText = "";
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    let lastWindowTokens = 0;
    let hasUsage = false;
    let hadToolError = false;

    const stream = executeRoutedTurnStream({
      client: this.opts.client,
      prepared,
      mainModel: model,
      fastModel: this.fastModel,
      routing: effectiveRouting,
      reasoningEffort: params.reasoningEffort ?? this.reasoningEffort,
      modelReasoning: effectiveModelReasoning,
      modelCapabilities,
      messages: activeMessages,
      fullTools: this.opts.tools,
      cwd: this.opts.cwd,
      maxTurnTokens: this.budget.maxTokensPerTurn,
      toolBudget: this.opts.toolBudget,
      hooks: this.opts.hooks,
      signal: params.signal,
      pattern: selectedPattern,
      patternArgs:
        selectedPattern?.name === "workflow" ? params.prompt : undefined,
      trace: tracer,
      pricingOverrides: this.pricing,
    });

    if (
      prepared.writeGuard.turnPermissionModeOverride &&
      this.permissionMode !== "plan"
    ) {
      this.permissionHook?.setTurnModeOverride(
        prepared.writeGuard.turnPermissionModeOverride,
        prepared.writeGuard.posture.reason,
      );
    }

    try {
      for await (const event of stream) {
        onEvent?.(event);

        switch (event.type) {
          case "step_start":
            steps = event.step;
            stepText = "";
            break;
          case "text_delta":
            stepText += event.text;
            lastAssistantText = stepText;
            break;
          case "tool_call_end":
            if (event.result.isError) hadToolError = true;
            break;
          case "usage":
            hasUsage = true;
            promptTokens += event.usage.promptTokens;
            completionTokens += event.usage.completionTokens;
            totalTokens += event.usage.totalTokens;
            lastWindowTokens =
              event.usage.promptTokens + event.usage.completionTokens;
            if (lastWindowTokens > 0) {
              this.lastReportedWindowTokens = lastWindowTokens;
            }
            break;
          case "done":
            steps = event.steps;
            finishReason = event.finishReason;
            hitMaxSteps = event.hitMaxSteps;
            break;
        }
      }
    } catch (err) {
      const historyOnly = compactRes.activeMessages.filter(
        (m) => m.role !== "system",
      );
      const canAutoCompactRetry =
        !retriedAfterOverflow &&
        !params.signal?.aborted &&
        classifyErrorByRules(err).diagnosis.category === "context_overflow" &&
        historyOnly.length > 2;
      if (canAutoCompactRetry) {
        const keepRecent = Math.max(
          2,
          Math.min(this.opts.contextKeepRecent, Math.floor(historyOnly.length / 2)),
        );
        try {
          const compacted = await compactHistoryWithFastModel({
            client: this.opts.client,
            fastModel: this.fastModel,
            historyMessages: historyOnly,
            keepRecentMessages: keepRecent,
          });
          this.session.appendCompaction({
            summary: compacted.summary,
            compactedCount: compacted.compactedCount,
            keptMessages: compacted.keptMessages,
          });
          this.syncWindowTokensFromSession();
          this.systemPromptFreeze.reset(this.systemPrompt);
          getPromptCacheManager(this.opts.client)?.invalidate("auto_compact_overflow");
          this.permissionHook?.clearTurnModeOverride();
          return await this.runTurn(params, onEvent, true);
        } catch {
          throw err;
        }
      }
      throw err;
    } finally {
      this.permissionHook?.clearTurnModeOverride();
    }

    // 原子落盘 user + 本轮新增 assistant/tool（末尾 assistant 附带真实 windowTokens）
    const isFirstMessage = this.session.getNodeCount() === 0;
    const persistedUser = params.persistedUserMessage ?? userMsg;
    const addedTurnMessages = activeMessages.slice(prevLen);
    this.session.appendMessage(persistedUser);
    appendTurnMessagesWithWindowTokens(
      this.session,
      addedTurnMessages,
      lastWindowTokens,
    );
    if (isFirstMessage && params.prompt) {
      const autoTitle = params.prompt.replace(/\s+/g, " ").slice(0, 28);
      this.session.setTitle(autoTitle);
    }

    await this.opts.hooks?.runAfterTurn({
      steps,
      hadToolError,
      newMessages: [persistedUser, ...addedTurnMessages],
      cwd: this.opts.cwd,
    });

    return {
      sessionId: this.session.sessionId,
      headId: this.session.headId,
      steps,
      text: lastAssistantText,
      finishReason,
      hitMaxSteps,
      compacted: compactRes.compacted,
      foldedReadCount: pipe.foldedReadCount,
      savedTokens: pipe.savedTokens,
      lastWindowTokens,
      ...(hasUsage
        ? { usage: { promptTokens, completionTokens, totalTokens } }
        : {}),
    };
  }
}
