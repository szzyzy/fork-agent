import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import process, { stdin as input, stdout as output } from "node:process";
import { compactHistoryWithFastModel } from "../agent/compactor.ts";
import {
  analyzeContextBudget,
  estimateTokens,
  estimateToolsSchemaTokens,
  renderBudgetBar,
} from "../agent/context.ts";
import { runContextPipeline } from "../agent/context-pipeline.ts";
import {
  appendTurnMessagesWithWindowTokens,
  maybeAutoCompact,
  resolveContextWindowInfo,
} from "../agent/session-runtime.ts";
import { TraceRecorder } from "../agent/trace.ts";
import {
  buildGoalContinuePrompt,
  buildGoalInitialPrompt,
  cleanAllGoals,
  computeVerifyFailureFingerprint,
  createGoalRecord,
  DEFAULT_GOAL_DONE_RETENTION_HOURS,
  evaluateGoalDoneCriteria,
  hasGoalDoneSignal,
  listGoalRecords,
  parseGoalArgs,
  runGoalVerifyCommand,
  updateGoalRecord,
} from "../agent/goal-runner.ts";
import type { ContextHook, HookManager } from "../agent/hooks.ts";
import {
  createDefaultPatternRegistry,
  type PatternRegistry,
} from "../agent/patterns/registry.ts";
import type { AgentPattern } from "../agent/patterns/types.ts";
import { discoverWorkflows } from "../agent/patterns/workflow.ts";
import {
  createPermissionHook,
  type ApprovalDecision,
  type PermissionMode,
} from "../agent/permission.ts";
import {
  cleanAllPlans,
  DEFAULT_DONE_PLAN_RETENTION_HOURS,
  listPlans,
  loadPlan,
  savePlan,
  updatePlanStatus,
} from "../agent/plan-store.ts";
import type { McpService } from "../plugin/mcp-plugin.ts";
import type { PluginKernel } from "../plugin/kernel.ts";
import {
  extractInlineSubagentMentions,
  formatSubagentDirectiveForTurn,
  type SubagentManager,
} from "../subagent/runner.ts";
import {
  extractImageAttachmentsFromText,
  formatBytesCompact,
  loadImageFileAsAttachment,
  readSystemClipboard,
} from "./clipboard.ts";
import { formatHelpText, resolveSlashCommandHelp } from "./commands.ts";
import { createStepDebuggerHook } from "./debugger.ts";
import {
  getGlobalProviderConfigPath,
  persistModelSelection,
  removeProviderFromConfigFile,
  runInitWizard,
  setDefaultProviderInConfigFile,
  upsertProviderInConfigFile,
  type ModelSaveScope,
} from "./init-wizard.ts";
import { BottomDock } from "./bottom-dock.ts";
import { appendInputHistory, loadInputHistory } from "./input-history.ts";
import {
  readGitBranchFast,
  renderStatusBar,
  type AiActivityInfo,
} from "./status-bar.ts";
import {
  CopyBuffer,
  copyToClipboard,
  renderMarkdownText,
} from "./markdown.ts";
import {
  detectInlineImageProtocol,
  getImageDimensions,
  openImageExternally,
  renderInlineImage,
} from "./preview.ts";
import {
  closeInteractiveInput,
  readInteractiveInput,
} from "./prompt-input.ts";
import { formatRelativeTime } from "./session-picker.ts";
import {
  applyUpgrade,
  checkForUpdates,
  getUpdateNoticeAndScheduleCheck,
  rollbackUpgrade,
} from "./updater.ts";
import {
  getActiveTheme,
  listThemes,
  loadTheme,
  setActiveTheme,
  type Theme,
} from "./theme.ts";
import {
  buildSystemPrompt,
  listPromptProfiles,
  resolvePromptTemplatePath,
} from "../agent/prompt.ts";
import { learnSkillFromSession } from "../agent/skill-learner.ts";
import { classifyIntentClarity, isTrivialInput } from "../agent/intent-gate.ts";
import { BudgetGuard } from "../agent/budget-guard.ts";
import {
  executeRoutedTurnStream,
  prepareRoutedTurn,
} from "../agent/routed-turn.ts";
import {
  extractInlineSkillMentions,
  formatAssembledSkillsForTurn,
  routeSkillsWithFastModel,
  shouldUseSkillRouter,
} from "../agent/skill-router.ts";
import { parseSkillFrontmatter, type SkillMeta } from "../agent/skills.ts";
import {
  createLLMClientFromConfig,
  getConfigFingerprint,
  getGlobalProviderFilePath,
  loadConfig,
  maskApiKey,
  type AppConfig,
  type LoadConfigOverrides,
} from "../config.ts";
import {
  loadCommandUsageStats,
  recordCommandUsage,
  type CommandUsageEntry,
} from "../command/ranker.ts";
import {
  DEFAULT_USER_NAME,
  getDefaultPreferencesPath,
  loadModelCapabilitiesCache,
  loadModelContextCache,
  loadUserPreferences,
  recordRecentCommand,
  saveModelCapabilitiesCache,
  saveModelContextCache,
  saveUserPreferences,
  type CachedModelCapabilities,
} from "../config/preferences.ts";
import {
  getModelSupportedReasoningLevels,
  type ReasoningEffortSetting,
} from "../llm/types.ts";
import { defaultProtocolRegistry } from "../llm/protocols/registry.ts";
import type { ImageAttachment, LLMClient, Message, ModelInfo } from "../llm/types.ts";
import { generateShortTitle } from "../session/namer.ts";
import { SessionTree } from "../session/tree.ts";
import {
  setActiveSnapshotManager,
  SnapshotManager,
} from "../snapshot/manager.ts";
import { createAskUserTool } from "../tools/ask-user.ts";
import type { ToolRegistry } from "../tools/types.ts";
import { promptInteractiveChoice } from "./choice-picker.ts";
import { runCommandSelector } from "./selector-engine.ts";
import {
  ANSI,
  formatToolArgsPreview,
  printSessionReplay,
  runAgentTurn,
  T,
} from "./turn-runner.ts";
import { handleSlashCommand } from "./slash-handlers/index.ts";

export { runAgentTurn } from "./turn-runner.ts";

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
  reloadOverrides?: LoadConfigOverrides;
}

/**
 * 交互式终端 REPL（Stage 3：接入树形 JSONL 会话持久化 + /fork 分叉 + 小脑自动命名）
 */
