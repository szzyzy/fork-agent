import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentPattern } from "../agent/patterns/types.ts";
import type { WorkflowDef } from "../agent/patterns/workflow.ts";
import type { PlanRecord } from "../agent/plan-store.ts";
import type { PromptProfileInfo } from "../agent/prompt.ts";
import type { SkillMeta } from "../agent/skills.ts";
import {
  rankSlashCandidates,
  type CommandSituation,
  type CommandUsageEntry,
} from "../command/ranker.ts";
import {
  CommandRegistry,
  type CommandCompleteContext,
  type CommandCompletionCandidate,
  type CommandNode,
  formatCommandNodeHelp,
  resolveCommandTreeCompletions,
  tokenizeCommandLine,
  walkCommandTree,
} from "../command/tree.ts";
import type { ProviderConfig } from "../llm/protocols/types.ts";
import type { ModelInfo } from "../llm/types.ts";
import type { PluginCommandSpec, PluginSummary } from "../plugin/kernel.ts";
import type { SessionSummary } from "../session/tree.ts";
import type { SnapshotEntry } from "../snapshot/types.ts";
import type { SubagentStatus } from "../subagent/types.ts";
import type { CopyableBlock } from "./markdown.ts";
import { formatRelativeTime } from "./session-picker.ts";
import { getActiveTheme, type ThemeInfo } from "./theme.ts";

export {
  CommandRegistry,
  formatCommandNodeHelp,
  resolveCommandTreeCompletions,
  type CommandCompleteContext,
  type CommandNode,
};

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

function getHostCtx(ctx: CommandCompleteContext): CompletionContext {
  return (ctx.host?.completionCtx ?? {}) as CompletionContext;
}

const sessionCandidates = (ctx: CommandCompleteContext): CompletionCandidate[] => {
  const host = getHostCtx(ctx);
  const sessions = host.getSessions ? host.getSessions() : [];
  return sessions.map((s) => ({
    value: s.sessionId,
    label: s.sessionId,
    desc: `${s.title} · ${formatRelativeTime(s.updatedAt)} · ${s.nodeCount}节点`,
    submitOnEnter: true,
  }));
};

const pluginCandidates = (ctx: CommandCompleteContext): CompletionCandidate[] => {
  const host = getHostCtx(ctx);
  const plugins = host.getPlugins ? host.getPlugins() : [];
  return plugins.map((p) => ({
    value: p.name,
    label: p.name,
    desc: `${p.enabled ? "[ON]" : "[OFF]"} ${p.description}`,
    submitOnEnter: true,
  }));
};

function prioritizeCurrentCandidate(
  items: CompletionCandidate[],
  currentValue?: string,
): CompletionCandidate[] {
  const active = currentValue?.trim();
  if (!active) return items;
  const annotated = items.map((item) => {
    if (item.value.trim() !== active) return item;
    return {
      ...item,
      isCurrent: true,
      desc: item.desc ? `✓ 当前 · ${item.desc}` : "✓ 当前",
    };
  });
  const currentIdx = annotated.findIndex((it) => it.isCurrent);
  if (currentIdx <= 0) return annotated;
  const [cur] = annotated.splice(currentIdx, 1);
  return [cur!, ...annotated];
}

const providerCandidates = (ctx: CommandCompleteContext): CompletionCandidate[] => {
  const host = getHostCtx(ctx);
  const providers = host.getProviders ? host.getProviders() : [];
  return prioritizeCurrentCandidate(
    providers.map((p) => ({
      value: p.name,
      label: p.name,
      desc: `[${p.api}] ${p.baseUrl}`,
      submitOnEnter: true,
    })),
    host.getCurrentProvider?.(),
  );
};

const PROTOCOL_CHOICES: CompletionCandidate[] = [
  { value: "openai", label: "openai", desc: "OpenAI 兼容 /v1/chat/completions（核心内置）", submitOnEnter: false },
  { value: "anthropic", label: "anthropic", desc: "Anthropic 原生 /v1/messages（按需懒加载）", submitOnEnter: false },
  { value: "gemini", label: "gemini", desc: "Google Gemini 原生协议（按需懒加载）", submitOnEnter: false },
];

// ── 领域模块 1：树形会话与分叉 ─────────────────────────────────────────────
const SESSION_COMMANDS: CommandNode[] = [
  {
    name: "/tree",
    usage: "/tree",
    desc: "可视化查看当前会话树与所有分叉",
    group: "session",
  },
  {
    name: "/fork",
    usage: "/fork [id] [label]",
    desc: "定位到指定节点分叉（下一条消息长出新分支）",
    group: "session",
    takesArgs: true,
    args: [
      {
        name: "节点ID或标签",
        desc: "分叉起始节点（默认当前 HEAD）",
        complete: (ctx) =>
          (getHostCtx(ctx).getCheckoutTargets?.() ?? []).map((t) => ({
            value: t.value,
            label: t.label,
            desc: t.desc,
            submitOnEnter: false,
          })),
      },
      { name: "label", desc: "可选：为新分支节点贴书签标签" },
    ],
  },
  {
    name: "/checkout",
    usage: "/checkout <id|label|root>",
    desc: "切换到历史节点、分支标签或 root（简写 /co）",
    group: "session",
    takesArgs: true,
    aliases: ["/co"],
    args: [
      {
        name: "目标节点",
        desc: "节点 ID、书签标签或 root",
        required: true,
        complete: (ctx) => [
          ...(getHostCtx(ctx).getCheckoutTargets?.() ?? []).map((t) => ({
            value: t.value,
            label: t.label,
            desc: t.desc,
            submitOnEnter: true,
          })),
          {
            value: "root",
            label: "root",
            desc: "回到空根开启干净分支",
            submitOnEnter: true,
          },
        ],
      },
    ],
  },
  {
    name: "/rewind",
    usage: "/rewind <id|label|root> [--force]",
    desc: "对话节点 + 工作区文件快照同步回溯（检测手改防覆盖）",
    group: "session",
    takesArgs: true,
    options: [
      {
        flag: "--force",
        aliases: ["-f"],
        desc: "强制丢弃未归档的手工修改并还原快照",
      },
    ],
    args: [
      {
        name: "目标节点",
        desc: "节点 ID、书签标签或 root",
        required: true,
        complete: (ctx) => [
          ...(getHostCtx(ctx).getCheckoutTargets?.() ?? []).map((t) => ({
            value: t.value,
            label: t.label,
            desc: t.desc,
            submitOnEnter: true,
          })),
          {
            value: "root",
            label: "root",
            desc: "回到空根并尝试还原初始基线快照",
            submitOnEnter: true,
          },
        ],
      },
    ],
  },
  {
    name: "/label",
    usage: "/label <name>",
    desc: "给当前 HEAD 节点贴书签标签",
    group: "session",
    takesArgs: true,
    args: [{ name: "name", desc: "书签名称（便于 /checkout 跳转）", required: true }],
  },
  {
    name: "/sessions",
    usage: "/sessions [find <关键词> | rm <id>]",
    desc: "查看最近历史会话、跨会话全文检索（find）或删除废弃会话（rm）",
    group: "session",
    takesArgs: true,
    subcommands: [
      {
        name: "find",
        aliases: ["search", "grep"],
        usage: "find <关键词>",
        desc: "按标题与消息正文跨历史会话全文检索",
        takesArgs: true,
        args: [{ name: "keyword", desc: "要检索的关键词", required: true }],
      },
      {
        name: "rm",
        aliases: ["delete", "del"],
        usage: "rm <id前缀>",
        desc: "删除指定的历史会话文件",
        takesArgs: true,
        args: [
          {
            name: "sessionId",
            desc: "要删除的会话 ID 或前缀",
            required: true,
            complete: sessionCandidates,
          },
        ],
      },
    ],
  },
  {
    name: "/new",
    usage: "/new [标题]",
    desc: "保存当前会话并原地开启全新独立会话（生成新 sessionId）",
    group: "session",
    takesArgs: true,
    args: [{ name: "标题", desc: "可选：新会话标题" }],
  },
  {
    name: "/rename",
    usage: "/rename <新标题>",
    desc: "重命名当前会话标题（便于 /sessions 与 -s 检索）",
    group: "session",
    takesArgs: true,
    args: [{ name: "新标题", desc: "新的会话标题", required: true }],
  },
  {
    name: "/export",
    usage: "/export [文件路径.md]",
    desc: "将当前活跃分支完整对话导出为 Markdown 文档",
    group: "session",
    takesArgs: true,
    args: [{ name: "文件路径", desc: "可选：输出 .md 路径（默认自动生成）" }],
  },
  {
    name: "/resume",
    usage: "/resume [id前缀]",
    desc: "切换到指定或最近一条历史会话（别名 /s）",
    group: "session",
    takesArgs: true,
    aliases: ["/s"],
    args: [
      {
        name: "sessionId",
        desc: "历史会话 ID 或前缀",
        complete: sessionCandidates,
      },
    ],
  },
];

