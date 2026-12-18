import { existsSync } from "node:fs";
import { join } from "node:path";
import { setLoggerContext } from "../logger.ts";
import { getProjectDataDir } from "../paths.ts";
import { stdin as input, stdout as output } from "node:process";
import { AdaptiveLearner } from "../agent/adaptive-learner.ts";
import { BudgetGuard } from "../agent/budget-guard.ts";
import {
  buildSystemPrompt,
  resolvePromptTemplatePath,
} from "../agent/prompt.ts";
import {
  analyzeErrorWithFastModel,
  formatErrorDiagnosisLines,
  type ErrorStage,
} from "../agent/error-analyzer.ts";
import type { ContextHook, HookManager } from "../agent/hooks.ts";
import {
  createDefaultPatternRegistry,
  type PatternRegistry,
} from "../agent/patterns/registry.ts";
import {
  createPermissionHook,
  type PermissionMode,
} from "../agent/permission.ts";
import { resolveContextWindowInfo } from "../agent/session-runtime.ts";
import { summarizeTrace } from "../agent/trace.ts";
import type { SkillMeta } from "../agent/skills.ts";
import {
  createLLMClientFromConfig,
  getConfigFingerprint,
  loadConfig,
  type AppConfig,
} from "../config.ts";
import {
  loadCommandUsageStats,
  type CommandUsageEntry,
} from "../command/ranker.ts";
import {
  loadModelCapabilitiesCache,
  loadModelContextCache,
  loadUserPreferences,
  saveModelCapabilitiesCache,
  saveModelContextCache,
  type CachedModelCapabilities,
} from "../config/preferences.ts";
import { SystemPromptFreezeTracker } from "../agent/system-delta.ts";
import { getModelProfile } from "../config/model-profiles.ts";
import { getPromptCacheManager, PromptCacheObservingLLMClient } from "../llm/prompt-cache.ts";
import { configureDlpService } from "../security/service.ts";
import {
  mergeCapabilityWithProfile,
  resolveModelTuning,
} from "../agent/model-adapter.ts";
import {
  FastModelHealthTracker,
  HealthObservingLLMClient,
} from "../llm/health.ts";
import type {
  ImageAttachment,
  LLMClient,
  ModelInfo,
  ReasoningEffortSetting,
  TokenUsage,
} from "../llm/types.ts";
import type { PluginKernel } from "../plugin/kernel.ts";
import type { LoopToolsService } from "../plugin/loop-tools-plugin.ts";
import type { MemoryService } from "../plugin/memory-plugin.ts";
import type { SessionTree } from "../session/tree.ts";
import { SnapshotManager } from "../snapshot/manager.ts";
import type { SubagentManager } from "../subagent/runner.ts";
import { createAskUserTool } from "../tools/ask-user.ts";
import { listBackgroundJobs } from "../tools/bg-jobs.ts";
import { clearActiveTasks, getActiveTasks, subscribeActiveTasks } from "../tools/tasks.ts";
import { formatTaskDockBadge } from "./live-widgets.ts";
import type { ToolRegistry } from "../tools/types.ts";
import { BottomDock } from "./bottom-dock.ts";
import { promptInteractiveChoice } from "./choice-picker.ts";
import { loadInputHistory } from "./input-history.ts";
import { CopyBuffer } from "./markdown.ts";
import {
  createDeniedOverridePrompter,
  createToolApprovalPrompter,
} from "./repl-approval.ts";
import {
  formatTokenCompact,
  readGitBranchFast,
  renderStatusBar,
  type AiActivityInfo,
} from "./status-bar.ts";
import { loadTheme, setActiveTheme } from "./theme.ts";
import { ANSI } from "./turn-runner.ts";
import { renderDashboardHeader, resolveDashboardWidth } from "./ui-dashboard.ts";

export interface StartReplOptions {
  client: LLMClient;
  config: AppConfig;
  tools: ToolRegistry;
  hooks: HookManager;
  patterns?: PatternRegistry;
  snapshots?: SnapshotManager;
  plugins: PluginKernel;
  customHooks?: ContextHook[];
  session: SessionTree;
  sessionsDir: string;
  debugMode?: boolean;
  initialPattern?: string;
  initialMode?: PermissionMode;
  reloadOverrides?: {
    configPath?: string;
    prompt?: string;
    theme?: string;
    model?: string;
    fastModel?: string;
    reasoningEffort?: ReasoningEffortSetting;
    sandbox?: AppConfig["shellSandbox"]["backend"];
    sandboxNoNetwork?: boolean;
  };
}

