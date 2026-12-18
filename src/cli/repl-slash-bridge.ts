import { existsSync } from "node:fs";
import type { AgentPattern } from "../agent/patterns/types.ts";
import type { PermissionMode } from "../agent/permission.ts";
import {
  buildSystemPrompt,
  resolvePromptTemplatePath,
} from "../agent/prompt.ts";
import { recordCommandUsage } from "../command/ranker.ts";
import { getConfigFingerprint } from "../config.ts";
import {
  DEFAULT_USER_NAME,
  recordRecentCommand,
  saveModelCapabilitiesCache,
  saveModelContextCache,
  saveUserPreferences,
} from "../config/preferences.ts";
import {
  getModelSupportedReasoningLevels,
  type ReasoningEffort,
} from "../llm/types.ts";
import { handleReplGoalCommand } from "./repl-goal.ts";
import { handleReplPatternCommand } from "./repl-pattern.ts";
import { resolvePlanSlashDirective } from "./repl-plan.ts";
import type { ReplSessionState } from "./repl-state.ts";
import { handleSlashCommand } from "./slash-handlers/index.ts";
import type { SlashCommandContext } from "./slash-handlers/types.ts";
import { loadTheme, setActiveTheme } from "./theme.ts";
import { ANSI } from "./turn-runner.ts";

export type SlashDispatchResult =
  | { action: "exit" }
  | { action: "continue" }
  | {
      action: "run_turn";
      userInput: string;
      oneShotPattern?: AgentPattern;
      oneShotPatternArgs?: string;
    };

/**
 * 适配器：将 ReplSessionState 适配为 SlashCommandContext 契约
 */