// ── 领域模块 2：Prompt 预设与 Skills ────────────────────────────────────────
const SKILL_COMMANDS: CommandNode[] = [
  {
    name: "/prompt",
    usage: "/prompt [名称|序号]",
    desc: "查看或热切换 System Prompt 预设（无参列清单，别名 /prompts）",
    group: "skill",
    takesArgs: true,
    aliases: ["/prompts"],
    args: [
      {
        name: "预设名",
        desc: "Prompt 角色预设名称",
        complete: (ctx) => {
          const host = getHostCtx(ctx);
          return prioritizeCurrentCandidate(
            (host.getPromptProfiles?.() ?? []).map((p) => ({
              value: p.name,
              label: p.name,
              desc: p.summary,
              submitOnEnter: true,
            })),
            host.getCurrentPrompt?.(),
          );
        },
      },
    ],
  },
  {
    name: "/skill",
    usage: "/skill [name|off]",
    desc: "查看/激活/卸载多轮粘性技能（别名 /skills，也支持对话内 $技能名）",
    group: "skill",
    takesArgs: true,
    aliases: ["/skills"],
    complete: (ctx) =>
      (getHostCtx(ctx).getSkills?.() ?? []).map((s) => ({
        value: s.name,
        label: s.name,
        desc: s.description,
        submitOnEnter: true,
      })),
    subcommands: [
      {
        name: "off",
        usage: "off [技能名]",
        desc: "卸载全部或指定粘性技能",
        args: [
          {
            name: "技能名",
            desc: "可选：仅卸载指定技能",
            complete: (ctx) =>
              (getHostCtx(ctx).getSkills?.() ?? []).map((s) => ({
                value: s.name,
                label: s.name,
                desc: s.description,
                submitOnEnter: true,
              })),
          },
        ],
      },
    ],
  },
  {
    name: "/learn",
    usage: "/learn [stats | pin | mute | unpin | export | import | reset | [-g] [-u <名>] [主题]]",
    desc: "由小脑提炼/更新 Skill，或管理可持久化的自适应学习账本（纠偏、导出/导入、重置）",
    group: "skill",
    takesArgs: true,
    subcommands: [
      {
        name: "stats",
        usage: "/learn stats",
        desc: "查看双层自适应学习账本（CLI 环境栈、高频技能、连胜/熔断与路由纠偏）",
        aliases: ["status"],
      },
      {
        name: "pin",
        usage: "/learn pin <技能名>",
        desc: "人工置顶推荐指定技能（纠偏）",
        args: [
          {
            name: "技能名",
            desc: "要置顶的技能名",
            required: true,
            complete: (ctx) =>
              (getHostCtx(ctx).getSkills?.() ?? []).map((s) => ({
                value: s.name,
                label: s.name,
                desc: s.description,
                submitOnEnter: true,
              })),
          },
        ],
      },
      {
        name: "mute",
        usage: "/learn mute <技能名>",
        desc: "人工屏蔽指定技能，不再优先推荐（纠偏）",
        args: [
          {
            name: "技能名",
            desc: "要屏蔽的技能名",
            required: true,
            complete: (ctx) =>
              (getHostCtx(ctx).getSkills?.() ?? []).map((s) => ({
                value: s.name,
                label: s.name,
                desc: s.description,
                submitOnEnter: true,
              })),
          },
        ],
      },
      {
        name: "unpin",
        usage: "/learn unpin <技能名>",
        desc: "取消指定技能的 pin/mute 人工覆盖，恢复自动学习（别名 unmute）",
        aliases: ["unmute"],
        args: [
          {
            name: "技能名",
            desc: "要恢复自动学习的技能名",
            required: true,
            complete: (ctx) =>
              (getHostCtx(ctx).getSkills?.() ?? []).map((s) => ({
                value: s.name,
                label: s.name,
                desc: s.description,
                submitOnEnter: true,
              })),
          },
        ],
      },
      {
        name: "export",
        usage: "/learn export [路径.json] [--project|--global]",
        desc: "导出脱敏便携学习包（不含密钥与绝对路径，可跨机/团队复制）",
        options: [
          { flag: "--project", aliases: ["-p"], desc: "仅导出当前项目层学习经验" },
          { flag: "--global", aliases: ["-g"], desc: "仅导出全局层学习经验" },
        ],
      },
      {
        name: "import",
        usage: "/learn import <路径.json> [--replace] [--global]",
        desc: "从脱敏学习包导入经验（默认无损合并 merge，--replace 覆盖）",
        options: [
          { flag: "--replace", desc: "替换当前账本而非合并" },
          { flag: "--global", aliases: ["-g"], desc: "导入到全局层（默认导入当前项目层）" },
        ],
      },
      {
        name: "reset",
        usage: "/learn reset [--project|--global]",
        desc: "清空自适应学习账本（恢复初始排序与路由偏置）",
        aliases: ["clear"],
        options: [
          { flag: "--project", aliases: ["-p"], desc: "仅清空当前项目层" },
          { flag: "--global", aliases: ["-g"], desc: "仅清空全局层" },
        ],
      },
    ],
    options: [
      {
        flag: "-u",
        aliases: ["--update"],
        valueHint: "<技能名>",
        desc: "定向增量更新指定旧 Skill",
        choices: (ctx) =>
          (getHostCtx(ctx).getSkills?.() ?? []).map((s) => ({
            value: s.name,
            label: s.name,
            desc: s.description,
            submitOnEnter: false,
          })),
      },
      {
        flag: "-g",
        aliases: ["--global"],
        desc: "写入用户全局 ~/.forkagent/skills/",
      },
    ],
    args: [{ name: "主题", desc: "可选：聚焦提炼的主题或关键词" }],
  },
];

function buildModelCandidates(
  ctx: CommandCompleteContext,
  role: "model" | "fast-model",
): CompletionCandidate[] {
  const host = getHostCtx(ctx);
  const currentModel = host.getCurrentModel?.()?.trim() ?? "";
  const currentFastModel = host.getCurrentFastModel?.()?.trim() ?? "";
  const activeId = role === "fast-model" ? currentFastModel : currentModel;
  const otherId = role === "fast-model" ? currentModel : currentFastModel;
  const activeTag = role === "fast-model" ? "✓ 当前小脑" : "✓ 当前大脑";
  const otherTag = role === "fast-model" ? "当前大脑" : "当前小脑";

  const cached = host.getCachedModels?.() ?? [];
  const byId = new Map<string, ModelInfo>();
  for (const m of cached) {
    if (m.id && !byId.has(m.id)) byId.set(m.id, m);
  }

  // 顺序：当前命令对应生效模型置顶，其次为另一角色当前模型，最后为其余可用模型
  const orderedIds: string[] = [];
  const pushId = (id: string) => {
    if (!id || orderedIds.includes(id)) return;
    orderedIds.push(id);
  };
  pushId(activeId);
  pushId(otherId);
  for (const m of cached) pushId(m.id);

  return orderedIds.map((id) => {
    const info = byId.get(id);
    const baseDesc = info?.label || info?.displayName || "";
    const isActive = Boolean(activeId && id === activeId);
    const isOther = Boolean(otherId && id === otherId);

    const parts: string[] = [];
    if (isActive) parts.push(activeTag);
    if (isOther) parts.push(otherTag);
    if (baseDesc) parts.push(baseDesc);

    return {
      value: id,
      label: id,
      desc: parts.length > 0 ? parts.join(" · ") : "可用模型",
      submitOnEnter: true,
      isCurrent: isActive,
    };
  });
}