/**
 * REPL 运行态状态容器（Facade / State Context 模式）：
 * 将原本散落在 startRepl() 中的 30+ 个可变闭包变量与状态同步方法内聚管理，
 * 使斜杠命令分派器、单轮执行流水线与顶层入口壳彻底解耦。
 */
export class ReplSessionState {
  public config: AppConfig;
  public hookManager: HookManager;
  public session: SessionTree;
  public client: LLMClient;
  public currentModel: string;
  public currentFastModel: string;
  private basePromptName: string;
  private baseIntentGateMode: AppConfig["intentGateMode"];
  public readonly fastModelHealth: FastModelHealthTracker;
  public modelReasoning: Record<string, ReasoningEffortSetting>;
  public readonly tracesDir: string;
  public readonly budgetGuard: BudgetGuard;
  public readonly adaptiveLearner: AdaptiveLearner;
  public debugMode: boolean;
  public permissionMode: PermissionMode;
  public readonly permissionHook: ReturnType<typeof createPermissionHook>;
  public readonly patternRegistry: PatternRegistry;
  public readonly snapshotManager: SnapshotManager;
  public activePatternName: string;
  public currentPlanFile: string | null = null;
  public executingPlanFile: string | null = null;
  public configFingerprint: string;

  public cachedModels: ModelInfo[] = [];
  public modelContextCache: Record<string, number>;
  public modelCapabilitiesCache: Record<string, CachedModelCapabilities>;
  public activeSkills: SkillMeta[] = [];
  public readonly activeSkillSources = new Map<
    string,
    "inline" | "router" | "manual" | "slash"
  >();
  public readonly copyBuffer = new CopyBuffer();
  public readonly systemPromptFreeze = new SystemPromptFreezeTracker();
  public readonly recentImages: ImageAttachment[] = [];
  public recentCommands: string[];
  public commandStats: Record<string, CommandUsageEntry>;
  public readonly inputHistory: string[];

  public currentAiActivity: AiActivityInfo | null = null;
  public aiSpinnerFrame = 0;
  public readonly bottomDock: BottomDock;
  public cachedContextUsedTokens = 0;
  public cachedGitBranch: string | null;
  public cachedRunningSubagents = 0;
  public lastReportedWindowTokens: number | null;

  public readonly sessionUsage = {
    turns: 0,
    steps: 0,
    toolCalls: 0,
    promptTokens: 0,
    completionTokens: 0,
    lastPromptTokens: 0,
    lastCompletionTokens: 0,
    durationMs: 0,
  };
  private readonly inFlightUsage = {
    promptTokens: 0,
    completionTokens: 0,
  };

  private readonly unsubFastHealth: () => void;
  private readonly unsubProfileChange?: () => void;
  private readonly unsubTasks?: () => void;

