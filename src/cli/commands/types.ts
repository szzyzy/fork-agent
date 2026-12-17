import type { AgentPattern } from "../../agent/patterns/types.ts";
import type { WorkflowDef } from "../../agent/patterns/workflow.ts";
import type { PlanRecord } from "../../agent/plan-store.ts";
import type { PromptProfileInfo } from "../../agent/prompt.ts";
import type { SkillMeta } from "../../agent/skills.ts";
import type {
  CommandSituation,
  CommandUsageEntry,
} from "../../command/ranker.ts";
import type { CommandCompletionCandidate } from "../../command/tree.ts";
import type { ProviderConfig } from "../../llm/protocols/types.ts";
import type { ModelInfo } from "../../llm/types.ts";
import type { PluginCommandSpec, PluginSummary } from "../../plugin/kernel.ts";
import type { SessionSummary } from "../../session/tree.ts";
import type { SnapshotEntry } from "../../snapshot/types.ts";
import type { SubagentStatus } from "../../subagent/types.ts";
import type { CopyableBlock } from "../markdown.ts";
import type { ThemeInfo } from "../theme.ts";

export interface SlashCommandSpec {
  name: string;
  usage: string;
  desc: string;
  group: "session" | "skill" | "model" | "general";
  /** 是否需要/常带参数（true 时 Enter 选中后留在输入框继续输参数，false 时 Enter 直接执行） */
  takesArgs?: boolean;
  aliases?: string[];
}

export type CompletionCandidate = CommandCompletionCandidate;

export interface CompletionContext {
  getPromptProfiles: () => PromptProfileInfo[];
  getSkills: () => SkillMeta[];
  /** 可选：按自适应学习热度排序技能列表 */
  rankSkills?: (skills: SkillMeta[], query?: string) => SkillMeta[];
  getCachedModels: () => ModelInfo[];
  getCurrentModel?: () => string;
  getCurrentFastModel?: () => string;
  getCurrentTheme?: () => string;
  getCurrentPrompt?: () => string;
  getCurrentProvider?: () => string;
  getCurrentPattern?: () => string;
  getCurrentMode?: () => string;
  getPermissionRules?: () => { allow: string[]; deny: string[] };
  getCurrentReasoning?: () => string;
  getModelReasoningLevels?: () => string[];
  getCurrentGate?: () => string;
  getSessions?: () => SessionSummary[];
  getCopyableBlocks?: () => CopyableBlock[];
  getThemes?: () => ThemeInfo[];
  getPlugins?: () => PluginSummary[];
  getPluginCommands?: () => PluginCommandSpec[];
  getSubagents?: () => SubagentStatus[];
  getPatterns?: () => AgentPattern[];
  getWorkflows?: () => WorkflowDef[];
  getPlans?: () => PlanRecord[];
  getCheckoutTargets?: () => Array<{ value: string; label: string; desc: string }>;
  getSnapshots?: () => SnapshotEntry[];
  getProviders?: () => ProviderConfig[];
  /** 最近使用过的斜杠命令列表（兼容旧版 MRU） */
  getRecentCommands?: () => string[];
  /** Frecency 频次与时间戳统计（优先用于智能排序算法） */
  getCommandStats?: () => Record<string, CommandUsageEntry>;
  /** 实时会话态势快照（用于场景感知智能推荐：未配模型/待批准Plan/高上下文/刚改代码等） */
  getSituation?: () => CommandSituation;
  getCwd?: () => string;
}

/** 面向新用户的默认高频精选命令顺序（输入 `/` 时紧跟最近使用之后置顶展示） */
export const POPULAR_SLASH_COMMANDS: readonly string[] = [
  "/plan",
  "/model",
  "/provider",
  "/goal",
  "/pattern",
  "/undo",
  "/diff",
  "/subagent",
  "/skill",
  "/resume",
  "/sessions",
  "/compact",
  "/help",
];

export interface CompletionResult {
  /** 传给 readline completer 的替换候选列表 */
  completions: string[];
  /** readline 需要被替换的子串 */
  substring: string;
  /** 带 desc 介绍的结构化候选（供多候选时在终端友好展示） */
  candidates: CompletionCandidate[];
}