// ── 领域模块 3：模型、提供商与个性化配置 ─────────────────────────────────────
const MODEL_COMMANDS: CommandNode[] = [
  {
    name: "/model",
    usage: "/model [-s|-l] [id|序号]",
    desc: "查看或切换大脑模型（默认全局记住，-s 仅本会话 / -l 仅当前项目，别名 /models）",
    group: "model",
    takesArgs: true,
    aliases: ["/models"],
    options: [
      { flag: "--session", aliases: ["-s"], desc: "仅本次会话临时切换，不持久化" },
      { flag: "--local", aliases: ["-l"], desc: "仅当前项目生效（写入 forkagent.local.yml）" },
    ],
    args: [
      {
        name: "模型ID",
        desc: "支持 `<provider>/<model>` 跨厂商指定",
        complete: (ctx) => buildModelCandidates(ctx, "model"),
      },
    ],
  },
  {
    name: "/fast-model",
    usage: "/fast-model [detail | [-s|-l] [id|序号]]",
    desc: "查看/切换小脑模型或查看运行明细（detail=健康/背压/ROI/任务统计，-s 仅本会话 / -l 仅当前项目）",
    group: "model",
    takesArgs: true,
    options: [
      { flag: "--session", aliases: ["-s"], desc: "仅本次会话临时切换，不持久化" },
      { flag: "--local", aliases: ["-l"], desc: "仅当前项目生效（写入 forkagent.local.yml）" },
    ],
    args: [
      {
        name: "detail|模型ID",
        desc: "输入 detail 查看小脑健康与协作明细，或 `<provider>/<model>` 切换小脑模型",
        complete: (ctx) => [
          ...buildModelCandidates(ctx, "fast-model"),
          {
            label: "detail",
            value: "detail",
            desc: "查看小脑健康状态、规则拦截率、缓存命中、背压与各协作任务明细",
            kind: "subcommand" as const,
          },
        ],
      },
    ],
  },
  {
    name: "/model-detection",
    usage: "/model-detection [show|list|reset] [模型ID] [--deep] [--force]",
    desc: "探测模型真实能力并持久化档案（按模型跨厂商复用，自动调优运行参数，重复探测需确认）",
    group: "model",
    takesArgs: true,
    options: [
      { flag: "--deep", aliases: ["-d"], desc: "追加 L2 Agent 实战行为探针（抗工具惯性/报错自纠/局部编辑）" },
      { flag: "--force", aliases: ["-f"], desc: "已有档案时跳过确认直接重新探测覆盖" },
    ],
    subcommands: [
      {
        name: "show",
        desc: "查看当前或指定模型的完整能力档案与生效自动调优",
        args: [
          {
            name: "模型ID",
            desc: "目标模型 ID（省略则使用当前模型）",
            complete: (ctx) => buildModelCandidates(ctx, "model"),
          },
        ],
      },
      {
        name: "list",
        desc: "列出所有已探测并持久化的模型能力档案",
      },
      {
        name: "reset",
        desc: "删除指定模型的能力档案并恢复默认运行策略",
        args: [
          {
            name: "模型ID",
            desc: "目标模型 ID（省略则使用当前模型）",
            complete: (ctx) => buildModelCandidates(ctx, "model"),
          },
        ],
      },
    ],
    args: [
      {
        name: "模型ID",
        desc: "省略时探测当前大脑模型",
        complete: (ctx) => buildModelCandidates(ctx, "model"),
      },
    ],
  },
  {
    name: "/provider",
    usage: "/provider [list|add|use <名>|rm <名>|protocols]",
    desc: "管理多模型提供商与按需加载协议（独立存于 ~/.forkagent/provider.yml，别名 /providers）",
    group: "model",
    takesArgs: true,
    aliases: ["/providers"],
    subcommands: [
      {
        name: "list",
        desc: "列出所有已配置提供商与当前默认",
      },
      {
        name: "add",
        usage: "add [<名称> <BaseURL> [ApiKey]] [--api <协议>] [--model <模型>] [--fast-model <模型>]",
        desc: "无参启动交互式向导，或带参数快捷新增/更新提供商到 provider.yml",
        takesArgs: true,
        args: [
          { name: "名称", desc: "提供商短名（如 deepseek / claude / gemini / ollama）" },
          { name: "BaseURL", desc: "API 基础地址（如 https://api.anthropic.com/v1）" },
          { name: "ApiKey", desc: "API 密钥或 ${ENV_VAR} 引用（本地服务可填 local）" },
        ],
        options: [
          {
            flag: "--api",
            valueHint: "<协议>",
            desc: "指定协议适配器（默认 openai，异构协议按需懒加载）",
            choices: PROTOCOL_CHOICES,
          },
          {
            flag: "--model",
            valueHint: "<模型ID>",
            desc: "该提供商默认大脑模型",
          },
          {
            flag: "--fast-model",
            valueHint: "<模型ID>",
            desc: "该提供商默认小脑模型",
          },
        ],
      },
      {
        name: "use",
        usage: "use <名称>",
        desc: "切换默认提供商并自动热重载配置",
        takesArgs: true,
        args: [
          {
            name: "名称",
            desc: "已配置的提供商名称",
            required: true,
            complete: providerCandidates,
          },
        ],
      },
      {
        name: "rm",
        aliases: ["remove", "del"],
        usage: "rm <名称>",
        desc: "从 ~/.forkagent/provider.yml 移除指定提供商",
        takesArgs: true,
        args: [
          {
            name: "名称",
            desc: "要移除的提供商名称",
            required: true,
            complete: providerCandidates,
          },
        ],
      },
      {
        name: "protocols",
        aliases: ["proto"],
        desc: "查看各协议适配器的按需懒加载状态与自定义扩展目录",
      },
    ],
  },
  {
    name: "/config",
    usage: "/config",
    desc: "查看当前生效配置与运行态（权限模式/执行范式/模型/提供商/工作流）",
    group: "model",
  },
  {
    name: "/doctor",
    usage: "/doctor",
    desc: "一键体检当前运行环境、模型配置、Git/快照、MCP 与子代理健康度",
    group: "model",
  },
  {
    name: "/init",
    usage: "/init",
    desc: "交互式配置向导：一键配置服务商、API Key 与大小脑模型（全局或当前项目）",
    group: "model",
  },
  {
    name: "/theme",
    usage: "/theme [名称|序号]",
    desc: "查看或热切换终端配色主题（全局自动记忆，别名 /themes）",
    group: "model",
    takesArgs: true,
    aliases: ["/themes"],
    args: [
      {
        name: "主题名",
        desc: "配色主题名称",
        complete: (ctx) => {
          const host = getHostCtx(ctx);
          return prioritizeCurrentCandidate(
            (host.getThemes?.() ?? []).map((t) => ({
              value: t.name,
              label: t.name,
              desc: t.description,
              submitOnEnter: true,
            })),
            host.getCurrentTheme?.(),
          );
        },
      },
    ],
  },
  {
    name: "/name",
    usage: "/name [新称呼|reset]",
    desc: "查看或修改聊天提示符与会话记录中的用户称呼（默认 you，全局跨所有会话记忆，别名 /user）",
    group: "model",
    takesArgs: true,
    aliases: ["/user", "/whoami"],
    subcommands: [
      { name: "reset", desc: "恢复默认显示称呼 (you)" },
    ],
  },
];