  constructor(public readonly opts: StartReplOptions) {
    this.config = opts.config;
    this.basePromptName = opts.config.promptName;
    this.baseIntentGateMode = opts.config.intentGateMode;
    this.hookManager = opts.hooks;
    this.session = opts.session;
    this.currentModel =
      opts.reloadOverrides?.model ||
      this.session.modelOverride ||
      this.config.model;
    this.currentFastModel =
      opts.reloadOverrides?.fastModel ||
      this.session.fastModelOverride ||
      this.config.fastModel;
    const cerebellum = opts.plugins?.getService<{
      setModelGetters?: (g: {
        getFastModel?: () => string;
        getMainModel?: () => string;
      }) => void;
      setSessionIdGetter?: (fn: () => string | undefined) => void;
    }>("cerebellum");
    cerebellum?.setModelGetters?.({
      getFastModel: () => this.currentFastModel,
      getMainModel: () => this.currentModel,
    });
    cerebellum?.setSessionIdGetter?.(() => this.session.sessionId);
    this.applySessionPromptAndGate(
      this.session,
      Boolean(opts.reloadOverrides?.prompt),
    );
    this.fastModelHealth = new FastModelHealthTracker({
      getFastModel: () => this.currentFastModel,
    });
    this.client = this.wrapObservedClient(opts.client);
    getPromptCacheManager(this.client)?.setSessionCacheKey(this.session.sessionId);
    setLoggerContext({ sessionId: this.session.sessionId });
    this.syncSubagentRuntime();
    this.modelReasoning = { ...this.config.modelReasoning };
    this.tracesDir = getProjectDataDir(this.config.cwd, "traces");
    this.budgetGuard = new BudgetGuard(
      this.tracesDir,
      this.config.budget,
      this.config.pricing,
    );
    this.adaptiveLearner = new AdaptiveLearner({ cwd: this.config.cwd });
    this.debugMode = Boolean(opts.debugMode);
    this.permissionMode = opts.initialMode ?? "auto";
    this.patternRegistry = opts.patterns ?? createDefaultPatternRegistry();
    this.snapshotManager =
      opts.snapshots ?? new SnapshotManager({ cwd: this.config.cwd });
    this.snapshotManager.setSessionId(this.session.sessionId);
    this.snapshotManager.setNodeIdProvider(() => this.session.headId);
    this.activePatternName =
      opts.initialPattern && this.patternRegistry.has(opts.initialPattern)
        ? opts.initialPattern
        : "react";

    const approvalCallbacks = {
      getActivity: () => this.currentAiActivity,
      setActivity: (next: AiActivityInfo | null) => {
        this.currentAiActivity = next;
      },
      getBottomDock: () => this.bottomDock,
      getCwd: () => this.config.cwd,
      getCerebellum: () =>
        opts.plugins?.getService("cerebellum") as
          | import("../agent/cerebellum/index.ts").CerebellumHub
          | undefined,
    };
    const askToolApproval = createToolApprovalPrompter(approvalCallbacks);
    const askDeniedOverride = createDeniedOverridePrompter(approvalCallbacks);
    this.permissionHook = createPermissionHook({
      cwd: this.config.cwd,
      getMode: () => this.permissionMode,
      askApproval: askToolApproval,
      onDenied: askDeniedOverride,
      getRules: () => this.config.permissions,
    });
    this.hookManager.use(this.permissionHook);

    let autoAskSeq = 0;
    opts.tools.register(
      createAskUserTool(
        input.isTTY && output.isTTY
          ? (req) => {
              autoAskSeq += 1;
              return promptInteractiveChoice({
                ...req,
                stepBadge: req.stepBadge ?? `Q${autoAskSeq}`,
              });
            }
          : undefined,
      ),
    );
    this.unsubTasks = subscribeActiveTasks(() => this.bottomDock.refresh());

    this.configFingerprint = getConfigFingerprint(
      this.config.cwd,
      opts.reloadOverrides?.configPath,
      this.config.promptTemplateFile,
      this.config.themeFile,
    );
    this.modelContextCache = loadModelContextCache();
    this.modelCapabilitiesCache = loadModelCapabilitiesCache();
    this.recentCommands = loadUserPreferences().recentCommands ?? [];
    this.commandStats = loadCommandUsageStats();
    this.inputHistory = loadInputHistory(this.config.cwd);
    this.cachedGitBranch = readGitBranchFast(this.config.cwd);
    this.lastReportedWindowTokens = this.session.getHeadWindowTokens();
    this.hydrateSessionUsageFromTrace();

    this.bottomDock = new BottomDock({
      renderLine: (cols) => this.renderCurrentStatusBar(cols),
    });
    this.unsubFastHealth = this.fastModelHealth.subscribe(() => {
      this.bottomDock.refresh();
    });
    const memSvc = this.opts.plugins.getService<MemoryService>("memory");
    this.unsubProfileChange = memSvc?.onProfileChange?.(() => {
      this.refreshUserProfileInSystemPrompt();
    });
  }