export function buildSlashCommandContext(
  state: ReplSessionState,
): SlashCommandContext {
  return {
    getClient: () => state.client,
    getConfig: () => state.config,
    getSession: () => state.session,
    setSession: (next) => {
      state.switchSession(next);
    },
    sessionsDir: state.opts.sessionsDir,
    tools: state.opts.tools,
    getModel: () => state.currentModel,
    setModel: (m, updateConfigBase = false) => {
      state.currentModel = m;
      if (updateConfigBase) {
        state.config = { ...state.config, model: m };
        if (state.opts.reloadOverrides?.model) {
          state.opts.reloadOverrides.model = undefined;
        }
      }
      state.syncSubagentRuntime();
    },
    getFastModel: () => state.currentFastModel,
    setFastModel: (m, updateConfigBase = false) => {
      state.currentFastModel = m;
      if (updateConfigBase) {
        state.config = { ...state.config, fastModel: m };
        if (state.opts.reloadOverrides?.fastModel) {
          state.opts.reloadOverrides.fastModel = undefined;
        }
      }
      state.fastModelHealth.reset();
      state.syncSubagentRuntime();
    },
    refreshFingerprint: () => {
      state.configFingerprint = getConfigFingerprint(
        state.config.cwd,
        state.opts.reloadOverrides?.configPath,
        state.config.promptTemplateFile,
        state.config.themeFile,
      );
    },
    getCachedModels: () => state.getEffectiveModelsList(),
    setCachedModels: (list) => {
      state.cachedModels = list;
      if (list.length > 0) {
        state.modelContextCache = saveModelContextCache(list);
        state.modelCapabilitiesCache = saveModelCapabilitiesCache(list);
        state.syncModelPricingFromCapabilities();
      }
    },
    getDebugMode: () => state.debugMode,
    setDebugMode: (v: boolean) => {
      state.debugMode = v;
    },
    getPermissionMode: () => state.permissionMode,
    setPermissionMode: (m: PermissionMode) => {
      state.permissionMode = m;
      state.permissionHook.resetSessionApprovals();
    },
    getPermissionSummary: () => ({
      rules: state.permissionHook.getRules(),
      overrideRules: state.permissionHook.getOverrideRules(),
      sessionAllowed: state.permissionHook.getSessionApprovals(),
      resetSessionApprovals: () => state.permissionHook.resetSessionApprovals(),
      resetRuntimeRules: () => state.permissionHook.resetRuntimeRules(),
      addRule: (kind, rule) => state.permissionHook.addRule(kind, rule),
      removeRule: (rule) => state.permissionHook.removeRule(rule),
      check: (call, modeOverride) => state.permissionHook.check(call, modeOverride),
      getStats: () => state.permissionHook.getStats(),
      getRecentDecisions: (limit) => state.permissionHook.getRecentDecisions(limit),
      scanProjectImpact: (opts) => state.permissionHook.scanProjectImpact(opts),
    }),
    getReasoningEffort: () => state.getCurrentReasoningEffort(),
    setReasoningEffort: (level, persist = true) => {
      if (persist) {
        state.modelReasoning[state.currentModel] = level;
        state.session.setReasoningOverride(state.currentModel, null);
        try {
          saveUserPreferences({
            modelReasoning: { [state.currentModel]: level },
          });
        } catch {
          // 忽略只读环境持久化失败
        }
      } else {
        state.session.setReasoningOverride(state.currentModel, level);
      }
    },
    getModelReasoningLevels: (targetModel?: string) => {
      const id = targetModel || state.currentModel;
      const caps = state.buildModelCapabilitiesMap();
      return getModelSupportedReasoningLevels(caps[id]);
    },
    getCurrentPlanFile: () => state.currentPlanFile,
    clearCurrentPlanFile: () => {
      state.currentPlanFile = null;
      state.executingPlanFile = null;
    },
    getActivePattern: () => state.activePatternName,
    getEffectiveContextMaxTokens: () => state.getEffectiveContextMaxTokens(),
    getSessionUsage: () => state.sessionUsage,
    resetSessionUsage: () => {
      state.resetSessionUsage();
    },
    syncWindowTokensFromSession: () => state.syncWindowTokensFromSession(),
    resetSystemPromptFreeze: () =>
      state.systemPromptFreeze.reset(state.config.systemPrompt),
    getContextWindowInfo: () => state.getContextWindowInfo(),
    snapshots: state.snapshotManager,
    getHooks: () => state.hookManager,
    plugins: state.opts.plugins,
    copyBuffer: state.copyBuffer,
    recentImages: state.recentImages,
    getActiveSkills: () => state.activeSkills,
    getActiveSkillSources: () => new Map(state.activeSkillSources),
    activateSkill: (name: string) => {
      const hit = state.config.skills.find((s) => s.name === name);
      if (!hit) {
        throw new Error(`未找到技能 "${name}"，输入 /skills 查看可用列表。`);
      }
      if (!state.activeSkills.some((s) => s.name === hit.name)) {
        state.activeSkills.push(hit);
        state.activeSkillSources.set(hit.name, "manual");
      }
      return hit;
    },
    deactivateSkill: (name?: string) => {
      if (!name) {
        const count = state.activeSkills.length;
        state.activeSkills = [];
        state.activeSkillSources.clear();
        return count;
      }
      const before = state.activeSkills.length;
      const source = state.activeSkillSources.get(name);
      if (source === "router") {
        // 主动卸载小脑自动挂载的技能时，自动记一笔纠偏负反馈（避免一根筋反复错推）
        state.adaptiveLearner.recordSkillUse(name, "", "failure");
      }
      state.activeSkills = state.activeSkills.filter((s) => s.name !== name);
      state.activeSkillSources.delete(name);
      return before - state.activeSkills.length;
    },
    refreshConfigNow: () => state.applyFreshConfig(),
    getAdaptiveLearnerSummary: () => state.adaptiveLearner.getSummary(),
    setAdaptiveSkillOverride: (skillName, override) =>
      state.adaptiveLearner.setSkillOverride(skillName, override),
    exportAdaptiveBundle: (outPath, scope) => {
      const b = state.adaptiveLearner.exportToFile(outPath, scope);
      return {
        skillsCount: Object.keys(b.skills).length,
        routesCount: Object.keys(b.routeSignatures).length,
      };
    },
    importAdaptiveBundle: (inPath, opts) =>
      state.adaptiveLearner.importFromFile(inPath, opts),
    resetAdaptiveLearner: (scope) => state.adaptiveLearner.reset(scope),
    switchTheme: (spec: string) => {
      const nextTheme = loadTheme(state.config.cwd, spec);
      setActiveTheme(nextTheme);
      saveUserPreferences({ theme: nextTheme.name });
      if (state.opts.reloadOverrides?.theme) {
        state.opts.reloadOverrides.theme = undefined;
      }
      state.config = {
        ...state.config,
        themeName: nextTheme.name,
        themeFile: nextTheme.filePath,
      };
      state.configFingerprint = getConfigFingerprint(
        state.config.cwd,
        state.opts.reloadOverrides?.configPath,
        state.config.promptTemplateFile,
        state.config.themeFile,
      );
      return nextTheme;
    },
    switchUserName: (spec: string) => {
      const cleaned = spec.trim();
      const nextName =
        cleaned.toLowerCase() === "reset" || cleaned.toLowerCase() === "default"
          ? DEFAULT_USER_NAME
          : cleaned.slice(0, 24) || DEFAULT_USER_NAME;
      saveUserPreferences({ userName: nextName });
      state.config = { ...state.config, userName: nextName };
      state.syncSubagentRuntime();
      return nextName;
    },
    switchPrompt: (spec: string) => {
      const resolved = resolvePromptTemplatePath(state.config.cwd, spec);
      if (!existsSync(resolved.filePath)) {
        throw new Error(
          `未找到 Prompt 模板 "${spec}"（期望路径: ${resolved.filePath}）。输入 /prompts 查看全部可用预设。`,
        );
      }
      const nextSystemPrompt = buildSystemPrompt({
        cwd: state.config.cwd,
        prompt: spec,
        agentsMd: state.config.agentsMdContent,
        skillsIndex: state.config.skillsIndex,
        extraInstructions: state.config.extraInstructions,
        userProfile: state.config.userProfileBlock,
      });
      if (state.opts.reloadOverrides?.prompt) {
        state.opts.reloadOverrides.prompt = undefined;
      }
      state.session.setPromptOverride(resolved.name);
      state.config = {
        ...state.config,
        promptName: resolved.name,
        promptTemplateFile: resolved.filePath,
        systemPrompt: nextSystemPrompt,
      };
      state.configFingerprint = getConfigFingerprint(
        state.config.cwd,
        state.opts.reloadOverrides?.configPath,
        state.config.promptTemplateFile,
        state.config.themeFile,
      );
      return resolved;
    },
  };
}