// ── 领域模块 4：通用、调试、Plan/Goal/Pattern 与快照安全网 ───────────────────
const GENERAL_COMMANDS: CommandNode[] = [
  {
    name: "/tools",
    usage: "/tools",
    desc: "查看已注册工具列表",
    group: "general",
  },
  {
    name: "/hooks",
    usage: "/hooks",
    desc: "查看已挂载的上下文 Hook 管道（安全护栏/脱敏/落盘/自定义）",
    group: "general",
  },
  {
    name: "/plugin",
    usage: "/plugin [on|off|reload <名>]",
    desc: "查看插件清单，或热启用/可逆卸载/重读磁盘热重载插件（别名 /plugins）",
    group: "general",
    takesArgs: true,
    aliases: ["/plugins"],
    subcommands: [
      {
        name: "reload",
        usage: "reload <插件名>",
        desc: "绕过 ESM 缓存重读磁盘最新代码并重新挂载（二开调试神器）",
        takesArgs: true,
        args: [{ name: "插件名", desc: "要重载的插件名称", required: true, complete: pluginCandidates }],
      },
      {
        name: "off",
        usage: "off <插件名>",
        desc: "运行时可逆卸载指定插件（含级联卸载依赖方）",
        takesArgs: true,
        args: [{ name: "插件名", desc: "要卸载的插件名称", required: true, complete: pluginCandidates }],
      },
      {
        name: "on",
        usage: "on <插件名>",
        desc: "运行时重新挂载指定插件",
        takesArgs: true,
        args: [{ name: "插件名", desc: "要启用的插件名称", required: true, complete: pluginCandidates }],
      },
    ],
  },
  {
    name: "/history",
    usage: "/history",
    desc: "查看当前活跃分支发给 LLM 的完整 messages",
    group: "general",
  },
  {
    name: "/context",
    usage: "/context [detail]",
    desc: "查看当前会话上下文 Token 预算与已挂载的 Skill / MCP / 工具清单",
    group: "general",
    takesArgs: true,
    subcommands: [
      {
        name: "detail",
        aliases: ["verbose"],
        desc: "展开每个 MCP 工具与已挂载 Skill 的 Token 及路径明细",
      },
    ],
  },
  {
    name: "/usage",
    usage: "/usage [reset]",
    desc: "查看当前会话累计 Token 消耗、步数、工具调用次数与耗时统计",
    group: "general",
    takesArgs: true,
    subcommands: [
      { name: "reset", desc: "清零当前会话的累计用量计数器" },
    ],
  },
  {
    name: "/cache",
    usage: "/cache [status|ttl|keepalive|reset]",
    desc: "查看与热调多模型 Prompt Cache 热态、自校准画像与保活策略",
    group: "general",
    takesArgs: true,
    subcommands: [
      { name: "status", desc: "查看当前活跃路由缓存热态与全部已学习路由画像" },
      {
        name: "ttl",
        desc: "运行时切换缓存 TTL 策略（auto / 5m / 1h / off）",
        subcommands: [
          { name: "auto", desc: "人机交互 5m 起步、首次停顿 >=5m 自动升档 1h" },
          { name: "5m", desc: "固定 5 分钟缓存档位" },
          { name: "1h", desc: "固定 1 小时缓存档位（不支持网关自动降级 5m）" },
          { name: "off", desc: "关闭显式缓存与保活" },
        ],
      },
      {
        name: "keepalive",
        desc: "开关空闲/长耗时工具执行期 5/6 TTL 轻量保活（on / off）",
        subcommands: [
          { name: "on", desc: "开启有界保活" },
          { name: "off", desc: "关闭保活" },
        ],
      },
      {
        name: "reset",
        desc: "重置指定路由或全部已学习的 TTL 校准与 400 降级画像",
        args: [{ name: "路由/模型", desc: "可选：仅重置包含该关键词的路由" }],
      },
    ],
  },
  {
    name: "/compact",
    usage: "/compact [重点]",
    desc: "由小脑无损压缩早期对话为摘要（原历史保留在 /tree）",
    group: "general",
    takesArgs: true,
    args: [{ name: "重点", desc: "可选：压缩时优先保留的关注点" }],
  },
  {
    name: "/debug",
    usage: "/debug [on|off]",
    desc: "开关单步上下文调试模式（每步暂停，按 Enter 进入下一步）",
    group: "general",
    takesArgs: true,
    subcommands: [
      { name: "on", desc: "开启单步调试（每步发送 LLM 与工具调用前暂停）" },
      { name: "off", desc: "关闭单步调试，恢复自动连续执行" },
    ],
  },
  {
    name: "/dlp",
    usage: "/dlp [status|mode|pii|rules|enable|disable|allow|unallow|test|audit|vault|save]",
    desc: "查看与管理统一脱敏防外泄服务（模式切换 / PII 开关 / 规则与白名单 / 干跑测试 / 审计 / Vault）",
    group: "general",
    takesArgs: true,
    subcommands: [
      { name: "status", desc: "查看当前脱敏模式、开关、工作区指纹与命中统计" },
      {
        name: "mode",
        usage: "/dlp mode <redact|block|reversible|off>",
        desc: "切换脱敏模式（redact 自动脱敏 / block 遇密钥阻断 / reversible 可逆 Vault / off 关闭）",
        args: [
          {
            name: "模式",
            desc: "DLP 运行模式",
            complete: () => [
              { value: "redact", label: "redact", desc: "默认模式：自动脱敏上下文/日志/落盘并拦截出站密钥", submitOnEnter: true },
              { value: "block", label: "block", desc: "严格模式：发往外部 LLM 检测到敏感凭据直接阻断", submitOnEnter: true },
              { value: "reversible", label: "reversible", desc: "可逆保险库模式：模型仅见 [VAULT:...]，本地非出站工具自动还原", submitOnEnter: true },
              { value: "off", label: "off", desc: "临时关闭 DLP 脱敏与拦截护栏", submitOnEnter: true },
            ],
          },
        ],
      },
      {
        name: "pii",
        usage: "/dlp pii <on|off>",
        desc: "开关个人敏感信息（手机号/身份证/邮箱/内网 IP）脱敏",
        args: [
          {
            name: "开关",
            desc: "on 或 off",
            complete: () => [
              { value: "on", label: "on", desc: "开启 PII 脱敏规则", submitOnEnter: true },
              { value: "off", label: "off", desc: "关闭 PII 脱敏规则", submitOnEnter: true },
            ],
          },
        ],
      },
      { name: "rules", desc: "列出全部内置与自定义脱敏规则及其启停状态" },
      { name: "enable", usage: "/dlp enable <ruleId>", desc: "启用指定规则 ID" },
      { name: "disable", usage: "/dlp disable <ruleId>", desc: "禁用指定规则 ID" },
      { name: "allow", usage: "/dlp allow <pattern>", desc: "添加误报白名单（子串或 /regex/flags）" },
      { name: "unallow", usage: "/dlp unallow <pattern>", desc: "移除白名单条目" },
      { name: "test", usage: "/dlp test <样本文本>", desc: "干跑测试文本脱敏效果与命中规则" },
      { name: "audit", desc: "查看最近脱敏与拦截审计日志" },
      {
        name: "vault",
        usage: "/dlp vault [list|clear]",
        desc: "查看会话可逆 Vault 掩码映射或清空 Vault",
        args: [
          {
            name: "动作",
            desc: "list 或 clear",
            complete: () => [
              { value: "list", label: "list", desc: "列出当前会话 Vault 掩码映射", submitOnEnter: true },
              { value: "clear", label: "clear", desc: "清空会话 Vault 映射", submitOnEnter: true },
            ],
          },
        ],
      },
      { name: "save", desc: "将当前运行时 DLP 配置（模式/PII/白名单/自定义规则）持久化写回 forkagent.yml" },
    ],
  },
  {
    name: "/guard",
    usage: "/guard [status|auto|ask|off]",
    desc: "查看或切换防越权写护栏（防止方案讨论阶段模型擅自修改代码）",
    group: "general",
    takesArgs: true,
    args: [
      {
        name: "模式",
        desc: "防越权写护栏模式",
        complete: () => [
          { value: "auto", label: "auto", desc: "智能模式：明确讨论句硬裁剪写工具，边界讨论句写前弹窗确认", submitOnEnter: true },
          { value: "ask", label: "ask", desc: "保守模式：不藏写工具，讨论态触发写操作一律弹窗确认", submitOnEnter: true },
          { value: "off", label: "off", desc: "关闭防越权写护栏，完全按当前 /mode 权限模式执行", submitOnEnter: true },
          { value: "status", label: "status", desc: "查看当前防越权写护栏模式", submitOnEnter: true },
        ],
      },
    ],
  },
  {
    name: "/gate",
    usage: "/gate [status|auto|on|off|strict]",
    desc: "查看或切换首轮意图清晰度门禁（auto 智能分档 / off 关闭 / strict 严格对齐）",
    group: "general",
    takesArgs: true,
    args: [
      {
        name: "模式",
        desc: "意图门禁模式",
        complete: (ctx) =>
          prioritizeCurrentCandidate(
            [
              { value: "auto", label: "auto", desc: "开启智能分档模式（模糊需求 1 题澄清、高模糊/高风险建议 /grill-me）", submitOnEnter: true },
              { value: "off", label: "off", desc: "关闭意图门禁（直接放行所有需求）", submitOnEnter: true },
              { value: "strict", label: "strict", desc: "严格对齐模式（非琐碎首轮输入至少 1 题澄清，高风险升 /grill-me）", submitOnEnter: true },
              { value: "status", label: "status", desc: "查看当前意图门禁模式与说明", submitOnEnter: true },
            ],
            getHostCtx(ctx).getCurrentGate?.(),
          ),
      },
    ],
  },
  {
    name: "/think",
    usage: "/think [-s] [auto|none|low|medium|high]",
    desc: "指定模型思考级别层次：auto（按车道自动）/ none（关闭）/ low / medium / high（别名 /reasoning）",
    aliases: ["/reasoning"],
    group: "general",
    takesArgs: true,
    options: [
      { flag: "--session", aliases: ["-s"], desc: "仅当前会话生效，写入会话记录不改全局" },
    ],
    args: [
      {
        name: "级别",
        desc: "思考深度档位",
        complete: (ctx) => {
          const host = getHostCtx(ctx);
          const levelDescs: Record<string, string> = {
            none: "关闭深度思考（thinking=off，极速低成本）",
            minimal: "极简思考（最小推理预算）",
            low: "轻度思考（轻量推理预算，兼顾速度）",
            medium: "中度思考（均衡推理与延迟）",
            high: "深度思考（高推理预算，适合复杂任务）",
            xhigh: "超深度思考（极高推理预算，适合难题攻坚）",
            max: "极限思考（最高推理预算上限）",
          };
          const supported = host.getModelReasoningLevels
            ? host.getModelReasoningLevels()
            : ["none", "low", "medium", "high"];
          if (supported.length === 0) return [];
          const slowDefault = supported.includes("high")
            ? "high"
            : supported[supported.length - 1];
          return prioritizeCurrentCandidate(
            [
              {
                value: "auto",
                label: "auto",
                desc: `按双控路由自动选择（快车道 ${supported[0]} / 慢车道 ${slowDefault}）`,
                submitOnEnter: true,
              },
              ...supported.map((lvl) => ({
                value: lvl,
                label: lvl,
                desc: levelDescs[lvl] ?? `模型固定思考档位: ${lvl}`,
                submitOnEnter: true,
              })),
            ],
            host.getCurrentReasoning?.(),
          );
        },
      },
    ],
  },
  {
    name: "/mode",
    usage: "/mode [auto|plan|ask]",
    desc: "切换权限模式：auto（默认自动）/ plan（只读规划）/ ask（写操作弹窗审批）",
    group: "general",
    takesArgs: true,
    args: [
      {
        name: "模式",
        desc: "权限模式",
        complete: (ctx) =>
          prioritizeCurrentCandidate(
            [
              { value: "auto", label: "auto", desc: "自动执行模式（默认，仍受 bash-guard 高危黑名单保护）", submitOnEnter: true },
              { value: "plan", label: "plan", desc: "只读规划模式（拦截 write/edit 与写操作 bash，仅做调研与方案设计）", submitOnEnter: true },
              { value: "ask", label: "ask", desc: "交互审批模式（每次写文件或运行写命令前询问 [y/a/n]）", submitOnEnter: true },
            ],
            getHostCtx(ctx).getCurrentMode?.(),
          ),
      },
    ],
  },
  {
    name: "/permissions",
    usage: "/permissions [list | allow | deny | remove | check | report | log | reset]",
    desc: "权限引擎管理：查看状态、增删规则、模拟 check/test、全项目路径 report 与审计 log",
    group: "general",
    takesArgs: true,
    subcommands: [
      {
        name: "list",
        usage: "/permissions list",
        desc: "查看当前权限模式、生效 allow/deny 规则与本会话临时放行",
        aliases: ["ls"],
      },
      {
        name: "allow",
        usage: "/permissions allow <规则> [--save]",
        desc: "添加免审批放行规则（ask 模式下自动放行，加 --save 持久化到 forkagent.local.yml）",
        aliases: ["add-allow"],
        options: [
          { flag: "--save", aliases: ["-s"], desc: "持久化写入工作区 forkagent.local.yml" },
        ],
        args: [
          {
            name: "规则",
            desc: "工具名或 <工具名>(<通配模式>)",
            required: true,
            complete: (ctx) => {
              const cwd = getHostCtx(ctx).getCwd?.();
              const pathRuleMatch = ctx.currentToken.match(
                /^(write|edit|read)\(([^)]*)$/i,
              );
              if (cwd && pathRuleMatch) {
                const tool = pathRuleMatch[1]!.toLowerCase();
                const partial = pathRuleMatch[2] ?? "";
                return buildWorkspacePathCandidates(cwd, partial, {
                  prefix: `${tool}(`,
                  suffix: ")",
                  dirSuffix: "*)",
                  limit: 15,
                });
              }
              return [
                { value: "bash(bun test*)", label: "bash(bun test*)", desc: "放行所有 bun test 命令" },
                { value: "bash(git status*)", label: "bash(git status*)", desc: "放行 git status" },
                { value: "bash(git commit*)", label: "bash(git commit*)", desc: "放行 git commit" },
                { value: "write(docs/*)", label: "write(docs/*)", desc: "放行写入 docs/ 目录" },
                { value: "edit(src/*)", label: "edit(src/*)", desc: "放行编辑 src/ 目录" },
                { value: "write", label: "write", desc: "放行所有 write 工具调用" },
                { value: "edit", label: "edit", desc: "放行所有 edit 工具调用" },
              ];
            },
          },
        ],
      },
      {
        name: "deny",
        usage: "/permissions deny <规则> [--save]",
        desc: "添加硬拦截规则（最高优先级，auto 模式下也拦截，加 --save 持久化）",
        aliases: ["add-deny"],
        options: [
          { flag: "--save", aliases: ["-s"], desc: "持久化写入工作区 forkagent.local.yml" },
        ],
        args: [
          {
            name: "规则",
            desc: "工具名或 <工具名>(<通配模式>)",
            required: true,
            complete: (ctx) => {
              const cwd = getHostCtx(ctx).getCwd?.();
              const pathRuleMatch = ctx.currentToken.match(
                /^(write|edit|read)\(([^)]*)$/i,
              );
              if (cwd && pathRuleMatch) {
                const tool = pathRuleMatch[1]!.toLowerCase();
                const partial = pathRuleMatch[2] ?? "";
                return buildWorkspacePathCandidates(cwd, partial, {
                  prefix: `${tool}(`,
                  suffix: ")",
                  dirSuffix: "*)",
                  limit: 15,
                });
              }
              return [
                { value: "write(.env*)", label: "write(.env*)", desc: "禁止写入任何 .env 文件" },
                { value: "edit(.env*)", label: "edit(.env*)", desc: "禁止编辑任何 .env 文件" },
                { value: "bash(rm -rf*)", label: "bash(rm -rf*)", desc: "禁止 rm -rf 命令" },
                { value: "bash(git push --force*)", label: "bash(git push --force*)", desc: "禁止强制推送" },
                { value: "bash(*curl*|*sh*)", label: "bash(*curl*|*sh*)", desc: "禁止远程脚本管道执行" },
              ];
            },
          },
        ],
      },
      {
        name: "remove",
        usage: "/permissions remove <规则> [--save]",
        desc: "移除指定的 allow / deny 规则（加 --save 同步更新 forkagent.local.yml）",
        aliases: ["rm", "del"],
        options: [
          { flag: "--save", aliases: ["-s"], desc: "同步更新工作区 forkagent.local.yml" },
        ],
        args: [
          {
            name: "规则",
            desc: "要移除的已生效规则",
            required: true,
            complete: (ctx) => {
              const rules = getHostCtx(ctx).getPermissionRules?.();
              if (!rules) return [];
              return [
                ...rules.allow.map((r) => ({
                  value: r,
                  label: r,
                  desc: "[allow] 当前放行规则",
                  submitOnEnter: true,
                })),
                ...rules.deny.map((r) => ({
                  value: r,
                  label: r,
                  desc: "[deny] 当前拦截规则",
                  submitOnEnter: true,
                })),
              ];
            },
          },
        ],
      },
      {
        name: "check",
        usage: "/permissions check <工具名> [目标参数] [--mode auto|plan|ask]",
        desc: "极速模拟判定指定工具调用会被放行（ALLOW）、拦截（REJECT）还是弹窗审批（ASK）（别名 test）",
        aliases: ["test"],
        options: [
          {
            flag: "--mode",
            aliases: ["-m"],
            valueHint: "<auto|plan|ask>",
            desc: "可选：模拟指定权限模式（默认使用当前模式）",
            choices: [
              { value: "auto", label: "auto", desc: "模拟自动模式" },
              { value: "plan", label: "plan", desc: "模拟只读规划模式" },
              { value: "ask", label: "ask", desc: "模拟交互审批模式" },
            ],
          },
        ],
        args: [
          {
            name: "工具名",
            desc: "要测试的工具名称",
            required: true,
            complete: () => [
              { value: "bash", label: "bash", desc: "测试 shell 命令（如 bash bun test）" },
              { value: "write", label: "write", desc: "测试写文件路径（如 write .env.local）" },
              { value: "edit", label: "edit", desc: "测试编辑文件路径（如 edit src/index.ts）" },
              { value: "read", label: "read", desc: "测试读取文件路径" },
              { value: "glob", label: "glob", desc: "测试只读文件查找工具" },
              { value: "grep", label: "grep", desc: "测试只读内容搜索工具" },
            ],
          },
          {
            name: "目标参数",
            desc: "命令内容或文件/目录路径（如 bun test / src/index.ts）",
            complete: (ctx) => {
              const tool = (ctx.positionalArgs[0] ?? "").toLowerCase();
              const cwd = getHostCtx(ctx).getCwd?.();
              if (!cwd) return [];
              if (!PATH_AWARE_TOOLS.has(tool)) return [];
              return buildWorkspacePathCandidates(cwd, ctx.currentToken, {
                limit: 15,
              });
            },
          },
        ],
      },
      {
        name: "report",
        usage: "/permissions report [--tool write|edit|read] [--mode auto|plan|ask]",
        desc: "扫描当前项目关联路径，统计总路径数及 REJECT / ACCEPT / ASK 分布（别名 impact / scan）",
        aliases: ["impact", "scan"],
        options: [
          {
            flag: "--tool",
            aliases: ["-t"],
            valueHint: "<write|edit|read>",
            desc: "要评估的工具类型（默认 write）",
            choices: [
              { value: "write", label: "write", desc: "评估写文件权限" },
              { value: "edit", label: "edit", desc: "评估编辑文件权限" },
              { value: "read", label: "read", desc: "评估读文件权限" },
            ],
          },
          {
            flag: "--mode",
            aliases: ["-m"],
            valueHint: "<auto|plan|ask>",
            desc: "模拟指定权限模式（默认使用当前模式）",
            choices: [
              { value: "auto", label: "auto", desc: "模拟自动模式" },
              { value: "plan", label: "plan", desc: "模拟只读规划模式" },
              { value: "ask", label: "ask", desc: "模拟交互审批模式" },
            ],
          },
        ],
      },
      {
        name: "log",
        usage: "/permissions log [N]",
        desc: "查看本会话最近 N 条权限判定审计记录（ACCEPT / REJECT / ASK，别名 audit / history）",
        aliases: ["audit", "history"],
      },
      {
        name: "reset",
        usage: "/permissions reset [--all]",
        desc: "清空本会话临时放行记录（加 --all 同步重置动态增删的规则）",
        aliases: ["clear"],
        options: [
          { flag: "--all", desc: "同步撤销本会话通过 allow/deny/remove 动态修改的规则" },
        ],
      },
    ],
  },
  {
    name: "/plan",
    usage: "/plan [on|off|list|reject|clean|/grill-me|<任务>]",
    desc: "进入只读 Plan 规划模式（支持 /plan /grill-me 先拷问需求，确认后 /proceed 一键执行）",
    group: "general",
    takesArgs: true,
    subcommands: [
      { name: "/grill-me", usage: "/grill-me <需求>", desc: "先进入只读拷问访谈对齐设计决策，再生成最终 Plan", takesArgs: true },
      { name: "list", desc: "查看所有已保存的 Plan 方案及状态/剩余天数" },
      { name: "reject", desc: "拒绝当前方案并退出 Plan 模式（保留过期天数后自动清理）" },
      { name: "clean", desc: "一键清空所有历史 Plan 方案文件" },
      { name: "on", desc: "开启只读 Plan 模式" },
      { name: "off", desc: "关闭 Plan 模式，恢复 auto" },
    ],
  },
  {
    name: "/grill-me",
    usage: "/grill-me <需求或方案>",
    desc: "交互式逐题设计拷问（每轮只问 1 个关键决策，按回答动态收敛后再出最终 Plan）",
    group: "general",
    takesArgs: true,
    args: [{ name: "需求", desc: "待对齐的设计目标或方案描述", required: true }],
  },
  {
    name: "/proceed",
    usage: "/proceed [--ask] [补充范围]",
    desc: "批准当前 Plan 方案，自动解除只读并立即按计划执行（别名 /plando）",
    group: "general",
    takesArgs: true,
    aliases: ["/plando", "/go"],
    options: [
      {
        flag: "--ask",
        desc: "切换为审批模式 (ask) 按计划执行（每次写文件前询问确认）",
        suggestWithoutDash: true,
      },
    ],
    args: [
      {
        name: "方案文件",
        desc: "可选：指定某个历史 Plan 文件名或补充执行范围",
        complete: (ctx) =>
          (getHostCtx(ctx).getPlans?.() ?? []).map((p) => ({
            value: `${p.fileName} `,
            label: p.fileName,
            desc: `[${p.status}] ${p.summary}`,
            submitOnEnter: false,
          })),
      },
    ],
  },
  {
    name: "/goal",
    usage: "/goal [--verify \"<cmd>\"] [--max-rounds N] <目标>",
    desc: "持久自治目标循环：自动多轮接力推进直到完工并通过验收（别名 /task）",
    group: "general",
    takesArgs: true,
    aliases: ["/task"],
    subcommands: [
      { name: "list", desc: "查看所有自治目标记录及状态" },
      {
        name: "show",
        usage: "show [文件名前缀]",
        desc: "查看最近或指定 Goal 记录详情",
        takesArgs: true,
        args: [{ name: "文件名前缀", desc: "Goal 记录文件前缀" }],
      },
      { name: "clean", desc: "一键清空所有历史目标记录" },
    ],
    options: [
      { flag: "--spec", valueHint: "<文件>", desc: "加载 Spec-First 契约文件（含 verify / done_criteria / forbidden_paths）" },
      { flag: "--verify", valueHint: '"<命令>"', desc: "带硬性验收门禁的自治循环（验收不通过自动驳回继续修）" },
      { flag: "--max-rounds", valueHint: "<N>", desc: "指定最大自动接力轮次（默认 8 轮）" },
    ],
  },
  {
    name: "/eval",
    usage: '/eval [list | capture [--type task|routing] [--verify "<cmd>"] [--save-repo] [说明] | harvest | optimize]',
    desc: "Bad-Case 沉淀、Trace 自动挖掘与 Harness 帕累托寻优闭环",
    group: "general",
    takesArgs: true,
    subcommands: [
      { name: "list", desc: "查看所有已沉淀的 Bad-Case 回归样本" },
      { name: "harvest", desc: "从线上 Trace 自动挖掘异常熔断/高重试损耗 Bad-Case 候选" },
      { name: "optimize", desc: "在黄金路由基准集上运行多组 Harness 策略帕累托对比寻优" },
      {
        name: "capture",
        usage: 'capture [--type task|routing] [--tier simple|complex] [--readonly] [--verify "<cmd>"] [--save-repo] [说明]',
        desc: "将当前会话脱敏导出为 Task 或 Routing 回归用例",
        takesArgs: true,
        options: [
          { flag: "--type", valueHint: "<task|routing>", desc: "导出类型：task（默认，沙箱编码用例）或 routing（路由回归样本）" },
          { flag: "--tier", valueHint: "<simple|complex>", desc: "路由样本预期难度级别（仅 routing 生效）" },
          { flag: "--readonly", desc: "标记路由样本为只读查询（仅 routing 生效）" },
          { flag: "--verify", valueHint: '"<命令>"', desc: "为 task 回归用例指定硬验收命令（默认 bun test）" },
          { flag: "--save-repo", desc: "直接写入仓库 eval/ 目录（默认落盘 .forkagent/eval-captured/）" },
        ],
      },
    ],
  },
  {
    name: "/pattern",
    usage: "/pattern [react|plan-execute|reflexion|workflow] [任务或工作流名]",
    desc: "查看/切换 Agent 执行范式，或单次以指定范式运行任务（支持插件扩展）",
    group: "general",
    takesArgs: true,
    aliases: ["/arch"],
    complete: (ctx) => {
      const host = getHostCtx(ctx);
      return prioritizeCurrentCandidate(
        (host.getPatterns?.() ?? [])
          .filter((p) => p.name !== "workflow")
          .map((p) => ({
            value: p.name,
            label: `${p.icon} ${p.name}`,
            desc: p.description,
            submitOnEnter: true,
          })),
        host.getCurrentPattern?.(),
      );
    },
    subcommands: [
      {
        name: "workflow",
        usage: "workflow <工作流名>",
        desc: "运行 Graph 状态机 / 确定性 YAML 工作流（支持检查点续跑与分叉）",
        takesArgs: true,
        args: [
          {
            name: "工作流名",
            desc: "已发现的 YAML 工作流名称",
            required: true,
            complete: (ctx) =>
              (getHostCtx(ctx).getWorkflows?.() ?? []).map((w) => ({
                value: `${w.name} `,
                label: w.name,
                desc: `[${w.source}] ${w.description}`,
                submitOnEnter: false,
              })),
          },
        ],
      },
      { name: "list", desc: "列出全部已注册执行范式与确定性工作流" },
    ],
  },
  {
    name: "/undo",
    usage: "/undo [步数]",
    desc: "一键撤销最近 N 步 AI 文件改动（后悔药，可再用 /restore 救回）",
    group: "general",
    takesArgs: true,
    args: [{ name: "步数", desc: "回滚步数（默认 1）" }],
  },
  {
    name: "/diff",
    usage: "/diff [fromId] [toId]",
    desc: "查看最近一次改动或任意两个工作区快照之间的彩色 unified diff",
    group: "general",
    takesArgs: true,
    args: [
      {
        name: "fromId",
        desc: "起始快照 ID",
        complete: (ctx) =>
          [...(getHostCtx(ctx).getSnapshots?.() ?? [])].reverse().map((s) => ({
            value: s.id,
            label: s.id,
            desc: `[${s.trigger.tool}] ${s.trigger.label ?? ""} (+${s.stats.added} ~${s.stats.modified} -${s.stats.deleted})`,
            submitOnEnter: false,
          })),
      },
      {
        name: "toId",
        desc: "目标快照 ID",
        complete: (ctx) =>
          [...(getHostCtx(ctx).getSnapshots?.() ?? [])].reverse().map((s) => ({
            value: s.id,
            label: s.id,
            desc: `[${s.trigger.tool}] ${s.trigger.label ?? ""}`,
            submitOnEnter: true,
          })),
      },
    ],
  },
  {
    name: "/snapshots",
    usage: "/snapshots [clean]",
    desc: "列出所有工作区文件快照（git 隐藏 ref / 文件副本），或 clean 清空",
    group: "general",
    takesArgs: true,
    subcommands: [
      { name: "clean", desc: "清空全部工作区快照与存储" },
    ],
  },
  {
    name: "/restore",
    usage: "/restore <快照ID>",
    desc: "将工作区精准还原到任意历史快照点（支持 /undo 后的前进重做）",
    group: "general",
    takesArgs: true,
    args: [
      {
        name: "快照ID",
        desc: "目标快照 ID",
        required: true,
        complete: (ctx) =>
          [...(getHostCtx(ctx).getSnapshots?.() ?? [])].reverse().map((s) => ({
            value: s.id,
            label: s.id,
            desc: `[${s.trigger.tool}] ${s.trigger.label ?? ""} (+${s.stats.added} ~${s.stats.modified} -${s.stats.deleted})`,
            submitOnEnter: true,
          })),
      },
    ],
  },
  {
    name: "/upgrade",
    usage: "/upgrade [check|apply|rollback]",
    desc: "检查更新、一键升级 ForkAgent 或回退到上一版本（别名 /update）",
    group: "general",
    takesArgs: true,
    aliases: ["/update"],
    subcommands: [
      { name: "check", desc: "检查远端是否有新版本或新提交" },
      {
        name: "apply",
        usage: "apply [--stash]",
        desc: "执行安全快进升级（自动记录回滚点）",
        options: [
          { flag: "--stash", desc: "自动暂存本地未提交改动后升级并恢复" },
        ],
      },
      { name: "rollback", desc: "一键回退到上一次升级前的版本" },
    ],
  },
  {
    name: "/copy",
    usage: "/copy [编号]",
    desc: "复制最近或指定编号的代码块/表格到系统剪贴板",
    group: "general",
    takesArgs: true,
    args: [
      {
        name: "编号",
        desc: "代码块或表格编号",
        complete: (ctx) =>
          [...(getHostCtx(ctx).getCopyableBlocks?.() ?? [])].reverse().map((b) => {
            const icon = b.kind === "code" ? "📋" : "📊";
            const tag = b.kind === "code" ? `Code(${b.lang ?? "text"})` : "Table";
            return {
              value: String(b.id),
              label: `#${b.id} ${icon} ${tag}`,
              desc: b.preview,
              submitOnEnter: true,
            };
          }),
      },
    ],
  },
  {
    name: "/preview",
    usage: "/preview [编号|open]",
    desc: "在终端内联预览最近/指定图片（Kitty/iTerm2），或用 open 弹窗看原图",
    group: "general",
    takesArgs: true,
    subcommands: [
      { name: "open", desc: "使用系统默认看图程序弹窗打开最近图片" },
    ],
  },
  {
    name: "/clear",
    usage: "/clear",
    desc: "将 HEAD 切回 root 开启干净分支（不删历史）",
    group: "general",
  },
  {
    name: "/help",
    usage: "/help",
    desc: "显示全部内置命令与说明（任意命令后加 --help 可查看该层子帮助）",
    group: "general",
  },
  {
    name: "/exit",
    usage: "/exit",
    desc: "保存会话并退出 ForkAgent（简写 /quit）",
    group: "general",
    aliases: ["/quit"],
  },
];