  wrapObservedClient(raw: LLMClient): LLMClient {
    const inner =
      raw instanceof HealthObservingLLMClient
        ? (raw as unknown as { inner: LLMClient }).inner
        : raw;
    const healthWrapped = new HealthObservingLLMClient(inner, this.fastModelHealth);
    const cacheMgr = this.client ? getPromptCacheManager(this.client) : undefined;
    return cacheMgr
      ? new PromptCacheObservingLLMClient(healthWrapped, cacheMgr)
      : healthWrapped;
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

  getCurrentReasoningEffort(): ReasoningEffortSetting {
    const sessionLevel = this.session.reasoningOverrides[this.currentModel];
    if (sessionLevel) {
      return sessionLevel as ReasoningEffortSetting;
    }
    return (
      this.modelReasoning[this.currentModel] ??
      this.config.reasoningEffort ??
      "auto"
    );
  }

  hydrateSessionUsageFromTrace(): void {
    const summary = summarizeTrace(
      join(this.tracesDir, `${this.session.sessionId}.jsonl`),
      this.config.pricing,
    );
    this.sessionUsage.turns = summary.turns;
    this.sessionUsage.steps = summary.totalSteps;
    this.sessionUsage.toolCalls = summary.totalToolCalls;
    this.sessionUsage.promptTokens = summary.totalPromptTokens;
    this.sessionUsage.completionTokens = summary.totalCompletionTokens;
    this.sessionUsage.lastPromptTokens = summary.lastPromptTokens;
    this.sessionUsage.lastCompletionTokens = summary.lastCompletionTokens;
    this.sessionUsage.durationMs = summary.totalDurationMs;
    this.inFlightUsage.promptTokens = 0;
    this.inFlightUsage.completionTokens = 0;
  }

  resetSessionUsage(): void {
    this.sessionUsage.turns = 0;
    this.sessionUsage.steps = 0;
    this.sessionUsage.toolCalls = 0;
    this.sessionUsage.promptTokens = 0;
    this.sessionUsage.completionTokens = 0;
    this.sessionUsage.lastPromptTokens = 0;
    this.sessionUsage.lastCompletionTokens = 0;
    this.sessionUsage.durationMs = 0;
    this.inFlightUsage.promptTokens = 0;
    this.inFlightUsage.completionTokens = 0;
    this.bottomDock.refresh();
  }

  flushInFlightUsage(): void {
    if (
      this.inFlightUsage.promptTokens === 0 &&
      this.inFlightUsage.completionTokens === 0
    ) {
      return;
    }
    this.sessionUsage.promptTokens += this.inFlightUsage.promptTokens;
    this.sessionUsage.completionTokens += this.inFlightUsage.completionTokens;
    this.inFlightUsage.promptTokens = 0;
    this.inFlightUsage.completionTokens = 0;
  }

  recordTurnUsage(u: {
    steps: number;
    toolCalls: number;
    promptTokens: number;
    completionTokens: number;
    durationMs: number;
    lastWindowTokens: number;
    lastPromptTokens?: number;
    lastCompletionTokens?: number;
  }): void {
    this.inFlightUsage.promptTokens = 0;
    this.inFlightUsage.completionTokens = 0;
    this.sessionUsage.turns += 1;
    this.sessionUsage.steps += u.steps;
    this.sessionUsage.toolCalls += u.toolCalls;
    this.sessionUsage.promptTokens += u.promptTokens;
    this.sessionUsage.completionTokens += u.completionTokens;
    if (
      (u.lastPromptTokens && u.lastPromptTokens > 0) ||
      (u.lastCompletionTokens && u.lastCompletionTokens > 0)
    ) {
      this.sessionUsage.lastPromptTokens = u.lastPromptTokens ?? 0;
      this.sessionUsage.lastCompletionTokens = u.lastCompletionTokens ?? 0;
    } else if (u.promptTokens > 0 || u.completionTokens > 0) {
      this.sessionUsage.lastPromptTokens = u.promptTokens;
      this.sessionUsage.lastCompletionTokens = u.completionTokens;
    }
    this.sessionUsage.durationMs += u.durationMs;
    if (u.lastWindowTokens > 0) {
      this.lastReportedWindowTokens = u.lastWindowTokens;
    }
    this.bottomDock.refresh();
  }

  getEffectiveModelsList(): ModelInfo[] {
    const seen = new Set<string>();
    const out: ModelInfo[] = [];
    const cachedById = new Map<string, ModelInfo>();
    for (const m of this.cachedModels) {
      if (m.id && !cachedById.has(m.id)) cachedById.set(m.id, m);
    }
    const pushIfNew = (m: ModelInfo) => {
      if (!m.id || seen.has(m.id)) return;
      seen.add(m.id);
      const rich = cachedById.get(m.id);
      out.push(rich ? { ...m, ...rich } : m);
    };
    if (this.currentModel) {
      pushIfNew({ id: this.currentModel });
    }
    if (this.currentFastModel) {
      pushIfNew({ id: this.currentFastModel });
    }
    const provList = Object.values(this.config.providers);
    const multi = provList.length > 1;
    for (const p of provList) {
      if (p.defaultModel) {
        const id =
          multi && !p.defaultModel.includes("/")
            ? `${p.name}/${p.defaultModel}`
            : p.defaultModel;
        pushIfNew({ id, label: `${p.name} 默认` });
      }
      if (p.fastModel) {
        const id =
          multi && !p.fastModel.includes("/")
            ? `${p.name}/${p.fastModel}`
            : p.fastModel;
        pushIfNew({ id, label: `${p.name} 小脑` });
      }
    }
    for (const m of this.cachedModels) pushIfNew(m);
    return out;
  }

  buildModelCapabilitiesMap(): Record<string, CachedModelCapabilities> {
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
    for (const id of [this.currentModel, this.currentFastModel]) {
      const profile = getModelProfile(id);
      if (profile) {
        const mergedCap = mergeCapabilityWithProfile(merged[id], profile);
        if (mergedCap) {
          merged[id] = { ...(merged[id] ?? {}), ...mergedCap };
        }
      }
    }
    return merged;
  }

  syncModelPricingFromCapabilities(): void {
    const caps = this.buildModelCapabilitiesMap();
    for (const [mId, cap] of Object.entries(caps)) {
      if (cap.pricing && !this.config.pricing[mId]) {
        this.config.pricing[mId] = cap.pricing;
      }
    }
  }

  prefetchGatewayModels(): void {
    if (!this.config.llmConfigured || !this.client.listModels) return;
    void this.client
      .listModels()
      .then((list) => {
        if (list.length > 0) {
          this.cachedModels = list;
          this.modelContextCache = saveModelContextCache(list);
          this.modelCapabilitiesCache = saveModelCapabilitiesCache(list);
          this.syncModelPricingFromCapabilities();
        }
      })
      .catch(() => {});
  }

  refreshUserProfileInSystemPrompt(): void {
    const memSvc = this.opts.plugins.getService<MemoryService>("memory");
    const nextProfileBlock =
      memSvc?.profileStore.formatPromptBlock() || undefined;
    if (nextProfileBlock === this.config.userProfileBlock) return;
    const nextSystemPrompt = buildSystemPrompt({
      cwd: this.config.cwd,
      prompt: this.config.promptTemplateFile || this.config.promptName,
      agentsMd: this.config.agentsMdContent,
      skillsIndex: this.config.skillsIndex,
      extraInstructions: this.config.extraInstructions,
      userProfile: nextProfileBlock,
    });
    this.config = {
      ...this.config,
      userProfileBlock: nextProfileBlock,
      systemPrompt: nextSystemPrompt,
    };
  }

  syncSubagentRuntime(): void {
    const mgr = this.opts.plugins.getService<SubagentManager>("subagent");
    mgr?.updateRuntimeLLM({
      client: this.client,
      model: this.currentModel,
      fastModel: this.currentFastModel,
    });
    const memSvc = this.opts.plugins.getService<MemoryService>("memory");
    memSvc?.updateRuntime?.({
      client: this.client,
      fastModel: this.currentFastModel,
      userName: this.config.userName,
    });
    const loopSvc = this.opts.plugins.getService<LoopToolsService>("loopTools");
    loopSvc?.updateRuntime?.({
      client: this.client,
      model: this.currentModel,
      fastModel: this.currentFastModel,
      config: this.config,
      getSession: () => this.session,
    });
  }

  private applySessionPromptAndGate(
    session: SessionTree,
    keepCliPromptOverride = false,
  ): void {
    const targetGate = session.gateOverride ?? this.baseIntentGateMode;
    const targetPrompt = keepCliPromptOverride
      ? this.config.promptName
      : (session.promptOverride ?? this.basePromptName);

    let nextConfig = this.config;
    if (nextConfig.intentGateMode !== targetGate) {
      nextConfig = { ...nextConfig, intentGateMode: targetGate };
    }
    if (targetPrompt && nextConfig.promptName !== targetPrompt) {
      const resolved = resolvePromptTemplatePath(nextConfig.cwd, targetPrompt);
      if (existsSync(resolved.filePath)) {
        const nextSystemPrompt = buildSystemPrompt({
          cwd: nextConfig.cwd,
          prompt: targetPrompt,
          agentsMd: nextConfig.agentsMdContent,
          skillsIndex: nextConfig.skillsIndex,
          extraInstructions: nextConfig.extraInstructions,
          userProfile: nextConfig.userProfileBlock,
        });
        nextConfig = {
          ...nextConfig,
          promptName: resolved.name,
          promptTemplateFile: resolved.filePath,
          systemPrompt: nextSystemPrompt,
        };
      }
    }
    this.config = nextConfig;
    this.systemPromptFreeze.reset(nextConfig.systemPrompt);
  }

  switchSession(next: SessionTree): void {
    clearActiveTasks();
    this.session = next;
    this.currentModel = next.modelOverride || this.config.model;
    this.currentFastModel = next.fastModelOverride || this.config.fastModel;
    this.permissionMode = this.opts.initialMode ?? "auto";
    this.permissionHook.resetSessionApprovals();
    this.applySessionPromptAndGate(next, false);
    this.configFingerprint = getConfigFingerprint(
      this.config.cwd,
      this.opts.reloadOverrides?.configPath,
      this.config.promptTemplateFile,
      this.config.themeFile,
    );
    this.fastModelHealth.reset();
    getPromptCacheManager(this.client)?.setSessionCacheKey(next.sessionId);
    this.syncSubagentRuntime();
    this.hydrateSessionUsageFromTrace();
    this.bottomDock.refresh();
  }

  private applyReloadedConfig(): AppConfig {
    const ov = this.opts.reloadOverrides;
    const next = loadConfig({
      cwd: this.config.cwd,
      configPath: ov?.configPath,
      prompt: this.session.promptOverride || ov?.prompt,
      theme: ov?.theme,
      model: ov?.model,
      fastModel: ov?.fastModel,
      reasoningEffort: ov?.reasoningEffort,
    });
    if (ov?.sandbox) next.shellSandbox = { ...next.shellSandbox, backend: ov.sandbox };
    if (ov?.sandboxNoNetwork) next.shellSandbox = { ...next.shellSandbox, network: false };
    this.basePromptName = this.session.promptOverride ? this.basePromptName : next.promptName;
    this.baseIntentGateMode = next.intentGateMode;
    this.config = this.session.gateOverride
      ? { ...next, intentGateMode: this.session.gateOverride }
      : next;
    this.currentModel = this.session.modelOverride || ov?.model || next.model;
    this.currentFastModel = this.session.fastModelOverride || ov?.fastModel || next.fastModel;
    this.modelReasoning = { ...next.modelReasoning };
    this.budgetGuard.updateConfig(next.budget);
    configureDlpService(next.dlp, next.cwd);
    this.fastModelHealth.reset();
    this.client = this.wrapObservedClient(createLLMClientFromConfig(next));
    this.syncSubagentRuntime();
    this.configFingerprint = getConfigFingerprint(
      next.cwd,
      ov?.configPath,
      next.promptTemplateFile,
      next.themeFile,
    );
    this.cachedModels = [];
    return next;
  }

  applyFreshConfig(): void {
    this.applyReloadedConfig();
    this.prefetchGatewayModels();
  }

  autoReloadIfChanged(): void {
    const latest = getConfigFingerprint(
      this.config.cwd,
      this.opts.reloadOverrides?.configPath,
      this.config.promptTemplateFile,
      this.config.themeFile,
    );
    if (latest === this.configFingerprint) return;

    const prev = {
      baseUrl: this.config.baseUrl,
      model: this.currentModel,
      fastModel: this.currentFastModel,
      maxSteps: this.config.maxSteps,
      systemPrompt: this.config.systemPrompt,
      themeName: this.config.themeName,
    };

    try {
      const next = this.applyReloadedConfig();
      const disabledHookSet = new Set(next.disabledHooks.map((n) => n.toLowerCase()));
      for (const h of this.hookManager.list()) {
        this.hookManager.setEnabled(h.name, !disabledHookSet.has(h.name.toLowerCase()));
      }
      this.opts.plugins.updatePluginConfigs(next.pluginConfigs);
      try {
        setActiveTheme(loadTheme(next.cwd, next.themeName));
      } catch {
        // 保留原主题
      }

      const changes: string[] = [];
      if (prev.baseUrl !== next.baseUrl) changes.push(`base_url=${next.baseUrl}`);
      if (prev.model !== this.currentModel) changes.push(`model=${this.currentModel}`);
      if (prev.fastModel !== this.currentFastModel) changes.push(`fast_model=${this.currentFastModel}`);
      if (prev.maxSteps !== next.maxSteps) changes.push(`max_steps=${next.maxSteps}`);
      if (prev.themeName !== next.themeName) changes.push(`theme=${next.themeName}`);
      if (prev.systemPrompt !== next.systemPrompt) changes.push("system_prompt=已更新");

      if (changes.length > 0) {
        console.log(
          `${ANSI.dim}[配置已自动热更新] ${changes.join(" | ")}${ANSI.reset}`,
        );
      }
    } catch (err) {
      this.configFingerprint = latest;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `${ANSI.red}[配置热更新失败，保留原配置] ${msg}${ANSI.reset}`,
      );
    }
  }

