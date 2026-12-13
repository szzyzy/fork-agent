import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentPattern } from "../agent/patterns/types.ts";
import type { WorkflowDef } from "../agent/patterns/workflow.ts";
import type { PlanRecord } from "../agent/plan-store.ts";
import type { PromptProfileInfo } from "../agent/prompt.ts";
import type { SkillMeta } from "../agent/skills.ts";
import type { ModelInfo } from "../llm/types.ts";
import type { ProviderConfig } from "../llm/protocols/types.ts";
import type { PluginCommandSpec, PluginSummary } from "../plugin/kernel.ts";
import type { SessionSummary } from "../session/tree.ts";
import type { SnapshotEntry } from "../snapshot/types.ts";
import type { SubagentStatus } from "../subagent/types.ts";
import type { CopyableBlock } from "./markdown.ts";
import { formatRelativeTime } from "./session-picker.ts";
import type { ThemeInfo } from "./theme.ts";

export interface SlashCommandSpec {
  name: string;
  usage: string;
  desc: string;
  group: "session" | "skill" | "model" | "general";
  /** 是否需要/常带参数（true 时 Enter 选中后留在输入框继续输参数，false 时 Enter 直接执行） */
  takesArgs?: boolean;
  aliases?: string[];
}

/**
 * 统一斜杠命令注册表（Single Source of Truth）：
 * 同时驱动 /help 分组文档与 Tab 自动补全 + 命令 desc 提示。
 */