/**
 * 全局内置命令注册中心（去中心化组装，支持二开动态 register/unregister）
 */
export const defaultCommandRegistry = new CommandRegistry();
defaultCommandRegistry.registerMany([
  ...SESSION_COMMANDS,
  ...SKILL_COMMANDS,
  ...MODEL_COMMANDS,
  ...GENERAL_COMMANDS,
]);

/**
 * 向后兼容的 SLASH_COMMANDS 只读视图（由 defaultCommandRegistry 驱动）
 */
export const SLASH_COMMANDS: SlashCommandSpec[] = defaultCommandRegistry.list().map((n) => ({
  name: n.name,
  usage: n.usage ?? n.name,
  desc: n.desc,
  group: (n.group === "session" || n.group === "skill" || n.group === "model" || n.group === "general"
    ? n.group
    : "general"),
  takesArgs: n.takesArgs,
  aliases: n.aliases,
}));

function findPluginCommandNode(
  cmd: string,
  pluginCommands: PluginCommandSpec[],
): CommandNode | undefined {
  const key = cmd.toLowerCase();
  return pluginCommands.find(
    (c) =>
      c.name.toLowerCase() === key ||
      c.aliases?.some((a) => a.toLowerCase() === key),
  );
}

/**
 * 通用无限级子帮助拦截器：同时覆盖内置命令与所有插件命令（支持 `/cmd [sub1 [sub2 ...]] --help|-h|help`）
 */