  getEffectiveContextMaxTokens(): number {
    const meta = this.cachedModels.find((m) => m.id === this.currentModel);
    if (meta?.contextWindow && meta.contextWindow > 1000) {
      return meta.contextWindow;
    }
    const profiled = getModelProfile(this.currentModel)?.l0.contextWindow;
    if (profiled && profiled > 1000) {
      return profiled;
    }
    const cached = this.modelContextCache[this.currentModel];
    if (cached && cached > 1000) {
      return cached;
    }
    return this.config.contextMaxTokens;
  }

  getEffectiveCompactThreshold(): number {
    const configured = this.config.contextCompactThreshold;
    if (Math.abs(configured - 0.75) > 0.001) return configured;
    const tuning = resolveModelTuning(getModelProfile(this.currentModel));
    return tuning.compactThresholdOverride ?? configured;
  }

  syncWindowTokensFromSession(): void {
    this.lastReportedWindowTokens = this.session.getHeadWindowTokens();
  }

  getContextWindowInfo() {
    return resolveContextWindowInfo({
      session: this.session,
      systemPrompt: this.config.systemPrompt,
      toolDefinitions: this.opts.tools.list().map((t) => t.definition),
      lastReportedWindowTokens: this.lastReportedWindowTokens ?? undefined,
    });
  }