export async function startRepl(opts: StartReplOptions): Promise<void> {
  let client = opts.client;
  let config = opts.config;
  let hookManager = opts.hooks;
  let session = opts.session;
  let currentModel = config.model;
  const modelReasoning: Record<string, ReasoningEffortSetting> = {
    ...config.modelReasoning,
  };
  const getCurrentReasoningEffort = (): ReasoningEffortSetting =>
    modelReasoning[currentModel] ?? config.reasoningEffort ?? "auto";
  const tracesDir = join(config.cwd, ".forkagent", "traces");
  const budgetGuard = new BudgetGuard(tracesDir, config.budget, config.pricing);
  let currentFastModel = config.fastModel;
  let debugMode = Boolean(opts.debugMode);
  let permissionMode: PermissionMode = opts.initialMode ?? "auto";
  const patternRegistry = opts.patterns ?? createDefaultPatternRegistry();
  const snapshotManager =
    opts.snapshots ?? new SnapshotManager({ cwd: config.cwd });
  snapshotManager.setSessionId(session.sessionId);
  setActiveSnapshotManager(snapshotManager);
  let activePatternName =
    opts.initialPattern && patternRegistry.has(opts.initialPattern)
      ? opts.initialPattern
      : "react";
  /** 当前会话专属的最新 Plan 方案文件路径（多终端/多方案彼此隔离，不互相覆盖） */
  let currentPlanFile: string | null = null;
  let executingPlanFile: string | null = null;
  const sessionUsage = {
    turns: 0,
    steps: 0,
    toolCalls: 0,
    promptTokens: 0,
    completionTokens: 0,
    durationMs: 0,
  };
  const recordTurnUsage = (u: {
    steps: number;
    toolCalls: number;
    promptTokens: number;
    completionTokens: number;
    durationMs: number;
  }) => {
    sessionUsage.turns += 1;
    sessionUsage.steps += u.steps;
    sessionUsage.toolCalls += u.toolCalls;
    sessionUsage.promptTokens += u.promptTokens;
    sessionUsage.completionTokens += u.completionTokens;
    sessionUsage.durationMs += u.durationMs;
  };

  let currentAiActivity: AiActivityInfo | null = null;
  let aiSpinnerFrame = 0;
  let bottomDock: BottomDock | null = null;

  const askToolApproval = (call: {
    name: string;
    arguments: string;
  }): Promise<ApprovalDecision> => {
    if (!input.isTTY) return Promise.resolve("allow_once");
    const prevActivity = currentAiActivity;
    currentAiActivity = {
      label: `等待审批 [${call.name}]`,
      startedAt: prevActivity?.startedAt ?? performance.now(),
      showAbortHint: false,
    };
    bottomDock?.refresh();
    const preview = formatToolArgsPreview(call.arguments);
    output.write(
      `\n${ANSI.yellow}🛡 [审批] 允许执行 [${call.name}] ${preview} ?${ANSI.reset} ${ANSI.dim}(y 放行一次 / a 本会话放行 / n 拒绝)${ANSI.reset} `,
    );
    return new Promise<ApprovalDecision>((resolve) => {
      const wasRaw = input.isRaw;
      input.setRawMode(true);
      input.resume();
      const onKey = (chunk: Buffer | string) => {
        const key = (typeof chunk === "string" ? chunk : chunk.toString("utf-8"))
          .trim()
          .toLowerCase();
        input.off("data", onKey);
        if (!wasRaw) input.setRawMode(false);
        input.pause();
        currentAiActivity = prevActivity;
        bottomDock?.refresh();
        if (key === "a") {
          output.write(`${ANSI.green}→ 本会话自动放行 ${call.name}${ANSI.reset}\n`);
          resolve("allow_session");
        } else if (key === "y" || key === "") {
          output.write(`${ANSI.green}→ 放行一次${ANSI.reset}\n`);
          resolve("allow_once");
        } else {
          output.write(`${ANSI.red}→ 已拒绝${ANSI.reset}\n`);
          resolve("deny");
        }
      };
      input.on("data", onKey);
    });
  };

  const permissionHook = createPermissionHook({
    getMode: () => permissionMode,
    askApproval: askToolApproval,
  });
  hookManager.use(permissionHook);

  // 注册交互式 ask_user 工具（readOnly: true，在 Plan 模式下天然放行，支持鼠标左键点击 + ↑/↓ + 自定义填写）
  opts.tools.register(
    createAskUserTool(
      input.isTTY && output.isTTY
        ? (req) => promptInteractiveChoice(req)
        : undefined,
    ),
  );
  let configFingerprint = getConfigFingerprint(
    config.cwd,
    opts.reloadOverrides?.configPath,
    config.promptTemplateFile,
    config.themeFile,
  );

  const { colors: bc, icons: bi, name: activeThemeName } = T();
  const modelStatusLine = config.llmConfigured
    ? `Brain: ${currentModel} | Fast: ${currentFastModel}`
    : `${bc.warning}⚠ 尚未配置模型（${config.llmMissingReason ?? "请运行 /init"}）${bc.reset}`;
  console.log(
    `${bc.primary}╭─ ${bc.bold}${bi.assistant} ForkAgent v0.3${bc.reset} ${bc.muted}· Theme: ${activeThemeName} · Prompt: ${config.promptName}${bc.reset}`,
  );
  console.log(`${bc.primary}│${bc.reset} ${bc.muted}${modelStatusLine}${bc.reset}`);
  console.log(
    `${bc.primary}│${bc.reset} ${bc.muted}Session: ${session.sessionId}${session.title ? ` (${session.title})` : ""} | Nodes: ${session.getNodeCount()} | HEAD: ${session.headId ?? "root"}${bc.reset}`,
  );
  console.log(
    `${bc.primary}╰─${bc.reset} ${bc.muted}输入 / 或 $ 按 Tab 上下选命令与技能 · /theme 换主题 · Ctrl+C 保存退出${bc.reset}`,
  );
  const updateNotice = getUpdateNoticeAndScheduleCheck();
  if (updateNotice) {
    console.log(`${bc.warning}${updateNotice}${bc.reset}`);
  }
  console.log();

  let cachedModels: ModelInfo[] = [];
  const getEffectiveModelsList = (): ModelInfo[] => {
    const seen = new Set<string>();
    const out: ModelInfo[] = [];
    const pushIfNew = (m: ModelInfo) => {
      if (!m.id || seen.has(m.id)) return;
      seen.add(m.id);
      out.push(m);
    };
    for (const m of cachedModels) pushIfNew(m);
    if (currentModel) pushIfNew({ id: currentModel, label: "当前大脑模型" });
    if (currentFastModel) pushIfNew({ id: currentFastModel, label: "当前小脑模型" });
    const provList = Object.values(config.providers);
    const multi = provList.length > 1;
    for (const p of provList) {
      if (p.defaultModel) {
        pushIfNew({
          id: multi ? `${p.name}/${p.defaultModel}` : p.defaultModel,
          label: `[${p.name} · ${p.api}] 默认大脑`,
        });
      }
      if (p.fastModel) {
        pushIfNew({
          id: multi ? `${p.name}/${p.fastModel}` : p.fastModel,
          label: `[${p.name} · ${p.api}] 默认小脑`,
        });
      }
    }
    return out;
  };
  let modelContextCache: Record<string, number> = loadModelContextCache();
  let modelCapabilitiesCache: Record<string, CachedModelCapabilities> =
    loadModelCapabilitiesCache();
  const buildModelCapabilitiesMap = (): Record<
    string,
    CachedModelCapabilities
  > => {
    const merged: Record<string, CachedModelCapabilities> = {
      ...modelCapabilitiesCache,
    };
    for (const m of cachedModels) {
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
    return merged;
  };
  const syncModelPricingFromCapabilities = () => {
    const caps = buildModelCapabilitiesMap();
    for (const [mId, cap] of Object.entries(caps)) {
      if (cap.pricing && !config.pricing[mId]) {
        config.pricing[mId] = cap.pricing;
      }
    }
  };
  const prefetchGatewayModels = () => {
    if (!config.llmConfigured || !client.listModels) return;
    void client
      .listModels()
      .then((list) => {
        if (list.length > 0) {
          cachedModels = list;
          modelContextCache = saveModelContextCache(list);
          modelCapabilitiesCache = saveModelCapabilitiesCache(list);
          syncModelPricingFromCapabilities();
        }
      })
      .catch(() => {});
  };

  const syncSubagentRuntime = () => {
    const mgr = opts.plugins.getService<SubagentManager>("subagent");
    mgr?.updateRuntimeLLM({
      client,
      model: currentModel,
      fastModel: currentFastModel,
    });
  };

  const applyFreshConfig = () => {
    const next = loadConfig({
      cwd: config.cwd,
      configPath: opts.reloadOverrides?.configPath,
      prompt: opts.reloadOverrides?.prompt,
      theme: opts.reloadOverrides?.theme,
    });
    config = next;
    currentModel = next.model;
    currentFastModel = next.fastModel;
    client = createLLMClientFromConfig(next);
    syncSubagentRuntime();
    configFingerprint = getConfigFingerprint(
      next.cwd,
      opts.reloadOverrides?.configPath,
      next.promptTemplateFile,
      next.themeFile,
    );
    prefetchGatewayModels();
  };

  // 新用户首次启动未配置模型时：立即给出醒目提示，并在交互式终端一键引导快速配好
  if (!config.llmConfigured) {
    if (input.isTTY && output.isTTY) {
      const startPick = await promptInteractiveChoice({
        question: `检测到${config.llmMissingReason ?? "尚未配置大模型"}，是否现在快速配置？`,
        options: [
          {
            label: "立即快速配置（推荐 · 30 秒搞定）",
            description: "选择服务商、填入 API Key 并自动拉取可选模型（独立保存在 ~/.forkagent/provider.yml）",
          },
          {
            label: "稍后再配（先进入命令行浏览功能）",
            description: "进入后随时输入 /init 即可打开配置向导",
          },
        ],
        allowCustom: false,
      });
      if (!startPick.cancelled && startPick.selectedIndex === 0) {
        const wiz = await runInitWizard({ cwd: config.cwd, autoTriggered: true });
        if (wiz.saved) {
          applyFreshConfig();
          if (config.llmConfigured) {
            console.log(
              `${ANSI.green}✓ 模型已就绪: ${currentModel} (${config.baseUrl})，现在可以直接输入问题开始对话！${ANSI.reset}\n`,
            );
          }
        }
      } else {
        console.log(
          `${ANSI.yellow}💡 提示: 当前尚未配置大模型，发送对话前请先输入 /init 完成配置。${ANSI.reset}\n`,
        );
      }
    } else {
      console.log(
        `${ANSI.yellow}💡 [首次使用提示] ${config.llmMissingReason ?? "尚未配置大模型"} — 请运行 \`forkagent --init\` 或在对话中输入 \`/init\` 快速配置（独立保存在 ~/.forkagent/provider.yml）。${ANSI.reset}\n`,
      );
    }
  } else {
    // 后台零阻塞预拉取网关模型元数据，自动适配各模型真实 contextWindow 与 /model Tab 补全
    prefetchGatewayModels();
  }

  const getEffectiveContextMaxTokens = (): number => {
    const meta = cachedModels.find((m) => m.id === currentModel);
    if (meta?.contextWindow && meta.contextWindow > 1000) {
      return meta.contextWindow;
    }
    const cached = modelContextCache[currentModel];
    if (cached && cached > 1000) {
      return cached;
    }
    return config.contextMaxTokens;
  };
  /** 当前会话分支激活的粘性技能（多轮保持，避免第 2 轮追问“继续”丢失 SOP；可用 /skill off 卸载） */
  let activeSkills: SkillMeta[] = [];
  const activeSkillSources = new Map<
    string,
    "manual" | "inline" | "router" | "slash"
  >();
  const copyBuffer = new CopyBuffer();
  const recentImages: ImageAttachment[] = [];
  let recentCommands: string[] = loadUserPreferences().recentCommands ?? [];
  let commandStats: Record<string, CommandUsageEntry> = loadCommandUsageStats();

  // 如果是恢复的历史会话，自动在终端回放之前的对话内容（同时把历史中的代码块/表格加入 CopyBuffer）
  if (session.getNodeCount() > 0) {
    printSessionReplay(
      session.getActiveMessages(config.systemPrompt),
      copyBuffer,
      20,
      config.userName,
    );
  }

  /** 检测 YAML 配置文件是否变更，若变更则无感热更新（保留当前对话树） */
  function autoReloadIfChanged(): void {
    const latest = getConfigFingerprint(
      config.cwd,
      opts.reloadOverrides?.configPath,
      config.promptTemplateFile,
      config.themeFile,
    );
    if (latest === configFingerprint) return;

    const prev = {
      baseUrl: config.baseUrl,
      model: currentModel,
      fastModel: currentFastModel,
      maxSteps: config.maxSteps,
      systemPrompt: config.systemPrompt,
      themeName: config.themeName,
    };

    try {
      const next = loadConfig({
        cwd: config.cwd,
        configPath: opts.reloadOverrides?.configPath,
        prompt: opts.reloadOverrides?.prompt,
        theme: opts.reloadOverrides?.theme,
      });
      configFingerprint = getConfigFingerprint(
        next.cwd,
        opts.reloadOverrides?.configPath,
        next.promptTemplateFile,
        next.themeFile,
      );
      config = next;
      currentModel = next.model;
      currentFastModel = next.fastModel;
      client = createLLMClientFromConfig(next);
      syncSubagentRuntime();
      const disabledHookSet = new Set(
        next.disabledHooks.map((n) => n.toLowerCase()),
      );
      for (const h of hookManager.list()) {
        hookManager.setEnabled(h.name, !disabledHookSet.has(h.name.toLowerCase()));
      }
      opts.plugins.updatePluginConfigs(next.pluginConfigs);
      cachedModels = [];
      try {
        setActiveTheme(loadTheme(next.cwd, next.themeName));
      } catch {
        // 保留原主题
      }

      const changes: string[] = [];
      if (prev.baseUrl !== next.baseUrl) changes.push(`base_url=${next.baseUrl}`);
      if (prev.model !== next.model) changes.push(`model=${next.model}`);
      if (prev.fastModel !== next.fastModel) changes.push(`fast_model=${next.fastModel}`);
      if (prev.maxSteps !== next.maxSteps) changes.push(`max_steps=${next.maxSteps}`);
      if (prev.themeName !== next.themeName) changes.push(`theme=${next.themeName}`);
      if (prev.systemPrompt !== next.systemPrompt) changes.push("system_prompt=已更新");

      if (changes.length > 0) {
        console.log(
          `${ANSI.dim}[配置已自动热更新] ${changes.join(" | ")}${ANSI.reset}`,
        );
      }
    } catch (err) {
      configFingerprint = latest;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `${ANSI.red}[配置热更新失败，保留原配置] ${msg}${ANSI.reset}`,
      );
    }
  }

  // 从当前项目/目录加载持久化输入历史（按整条输入存储，保留多行内容）
  const inputHistory: string[] = loadInputHistory(config.cwd);

  // 固定贴底状态栏快照指标（在每轮开始/结束刷新，供 DECSTBM 底栏与 AI 实时过程共享）
  let cachedContextUsedTokens = 0;
  let cachedGitBranch: string | null = readGitBranchFast(config.cwd);
  let cachedRunningSubagents = 0;

  /** 记录最近一次 API 真实回传的窗口占用（prompt+completion），启动/恢复会话时优先从 HEAD 节点还原 */
  let lastReportedWindowTokens = session.getHeadWindowTokens();

  const syncWindowTokensFromSession = () => {
    lastReportedWindowTokens = session.getHeadWindowTokens();
  };

  const getContextWindowInfo = () =>
    resolveContextWindowInfo({
      session,
      systemPrompt: config.systemPrompt,
      toolDefinitions: opts.tools.list().map((t) => t.definition),
      lastReportedWindowTokens,
    });

  const refreshStatusMetrics = () => {
    // 优先采用 API 真实 usage（执行中每步回传，或从 SessionTree HEAD 节点还原）；无真实值时回退本地启发式估算
    cachedContextUsedTokens = getContextWindowInfo().tokens;
    cachedGitBranch = readGitBranchFast(config.cwd);
    cachedRunningSubagents =
      opts.plugins
        .getService<SubagentManager>("subagent")
        ?.listJobs()
        .filter((j) => j.status === "running").length ?? 0;
  };

  const renderCurrentStatusBar = (termCols: number): string => {
    const activePat = patternRegistry.get(activePatternName);
    const aiActivity = currentAiActivity
      ? { ...currentAiActivity, frameIndex: aiSpinnerFrame++ }
      : null;
    return renderStatusBar(
      {
        model: currentModel,
        fastModel: currentFastModel,
        contextUsedTokens: cachedContextUsedTokens,
        contextMaxTokens: getEffectiveContextMaxTokens(),
        compactThreshold: config.contextCompactThreshold,
        gitBranch: cachedGitBranch,
        promptName: config.promptName,
        themeName: config.themeName,
        activeSkillCount: activeSkills.length,
        runningSubagents: cachedRunningSubagents,
        debugMode,
        permissionMode,
        reasoningEffort: getCurrentReasoningEffort(),
        patternBadge:
          activePat && activePat.name !== "react"
            ? `${activePat.icon} ${activePat.label}`
            : undefined,
        aiActivity,
      },
      termCols,
    );
  };

  bottomDock = new BottomDock({
    renderLine: renderCurrentStatusBar,
  });

  const bindTurnActivity = (prefix?: string) => {
    if (!bottomDock?.isActive()) return undefined;
    bottomDock.startAutoRefresh(100);
    return (activity: AiActivityInfo | null) => {
      if (activity) {
        currentAiActivity = prefix
          ? { ...activity, label: `${prefix}${activity.label}` }
          : activity;
        bottomDock?.refresh();
      } else {
        currentAiActivity = null;
        refreshStatusMetrics();
        bottomDock?.stopAutoRefresh(true);
      }
    };
  };

  // 执行期间实时回传窗口占用给底栏（非 TTY 同样记录，供 /usage /context 与会话持久化复用）
  const bindTurnUsageUpdates = () => {
    return (windowTokens: number) => {
      if (windowTokens > 0) {
        lastReportedWindowTokens = windowTokens;
        cachedContextUsedTokens = windowTokens;
      }
    };
  };

  const printSessionExitSummary = async () => {
    bottomDock?.detach();
    await opts.plugins.disposeAll();
    if (session.getNodeCount() === 0) {
      session.deleteIfEmpty();
      console.log("Bye!");
      return;
    }
    console.log(
      `\n${ANSI.cyan}会话已保存${ANSI.reset}: ${ANSI.green}${session.sessionId}${ANSI.reset}${session.title ? ` (${session.title})` : ""} ${ANSI.dim}[保留 ${config.sessionRetentionDays} 天]${ANSI.reset}`,
    );
    console.log(
      `${ANSI.dim}下次恢复: bun start -- -s ${session.sessionId}  (或 bun start -- -s 上下键选择)${ANSI.reset}`,
    );
    console.log("Bye!");
  };

  refreshStatusMetrics();
  bottomDock.attach();

  try {
  while (true) {
    const { colors: pc, icons: pi } = T();
    const headTag = session.headId
      ? `${pc.muted}@${session.headId}${pc.reset}`
      : "";
    const debugTag = debugMode ? `${pc.warning}[DEBUG] ${pc.reset}` : "";
    refreshStatusMetrics();
    bottomDock.refresh();

    const displayUser = config.userName || DEFAULT_USER_NAME;
    const inputResult = await readInteractiveInput({
      prompt: `${debugTag}${pc.user}${pi.user} ${displayUser}${headTag}${pc.user}>${pc.reset} `,
      history: inputHistory,
      readClipboard: async () => {
        const clip = await readSystemClipboard(config.cwd);
        if (clip.kind === "image") {
          return { kind: "image", image: clip.attachment };
        }
        if (clip.kind === "text") {
          return { kind: "text", text: clip.text };
        }
        return null;
      },
      resolveDroppedImage: (rawText) =>
        loadImageFileAsAttachment(rawText, config.cwd),
      statusLine: renderCurrentStatusBar,
      completionCtx: {
        getPromptProfiles: () => listPromptProfiles(config.cwd),
        getSkills: () => config.skills,
        getCachedModels: () => getEffectiveModelsList(),
        getSessions: () => SessionTree.listSessions(opts.sessionsDir),
        getCopyableBlocks: () => copyBuffer.list(),
        getThemes: () => listThemes(config.cwd),
        getPlugins: () => opts.plugins.list(),
        getPluginCommands: () => opts.plugins.listCommands(),
        getSubagents: () =>
          opts.plugins.getService<SubagentManager>("subagent")?.listStatuses() ??
          [],
        getPatterns: () => patternRegistry.list(),
        getWorkflows: () => discoverWorkflows(config.cwd),
        getPlans: () =>
          listPlans(join(config.cwd, ".forkagent", "plans"), config.planRetentionDays),
        getCheckoutTargets: () => session.listCheckoutCandidates(),
        getSnapshots: () => snapshotManager.list(),
        getProviders: () => Object.values(config.providers),
        getRecentCommands: () => recentCommands,
        getCommandStats: () => commandStats,
        getSituation: () => {
          const maxTok = getEffectiveContextMaxTokens();
          return {
            llmConfigured: config.llmConfigured,
            inPlanMode: permissionMode === "plan",
            hasPendingPlan: Boolean(currentPlanFile),
            contextRatio: maxTok > 0 ? cachedContextUsedTokens / maxTok : 0,
            snapshotCount: snapshotManager.list().length,
            nodeCount: session.getNodeCount(),
            hasHistorySessions: SessionTree.listSessions(opts.sessionsDir).length > 1,
          };
        },
        getCwd: () => config.cwd,
      },
    });
    if (inputResult === null) {
      await printSessionExitSummary();
      break;
    }
    const line = inputResult.text;
    const pendingImages = inputResult.images;

    const trimmed = line.trim();
    if (!trimmed) continue;

    appendInputHistory(config.cwd, trimmed, inputHistory);

    autoReloadIfChanged();

    let userInputForTurn: string | null = trimmed;
    let oneShotPattern: AgentPattern | undefined;
    let oneShotPatternArgs: string | undefined;

    if (trimmed.startsWith("/")) {
      // 支持 `/技能名 [补充任务]` 一步直达立刻执行该技能
      const [firstTok, ...restToks] = trimmed.split(/\s+/);
      const maybeSkillName = firstTok!.slice(1).toLowerCase();
      const matchedSkill = config.skills.find(
        (s) => s.name.toLowerCase() === maybeSkillName,
      );

      if (matchedSkill) {
        if (!activeSkills.some((x) => x.name === matchedSkill.name)) {
          activeSkills.push(matchedSkill);
          activeSkillSources.set(matchedSkill.name, "slash");
        }
        const extraTask = restToks.join(" ").trim();
        console.log(
          `${ANSI.dim}⚡ [直接执行技能] ${matchedSkill.name}${ANSI.reset}`,
        );
        userInputForTurn =
          extraTask || `请严格按照技能 ${matchedSkill.name} 的步骤执行。`;
      } else if (
        firstTok!.toLowerCase() === "/grill-me" ||
        (firstTok!.toLowerCase() === "/plan" &&
          restToks.length > 0 &&
          restToks[0]!.toLowerCase() === "/grill-me")
      ) {
        // 支持 `/grill-me <需求>` 与组合写法 `/plan /grill-me <需求>`：进入只读 Plan 模式并启动交互式设计拷问
        permissionMode = "plan";
        permissionHook.resetSessionApprovals();
        const isCombined = firstTok!.toLowerCase() === "/plan";
        const rawTopic = isCombined
          ? trimmed.replace(/^\/plan\s+\/grill-me\b/i, "").trim()
          : trimmed.replace(/^\/grill-me\b/i, "").trim();
        console.log(
          `${ANSI.yellow}🔥 [Grill-Me 逐题拷问 · 只读 Plan 模式]${ANSI.reset} ${ANSI.dim}每轮只问 1 个关键决策，根据你的回答动态推进，对齐后再出最终 Plan${ANSI.reset}`,
        );
        userInputForTurn = buildGrillMePrompt(rawTopic);
      } else if (
        firstTok!.toLowerCase() === "/plan" &&
        restToks.length > 0 &&
        !["on", "off", "list", "reject", "cancel", "clean"].includes(
          restToks[0]!.toLowerCase(),
        )
      ) {
        // 支持 `/plan <任务描述>` 一步直达：自动开启只读 Plan 模式并注入结构化规划指令立刻执行
        permissionMode = "plan";
        permissionHook.resetSessionApprovals();
        const planTask = trimmed.slice(firstTok!.length).trim();
        console.log(
          `${ANSI.yellow}📋 [已开启只读 Plan 模式]${ANSI.reset} ${ANSI.dim}正在只读调研并制定方案（不会修改文件，确认后可输入 /plan off 恢复执行）${ANSI.reset}`,
        );
        userInputForTurn =
          `[Plan 只读规划指令] 当前处于只读 Plan 模式，禁止修改任何文件或执行写命令。` +
          `调研纪律：最多用 3~5 步并行只读工具（glob / grep / read）快速摸清核心结构，不要陷入逐文件精读，尽快收束并输出结构清晰的实施计划（包含：现状诊断、按优先级排列的改造方案、涉及文件与步骤、验证方式），末尾等待用户确认后再动手。\n\n` +
          `用户需求：${planTask}`;
      } else if (
        firstTok!.toLowerCase() === "/proceed" ||
        firstTok!.toLowerCase() === "/plando" ||
        firstTok!.toLowerCase() === "/go"
      ) {
        // 一键批准 Plan 方案并执行：自动解除只读 Plan 模式，无需手动 /plan off
        let rawNote = trimmed.slice(firstTok!.length).trim();
        let nextMode: PermissionMode = "auto";
        if (rawNote === "--ask" || rawNote.startsWith("--ask ")) {
          nextMode = "ask";
          rawNote = rawNote.slice("--ask".length).trim();
        }
        permissionMode = nextMode;
        permissionHook.resetSessionApprovals();
        const modeLabel =
          nextMode === "ask" ? "ask（每步写操作询问审批）" : "auto（自动执行）";

        // 绑定当前会话专属的 Plan 文件（若用户指定了具体 .md 文件名也支持直接加载）
        let planFileToRun = currentPlanFile;
        const firstNoteTok = rawNote.split(/\s+/)[0] ?? "";
        if (firstNoteTok.endsWith(".md")) {
          const candidate = join(config.cwd, ".forkagent", "plans", firstNoteTok);
          if (existsSync(candidate)) {
            planFileToRun = candidate;
            rawNote = rawNote.slice(firstNoteTok.length).trim();
          }
        }

        let planContext = "";
        if (planFileToRun && existsSync(planFileToRun)) {
          const rec = loadPlan(planFileToRun, config.planRetentionDays);
          if (rec?.body) {
            updatePlanStatus(planFileToRun, "running");
            executingPlanFile = planFileToRun;
            planContext = `\n\n[已批准的方案原文 (${rec.fileName})]:\n${rec.body}`;
          }
        }

        console.log(
          `${ANSI.green}🚀 [已批准计划 · 切换至 ${modeLabel}]${ANSI.reset} ${ANSI.dim}${planFileToRun ? `(${planFileToRun}) ` : ""}开始按方案逐步实现并运行测试验证...${ANSI.reset}`,
        );
        const scopeClause = rawNote
          ? `\n用户补充执行范围/要求：${rawNote}`
          : "";
        userInputForTurn =
          `[执行批准指令] 用户已批准本会话的 Plan 方案，已自动解除只读限制（当前模式: ${nextMode}）。` +
          `请严格按照已批准的实施计划逐步动手修改代码，每完成一个阶段务必运行测试确保全部通过，完成后简要汇报改动与验证结果。${scopeClause}${planContext}`;
      } else if (
        firstTok!.toLowerCase() === "/goal" ||
        firstTok!.toLowerCase() === "/task"
      ) {
        const rawGoalArg = trimmed.slice(firstTok!.length).trim();
        const parsedGoal = parseGoalArgs(rawGoalArg);
        const goalsDir = join(config.cwd, ".forkagent", "goals");

        if (parsedGoal.subcommand === "list") {
          const recs = listGoalRecords(goalsDir);
          if (recs.length === 0) {
            console.log(
              `${ANSI.dim}暂无自治目标记录。用法: /goal [--verify "bun test"] [--max-rounds 10] <目标>${ANSI.reset}\n`,
            );
          } else {
            console.log(`\n自治目标记录 (${recs.length}) — 目录: ${goalsDir}`);
            for (const r of recs.slice(0, 15)) {
              const badge =
                r.status === "done"
                  ? `${ANSI.green}[done]${ANSI.reset}`
                  : r.status === "stopped"
                    ? `${ANSI.yellow}[stopped]${ANSI.reset}`
                    : r.status === "failed"
                      ? `${ANSI.red}[failed]${ANSI.reset}`
                      : `${ANSI.cyan}[running]${ANSI.reset}`;
              const rem =
                r.status === "done"
                  ? `剩余 ${r.remainingHours}h`
                  : `剩余 ${r.remainingDays} 天`;
              console.log(
                `  - ${ANSI.cyan}${r.fileName}${ANSI.reset} ${badge} (${r.rounds}/${r.maxRounds}轮 · ${rem}) — ${r.goal}`,
              );
            }
            console.log("");
          }
          continue;
        }

        if (parsedGoal.subcommand === "clean") {
          const n = cleanAllGoals(goalsDir);
          console.log(`${ANSI.green}已清理 ${n} 个自治目标记录文件。${ANSI.reset}\n`);
          continue;
        }

        if (parsedGoal.subcommand === "show") {
          const recs = listGoalRecords(goalsDir);
          if (recs.length === 0) {
            console.log(`${ANSI.dim}暂无自治目标记录。${ANSI.reset}\n`);
            continue;
          }
          const hit = parsedGoal.target
            ? recs.find(
                (r) =>
                  r.fileName === parsedGoal.target ||
                  r.fileName.includes(parsedGoal.target!),
              )
            : recs[0];
          if (!hit) {
            console.log(
              `${ANSI.yellow}未找到匹配的 Goal 记录: ${parsedGoal.target}（用 /goal list 查看）${ANSI.reset}\n`,
            );
            continue;
          }
          console.log(`\n${ANSI.cyan}── ${hit.fileName} ──${ANSI.reset}`);
          console.log(readFileSync(hit.filePath, "utf-8").trim());
          console.log("");
          continue;
        }

        if (!parsedGoal.goal) {
          console.log(
            `${ANSI.yellow}用法: /goal [--verify "bun test"] [--max-rounds 10] <总目标>${ANSI.reset}\n`,
          );
          continue;
        }
        if (!config.llmConfigured) {
          console.log(
            `${ANSI.yellow}⚠ 尚未配置大模型（${config.llmMissingReason ?? "未配置"}），请先输入 /init 完成配置后再启动 /goal。${ANSI.reset}\n`,
          );
          continue;
        }

        // 若此前停在只读 Plan 模式，启动 /goal 时自动切回 auto 放开执行权限
        if (permissionMode === "plan") {
          permissionMode = "auto";
          permissionHook.resetSessionApprovals();
        }

        // Goal = Skill + Loop：若目标文本中带 $skill-name，自动继承该 Skill 的 SOP / verify / max_rounds / done_criteria
        const goalSkills = extractInlineSkillMentions(
          parsedGoal.goal,
          config.skills,
        );
        const primarySkill = goalSkills[0];
        let skillSopBody: string | undefined;
        if (primarySkill && existsSync(primarySkill.filePath)) {
          try {
            skillSopBody = parseSkillFrontmatter(
              readFileSync(primarySkill.filePath, "utf-8"),
            ).body;
          } catch {
            // 忽略读取异常
          }
        }
        const effectiveVerifyCmd = parsedGoal.verifyCmd ?? primarySkill?.verify;
        const effectiveMaxRounds = rawGoalArg.includes("--max-rounds")
          ? parsedGoal.maxRounds
          : (primarySkill?.maxRounds ?? parsedGoal.maxRounds);
        const effectiveDoneCriteria = primarySkill?.doneCriteria ?? [];

        const goalStart = performance.now();
        const goalRec = createGoalRecord(goalsDir, {
          sessionId: session.sessionId,
          goal: parsedGoal.goal,
          verifyCmd: effectiveVerifyCmd,
          maxRounds: effectiveMaxRounds,
        });

        const { colors: gc } = T();
        const skillTag = primarySkill ? ` · Skill: $${primarySkill.name}` : "";
        const dodTag =
          effectiveDoneCriteria.length > 0
            ? ` · DoD: ${effectiveDoneCriteria.length} 条`
            : "";
        console.log(
          `${gc.primary}╭─ 🎯 启动持久自治目标 (/goal)${gc.reset} ${gc.muted}(最多 ${effectiveMaxRounds} 轮${skillTag}${effectiveVerifyCmd ? ` · 验收: ${effectiveVerifyCmd}` : ""}${dodTag})${gc.reset}\n` +
            `${gc.primary}╰─${gc.reset} ${parsedGoal.goal} ${gc.muted}(随时按 Ctrl+C 安全刹车)${gc.reset}\n`,
        );

        let roundPrompt = buildGoalInitialPrompt(
          parsedGoal.goal,
          effectiveVerifyCmd,
          effectiveMaxRounds,
          primarySkill
            ? {
                skillName: primarySkill.name,
                sopBody: skillSopBody,
                doneCriteria: effectiveDoneCriteria,
              }
            : undefined,
        );
        let totalGoalSteps = 0;
        let idleRounds = 0;
        let finalStatus: "done" | "stopped" | "failed" = "stopped";
        let completedRounds = 0;
        let lastVerifyFailureFp = "";
        let sameVerifyFailureCount = 0;
        let lastCriteriaFailureFp = "";
        let sameCriteriaFailureCount = 0;

        for (let round = 1; round <= effectiveMaxRounds; round++) {
          completedRounds = round;
          console.log(
            `${ANSI.dim}──── 🎯 [Goal 第 ${round}/${effectiveMaxRounds} 轮] ────${ANSI.reset}`,
          );

          // 每轮自动检查上下文预算，必要时小脑无损压缩防爆窗（统一复用 API 实测 / 含 Tool Schema 估算口径）
          const goalCompact = await maybeAutoCompact({
            session,
            client,
            fastModel: currentFastModel,
            systemPrompt: config.systemPrompt,
            toolDefinitions: opts.tools.list().map((t) => t.definition),
            lastReportedWindowTokens,
            maxTokens: getEffectiveContextMaxTokens(),
            compactThreshold: config.contextCompactThreshold,
            keepRecentMessages: config.contextKeepRecent,
            onBeforeCompact: ({ usedTokens, source }) => {
              const prefix = source === "api" ? "" : "~";
              console.log(
                `${ANSI.dim}🗜️ [Goal 自动压缩上下文] ${prefix}${usedTokens} tokens，小脑无损压缩中...${ANSI.reset}`,
              );
            },
            onCompacted: (compacted) => {
              console.log(
                `${ANSI.green}✓ 压缩完成${ANSI.reset} ${ANSI.dim}(~${compacted.tokensBefore} -> ~${compacted.tokensAfter} tokens)${ANSI.reset}`,
              );
            },
          });
          if (goalCompact.compacted) {
            syncWindowTokensFromSession();
          }
          const goalMessages = goalCompact.activeMessages;

          goalMessages.push({ role: "user", content: roundPrompt });
          const prevLen = goalMessages.length;

          const roundAbort = new AbortController();
          const onGoalSigint = () => roundAbort.abort();
          process.once("SIGINT", onGoalSigint);

          try {
            const turnRes = await runAgentTurn({
              client,
              model: currentModel,
              messages: goalMessages,
              tools: opts.tools,
              hooks: hookManager,
              cwd: config.cwd,
              maxSteps: config.maxSteps,
              copyBuffer,
              signal: roundAbort.signal,
              showMeta: true,
              onActivityChange: bindTurnActivity(`目标 #${round} · `),
              onUsageUpdate: bindTurnUsageUpdates(),
            });
            totalGoalSteps += turnRes.steps;
            recordTurnUsage(turnRes);

            session.appendMessage({ role: "user", content: roundPrompt });
            const added = goalMessages.slice(prevLen);
            appendTurnMessagesWithWindowTokens(
              session,
              added,
              turnRes.lastWindowTokens,
            );

            const lastAssistant = [...added]
              .reverse()
              .find((m) => m.role === "assistant" && m.content.trim().length > 0);
            const replyText = lastAssistant?.content ?? "";
            const hadToolCall = added.some(
              (m) =>
                m.role === "tool" ||
                (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0),
            );

            if (hasGoalDoneSignal(replyText)) {
              if (effectiveVerifyCmd) {
                console.log(
                  `${ANSI.dim}🔍 [Goal 硬验收门禁] 正在执行: ${effectiveVerifyCmd}${ANSI.reset}`,
                );
                const verifyRes = await runGoalVerifyCommand(
                  effectiveVerifyCmd,
                  config.cwd,
                  roundAbort.signal,
                );
                if (!verifyRes.ok) {
                  const verifyFp = computeVerifyFailureFingerprint(
                    verifyRes.output,
                  );
                  sameVerifyFailureCount =
                    verifyFp && verifyFp === lastVerifyFailureFp
                      ? sameVerifyFailureCount + 1
                      : 1;
                  lastVerifyFailureFp = verifyFp;
                  const escalateTag =
                    sameVerifyFailureCount >= 2
                      ? ` · ⚡ 同错第 ${sameVerifyFailureCount} 次，强制升维换路`
                      : "";
                  console.log(
                    `${ANSI.red}✗ [硬验收未通过] exit_code=${verifyRes.exitCode}${escalateTag}，自动驳回并进入下一轮修复...${ANSI.reset}\n`,
                  );
                  idleRounds = 0;
                  roundPrompt = buildGoalContinuePrompt({
                    round: round + 1,
                    maxRounds: effectiveMaxRounds,
                    goal: parsedGoal.goal,
                    verifyFailure: verifyRes.output,
                    repeatedFailureCount: sameVerifyFailureCount,
                    rollbackHint:
                      "可先用 git diff / 快照审视已改动文件，必要时撤销失效补丁后换方案",
                  });
                  continue;
                }
                lastVerifyFailureFp = "";
                sameVerifyFailureCount = 0;
                console.log(
                  `${ANSI.green}✓ [硬验收通过] exit_code=0${ANSI.reset}`,
                );
              }
              if (effectiveDoneCriteria.length > 0) {
                console.log(
                  `${ANSI.dim}🧠 [Goal DoD 软验收] 正在由小脑 (${currentFastModel}) 逐条核验 ${effectiveDoneCriteria.length} 项完成标准...${ANSI.reset}`,
                );
                const evalRes = await evaluateGoalDoneCriteria({
                  client,
                  fastModel: currentFastModel,
                  goal: parsedGoal.goal,
                  doneCriteria: effectiveDoneCriteria,
                  finalReply: replyText,
                  signal: roundAbort.signal,
                });
                if (!evalRes.passed) {
                  const criteriaFp = evalRes.missing
                    .map((s) => s.trim())
                    .sort()
                    .join("||");
                  sameCriteriaFailureCount =
                    criteriaFp && criteriaFp === lastCriteriaFailureFp
                      ? sameCriteriaFailureCount + 1
                      : 1;
                  lastCriteriaFailureFp = criteriaFp;
                  const escalateTag =
                    sameCriteriaFailureCount >= 2
                      ? ` · ⚡ 同项第 ${sameCriteriaFailureCount} 次缺失，强制升维`
                      : "";
                  console.log(
                    `${ANSI.red}✗ [DoD 审核未通过] 缺失项: ${evalRes.missing.join("；")}${escalateTag}，自动驳回继续补齐...${ANSI.reset}\n`,
                  );
                  idleRounds = 0;
                  roundPrompt = buildGoalContinuePrompt({
                    round: round + 1,
                    maxRounds: effectiveMaxRounds,
                    goal: parsedGoal.goal,
                    criteriaMissing: evalRes.missing,
                    repeatedFailureCount: sameCriteriaFailureCount,
                  });
                  continue;
                }
                lastCriteriaFailureFp = "";
                sameCriteriaFailureCount = 0;
                console.log(
                  `${ANSI.green}✓ [DoD 软验收通过] 所有完成标准已核验达标${ANSI.reset}`,
                );
              }
              finalStatus = "done";
              break;
            }

            // 停滞保护：连续 2 轮无工具调用且未标记完成，说明卡住或等待人类输入
            if (!hadToolCall) {
              idleRounds++;
              if (idleRounds >= 2) {
                console.log(
                  `${ANSI.yellow}⏸ [Goal 自动暂停] 连续 2 轮无工具进展且未完成，已交还控制权给你。${ANSI.reset}\n`,
                );
                finalStatus = "stopped";
                break;
              }
            } else {
              idleRounds = 0;
            }

            roundPrompt = buildGoalContinuePrompt({
              round: round + 1,
              maxRounds: effectiveMaxRounds,
              goal: parsedGoal.goal,
            });
          } catch (err) {
            if (roundAbort.signal.aborted) {
              console.log(
                `\n${ANSI.yellow}⏹ [Goal 已由用户 Ctrl+C 刹车] 已保留前 ${round} 轮所有进度。${ANSI.reset}\n`,
              );
              finalStatus = "stopped";
            } else {
              console.error(
                `\n${ANSI.red}[Goal 异常中止] ${err instanceof Error ? err.message : String(err)}${ANSI.reset}\n`,
              );
              finalStatus = "failed";
            }
            break;
          } finally {
            process.off("SIGINT", onGoalSigint);
            updateGoalRecord(goalRec.filePath, {
              status: finalStatus === "done" ? "done" : "running",
              goal: parsedGoal.goal,
              verifyCmd: effectiveVerifyCmd,
              rounds: completedRounds,
              maxRounds: effectiveMaxRounds,
              createdAt: goalRec.createdAt,
            });
          }
        }

        updateGoalRecord(goalRec.filePath, {
          status: finalStatus,
          goal: parsedGoal.goal,
          verifyCmd: effectiveVerifyCmd,
          rounds: completedRounds,
          maxRounds: effectiveMaxRounds,
          createdAt: goalRec.createdAt,
        });

        const elapsedSec = ((performance.now() - goalStart) / 1000).toFixed(1);
        if (finalStatus === "done") {
          console.log(
            `${ANSI.green}🏁 [Goal 目标已彻底达成]${ANSI.reset} ${ANSI.dim}共 ${completedRounds} 轮 · ${totalGoalSteps} 步 · ${elapsedSec}s（记录保留 ${DEFAULT_GOAL_DONE_RETENTION_HOURS}h 后自动清理）${ANSI.reset}\n`,
          );
        } else if (completedRounds >= effectiveMaxRounds && finalStatus !== "failed") {
          console.log(
            `${ANSI.yellow}⚠ [Goal 达到最大轮次上限 (${effectiveMaxRounds})]${ANSI.reset} ${ANSI.dim}共 ${totalGoalSteps} 步 · ${elapsedSec}s，可增大 --max-rounds 继续推进。${ANSI.reset}\n`,
          );
        }
        continue;
      } else if (
        firstTok!.toLowerCase() === "/pattern" ||
        firstTok!.toLowerCase() === "/arch"
      ) {
        const rawPatArg = trimmed.slice(firstTok!.length).trim();
        if (!rawPatArg || rawPatArg.toLowerCase() === "list") {
          const allPats = patternRegistry.list();
          console.log(`\nAgent 执行范式 (当前: ${ANSI.cyan}${activePatternName}${ANSI.reset}):`);
          for (const p of allPats) {
            const mark = p.name === activePatternName ? `${ANSI.green}*${ANSI.reset}` : " ";
            const srcTag = p.source === "plugin" ? " [plugin]" : "";
            console.log(
              `  ${mark} ${p.icon} ${ANSI.cyan}${p.name.padEnd(14)}${ANSI.reset} ${p.description}${ANSI.dim}${srcTag}${ANSI.reset}`,
            );
          }
          const wfs = discoverWorkflows(config.cwd);
          if (wfs.length > 0) {
            console.log(`\n已发现确定性工作流 (用法: /pattern workflow <名称> [参数]):`);
            for (const w of wfs) {
              console.log(
                `    ⛓ ${ANSI.cyan}${w.name.padEnd(14)}${ANSI.reset} ${w.description} ${ANSI.dim}(${w.steps.length} 节点 · ${w.source})${ANSI.reset}`,
              );
            }
          }
          console.log(
            `\n${ANSI.dim}用法: /pattern <名称> 持久切换 · /pattern <名称> <任务> 单次运行${ANSI.reset}\n`,
          );
          continue;
        }

        const spIdx = rawPatArg.indexOf(" ");
        const targetPatName = (
          spIdx === -1 ? rawPatArg : rawPatArg.slice(0, spIdx)
        ).toLowerCase();
        const trailingTask = spIdx === -1 ? "" : rawPatArg.slice(spIdx + 1).trim();
        const foundPat = patternRegistry.get(targetPatName);
        if (!foundPat) {
          console.log(
            `${ANSI.yellow}未找到执行范式 "${targetPatName}"，可用: ${patternRegistry
              .list()
              .map((p) => p.name)
              .join(" | ")}${ANSI.reset}\n`,
          );
          continue;
        }

        if (!trailingTask) {
          activePatternName = foundPat.name;
          console.log(
            `${ANSI.green}${foundPat.icon} 已切换执行范式为 [${foundPat.label}] (${foundPat.name})${ANSI.reset} ${ANSI.dim}— ${foundPat.description}（仅本会话生效）${ANSI.reset}\n`,
          );
          continue;
        }

        // 单次以指定范式执行任务（不改变会话默认范式）
        oneShotPattern = foundPat;
        if (foundPat.name === "workflow") {
          oneShotPatternArgs = trailingTask;
          userInputForTurn = trailingTask;
        } else if (foundPat.name === "reflexion") {
          const optMatch = trailingTask.match(
            /^((?:--(?:max-iters|threshold)\s+\d+\s*)+)([\s\S]*)$/,
          );
          if (optMatch) {
            oneShotPatternArgs = optMatch[1]!.trim();
            userInputForTurn = optMatch[2]!.trim() || trailingTask;
          } else {
            userInputForTurn = trailingTask;
          }
        } else {
          userInputForTurn = trailingTask;
        }
        console.log(
          `${ANSI.dim}${foundPat.icon} [单次范式执行: ${foundPat.label}]${ANSI.reset}`,
        );
      } else {
        const firstCmd = trimmed.split(/\s+/)[0]?.toLowerCase() ?? "";
        if (firstCmd.startsWith("/") && firstCmd !== "/exit" && firstCmd !== "/quit") {
          recentCommands = recordRecentCommand(firstCmd);
          commandStats = recordCommandUsage(firstCmd);
        }
        const shouldExit = await handleSlashCommand(trimmed, {
          getClient: () => client,
          getConfig: () => config,
          getSession: () => session,
          setSession: (next) => {
            session = next;
          },
          sessionsDir: opts.sessionsDir,
          tools: opts.tools,
          getModel: () => currentModel,
          setModel: (m) => {
            currentModel = m;
            syncSubagentRuntime();
          },
          getFastModel: () => currentFastModel,
          setFastModel: (m) => {
            currentFastModel = m;
            syncSubagentRuntime();
          },
          refreshFingerprint: () => {
            configFingerprint = getConfigFingerprint(
              config.cwd,
              opts.reloadOverrides?.configPath,
              config.promptTemplateFile,
              config.themeFile,
            );
          },
          getCachedModels: () => getEffectiveModelsList(),
          setCachedModels: (list) => {
            cachedModels = list;
            if (list.length > 0) {
              modelContextCache = saveModelContextCache(list);
          modelCapabilitiesCache = saveModelCapabilitiesCache(list);
          syncModelPricingFromCapabilities();
            }
          },
          getDebugMode: () => debugMode,
          setDebugMode: (v: boolean) => {
            debugMode = v;
          },
          getPermissionMode: () => permissionMode,
          setPermissionMode: (m: PermissionMode) => {
            permissionMode = m;
            permissionHook.resetSessionApprovals();
          },
          getReasoningEffort: () => getCurrentReasoningEffort(),
          setReasoningEffort: (level, persist = true) => {
            modelReasoning[currentModel] = level;
            if (persist) {
              try {
                saveUserPreferences({
                  modelReasoning: { [currentModel]: level },
                });
              } catch {
                // 忽略只读环境持久化失败
              }
            }
          },
          getModelReasoningLevels: (targetModel?: string) => {
            const id = targetModel || currentModel;
            const caps = buildModelCapabilitiesMap();
            return getModelSupportedReasoningLevels(caps[id]);
          },
          getCurrentPlanFile: () => currentPlanFile,
          clearCurrentPlanFile: () => {
            currentPlanFile = null;
            executingPlanFile = null;
          },
          getActivePattern: () => activePatternName,
          getEffectiveContextMaxTokens,
          getSessionUsage: () => sessionUsage,
          resetSessionUsage: () => {
            sessionUsage.turns = 0;
            sessionUsage.steps = 0;
            sessionUsage.toolCalls = 0;
            sessionUsage.promptTokens = 0;
            sessionUsage.completionTokens = 0;
            sessionUsage.durationMs = 0;
          },
          syncWindowTokensFromSession,
          getContextWindowInfo,
          snapshots: snapshotManager,
          getHooks: () => hookManager,
          plugins: opts.plugins,
          copyBuffer,
          recentImages,
          getActiveSkills: () => activeSkills,
          getActiveSkillSources: () => new Map(activeSkillSources),
          activateSkill: (name: string) => {
            const hit = config.skills.find((s) => s.name === name);
            if (!hit) {
              throw new Error(
                `未找到技能 "${name}"，输入 /skills 查看可用列表。`,
              );
            }
            if (!activeSkills.some((s) => s.name === hit.name)) {
              activeSkills.push(hit);
              activeSkillSources.set(hit.name, "manual");
            }
            return hit;
          },
          deactivateSkill: (name?: string) => {
            if (!name) {
              const count = activeSkills.length;
              activeSkills = [];
              activeSkillSources.clear();
              return count;
            }
            const before = activeSkills.length;
            activeSkills = activeSkills.filter((s) => s.name !== name);
            activeSkillSources.delete(name);
            return before - activeSkills.length;
          },
          refreshConfigNow: () => {
            applyFreshConfig();
          },
          switchTheme: (spec: string) => {
            const nextTheme = loadTheme(config.cwd, spec);
            setActiveTheme(nextTheme);
            saveUserPreferences({ theme: nextTheme.name });
            config = {
              ...config,
              themeName: nextTheme.name,
              themeFile: nextTheme.filePath,
            };
            configFingerprint = getConfigFingerprint(
              config.cwd,
              opts.reloadOverrides?.configPath,
              config.promptTemplateFile,
              config.themeFile,
            );
            return nextTheme;
          },
          switchUserName: (spec: string) => {
            const cleaned = spec.trim();
            const nextName =
              cleaned.toLowerCase() === "reset" ||
              cleaned.toLowerCase() === "default"
                ? DEFAULT_USER_NAME
                : cleaned.slice(0, 24) || DEFAULT_USER_NAME;
            saveUserPreferences({ userName: nextName });
            config = { ...config, userName: nextName };
            return nextName;
          },
          switchPrompt: (spec: string) => {
            const resolved = resolvePromptTemplatePath(config.cwd, spec);
            if (!existsSync(resolved.filePath)) {
              throw new Error(
                `未找到 Prompt 模板 "${spec}"（期望路径: ${resolved.filePath}）。输入 /prompts 查看全部可用预设。`,
              );
            }
            const nextSystemPrompt = buildSystemPrompt({
              cwd: config.cwd,
              prompt: spec,
              agentsMd: config.agentsMdContent,
              skillsIndex: config.skillsIndex,
              extraInstructions: config.extraInstructions,
            });
            config = {
              ...config,
              promptName: resolved.name,
              promptTemplateFile: resolved.filePath,
              systemPrompt: nextSystemPrompt,
            };
            configFingerprint = getConfigFingerprint(
              config.cwd,
              opts.reloadOverrides?.configPath,
              config.promptTemplateFile,
            );
            return resolved;
          },
        });
        if (shouldExit) {
          await printSessionExitSummary();
          break;
        }
        continue;
      }
    }

    let effectivePrompt = userInputForTurn;
    const isDeterministicWorkflowTurn =
      (oneShotPattern?.name ?? activePatternName) === "workflow";
    if (!config.llmConfigured && !isDeterministicWorkflowTurn) {
      if (input.isTTY && output.isTTY) {
        console.log(
          `${ANSI.yellow}⚠ 尚未完成大模型配置（${config.llmMissingReason ?? "未配置"}），现在打开快速配置向导（配完将自动继续发送刚才的消息）...${ANSI.reset}`,
        );
        const wiz = await runInitWizard({ cwd: config.cwd, autoTriggered: true });
        if (wiz.saved) {
          applyFreshConfig();
        }
        if (!config.llmConfigured) {
          console.log(
            `${ANSI.yellow}仍未完成有效模型配置，消息未发送（随时输入 /init 重试）。${ANSI.reset}\n`,
          );
          continue;
        }
      } else {
        console.log(
          `${ANSI.yellow}⚠ 尚未配置大模型（${config.llmMissingReason ?? "未配置"}）。请先运行 \`forkagent --init\`，或通过环境变量 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL 配置。${ANSI.reset}\n`,
        );
        continue;
      }
    }

    // 自动上下文压缩：达到预算阈值时由小脑执行无损 Compaction（统一采用 API 实测或含 Tool Schema 估算）
    const mainCompact = await maybeAutoCompact({
      session,
      client,
      fastModel: currentFastModel,
      systemPrompt: config.systemPrompt,
      toolDefinitions: opts.tools.list().map((t) => t.definition),
      lastReportedWindowTokens,
      maxTokens: getEffectiveContextMaxTokens(),
      compactThreshold: config.contextCompactThreshold,
      keepRecentMessages: config.contextKeepRecent,
      onBeforeCompact: ({ usedTokens, source, triggerLimit }) => {
        const prefix = source === "api" ? "" : "~";
        console.log(
          `${ANSI.dim}🗜️ [自动上下文压缩] 当前${source === "api" ? "实测" : "估算"} ${prefix}${usedTokens} tokens（已达阈值 ${triggerLimit}），正在由小脑无损压缩...${ANSI.reset}`,
        );
      },
      onCompacted: (compacted) => {
        console.log(
          `${ANSI.green}✓ 压缩完成${ANSI.reset} ${ANSI.dim}(已浓缩 ${compacted.compactedCount} 条早期消息，~${compacted.tokensBefore} -> ~${compacted.tokensAfter} tokens，原历史保留在 /tree)${ANSI.reset}`,
        );
      },
    });
    if (mainCompact.compacted) {
      syncWindowTokensFromSession();
    }
    const activeMessages = mainCompact.activeMessages;
    const historyOnly = activeMessages.filter((m) => m.role !== "system");

    const checkpointLen = activeMessages.length;

    // 1. 过滤掉配置热更新后可能被禁用/删除的旧粘性技能
    activeSkills = activeSkills
      .map((s) => config.skills.find((latest) => latest.name === s.name))
      .filter((s): s is SkillMeta => Boolean(s));
    const activeNameSet = new Set(activeSkills.map((s) => s.name));
    for (const k of activeSkillSources.keys()) {
      if (!activeNameSet.has(k)) activeSkillSources.delete(k);
    }

    // 2. 行内快捷点名（$skill-name）：0ms 精准激活，跳过小脑猜测
    const inlineMentions = extractInlineSkillMentions(
      effectivePrompt,
      config.skills,
    );
    for (const s of inlineMentions) {
      if (!activeSkills.some((x) => x.name === s.name)) {
        activeSkills.push(s);
        activeSkillSources.set(s.name, "inline");
      }
    }
    if (inlineMentions.length > 0) {
      console.log(
        `${ANSI.dim}⚡ [行内挂载技能] ${inlineMentions.map((s) => s.name).join(", ")}${ANSI.reset}`,
      );
    }

    // 3. 小脑技能路由装配（附带最近 1~2 轮摘要，防止追问丢意图；命中后加入多轮粘性）
    const useRouter = shouldUseSkillRouter(
      config.skills.length,
      config.skillRouterMode,
      config.skillRouterThreshold,
    );
    if (useRouter && inlineMentions.length === 0 && !trimmed.startsWith("/")) {
      const recentContext = activeMessages
        .filter((m) => m.role === "user" || m.role === "assistant")
        .slice(-4)
        .map((m) => `${m.role}: ${m.content.replace(/\s+/g, " ").slice(0, 80)}`)
        .join("\n");

      const routed = await routeSkillsWithFastModel({
        client,
        fastModel: currentFastModel,
        skills: config.skills,
        userQuery: effectivePrompt,
        recentContext: recentContext || undefined,
        maxSelected: config.skillMaxSelected,
      });
      const newlyAdded: SkillMeta[] = [];
      for (const s of routed.selected) {
        if (!activeSkills.some((x) => x.name === s.name)) {
          activeSkills.push(s);
          activeSkillSources.set(s.name, "router");
          newlyAdded.push(s);
        }
      }
      if (newlyAdded.length > 0) {
        console.log(
          `${ANSI.dim}🧠 [小脑装配技能] ${newlyAdded.map((s) => s.name).join(", ")} (候选=${routed.candidateCount}, ${routed.durationMs}ms)${ANSI.reset}`,
        );
      }
    }

    let llmUserContent = formatAssembledSkillsForTurn(
      activeSkills,
      effectivePrompt,
    );

    // 3.5 意图清晰度门禁：会话首轮且非琐碎输入时，小脑三档判定需求是否宽泛
    // clear=零动作放行 / ambiguous=意图回显+1 题澄清卡片，答案拼回 prompt / vague-risky=建议转 /grill-me
    if (
      config.intentGateMode !== "off" &&
      input.isTTY &&
      output.isTTY &&
      historyOnly.length === 0 &&
      !isTrivialInput(effectivePrompt) &&
      !effectivePrompt.trim().startsWith("/")
    ) {
      const gateActivity = bindTurnActivity();
      gateActivity?.({ label: "意图对齐中", startedAt: performance.now() });
      const gate = await classifyIntentClarity({
        client,
        fastModel: currentFastModel,
        userQuery: effectivePrompt,
        mode: config.intentGateMode,
      });
      gateActivity?.(null);

      if (gate.tier === "ambiguous" && gate.clarifyQuestion) {
        console.log(
          `${ANSI.dim}🔍 [意图对齐] ${gate.restatedIntent}${ANSI.reset}`,
        );
        const pick = await promptInteractiveChoice({
          question: gate.clarifyQuestion,
          options: gate.options.map((label) => ({ label })),
          allowCustom: true,
        });
        if (!pick.cancelled && pick.answer.trim()) {
          effectivePrompt = `${effectivePrompt}\n\n【意图对齐补充】我的澄清：${pick.answer.trim()}`;
          llmUserContent = formatAssembledSkillsForTurn(
            activeSkills,
            effectivePrompt,
          );
          console.log(
            `${ANSI.dim}🔍 [意图对齐] 已将澄清拼入需求${ANSI.reset}`,
          );
        } else {
          console.log(
            `${ANSI.dim}🔍 [意图对齐] 已跳过，按原始需求执行${ANSI.reset}`,
          );
        }
      } else if (gate.tier === "vague-risky") {
        console.log(
          `${ANSI.dim}🔍 [意图对齐] ${gate.restatedIntent}${ANSI.reset}`,
        );
        const pick = await promptInteractiveChoice({
          question: "该需求较高模糊/高风险，建议先充分对齐再执行：",
          options: [
            { label: "转入 /grill-me 多轮对齐 (推荐)", description: "逐题拷问核心取舍，对齐后再执行" },
            { label: "直接执行", description: "跳过对齐，按原始需求立即开跑" },
          ],
          allowCustom: true,
        });
        if (!pick.cancelled && pick.answer.includes("grill")) {
          permissionMode = "plan";
          permissionHook.resetSessionApprovals();
          console.log(
            `${ANSI.yellow}🔥 [Grill-Me 逐题拷问 · 只读 Plan 模式]${ANSI.reset} ${ANSI.dim}每轮只问 1 个关键决策，根据你的回答动态推进，对齐后再出最终 Plan${ANSI.reset}`,
          );
          effectivePrompt = buildGrillMePrompt(effectivePrompt);
          llmUserContent = formatAssembledSkillsForTurn(
            activeSkills,
            effectivePrompt,
          );
        } else if (
          !pick.cancelled &&
          pick.answer.trim() &&
          !pick.answer.includes("直接执行")
        ) {
          effectivePrompt = `${effectivePrompt}\n\n【意图对齐补充】我的澄清：${pick.answer.trim()}`;
          llmUserContent = formatAssembledSkillsForTurn(
            activeSkills,
            effectivePrompt,
          );
          console.log(
            `${ANSI.dim}🔍 [意图对齐] 已将澄清拼入需求${ANSI.reset}`,
          );
        }
      } else if (gate.tier === "clear" && gate.usedFastModel && !gate.fallback) {
        console.log(
          `${ANSI.dim}🔍 [意图对齐] 需求明确，直接执行 (${gate.durationMs}ms)${ANSI.reset}`,
        );
      }
    }

    // 4. 行内 `@subagent` 点名路由（如 "@researcher 分析架构" 或 "@reviewer @claude 双视角审代码"）
    const subagentMgr = opts.plugins.getService<SubagentManager>("subagent");
    if (subagentMgr) {
      const enabledNames = subagentMgr
        .listStatuses()
        .filter((s) => !s.profile.disabled)
        .map((s) => s.profile.name);
      const mentionedAgents = extractInlineSubagentMentions(
        effectivePrompt,
        enabledNames,
      );
      if (mentionedAgents.length > 0) {
        console.log(
          `${ANSI.dim}🤖 [行内指定子代理] ${mentionedAgents.join(", ")}${mentionedAgents.length > 1 ? " (并行)" : ""}${ANSI.reset}`,
        );
        llmUserContent = formatSubagentDirectiveForTurn(
          mentionedAgents,
          llmUserContent,
        );
      }
    }

    // 5. 收集本轮多模态图片附件（Ctrl+V 剪贴板截图 + 拖入终端/行内引用的本地图片路径）
    const inlineImages = extractImageAttachmentsFromText(
      effectivePrompt,
      config.cwd,
    );
    const seenImgPaths = new Set(
      pendingImages.map((img) => img.filePath).filter(Boolean),
    );
    const turnImages: ImageAttachment[] = [...pendingImages];
    for (const img of inlineImages) {
      if (!img.filePath || !seenImgPaths.has(img.filePath)) {
        if (img.filePath) seenImgPaths.add(img.filePath);
        turnImages.push(img);
      }
    }
    if (turnImages.length > 0) {
      for (const img of turnImages) {
        recentImages.push(img);
        if (recentImages.length > 20) recentImages.shift();
      }
      const desc = turnImages
        .map((img) => {
          const dims = getImageDimensions(img);
          const dimStr = dims ? `${dims.width}×${dims.height} · ` : "";
          return `${img.label ?? "image"} (${dimStr}${formatBytesCompact(img.sizeBytes ?? 0)})`;
        })
        .join(", ");
      const proto = detectInlineImageProtocol();
      const previewHint =
        proto === "none" ? " · 输入 /preview open 可弹窗看原图" : "";
      console.log(
        `${ANSI.dim}🖼 [已附带图片 x${turnImages.length}] ${desc}${previewHint}${ANSI.reset}`,
      );
      if (proto !== "none") {
        for (const img of turnImages) {
          const seq = renderInlineImage(img, {
            protocol: proto,
            widthCols: 30,
            heightRows: 10,
          });
          if (seq) output.write(`${seq}\n`);
        }
      }
    }

    activeMessages.push({
      role: "user",
      content: llmUserContent,
      ...(turnImages.length > 0 ? { images: turnImages } : {}),
    });

    // 通过 ContextPipeline 自动折叠陈旧重复 read 输出（仅作用于内存请求，磁盘 JSONL 100% 无损）
    const pipelineRes = runContextPipeline({
      messages: activeMessages,
      toolDefinitions: opts.tools.definitions(),
      foldDuplicateReads: true,
    });
    const turnMessages = pipelineRes.messages;

    const turnAbort = new AbortController();
    const onTurnSigint = () => {
      turnAbort.abort();
    };
    process.on("SIGINT", onTurnSigint);

    const turnHooks = debugMode
      ? hookManager.forkWith([createStepDebuggerHook(config.contextMaxTokens)])
      : hookManager;

    const turnPattern =
      oneShotPattern ??
      (activePatternName === "react"
        ? activeSkills
            .map((s) => (s.pattern ? patternRegistry.get(s.pattern) : undefined))
            .find(Boolean)
        : undefined) ??
      patternRegistry.get(activePatternName);

    budgetGuard.updateConfig(config.budget);
    const preparedRoute = await prepareRoutedTurn({
      userQuery: trimmed,
      hasImages: turnImages.length > 0,
      // 若本轮已走过 intentGate 且仍在主交互流，避免重复串行阻塞第二次小脑 HTTP 往返
      rulesOnly: config.intentGateMode !== "off" && !isTrivialInput(trimmed),
      client,
      mainModel: currentModel,
      fastModel: currentFastModel,
      routing: config.routing,
      reasoningEffort: config.reasoningEffort,
      modelReasoning,
      modelCapabilities: buildModelCapabilitiesMap(),
      budgetGuard,
      tools: opts.tools,
      skillAllowedTools: activeSkills.flatMap((s) => s.allowedTools ?? []),
    });
    const { decision: routeDecision, turnTools } = preparedRoute;

    if (routeDecision.blocked) {
      process.off("SIGINT", onTurnSigint);
      console.log(
        `${ANSI.yellow}⚠ [预算熔断] ${routeDecision.blockReason ?? "已达到每日费用上限"}${ANSI.reset}\n`,
      );
      continue;
    }

    if (routeDecision.degraded) {
      console.log(
        `${ANSI.yellow}⚡ [预算降级] ${routeDecision.reason}${ANSI.reset}`,
      );
    }

    const tracer = new TraceRecorder(
      session.sessionId,
      tracesDir,
      config.pricing,
    );
    tracer.startTurn({
      model: routeDecision.model,
      pattern: turnPattern?.name ?? "react",
      lane: routeDecision.lane,
      readonly: routeDecision.readonly,
      routerFallback: routeDecision.routerFallback,
      degraded: routeDecision.degraded,
      toolCount: turnTools.list().length,
      foldedReadCount: pipelineRes.foldedReadCount,
      savedTokens: pipelineRes.savedTokens,
    });

    try {
      const routedStream = executeRoutedTurnStream({
        client,
        prepared: preparedRoute,
        mainModel: currentModel,
        fastModel: currentFastModel,
        routing: config.routing,
        reasoningEffort: config.reasoningEffort,
        modelReasoning,
        modelCapabilities: buildModelCapabilitiesMap(),
        messages: turnMessages,
        fullTools: opts.tools,
        cwd: config.cwd,
        maxTurnTokens: config.budget.maxTokensPerTurn,
        hooks: turnHooks,
        signal: turnAbort.signal,
        pattern: turnPattern,
        patternArgs: oneShotPatternArgs,
        trace: tracer,
        pricingOverrides: config.pricing,
        onFallback: (info) => {
          console.log(
            `${ANSI.yellow}↻ [模型容灾] ${info.fromModel} 失败，已自动切换至 ${info.toModel}${ANSI.reset}`,
          );
        },
        onEscalate: (info) => {
          const tag = info.reason === "error" ? "快车道容灾升档" : "快车道升档";
          console.log(
            `${ANSI.yellow}⬆ [${tag}] 已自动升档至慢车道 (${info.toModel})${ANSI.reset}`,
          );
        },
      });
      const turnSummary = await runAgentTurn({
        client,
        model: routeDecision.model,
        fastModel: currentFastModel,
        messages: turnMessages,
        tools: turnTools,
        cwd: config.cwd,
        maxSteps: routeDecision.maxSteps,
        maxTurnTokens: config.budget.maxTokensPerTurn,
        reasoningEffort: routeDecision.reasoningEffort,
        lane: routeDecision.lane,
        pricingOverrides: config.pricing,
        copyBuffer,
        hooks: turnHooks,
        signal: turnAbort.signal,
        showMeta: true,
        pattern: turnPattern,
        patternArgs: oneShotPatternArgs,
        onActivityChange: bindTurnActivity(),
        onUsageUpdate: bindTurnUsageUpdates(),
        eventStream: routedStream,
        trace: tracer,
      });
      recordTurnUsage(turnSummary);

      // 持久化到树形 JSONL 时保留干净的原始用户输入（不把临时装配块写进历史树）
      const newMessages = turnMessages.slice(checkpointLen);
      if (newMessages[0]?.role === "user") {
        newMessages[0] = { role: "user", content: trimmed };
      }
      appendTurnMessagesWithWindowTokens(
        session,
        newMessages,
        turnSummary.lastWindowTokens,
      );

      // 触发 afterTurn Hook（为 Stage 5 自动记记忆等后台能力预留统一扩展点）
      await hookManager.runAfterTurn({
        steps: turnSummary.steps,
        hadToolError: turnSummary.hadToolError,
        newMessages,
        cwd: config.cwd,
      });

      // 复杂多步排查或纠错后轻量提醒（只提醒不擅自落盘，防止 Skill 库被噪音污染）
      // Plan 模式下产出方案后，按「会话 ID + 节点 ID」唯一落盘（多窗口/多方案互不覆盖）并展示一键 Proceed 卡片
      if (permissionMode === "plan") {
        const lastAssistant = [...newMessages]
          .reverse()
          .find((m) => m.role === "assistant" && m.content.trim().length > 0);
        if (lastAssistant) {
          try {
            const plansDir = join(config.cwd, ".forkagent", "plans");
            const saved = savePlan(plansDir, {
              sessionId: session.sessionId,
              nodeId: session.headId,
              content: lastAssistant.content,
            });
            currentPlanFile = saved.filePath;
            const { colors: tc } = T();
            console.log(
              `${tc.primary}╭─ 📋 Plan 方案已就绪${tc.reset} ${tc.muted}(.forkagent/plans/${saved.fileName} · 未执行将于 ${config.planRetentionDays} 天后自动清理)${tc.reset}\n` +
                `${tc.primary}╰─${tc.reset} ${tc.success}${tc.bold}/proceed${tc.reset}${tc.muted}（或 ${tc.success}/plando${tc.muted}）立即执行 · ${tc.warning}/proceed --ask${tc.muted} 审批执行 · ${tc.error}/plan reject${tc.muted} 拒绝 · 直接打字继续改方案${tc.reset}\n`,
            );
          } catch {
            // 写计划文件失败不影响主流程
          }
        }
      } else if (executingPlanFile) {
        // 本轮为 /proceed 执行 Plan 且已顺利完成 -> 标记 status=done 并保留 12 小时供复盘验收，之后自动清理
        const doneName = basename(executingPlanFile);
        if (updatePlanStatus(executingPlanFile, "done")) {
          console.log(
            `${ANSI.dim}✅ [Plan 已标记完成] ${doneName}（保留 ${DEFAULT_DONE_PLAN_RETENTION_HOURS} 小时供复盘验收，超时自动清理）${ANSI.reset}`,
          );
        }
        if (currentPlanFile === executingPlanFile) {
          currentPlanFile = null;
        }
        executingPlanFile = null;
      }

      if (
        turnSummary.steps >= 4 ||
        (turnSummary.hadToolError && turnSummary.steps >= 3)
      ) {
        console.log(
          `${ANSI.dim}💡 本轮包含多步排查/纠错，如需沉淀为可复用技能，可输入 /learn [主题]${ANSI.reset}`,
        );
      }

      // 首轮对话后，后台异步调用小脑模型为会话生成短标题（绝不阻塞主输入）
      if (!session.title) {
        const targetSession = session;
        void generateShortTitle({
          client,
          fastModel: currentFastModel,
          text: trimmed,
        }).then((title) => {
          if (!targetSession.title) {
            targetSession.setTitle(title);
          }
        });
      }
    } catch (err) {
      if (executingPlanFile) {
        // 执行中途被中断或异常，恢复为 pending 保留文件方便下次继续 /proceed
        updatePlanStatus(executingPlanFile, "pending");
        executingPlanFile = null;
      }
      if (turnAbort.signal.aborted) {
        console.log(
          `\n${ANSI.yellow}[已中断当前生成] 输入继续对话，或再按 Ctrl+C 退出并保存 sessionId。${ANSI.reset}`,
        );
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`\n${ANSI.red}[错误] ${msg}${ANSI.reset}`);
      }
    } finally {
      process.off("SIGINT", onTurnSigint);
      currentAiActivity = null;
      bottomDock.stopAutoRefresh(true);
    }
    output.write("\n");
  }
  } finally {
    closeInteractiveInput();
    bottomDock.detach();
  }
}