export function resolveSlashCommandHelp(
  cmd: string,
  rawArg: string,
  pluginCommands: PluginCommandSpec[] = [],
): string | null {
  const builtinHelp = defaultCommandRegistry.resolveHelpRequest(cmd, rawArg);
  if (builtinHelp) return builtinHelp;

  const pluginNode = findPluginCommandNode(cmd, pluginCommands);
  if (!pluginNode) return null;

  const { tokens } = tokenizeCommandLine(rawArg.trim());
  if (tokens.length === 0) return null;
  const last = tokens[tokens.length - 1]!.toLowerCase();
  const isHelpFlag = last === "--help" || last === "-h" || last === "help";
  if (!isHelpFlag) return null;
  if (last === "help" && !pluginNode.subcommands?.length && tokens.length === 1) {
    return null;
  }

  const walk = walkCommandTree(pluginNode, tokens.slice(0, -1));
  return formatCommandNodeHelp(walk.node, walk.path);
}

/**
 * 纯函数交互补全引擎（支持 1 级、2 级、3 级、无限级子命令/选项/参数补全）：
 * 1. 行内任意位置 `$xxx` -> 补全已发现 Skills
 * 2. 行内任意位置 `@xxx` -> 补全已启用 Subagents
 * 3. 路径片段 -> 文件系统路径补全
 * 4. 行首 `/xxx` -> 补全内置命令 + 插件命令 + `/技能名`
 * 5. 任意深度子命令与选项 -> 递归遍历 CommandRegistry 与插件 CommandNode 树
 */