  refreshStatusMetrics(): void {
    this.cachedContextUsedTokens = this.getContextWindowInfo().tokens;
    this.cachedGitBranch = readGitBranchFast(this.config.cwd);
    this.cachedRunningSubagents =
      this.opts.plugins
        .getService<SubagentManager>("subagent")
        ?.listJobs()
        .filter((j) => j.status === "running").length ?? 0;
  }

  renderCurrentStatusBar(termCols: number): string {
    const activePat = this.patternRegistry.get(this.activePatternName);
    const aiActivity = this.currentAiActivity
      ? { ...this.currentAiActivity, frameIndex: this.aiSpinnerFrame++ }
      : null;
    return renderStatusBar(
      {
        model: this.currentModel,
        fastModel: this.currentFastModel,
        contextUsedTokens: this.cachedContextUsedTokens,
        contextMaxTokens: this.getEffectiveContextMaxTokens(),
        compactThreshold: this.config.contextCompactThreshold,
        tokenUsage: {
          lastPromptTokens: this.sessionUsage.lastPromptTokens,
          lastCompletionTokens: this.sessionUsage.lastCompletionTokens,
          totalPromptTokens:
            this.sessionUsage.promptTokens + this.inFlightUsage.promptTokens,
          totalCompletionTokens:
            this.sessionUsage.completionTokens +
            this.inFlightUsage.completionTokens,
        },
        gitBranch: this.cachedGitBranch,
        promptName: this.config.promptName,
        themeName: this.config.themeName,
        activeSkillCount: this.activeSkills.length,
        runningSubagents:
          this.cachedRunningSubagents +
          listBackgroundJobs().filter((j) => j.status === "running").length,
        activeTaskBadge: formatTaskDockBadge(getActiveTasks()),
        debugMode: this.debugMode,
        permissionMode: this.permissionMode,
        reasoningEffort: this.getCurrentReasoningEffort(),
        patternBadge:
          activePat && activePat.name !== "react"
            ? `${activePat.icon} ${activePat.label}`
            : undefined,
        aiActivity,
        fastModelHealth: this.config.llmConfigured
          ? this.fastModelHealth.getSnapshot()
          : null,
      },
      termCols,
    );
  }