export const SLASH_COMMANDS: SlashCommandSpec[] = [
  // 树形会话与分叉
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
  },
  {
    name: "/checkout",
    usage: "/checkout <id|label|root>",
    desc: "切换到历史节点、分支标签或 root（简写 /co）",
    group: "session",
    takesArgs: true,
    aliases: ["/co"],
  },
  {
    name: "/label",
    usage: "/label <name>",
    desc: "给当前 HEAD 节点贴书签标签",
    group: "session",
    takesArgs: true,
  },
  {
    name: "/sessions",
    usage: "/sessions [rm <id>]",
    desc: "查看最近历史会话，或用 rm <id前缀> 删除废弃会话",
    group: "session",
    takesArgs: true,
  },
  {
    name: "/new",
    usage: "/new [标题]",
    desc: "保存当前会话并原地开启全新独立会话（生成新 sessionId）",
    group: "session",
    takesArgs: true,
  },
  {
    name: "/rename",
    usage: "/rename <新标题>",
    desc: "重命名当前会话标题（便于 /sessions 与 -s 检索）",
    group: "session",
    takesArgs: true,
  },
  {
    name: "/export",
    usage: "/export [文件路径.md]",
    desc: "将当前活跃分支完整对话导出为 Markdown 文档",
    group: "session",
    takesArgs: true,
  },
  {
    name: "/resume",
    usage: "/resume [id前缀]",
    desc: "切换到指定或最近一条历史会话（别名 /s）",
    group: "session",
    takesArgs: true,
    aliases: ["/s"],
  },

  // Prompt 与 Skills
  {
    name: "/prompt",
    usage: "/prompt [名称|序号]",
    desc: "查看或热切换 System Prompt 预设（无参列清单，别名 /prompts）",
    group: "skill",
    takesArgs: true,
    aliases: ["/prompts"],
  },
  {
    name: "/skill",
    usage: "/skill [name|off]",
    desc: "查看/激活/卸载多轮粘性技能（别名 /skills，也支持对话内 $技能名）",
    group: "skill",
    takesArgs: true,
    aliases: ["/skills"],
  },
  {
    name: "/learn",
    usage: "/learn [-g] [-u <名>] [主题]",
    desc: "由小脑从当前对话提炼新 Skill，或 -u 定向增量更新旧 Skill",
    group: "skill",
    takesArgs: true,
  },

  // 模型与配置
  {
    name: "/model",
    usage: "/model [id|序号]",
    desc: "查看或切换大脑模型（别名 /models 拉取网关模型列表）",
    group: "model",
    takesArgs: true,
    aliases: ["/models"],
  },
  {
    name: "/fast-model",
    usage: "/fast-model [id|序号]",
    desc: "查看或切换小脑模型（命名/技能路由/提炼/压缩，仅本会话生效）",
    group: "model",
    takesArgs: true,
  },
  {
    name: "/provider",
    usage: "/provider [list|add|use <名>|rm <名>|protocols]",
    desc: "管理多模型提供商与按需加载协议（独立存于 ~/.forkagent/provider.yml，别名 /providers）",
    group: "model",
    takesArgs: true,
    aliases: ["/providers"],
  },
  {
    name: "/config",
    usage: "/config",
    desc: "查看当前生效配置与运行态（权限模式/执行范式/模型/工作流）",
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
  },
  {
    name: "/name",
    usage: "/name [新称呼|reset]",
    desc: "查看或修改聊天提示符与会话记录中的用户称呼（默认 you，全局跨所有会话记忆，别名 /user）",
    group: "model",
    takesArgs: true,
    aliases: ["/user", "/whoami"],
  },

  // 通用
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
  },
  {
    name: "/history",
    usage: "/history",
    desc: "查看当前活跃分支发给 LLM 的完整 messages",
    group: "general",
  },
  {
    name: "/context",
    usage: "/context",
    desc: "可视化查看当前上下文 Token 预算与各部分占比",
    group: "general",
  },
  {
    name: "/usage",
    usage: "/usage [reset]",
    desc: "查看当前会话累计 Token 消耗、步数、工具调用次数与耗时统计",
    group: "general",
    takesArgs: true,
  },
  {
    name: "/compact",
    usage: "/compact [重点]",
    desc: "由小脑无损压缩早期对话为摘要（原历史保留在 /tree）",
    group: "general",
    takesArgs: true,
  },
  {
    name: "/debug",
    usage: "/debug [on|off]",
    desc: "开关单步上下文调试模式（每步暂停，按 Enter 进入下一步）",
    group: "general",
    takesArgs: true,
  },
  {
    name: "/mode",
    usage: "/mode [auto|plan|ask]",
    desc: "切换权限模式：auto（默认自动）/ plan（只读规划）/ ask（写操作弹窗审批）",
    group: "general",
    takesArgs: true,
  },
  {
    name: "/plan",
    usage: "/plan [on|off|list|reject|clean|/grill-me|<任务>]",
    desc: "进入只读 Plan 规划模式（支持 /plan /grill-me 先拷问需求，确认后 /proceed 一键执行）",
    group: "general",
    takesArgs: true,
  },
  {
    name: "/grill-me",
    usage: "/grill-me <需求或方案>",
    desc: "交互式逐题设计拷问（每轮只问 1 个关键决策，按回答动态收敛后再出最终 Plan）",
    group: "general",
    takesArgs: true,
  },
  {
    name: "/proceed",
    usage: "/proceed [--ask] [补充范围]",
    desc: "批准当前 Plan 方案，自动解除只读并立即按计划执行（别名 /plando）",
    group: "general",
    takesArgs: true,
    aliases: ["/plando", "/go"],
  },
  {
    name: "/goal",
    usage: "/goal [--verify \"<cmd>\"] [--max-rounds N] <目标>",
    desc: "持久自治目标循环：自动多轮接力推进直到完工并通过验收（别名 /task）",
    group: "general",
    takesArgs: true,
    aliases: ["/task"],
  },
  {
    name: "/pattern",
    usage: "/pattern [react|plan-execute|reflexion|workflow] [任务或工作流名]",
    desc: "查看/切换 Agent 执行范式，或单次以指定范式运行任务（支持插件扩展）",
    group: "general",
    takesArgs: true,
    aliases: ["/arch"],
  },
  {
    name: "/undo",
    usage: "/undo [步数]",
    desc: "一键撤销最近 N 步 AI 文件改动（后悔药，可再用 /restore 救回）",
    group: "general",
    takesArgs: true,
  },
  {
    name: "/diff",
    usage: "/diff [fromId] [toId]",
    desc: "查看最近一次改动或任意两个工作区快照之间的彩色 unified diff",
    group: "general",
    takesArgs: true,
  },
  {
    name: "/snapshots",
    usage: "/snapshots [clean]",
    desc: "列出所有工作区文件快照（git 隐藏 ref / 文件副本），或 clean 清空",
    group: "general",
    takesArgs: true,
  },
  {
    name: "/restore",
    usage: "/restore <快照ID>",
    desc: "将工作区精准还原到任意历史快照点（支持 /undo 后的前进重做）",
    group: "general",
    takesArgs: true,
  },
  {
    name: "/upgrade",
    usage: "/upgrade [check|apply|rollback]",
    desc: "检查更新、一键升级 ForkAgent 或回退到上一版本（别名 /update）",
    group: "general",
    takesArgs: true,
    aliases: ["/update"],
  },
  {
    name: "/copy",
    usage: "/copy [编号]",
    desc: "复制最近或指定编号的代码块/表格到系统剪贴板",
    group: "general",
    takesArgs: true,
  },
  {
    name: "/preview",
    usage: "/preview [编号|open]",
    desc: "在终端内联预览最近/指定图片（Kitty/iTerm2），或用 open 弹窗看原图",
    group: "general",
    takesArgs: true,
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
    desc: "显示全部内置命令与说明（也支持输入 / 按 Tab 补全）",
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

export interface CompletionCandidate {
  value: string;
  label: string;
  desc: string;
  /** 选中并按 Enter 后是否自动提交（无参命令或二级参数选完可直接执行） */
  submitOnEnter?: boolean;
}

export interface CompletionContext {
  getPromptProfiles: () => PromptProfileInfo[];
  getSkills: () => SkillMeta[];
  getCachedModels: () => ModelInfo[];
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
  getCwd?: () => string;
}

export interface CompletionResult {
  /** 传给 readline completer 的替换候选列表 */
  completions: string[];
  /** readline 需要被替换的子串 */
  substring: string;
  /** 带 desc 介绍的结构化候选（供多候选时在终端友好展示） */
  candidates: CompletionCandidate[];
}

/**
 * 纯函数交互补全引擎：
 * 1. 行内任意位置 `$xxx` -> 补全已发现 Skills（带 desc，选中后继续输入不提前提交）
 * 2. 行首 `/xxx` -> 补全内置命令 + `/技能名` 一键执行（带 desc）
 * 3. 二级参数（`/prompt`、`/skill`、`/learn -u`、`/model`、`/checkout`）-> 动态补全（带 desc）
 */
export function computeSlashCompletions(
  line: string,
  ctx: CompletionContext,
): CompletionResult {
  // 1. 优先支持句子任意位置的 `$skill-name` 行内技能补全（如 "帮我用 $git"）
  const dollarMatch = line.match(/(?:^|\s)(\$[a-zA-Z0-9_-]*)$/);
  if (dollarMatch) {
    const token = dollarMatch[1]!;
    const prefix = token.slice(1).toLowerCase();
    const matchedSkills = ctx
      .getSkills()
      .filter((s) => s.name.toLowerCase().startsWith(prefix));
    const candidates: CompletionCandidate[] = matchedSkills.map((s) => ({
      value: `$${s.name} `,
      label: `$${s.name}`,
      desc: s.description,
      // 句子里插技能名后通常还要继续写任务，不自动提交
      submitOnEnter: false,
    }));
    return {
      completions: candidates.map((c) => c.value),
      substring: token,
      candidates,
    };
  }

  // 1b. 支持句子任意位置的 `@subagent` 行内子代理点名补全（如 "@researcher " 或 "用 @coder @claude "）
  const atMatch = line.match(/(?:^|\s)(@[a-zA-Z0-9_-]*)$/);
  if (atMatch && ctx.getSubagents) {
    const token = atMatch[1]!;
    const prefix = token.slice(1).toLowerCase();
    const matchedAgents = ctx
      .getSubagents()
      .filter((s) => !s.profile.disabled && s.profile.name.toLowerCase().startsWith(prefix));
    const candidates: CompletionCandidate[] = matchedAgents.map((s) => {
      const mark = s.available ? "✓" : "✗";
      return {
        value: `@${s.profile.name} `,
        label: `@${s.profile.name}`,
        desc: `[${s.profile.backend} ${mark}] ${s.profile.description}`,
        submitOnEnter: false,
      };
    });
    return {
      completions: candidates.map((c) => c.value),
      substring: token,
      candidates,
    };
  }

  // 1c. 通用文件路径 Tab 自动补全（支持句子任意位置的 ./ ../ ~/ src/... 或绝对路径，跳过行首 /命令）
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

  // 2. 一级补全：内置命令 + 所有 Skill 作为 `/技能名` 一步直达
  if (!line.includes(" ")) {
    const lower = line.toLowerCase();
    const builtinMatches: CompletionCandidate[] = SLASH_COMMANDS.filter((c) =>
      c.name.toLowerCase().startsWith(lower),
    ).map((c) => ({
      value: `${c.name} `,
      label: c.usage,
      desc: c.desc,
      submitOnEnter: !c.takesArgs,
    }));

    const builtinNames = new Set(SLASH_COMMANDS.map((c) => c.name.toLowerCase()));
    const pluginCmdMatches: CompletionCandidate[] = (
      ctx.getPluginCommands ? ctx.getPluginCommands() : []
    )
      .filter((c) => {
        const key = c.name.toLowerCase();
        return !builtinNames.has(key) && key.startsWith(lower);
      })
      .map((c) => ({
        value: `${c.name} `,
        label: c.usage ?? c.name,
        desc: `[plugin] ${c.desc}`,
        submitOnEnter: !c.takesArgs,
      }));

    const skillMatches: CompletionCandidate[] = ctx
      .getSkills()
      .filter((s) => {
        const slashName = `/${s.name.toLowerCase()}`;
        return !builtinNames.has(slashName) && slashName.startsWith(lower);
      })
      .map((s) => ({
        value: `/${s.name} `,
        label: `/${s.name}`,
        desc: `[skill] ${s.description}`,
        submitOnEnter: true,
      }));

    const candidates = [...builtinMatches, ...pluginCmdMatches, ...skillMatches];
    return {
      completions: candidates.map((c) => c.value),
      substring: line,
      candidates,
    };
  }

  // 二级补全：根据命令与当前参数前缀动态补全
  const parts = line.split(/\s+/);
  const cmd = parts[0]!.toLowerCase();
  const endsWithSpace = /\s$/.test(line);
  const currentToken = endsWithSpace ? "" : (parts[parts.length - 1] ?? "");
  const prevToken = endsWithSpace
    ? parts[parts.length - 1]
    : parts[parts.length - 2];

  const matchArg = (list: CompletionCandidate[]): CompletionResult => {
    const lower = currentToken.toLowerCase();
    const filtered = list.filter((item) =>
      item.value.toLowerCase().startsWith(lower),
    );
    return {
      completions: filtered.map((c) => c.value),
      substring: currentToken,
      candidates: filtered,
    };
  };

  if (cmd === "/prompt") {
    const profiles = ctx.getPromptProfiles().map((p) => ({
      value: p.name,
      label: p.name,
      desc: p.summary,
      submitOnEnter: true,
    }));
    return matchArg(profiles);
  }

  if (cmd === "/skill") {
    const skills = ctx.getSkills().map((s) => ({
      value: s.name,
      label: s.name,
      desc: s.description,
      submitOnEnter: true,
    }));
    return matchArg([
      {
        value: "off",
        label: "off [技能名]",
        desc: "卸载全部或指定粘性技能",
        submitOnEnter: true,
      },
      ...skills,
    ]);
  }

  if (cmd === "/learn") {
    if (prevToken === "-u" || prevToken === "--update") {
      return matchArg(
        ctx.getSkills().map((s) => ({
          value: s.name,
          label: s.name,
          desc: s.description,
          submitOnEnter: false,
        })),
      );
    }
    return matchArg([
      {
        value: "-u ",
        label: "-u <技能名>",
        desc: "定向增量更新指定旧 Skill",
        submitOnEnter: false,
      },
      {
        value: "-g ",
        label: "-g",
        desc: "写入全局 ~/.forkagent/skills/",
        submitOnEnter: false,
      },
    ]);
  }

  if (cmd === "/model" || cmd === "/fast-model") {
    return matchArg(
      ctx.getCachedModels().map((m) => ({
        value: m.id,
        label: m.id,
        desc: m.label || m.displayName || "可用模型",
        submitOnEnter: true,
      })),
    );
  }

  if (cmd === "/provider" || cmd === "/providers") {
    const providers = ctx.getProviders ? ctx.getProviders() : [];
    if (prevToken === "use" || prevToken === "rm" || prevToken === "remove" || prevToken === "del") {
      return matchArg(
        providers.map((p) => ({
          value: p.name,
          label: p.name,
          desc: `[${p.api}] ${p.baseUrl}`,
          submitOnEnter: true,
        })),
      );
    }
    return matchArg([
      { value: "list", label: "list", desc: "列出所有已配置提供商与当前默认", submitOnEnter: true },
      { value: "add", label: "add [名称 URL Key]", desc: "交互式或快捷新增/更新提供商到 provider.yml", submitOnEnter: true },
      { value: "use ", label: "use <名称>", desc: "切换默认提供商", submitOnEnter: false },
      { value: "rm ", label: "rm <名称>", desc: "从 provider.yml 移除指定提供商", submitOnEnter: false },
      { value: "protocols", label: "protocols", desc: "查看各协议适配器的按需懒加载状态与扩展目录", submitOnEnter: true },
    ]);
  }

  if (cmd === "/checkout" || cmd === "/co" || cmd === "/fork") {
    const targets = ctx.getCheckoutTargets ? ctx.getCheckoutTargets() : [];
    const items: CompletionCandidate[] = targets.map((t) => ({
      value: t.value,
      label: t.label,
      desc: t.desc,
      submitOnEnter: cmd !== "/fork",
    }));
    if (cmd !== "/fork") {
      items.push({
        value: "root",
        label: "root",
        desc: "回到空根开启干净分支",
        submitOnEnter: true,
      });
    }
    return matchArg(items);
  }

  if (cmd === "/sessions") {
    if (prevToken === "rm" || prevToken === "delete" || prevToken === "del") {
      const sessions = ctx.getSessions ? ctx.getSessions() : [];
      return matchArg(
        sessions.map((s) => ({
          value: s.sessionId,
          label: s.sessionId,
          desc: `${s.title} · ${formatRelativeTime(s.updatedAt)} · ${s.nodeCount}节点`,
          submitOnEnter: true,
        })),
      );
    }
    return matchArg([
      {
        value: "rm ",
        label: "rm <id前缀>",
        desc: "删除指定的历史会话文件",
        submitOnEnter: false,
      },
    ]);
  }

  if (cmd === "/resume" || cmd === "/s") {
    const sessions = ctx.getSessions ? ctx.getSessions() : [];
    return matchArg(
      sessions.map((s) => ({
        value: s.sessionId,
        label: s.sessionId,
        desc: `${s.title} · ${formatRelativeTime(s.updatedAt)} · ${s.nodeCount}节点`,
        submitOnEnter: true,
      })),
    );
  }

  if (cmd === "/restore" || cmd === "/diff") {
    const snaps = ctx.getSnapshots ? [...ctx.getSnapshots()].reverse() : [];
    return matchArg(
      snaps.map((s) => ({
        value: s.id,
        label: s.id,
        desc: `[${s.trigger.tool}] ${s.trigger.label ?? ""} (+${s.stats.added} ~${s.stats.modified} -${s.stats.deleted})`,
        submitOnEnter: cmd === "/restore",
      })),
    );
  }

  if (cmd === "/upgrade" || cmd === "/update") {
    return matchArg([
      { value: "check", label: "check", desc: "检查远端是否有新版本或新提交", submitOnEnter: true },
      { value: "apply", label: "apply", desc: "执行安全快进升级（自动记录回滚点）", submitOnEnter: true },
      { value: "apply --stash", label: "apply --stash", desc: "自动暂存本地未提交改动后升级并恢复", submitOnEnter: true },
      { value: "rollback", label: "rollback", desc: "一键回退到上一次升级前的版本", submitOnEnter: true },
    ]);
  }

  if (cmd === "/snapshots") {
    return matchArg([
      {
        value: "clean",
        label: "clean",
        desc: "清空全部工作区快照与存储",
        submitOnEnter: true,
      },
    ]);
  }

  if (cmd === "/usage") {
    return matchArg([
      {
        value: "reset",
        label: "reset",
        desc: "清零当前会话的累计用量计数器",
        submitOnEnter: true,
      },
    ]);
  }

  if (cmd === "/copy") {
    const blocks = ctx.getCopyableBlocks ? [...ctx.getCopyableBlocks()].reverse() : [];
    return matchArg(
      blocks.map((b) => {
        const icon = b.kind === "code" ? "📋" : "📊";
        const tag = b.kind === "code" ? `Code(${b.lang ?? "text"})` : "Table";
        return {
          value: String(b.id),
          label: `#${b.id} ${icon} ${tag}`,
          desc: b.preview,
          submitOnEnter: true,
        };
      }),
    );
  }

  if (cmd === "/pattern" || cmd === "/arch") {
    if (prevToken === "workflow") {
      const wfs = ctx.getWorkflows ? ctx.getWorkflows() : [];
      return matchArg(
        wfs.map((w) => ({
          value: `${w.name} `,
          label: w.name,
          desc: `[${w.source}] ${w.description}`,
          submitOnEnter: false,
        })),
      );
    }
    const patterns = ctx.getPatterns ? ctx.getPatterns() : [];
    const items: CompletionCandidate[] = patterns.map((p) => ({
      value: p.name,
      label: `${p.icon} ${p.name}`,
      desc: p.description,
      submitOnEnter: true,
    }));
    items.push({
      value: "list",
      label: "list",
      desc: "列出全部已注册执行范式与确定性工作流",
      submitOnEnter: true,
    });
    return matchArg(items);
  }

  if (cmd === "/theme") {
    const themes = ctx.getThemes ? ctx.getThemes() : [];
    return matchArg(
      themes.map((t) => ({
        value: t.name,
        label: t.name,
        desc: t.description,
        submitOnEnter: true,
      })),
    );
  }

  if (cmd === "/name" || cmd === "/user" || cmd === "/whoami") {
    return matchArg([
      {
        value: "reset",
        label: "reset",
        desc: "恢复默认显示称呼 (you)",
        submitOnEnter: true,
      },
    ]);
  }

  if (cmd === "/debug") {
    return matchArg([
      {
        value: "on",
        label: "on",
        desc: "开启单步调试（每步发送 LLM 与工具调用前暂停）",
        submitOnEnter: true,
      },
      {
        value: "off",
        label: "off",
        desc: "关闭单步调试，恢复自动连续执行",
        submitOnEnter: true,
      },
    ]);
  }

  if (cmd === "/mode") {
    return matchArg([
      {
        value: "auto",
        label: "auto",
        desc: "自动执行模式（默认，仍受 bash-guard 高危黑名单保护）",
        submitOnEnter: true,
      },
      {
        value: "plan",
        label: "plan",
        desc: "只读规划模式（拦截 write/edit 与写操作 bash，仅做调研与方案设计）",
        submitOnEnter: true,
      },
      {
        value: "ask",
        label: "ask",
        desc: "交互审批模式（每次写文件或运行写命令前询问 [y/a/n]）",
        submitOnEnter: true,
      },
    ]);
  }

  if (cmd === "/plan") {
    return matchArg([
      { value: "/grill-me ", label: "/grill-me <需求>", desc: "先进入只读拷问访谈对齐设计决策，再生成最终 Plan", submitOnEnter: false },
      { value: "list", label: "list", desc: "查看所有已保存的 Plan 方案及状态/剩余天数", submitOnEnter: true },
      { value: "reject", label: "reject", desc: "拒绝当前方案并退出 Plan 模式（保留过期天数后自动清理）", submitOnEnter: true },
      { value: "clean", label: "clean", desc: "一键清空所有历史 Plan 方案文件", submitOnEnter: true },
      { value: "on", label: "on", desc: "开启只读 Plan 模式", submitOnEnter: true },
      { value: "off", label: "off", desc: "关闭 Plan 模式，恢复 auto", submitOnEnter: true },
    ]);
  }

  if (cmd === "/proceed" || cmd === "/plando" || cmd === "/go") {
    const planItems: CompletionCandidate[] = (ctx.getPlans ? ctx.getPlans() : []).map(
      (p) => ({
        value: `${p.fileName} `,
        label: p.fileName,
        desc: `[${p.status}] ${p.summary}`,
        submitOnEnter: false,
      }),
    );
    return matchArg([
      {
        value: "--ask ",
        label: "--ask [补充范围]",
        desc: "切换为审批模式 (ask) 按计划执行（每次写文件前询问确认）",
        submitOnEnter: false,
      },
      ...planItems,
    ]);
  }

  if (cmd === "/goal" || cmd === "/task") {
    return matchArg([
      {
        value: '--verify "bun test" ',
        label: '--verify "<命令>" <目标>',
        desc: "带硬性验收门禁的自治循环（验收不通过自动驳回继续修）",
        submitOnEnter: false,
      },
      {
        value: "--max-rounds 12 ",
        label: "--max-rounds <N> <目标>",
        desc: "指定最大自动接力轮次（默认 8 轮）",
        submitOnEnter: false,
      },
      {
        value: "list",
        label: "list",
        desc: "查看所有自治目标记录及状态",
        submitOnEnter: true,
      },
      {
        value: "show ",
        label: "show [文件名前缀]",
        desc: "查看最近或指定 Goal 记录详情",
        submitOnEnter: false,
      },
      {
        value: "clean",
        label: "clean",
        desc: "一键清空所有历史目标记录",
        submitOnEnter: true,
      },
    ]);
  }

  if (cmd === "/plugin") {
    if (prevToken === "on" || prevToken === "off" || prevToken === "reload") {
      const plugins = ctx.getPlugins ? ctx.getPlugins() : [];
      return matchArg(
        plugins.map((p) => ({
          value: p.name,
          label: p.name,
          desc: `${p.enabled ? "[ON]" : "[OFF]"} ${p.description}`,
          submitOnEnter: true,
        })),
      );
    }
    return matchArg([
      {
        value: "reload ",
        label: "reload <插件名>",
        desc: "绕过 ESM 缓存重读磁盘最新代码并重新挂载（二开调试神器）",
        submitOnEnter: false,
      },
      {
        value: "off ",
        label: "off <插件名>",
        desc: "运行时可逆卸载指定插件（含级联卸载依赖方）",
        submitOnEnter: false,
      },
      {
        value: "on ",
        label: "on <插件名>",
        desc: "运行时重新挂载指定插件",
        submitOnEnter: false,
      },
    ]);
  }

  if (cmd === "/subagent") {
    const agentCandidates: CompletionCandidate[] = (
      ctx.getSubagents ? ctx.getSubagents() : []
    ).map((s) => {
      const mark = s.profile.disabled ? "⏸" : s.available ? "✓" : "✗";
      return {
        value: `${s.profile.name} `,
        label: `${s.profile.name}`,
        desc: `[${s.profile.backend} ${mark}] ${s.profile.description}`,
        submitOnEnter: false,
      };
    });

    if (
      prevToken === "run" ||
      prevToken === "show" ||
      prevToken === "enable" ||
      prevToken === "disable" ||
      prevToken === "remove"
    ) {
      return matchArg(
        agentCandidates.map((c) => ({
          ...c,
          value: prevToken === "run" ? c.value : c.label,
          submitOnEnter: prevToken !== "run",
        })),
      );
    }

    return matchArg([
      ...agentCandidates,
      {
        value: "list",
        label: "list",
        desc: "查看全部原生 & 外部 CLI 子代理状态",
        submitOnEnter: true,
      },
      {
        value: "scan",
        label: "scan",
        desc: "一键扫描本机 PATH 中已安装的外部 AI CLI（claude/codex/gemini/opencode/aider 等）",
        submitOnEnter: true,
      },
      {
        value: "run ",
        label: "run <名> [--bg] [--worktree] <任务>",
        desc: "前台或后台(--bg)运行指定子代理",
        submitOnEnter: false,
      },
      {
        value: "jobs",
        label: "jobs",
        desc: "查看当前运行中与历史子代理任务台账（runId / 状态 / 耗时）",
        submitOnEnter: true,
      },
      {
        value: "logs ",
        label: "logs <runId>",
        desc: "查看指定子代理任务的完整输出与 diff",
        submitOnEnter: false,
      },
      {
        value: "stop ",
        label: "stop <runId>",
        desc: "立即中止正在运行的后台子代理",
        submitOnEnter: false,
      },
      {
        value: "add ",
        label: "add <名> --cli|--native ...",
        desc: "交互式新增外部 CLI 或原生子代理（--global 写全局）",
        submitOnEnter: false,
      },
      {
        value: "show ",
        label: "show <名>",
        desc: "查看指定子代理的完整 JSON 配置",
        submitOnEnter: false,
      },
      {
        value: "enable ",
        label: "enable <名>",
        desc: "启用指定子代理",
        submitOnEnter: false,
      },
      {
        value: "disable ",
        label: "disable <名>",
        desc: "禁用指定子代理",
        submitOnEnter: false,
      },
      {
        value: "remove ",
        label: "remove <名>",
        desc: "移除自定义/覆盖子代理配置",
        submitOnEnter: false,
      },
      {
        value: "worktrees",
        label: "worktrees",
        desc: "查看保留的 subagent git worktree 隔离分支",
        submitOnEnter: true,
      },
      {
        value: "clean",
        label: "clean",
        desc: "一键清理全部临时 subagent worktree 及分支",
        submitOnEnter: true,
      },
    ]);
  }

  return { completions: [], substring: currentToken, candidates: [] };
}

const IGNORED_PATH_NAMES = new Set(["node_modules", ".git", ".DS_Store"]);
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

  const rawDirPart = token.slice(0, lastSlash + 1); // 如 "./" / "src/cli/" / "~/" / "/"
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
        // 目录优先，其次按字母排序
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

/**
 * 从统一命令注册表生成 /help 分组说明文本（含插件动态注册的命令）
 */
export function formatHelpText(pluginCommands: PluginCommandSpec[] = []): string {
  const groups: Array<{ key: SlashCommandSpec["group"]; title: string }> = [
    { key: "session", title: "树形会话与分叉（Stage 3）：" },
    { key: "skill", title: "Prompt 预设与 Skills：" },
    { key: "model", title: "模型与配置：" },
    { key: "general", title: "通用命令：" },
  ];

  const lines: string[] = [];
  for (const g of groups) {
    lines.push(g.title);
    for (const c of SLASH_COMMANDS.filter((x) => x.group === g.key)) {
      lines.push(`  ${c.usage.padEnd(28)} ${c.desc}`);
    }
    lines.push("");
  }
  if (pluginCommands.length > 0) {
    lines.push("插件扩展命令：");
    for (const c of pluginCommands) {
      lines.push(`  ${(c.usage ?? c.name).padEnd(28)} ${c.desc}`);
    }
    lines.push("");
  }
  lines.push(
    "提示: 输入 / 或在句子任意位置输入 $ 后按 Tab，即可上下键选择并查看说明；也可直接用 /技能名 立刻执行技能。",
  );
  return lines.join("\n");
}