export function computeSlashCompletions(
  line: string,
  ctx: CompletionContext,
): CompletionResult {
  // 1. 行内 `$skill-name` 技能补全（按自适应学习热度置顶常用技能）
  const dollarMatch = line.match(/(?:^|\s)(\$[a-zA-Z0-9_-]*)$/);
  if (dollarMatch) {
    const token = dollarMatch[1]!;
    const prefix = token.slice(1).toLowerCase();
    const orderedSkills = ctx.rankSkills
      ? ctx.rankSkills(ctx.getSkills(), prefix)
      : ctx.getSkills();
    const matchedSkills = orderedSkills.filter((s) =>
      s.name.toLowerCase().includes(prefix),
    );
    const candidates: CompletionCandidate[] = matchedSkills.slice(0, 20).map((s) => ({
      value: `$${s.name} `,
      label: `$${s.name}`,
      desc: s.description,
      submitOnEnter: false,
    }));
    return {
      completions: candidates.map((c) => c.value),
      substring: token,
      candidates,
    };
  }

  // 1b. 行内 `@subagent` / `@file` / `@dir/` 引用补全（支持逐层目录钻取、隐藏项、../ 与 ~/）
  const atMatch = line.match(/(?:^|\s)(@[^\s]*)$/);
  if (atMatch) {
    const token = atMatch[1]!;
    const rawQuery = token.slice(1);
    const prefix = rawQuery.toLowerCase();
    const candidates: CompletionCandidate[] = [];

    // 1b-1: 显式相对/家目录/绝对路径（@../、@~/、@./、@/）走实时文件系统补全
    if (
      ctx.getCwd &&
      /^(?:~\/|\.\.?\/|\/)/.test(rawQuery)
    ) {
      const fsComp = computePathCompletions(rawQuery, ctx.getCwd());
      for (const c of fsComp.candidates) {
        const isDir = c.value.endsWith("/");
        candidates.push({
          value: isDir ? `@${c.value}` : `@${c.value} `,
          label: `@${c.label}`,
          desc: c.desc,
          submitOnEnter: false,
        });
      }
      if (candidates.length > 0) {
        return {
          completions: candidates.map((c) => c.value),
          substring: token,
          candidates,
        };
      }
    }

    // 1b-2: `@subagent` 子代理点名（仅在不包含路径斜杠和点号时参与）
    if (ctx.getSubagents && !prefix.includes("/") && !prefix.startsWith(".")) {
      const matchedAgents = ctx
        .getSubagents()
        .filter((s) => !s.profile.disabled && s.profile.name.toLowerCase().startsWith(prefix));
      for (const s of matchedAgents) {
        const mark = s.available ? "✓" : "✗";
        candidates.push({
          value: `@${s.profile.name} `,
          label: `@${s.profile.name}`,
          desc: `[${s.profile.backend} ${mark}] ${s.profile.description}`,
          submitOnEnter: false,
        });
      }
    }

    // 1b-2b: 兼容 `@skill:<名>` 或行内 `@<技能名>`（肌肉记忆兜底，选中转为 `$技能名 `）
    const isExplicitSkillPrefix = prefix.startsWith("skill:");
    if (isExplicitSkillPrefix || (!prefix.includes("/") && !prefix.startsWith("."))) {
      const skillQuery = isExplicitSkillPrefix ? prefix.slice("skill:".length) : prefix;
      const orderedSkills = ctx.rankSkills
        ? ctx.rankSkills(ctx.getSkills(), skillQuery)
        : ctx.getSkills();
      const matchedSkills = orderedSkills.filter((s) =>
        isExplicitSkillPrefix
          ? s.name.toLowerCase().includes(skillQuery)
          : skillQuery.length >= 2 && s.name.toLowerCase().startsWith(skillQuery),
      );
      for (const s of matchedSkills.slice(0, isExplicitSkillPrefix ? 15 : 5)) {
        candidates.push({
          value: `$${s.name} `,
          label: `@${s.name}`,
          desc: `[skill] ${s.description}`,
          submitOnEnter: false,
        });
      }
      if (isExplicitSkillPrefix && candidates.length > 0) {
        return {
          completions: candidates.map((c) => c.value),
          substring: token,
          candidates,
        };
      }
    }

    // 1b-3: 工作区文件/目录智能补全（选目录不加空格以支持连续钻取；选文件加空格结束引用）
    if (ctx.getCwd) {
      const pathCandidates = buildWorkspacePathCandidates(ctx.getCwd(), rawQuery, {
        prefix: "@",
        limit: 15,
      });
      for (const item of pathCandidates) {
        const isDir = item.value.endsWith("/");
        candidates.push({
          value: isDir ? item.value : `${item.value} `,
          label: item.label,
          desc: isDir ? "📁 目录（Enter/Tab 继续进入）" : item.desc,
          submitOnEnter: false,
        });
      }
    }
    if (candidates.length > 0) {
      return {
        completions: candidates.map((c) => c.value),
        substring: token,
        candidates,
      };
    }
  }

  // 1c. 通用文件路径补全（跳过行首 `/命令`）
  if (ctx.getCwd) {
    const pathMatch = line.match(/(?:^|\s)((?:~\/|\.\.?\/|\/|[a-zA-Z0-9_.-]+\/)[^\s]*)$/);
    if (pathMatch) {
      const token = pathMatch[1]!;
      const isLeadingSlashCmd =
        !line.includes(" ") && token.startsWith("/") && !token.slice(1).includes("/");
      if (!isLeadingSlashCmd) {
        const pathComp = computePathCompletions(token, ctx.getCwd());
        if (pathComp.candidates.length > 0) {
          return pathComp;
        }
      }
    }
  }

  if (!line.startsWith("/")) {
    return { completions: [], substring: line, candidates: [] };
  }

  // 2. 一级命令补全：融合「模糊缩写匹配 + 实时会话态势感知 + Frecency (频率×衰减) + 精选先验」
  if (!line.includes(" ")) {
    const builtinNodes = defaultCommandRegistry.list();
    const builtinNames = new Set(builtinNodes.map((c) => c.name.toLowerCase()));

    const pool: Array<CompletionCandidate & { aliases?: string[] }> = [
      ...builtinNodes.map((c) => ({
        value: `${c.name} `,
        label: c.usage ?? c.name,
        desc: c.desc,
        submitOnEnter: !c.takesArgs,
        aliases: c.aliases,
      })),
      ...(ctx.getPluginCommands ? ctx.getPluginCommands() : [])
        .filter((c) => !builtinNames.has(c.name.toLowerCase()))
        .map((c) => ({
          value: `${c.name} `,
          label: c.usage ?? c.name,
          desc: `[plugin] ${c.desc}`,
          submitOnEnter: !c.takesArgs,
          aliases: c.aliases,
        })),
      ...ctx
        .getSkills()
        .filter((s) => !builtinNames.has(`/${s.name.toLowerCase()}`))
        .map((s) => ({
          value: `/${s.name} `,
          label: `/${s.name}`,
          desc: `[skill] ${s.description}`,
          submitOnEnter: true,
        })),
    ];

    const ranked = rankSlashCandidates(pool, {
      query: line,
      usageStats: ctx.getCommandStats ? ctx.getCommandStats() : undefined,
      recentFallback: ctx.getRecentCommands ? ctx.getRecentCommands() : undefined,
      popularOrder: POPULAR_SLASH_COMMANDS,
      situation: ctx.getSituation ? ctx.getSituation() : undefined,
    }).map(({ aliases: _aliases, ...cand }) => cand);

    return {
      completions: ranked.map((c) => c.value),
      substring: line,
      candidates: ranked,
    };
  }

  // 3. 2 级 / 3 级 / 无限级递归树补全（统一驱动内置命令与插件命令）
  const { tokens, currentRawToken } = tokenizeCommandLine(line);
  const cmd = (tokens[0] ?? "").toLowerCase();
  const pluginCommands = ctx.getPluginCommands ? ctx.getPluginCommands() : [];

  const rootNode =
    defaultCommandRegistry.get(cmd) ?? findPluginCommandNode(cmd, pluginCommands);

  if (rootNode) {
    return resolveCommandTreeCompletions(rootNode, line, {
      completionCtx: ctx,
    });
  }

  return { completions: [], substring: currentRawToken, candidates: [] };
}

const IGNORED_PATH_NAMES = new Set(["node_modules", ".git", ".DS_Store"]);
const PATH_AWARE_TOOLS = new Set(["write", "edit", "read", "glob", "grep"]);
const IGNORED_AT_FILE_DIRS = new Set([
  "node_modules",
  ".git",
  ".forkagent",
  "dist",
  "build",
  "coverage",
  ".next",
  ".turbo",
]);
const WORKSPACE_FILE_CACHE_TTL_MS = 5_000;
const MAX_WORKSPACE_FILES_SCAN = 1000;

interface WorkspacePathEntry {
  rel: string;
  isDir: boolean;
}

let workspacePathCache: {
  cwd: string;
  ts: number;
  entries: WorkspacePathEntry[];
} | null = null;

/** 主动失效工作区路径扫描缓存（工具改写文件后调用，确保新建文件立即可被 @ 补全） */
export function invalidateWorkspacePathCache(): void {
  workspacePathCache = null;
}