  bindTurnActivity(prefix?: string) {
    if (!this.bottomDock.isActive()) return undefined;
    this.bottomDock.startAutoRefresh(100);
    return (activity: AiActivityInfo | null) => {
      if (activity) {
        this.currentAiActivity = prefix
          ? { ...activity, label: `${prefix}${activity.label}` }
          : activity;
        this.bottomDock.refresh();
      } else {
        this.currentAiActivity = null;
        this.refreshStatusMetrics();
        this.bottomDock.stopAutoRefresh(true);
      }
    };
  }

  bindTurnUsageUpdates() {
    this.inFlightUsage.promptTokens = 0;
    this.inFlightUsage.completionTokens = 0;
    return (windowTokens: number, usage?: TokenUsage) => {
      let changed = false;
      if (windowTokens > 0) {
        this.lastReportedWindowTokens = windowTokens;
        this.cachedContextUsedTokens = windowTokens;
        changed = true;
      }
      if (usage && (usage.promptTokens > 0 || usage.completionTokens > 0)) {
        this.sessionUsage.lastPromptTokens = usage.promptTokens;
        this.sessionUsage.lastCompletionTokens = usage.completionTokens;
        this.inFlightUsage.promptTokens += usage.promptTokens;
        this.inFlightUsage.completionTokens += usage.completionTokens;
        changed = true;
      }
      if (changed) {
        this.bottomDock.refresh();
      }
    };
  }