function buildGrillMePrompt(rawTopic: string): string {
  const topicText =
    rawTopic.trim() || "当前项目架构与下一步改造需求（请先了解现状后向我提问）";
  return (
    `[Grill-Me 逐题交互式设计拷问指令] 当前处于只读 Plan 模式，严禁修改任何文件或执行写命令。\n` +
    `严格遵守「一次只问一题（One Question at a Time）」访谈纪律：\n` +
    `1. 如需了解代码现状，最多用 1~3 步并行只读工具（glob / grep / read）快速摸底，不要过度调研；\n` +
    `2. **每次提问请优先直接调用 ask_user 工具**（终端会自动弹出支持鼠标点击、↑/↓ 方向键和自定义填写的交互卡片！），每次只抛 1 个最核心的问题（2~4 个简洁选项，推荐项排第 1 并标「(推荐)」），严禁一次塞多道题；\n` +
    `3. 拿到 ask_user 返回的用户决定后，根据该决定**动态调整下一个 ask_user 问题和选项**（剪掉无关分支，深入已选方向的关键取舍）；\n` +
    `4. 通常 2~4 轮把核心决策对齐后，停止调用 ask_user，输出完整、可直接 /proceed 执行的结构化最终 Plan。\n\n` +
    `待拷问主题：${topicText}`
  );
}