/**
 * 统一斜杠命令调度器（卫语句早返回，零长 if/else 链）：
 * 依次处理：`/技能名` → `/grill-me|/plan|/proceed` → `/goal|/task` → `/pattern|/arch` → 全域 `handleSlashCommand`
 */
export async function dispatchReplSlashCommand(
  trimmed: string,
  state: ReplSessionState,
): Promise<SlashDispatchResult> {
  const [firstTok, ...restToks] = trimmed.split(/\s+/);
  const cmd = firstTok!.toLowerCase();

  // 1. `/技能名 [补充任务]` 一步直达
  const maybeSkillName = cmd.slice(1);
  const matchedSkill = state.config.skills.find(
    (s) => s.name.toLowerCase() === maybeSkillName,
  );
  if (matchedSkill) {
    if (!state.activeSkills.some((x) => x.name === matchedSkill.name)) {
      state.activeSkills.push(matchedSkill);
      state.activeSkillSources.set(matchedSkill.name, "slash");
    }
    const extraTask = restToks.join(" ").trim();
    console.log(
      `${ANSI.dim}⚡ [直接执行技能] ${matchedSkill.name}${ANSI.reset}`,
    );
    return {
      action: "run_turn",
      userInput:
        extraTask || `请严格按照技能 ${matchedSkill.name} 的步骤执行。`,
    };
  }

  const wantsSubHelp = restToks.some((t) => t === "--help" || t === "-h");

  // 2. `/grill-me` / `/plan <任务>` / `/proceed`（带 --help/-h 时交由统一命令帮助拦截）
  const planDirective = wantsSubHelp
    ? null
    : resolvePlanSlashDirective({
        trimmed,
        firstTok: firstTok!,
        restToks,
        cwd: state.config.cwd,
        currentPlanFile: state.currentPlanFile,
        planRetentionDays: state.config.planRetentionDays,
      });
  if (planDirective) {
    state.permissionMode = planDirective.nextPermissionMode;
    state.permissionHook.resetSessionApprovals();
    if (planDirective.executingPlanFile !== undefined) {
      state.executingPlanFile = planDirective.executingPlanFile;
    }
    return {
      action: "run_turn",
      userInput: planDirective.userInputForTurn,
    };
  }

  // 3. `/goal` / `/task`
  if (!wantsSubHelp && (cmd === "/goal" || cmd === "/task")) {
    await handleReplGoalCommand(trimmed.slice(firstTok!.length).trim(), {
      config: state.config,
      client: state.client,
      session: state.session,
      tools: state.opts.tools,
      hooks: state.hookManager,
      copyBuffer: state.copyBuffer,
      currentModel: state.currentModel,
      currentFastModel: state.currentFastModel,
      tracesDir: state.tracesDir,
      budgetGuard: state.budgetGuard,
      getReasoningEffort: () => {
        const caps = state.buildModelCapabilitiesMap()[state.currentModel];
        const supported = getModelSupportedReasoningLevels(caps);
        if (supported.length === 0) return undefined;
        const cur = state.getCurrentReasoningEffort();
        if (cur === "auto") {
          return (
            supported.includes("high")
              ? "high"
              : supported[supported.length - 1]
          ) as ReasoningEffort;
        }
        return supported.includes(cur) ? (cur as ReasoningEffort) : undefined;
      },
      getLastReportedWindowTokens: () => state.lastReportedWindowTokens,
      getEffectiveContextMaxTokens: () => state.getEffectiveContextMaxTokens(),
      syncWindowTokensFromSession: () => state.syncWindowTokensFromSession(),
      getPermissionMode: () => state.permissionMode,
      unlockPlanMode: () => {
        state.permissionMode = "auto";
        state.permissionHook.resetSessionApprovals();
      },
      recordTurnUsage: (res) => state.recordTurnUsage(res),
      bindTurnActivity: (prefix) => state.bindTurnActivity(prefix),
      bindTurnUsageUpdates: () => state.bindTurnUsageUpdates(),
    });
    return { action: "continue" };
  }

  // 4. `/pattern` / `/arch`
  if (!wantsSubHelp && (cmd === "/pattern" || cmd === "/arch")) {
    const patRes = handleReplPatternCommand({
      rawPatArg: trimmed.slice(firstTok!.length).trim(),
      activePatternName: state.activePatternName,
      patternRegistry: state.patternRegistry,
      cwd: state.config.cwd,
    });
    if (patRes.nextActivePatternName) {
      state.activePatternName = patRes.nextActivePatternName;
    }
    if (patRes.done) return { action: "continue" };
    return {
      action: "run_turn",
      userInput: patRes.userInputForTurn ?? trimmed,
      oneShotPattern: patRes.oneShotPattern,
      oneShotPatternArgs: patRes.oneShotPatternArgs,
    };
  }

  // 5. 全域斜杠命令（session / config / extensions / plugin）
  if (cmd.startsWith("/") && cmd !== "/exit" && cmd !== "/quit") {
    state.recentCommands = recordRecentCommand(cmd);
    state.commandStats = recordCommandUsage(cmd);
  }
  const shouldExit = await handleSlashCommand(
    trimmed,
    buildSlashCommandContext(state),
  );
  return shouldExit ? { action: "exit" } : { action: "continue" };
}