  async printSessionExitSummary(): Promise<void> {
    this.bottomDock.detach();
    await this.opts.plugins.disposeAll();
    if (this.session.deleteIfEmpty()) {
      console.log(`${ANSI.dim}Bye!${ANSI.reset}`);
      return;
    }
    const width = resolveDashboardWidth();
    const titlePart = this.session.title ? ` · ${this.session.title}` : "";
    const totalIn = this.sessionUsage.promptTokens + this.inFlightUsage.promptTokens;
    const totalOut =
      this.sessionUsage.completionTokens + this.inFlightUsage.completionTokens;
    const usageNote =
      totalIn > 0 || totalOut > 0
        ? `Token ${formatTokenCompact(totalIn)}→${formatTokenCompact(totalOut)}`
        : `${this.session.getNodeCount()} 节点`;

    console.log("");
    console.log(
      renderDashboardHeader(
        `${ANSI.cyan}${ANSI.bold}会话已保存${ANSI.reset} ${ANSI.green}${this.session.sessionId}${ANSI.reset}${ANSI.dim}${titlePart}${ANSI.reset}`,
        `${ANSI.dim}${usageNote} · 保留 ${this.config.sessionRetentionDays} 天${ANSI.reset}`,
        width,
      ),
    );
    console.log(
      `  ${ANSI.dim}恢复会话: bun start -- -s ${this.session.sessionId}  (或 -s 上下键选择)${ANSI.reset}`,
    );
    console.log(`  ${ANSI.dim}Bye!${ANSI.reset}`);
  }

  async reportRuntimeError(
    err: unknown,
    stage: ErrorStage,
    contextHint?: string,
  ): Promise<void> {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`\n  ${ANSI.red}┃ ✗ 运行异常${ANSI.reset} ${msg}`);
    const diag = await analyzeErrorWithFastModel({
      error: err,
      stage,
      client: this.client,
      fastModel: this.currentFastModel,
      llmConfigured: this.config.llmConfigured,
      activeModel: this.currentModel,
      pattern: this.activePatternName,
      contextHint,
    });
    for (const line of formatErrorDiagnosisLines(diag)) {
      console.error(`  ${ANSI.yellow}┃${ANSI.reset} ${ANSI.yellow}${line.trim()}${ANSI.reset}`);
    }
    console.error(
      `  ${ANSI.dim}┃ 会话保持存活未退出，可直接调整输入或按建议恢复${ANSI.reset}\n`,
    );
  }

  dispose(): void {
    this.unsubFastHealth();
    this.unsubProfileChange?.();
    this.unsubTasks?.();
    this.bottomDock.detach();
    this.opts.plugins
      ?.getService<{ flush?: () => void }>("cerebellum")
      ?.flush?.();
  }
}
