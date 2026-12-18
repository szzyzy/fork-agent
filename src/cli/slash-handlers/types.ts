import type {
  AdaptiveLearnerSummary,
  SkillManualOverride,
} from "../../agent/adaptive-learner.ts";
import type { HookManager } from "../../agent/hooks.ts";
import type {
  PermissionCheckResult,
  PermissionDecisionRecord,
  PermissionEngineStats,
  PermissionMode,
  PermissionRulesConfig,
  ProjectImpactReport,
} from "../../agent/permission.ts";
import type { ToolCall } from "../../llm/types.ts";
import type { SkillMeta } from "../../agent/skills.ts";
import type { AppConfig } from "../../config.ts";
import type {
  ImageAttachment,
  LLMClient,
  ModelInfo,
  ReasoningEffortSetting,
} from "../../llm/types.ts";
import type { PluginKernel } from "../../plugin/kernel.ts";
import type { SessionTree } from "../../session/tree.ts";
import type { SnapshotManager } from "../../snapshot/manager.ts";
import type { ToolRegistry } from "../../tools/types.ts";
import type { CopyBuffer } from "../markdown.ts";
import type { Theme } from "../theme.ts";

export interface SlashCommandContext {
  getClient: () => LLMClient;
  getConfig: () => AppConfig;
  getSession: () => SessionTree;
  setSession: (s: SessionTree) => void;
  sessionsDir: string;
  tools: ToolRegistry;
  getModel: () => string;
  setModel: (m: string, updateConfigBase?: boolean) => void;
  getFastModel: () => string;
  setFastModel: (m: string, updateConfigBase?: boolean) => void;
  refreshFingerprint: () => void;
  getCachedModels: () => ModelInfo[];
  setCachedModels: (list: ModelInfo[]) => void;
  getDebugMode: () => boolean;
  setDebugMode: (v: boolean) => void;
  getPermissionMode: () => PermissionMode;
  setPermissionMode: (m: PermissionMode) => void;
  getPermissionSummary?: () => {
    rules: PermissionRulesConfig;
    overrideRules: string[];
    sessionAllowed: string[];
    resetSessionApprovals: () => void;
    resetRuntimeRules: () => void;
    addRule: (kind: "allow" | "deny", rule: string) => { added: boolean; rule: string };
    removeRule: (rule: string) => { removedFrom: Array<"allow" | "deny" | "override"> };
    check: (call: ToolCall, modeOverride?: PermissionMode) => PermissionCheckResult;
    getStats: () => PermissionEngineStats;
    getRecentDecisions: (limit?: number) => PermissionDecisionRecord[];
    scanProjectImpact: (opts?: {
      tool?: string;
      modeOverride?: PermissionMode;
      maxSamples?: number;
    }) => ProjectImpactReport;
  };
  getReasoningEffort: () => ReasoningEffortSetting;
  setReasoningEffort: (level: ReasoningEffortSetting, persist?: boolean) => void;
  /** 读取指定模型（默认当前大脑模型）从 /v1/models 或缓存获取的真实固定思考级别列表 */
  getModelReasoningLevels: (model?: string) => string[];
  getCurrentPlanFile: () => string | null;
  clearCurrentPlanFile: () => void;
  getActivePattern: () => string;
  getEffectiveContextMaxTokens: () => number;
  getSessionUsage: () => {
    turns: number;
    steps: number;
    toolCalls: number;
    promptTokens: number;
    completionTokens: number;
    durationMs: number;
  };
  resetSessionUsage: () => void;
  syncWindowTokensFromSession: () => void;
  resetSystemPromptFreeze?: () => void;
  getContextWindowInfo: () => { tokens: number; source: "api" | "estimate" };
  snapshots: SnapshotManager;
  getHooks: () => HookManager;
  plugins: PluginKernel;
  copyBuffer: CopyBuffer;
  recentImages: ImageAttachment[];
  getActiveSkills: () => SkillMeta[];
  getActiveSkillSources: () => Map<string, "manual" | "inline" | "router" | "slash">;
  activateSkill: (name: string) => SkillMeta;
  deactivateSkill: (name?: string) => number;
  getAdaptiveLearnerSummary?: () => AdaptiveLearnerSummary;
  setAdaptiveSkillOverride?: (
    skillName: string,
    override: SkillManualOverride | null,
  ) => void;
  exportAdaptiveBundle?: (
    outPath: string,
    scope?: "project" | "global" | "merged",
  ) => { skillsCount: number; routesCount: number };
  importAdaptiveBundle?: (
    inPath: string,
    opts?: { mode?: "merge" | "replace"; scope?: "project" | "global" | "both" },
  ) => { skillsImported: number; routesImported: number };
  resetAdaptiveLearner?: (scope?: "both" | "project" | "global") => void;
  refreshConfigNow: () => void;
  switchTheme: (spec: string) => Theme;
  switchUserName: (spec: string) => string;
  switchPrompt: (spec: string) => { name: string; filePath: string };
}

export interface ParsedSlashInput {
  cmd: string | undefined;
  rest: string[];
  arg: string;
}

export type SlashCommandAction = (
  parsed: ParsedSlashInput,
  ctx: SlashCommandContext,
) => Promise<boolean> | boolean;

export type SlashMiddleware = (
  parsed: ParsedSlashInput,
  ctx: SlashCommandContext,
  next: () => Promise<boolean>,
) => Promise<boolean>;

/**
 * 可插拔斜杠命令注册表（Command Registry + Middleware）
 * 新增命令或别名只需 register(cmds, action)，无需修改巨型 switch/if 分发器。
 */
export class SlashHandlerRegistry {
  private readonly handlers = new Map<string, SlashCommandAction>();
  private readonly middlewares: SlashMiddleware[] = [];

  register(
    commands: string | readonly string[],
    action: SlashCommandAction,
  ): () => void {
    const keys = (Array.isArray(commands) ? commands : [commands])
      .map((c) => c.trim().toLowerCase())
      .filter(Boolean);
    for (const k of keys) {
      this.handlers.set(k, action);
    }
    return () => {
      for (const k of keys) {
        if (this.handlers.get(k) === action) {
          this.handlers.delete(k);
        }
      }
    };
  }

  use(middleware: SlashMiddleware): () => void {
    this.middlewares.push(middleware);
    return () => {
      const idx = this.middlewares.indexOf(middleware);
      if (idx !== -1) this.middlewares.splice(idx, 1);
    };
  }

  has(cmd: string): boolean {
    return this.handlers.has(cmd.trim().toLowerCase());
  }

  list(): string[] {
    return [...this.handlers.keys()].sort();
  }

  async dispatch(
    parsed: ParsedSlashInput,
    ctx: SlashCommandContext,
  ): Promise<boolean | null> {
    const key = parsed.cmd?.trim().toLowerCase();
    if (!key) return null;
    const action = this.handlers.get(key);
    if (!action) return null;

    const chain = [...this.middlewares];
    let index = -1;
    const invoke = async (i: number): Promise<boolean> => {
      if (i <= index) {
        throw new Error("Slash middleware called next() multiple times");
      }
      index = i;
      const mw = chain[i];
      if (!mw) return await action(parsed, ctx);
      return await mw(parsed, ctx, () => invoke(i + 1));
    };
    return invoke(0);
  }
}