/** 扫描当前工作区目录与文件列表（带 5s TTL 缓存与上限保护） */
export function getCachedWorkspacePaths(cwd: string): WorkspacePathEntry[] {
  const now = Date.now();
  if (
    workspacePathCache &&
    workspacePathCache.cwd === cwd &&
    now - workspacePathCache.ts < WORKSPACE_FILE_CACHE_TTL_MS
  ) {
    return workspacePathCache.entries;
  }
  const entries: WorkspacePathEntry[] = [];
  const walk = (dir: string, relPrefix: string, depth: number): void => {
    if (depth > 5 || entries.length >= MAX_WORKSPACE_FILES_SCAN) return;
    let items;
    try {
      items = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (entries.length >= MAX_WORKSPACE_FILES_SCAN) break;
      if (IGNORED_AT_FILE_DIRS.has(item.name) || item.name === ".DS_Store") {
        continue;
      }
      const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        entries.push({ rel: `${rel}/`, isDir: true });
        walk(join(dir, item.name), rel, depth + 1);
      } else if (item.isFile()) {
        entries.push({ rel, isDir: false });
      }
    }
  };
  walk(cwd, "", 0);
  entries.sort((a, b) => a.rel.localeCompare(b.rel));
  workspacePathCache = { cwd, ts: now, entries };
  return entries;
}

/** 扫描当前工作区文件列表（兼容旧调用方） */
export function getCachedWorkspaceFiles(cwd: string): string[] {
  return getCachedWorkspacePaths(cwd)
    .filter((e) => !e.isDir)
    .map((e) => e.rel);
}

function isSubsequenceMatch(needle: string, haystack: string): boolean {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] === needle[ni]) ni++;
  }
  return ni === needle.length;
}

function scorePathMatch(relLower: string, queryLower: string): number {
  if (!queryLower) return 10;
  const trimmed = relLower.endsWith("/") ? relLower.slice(0, -1) : relLower;
  const base = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  if (base.startsWith(queryLower)) return 40;
  if (relLower.startsWith(queryLower)) return 30;
  if (base.includes(queryLower)) return 25;
  if (relLower.includes(queryLower)) return 20;
  if (isSubsequenceMatch(queryLower, base)) return 15;
  if (isSubsequenceMatch(queryLower, relLower)) return 10;
  return 0;
}

/** 根据输入片段从工作区目录与文件中生成智能排序补全候选（支持隐藏项与跳字模糊） */
function buildWorkspacePathCandidates(
  cwd: string,
  query: string,
  opts?: {
    prefix?: string;
    suffix?: string;
    dirSuffix?: string;
    limit?: number;
  },
): CommandCompletionCandidate[] {
  const normalizedQuery = query.trim().replace(/^\.\//, "").toLowerCase();
  const wantsHidden =
    normalizedQuery.startsWith(".") || normalizedQuery.includes("/.");
  const prefix = opts?.prefix ?? "";
  const suffix = opts?.suffix ?? "";
  const dirSuffix = opts?.dirSuffix ?? suffix;
  const limit = opts?.limit ?? 15;

  const entries = getCachedWorkspacePaths(cwd);
  const scored: Array<{ entry: WorkspacePathEntry; score: number }> = [];
  for (const e of entries) {
    const isHidden = e.rel.startsWith(".") || e.rel.includes("/.");
    if (isHidden && !wantsHidden) continue;
    const lower = e.rel.toLowerCase();
    // 当用户输入以 `/` 结尾（如 `src/`）时，优先展示该目录的直接子项，避免深层文件淹没当前层
    if (normalizedQuery.endsWith("/")) {
      if (!lower.startsWith(normalizedQuery) || lower === normalizedQuery) {
        continue;
      }
      const restPath = lower.slice(normalizedQuery.length);
      const isDirectChild = !restPath.replace(/\/$/, "").includes("/");
      scored.push({ entry: e, score: isDirectChild ? 50 : 20 });
      continue;
    }
    const score = scorePathMatch(lower, normalizedQuery);
    if (score > 0) {
      scored.push({ entry: e, score });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.entry.rel.length !== b.entry.rel.length) {
      return a.entry.rel.length - b.entry.rel.length;
    }
    return a.entry.rel.localeCompare(b.entry.rel);
  });

  return scored.slice(0, limit).map(({ entry: e }) => {
    const end = e.isDir ? dirSuffix : suffix;
    const val = `${prefix}${e.rel}${end}`;
    return {
      value: val,
      label: val,
      desc: e.isDir ? "📁 目录" : "📄 文件",
      submitOnEnter: false,
    };
  });
}
const IMAGE_EXT_REGEX = /\.(png|jpe?g|webp|gif)$/i;

/**
 * 纯函数：基于当前输入路径片段扫描文件系统，生成带 📁/📄/🖼 图标的路径补全候选
 */
export function computePathCompletions(
  token: string,
  cwd: string,
): CompletionResult {
  const lastSlash = token.lastIndexOf("/");
  if (lastSlash < 0) {
    return { completions: [], substring: token, candidates: [] };
  }

  const rawDirPart = token.slice(0, lastSlash + 1);
  const namePrefix = token.slice(lastSlash + 1);
  const showHidden = namePrefix.startsWith(".");

  let fsDir: string;
  if (rawDirPart === "~/") {
    fsDir = homedir();
  } else if (rawDirPart.startsWith("~/")) {
    fsDir = join(homedir(), rawDirPart.slice(2));
  } else {
    fsDir = resolve(cwd, rawDirPart);
  }

  if (!existsSync(fsDir)) {
    return { completions: [], substring: token, candidates: [] };
  }

  try {
    const entries = readdirSync(fsDir, { withFileTypes: true });
    const lowerPrefix = namePrefix.toLowerCase();
    const matched = entries
      .filter((ent) => {
        if (!showHidden && ent.name.startsWith(".")) return false;
        if (IGNORED_PATH_NAMES.has(ent.name)) return false;
        return ent.name.toLowerCase().startsWith(lowerPrefix);
      })
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .slice(0, 40);

    const candidates: CompletionCandidate[] = matched.map((ent) => {
      const isDir = ent.isDirectory();
      const value = `${rawDirPart}${ent.name}${isDir ? "/" : " "}`;
      const icon = isDir
        ? "📁"
        : IMAGE_EXT_REGEX.test(ent.name)
          ? "🖼"
          : "📄";
      let desc = isDir ? "目录" : "文件";
      if (!isDir) {
        try {
          const st = statSync(join(fsDir, ent.name));
          const kb =
            st.size < 1024
              ? `${st.size} B`
              : `${(st.size / 1024).toFixed(1)} KB`;
          desc = IMAGE_EXT_REGEX.test(ent.name) ? `图片 · ${kb}` : kb;
        } catch {
          // 忽略
        }
      }
      return {
        value,
        label: `${icon} ${ent.name}${isDir ? "/" : ""}`,
        desc,
        submitOnEnter: false,
      };
    });

    return {
      completions: candidates.map((c) => c.value),
      substring: token,
      candidates,
    };
  } catch {
    return { completions: [], substring: token, candidates: [] };
  }
}

function displayColsSimple(text: string): number {
  let w = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    w += code > 0x7f ? 2 : 1;
  }
  return w;
}

function padUsageCols(text: string, targetCols: number): string {
  const w = displayColsSimple(text);
  return w >= targetCols ? `${text} ` : text + " ".repeat(targetCols - w);
}

/**
 * 从命令注册中心生成 A+ 极简杂志风 /help 分组说明文本（含插件动态注册的命令）
 */
export function formatHelpText(pluginCommands: PluginCommandSpec[] = []): string {
  const { colors: c, icons } = getActiveTheme();
  const groups: Array<{ key: SlashCommandSpec["group"]; title: string }> = [
    { key: "session", title: "树形会话与分叉" },
    { key: "skill", title: "Prompt 预设与技能" },
    { key: "model", title: "模型与配置" },
    { key: "general", title: "通用与工作流" },
  ];

  const allBuiltin = defaultCommandRegistry.list();
  const totalCount = allBuiltin.length + pluginCommands.length;
  const lines: string[] = [
    "",
    `  ${c.primary}${c.bold}${icons.assistant} 命令速查${c.reset}  ${c.muted}共 ${totalCount} 条 · 任意命令后加 --help 查看子帮助${c.reset}`,
    `  ${c.muted}${"─".repeat(66)}${c.reset}`,
    "",
  ];

  const formatCmdRow = (usage: string, desc: string) => {
    const firstSpace = usage.indexOf(" ");
    const cmdHead = firstSpace > 0 ? usage.slice(0, firstSpace) : usage;
    const cmdTail = firstSpace > 0 ? usage.slice(firstSpace) : "";
    const padLen = Math.max(1, 30 - displayColsSimple(usage));
    return `  ${c.primary}${cmdHead}${c.reset}${c.muted}${cmdTail}${c.reset}${" ".repeat(padLen)}${desc}`;
  };

  for (const g of groups) {
    const items = allBuiltin.filter((x) => x.group === g.key);
    if (items.length === 0) continue;
    lines.push(
      `  ${c.subheading}${c.bold}${icons.h2} ${g.title}${c.reset} ${c.muted}(${items.length})${c.reset}`,
    );
    for (const item of items) {
      const usage = item.usage ?? item.name;
      lines.push(formatCmdRow(usage, item.desc));
    }
    lines.push("");
  }

  if (pluginCommands.length > 0) {
    lines.push(
      `  ${c.subheading}${c.bold}${icons.h2} 插件扩展命令${c.reset} ${c.muted}(${pluginCommands.length})${c.reset}`,
    );
    for (const item of pluginCommands) {
      const usage = item.usage ?? item.name;
      lines.push(formatCmdRow(usage, item.desc));
    }
    lines.push("");
  }

  lines.push(`  ${c.muted}${"─".repeat(66)}${c.reset}`);
  lines.push(
    `  ${c.muted}快捷键: ${padUsageCols("/ 或 $ + Tab", 14)}补全命令与技能   ${padUsageCols("Ctrl+R", 8)}反向搜历史   Shift+Enter 换行${c.reset}`,
  );
  lines.push(
    `  ${c.muted}提示:   任意命令后加 \`help\` 或 \`--help\` 可逐级查看子帮助（如 \`/provider add --help\`）${c.reset}`,
  );
  return lines.join("\n");
}
