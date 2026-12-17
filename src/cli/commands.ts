import {
  rankSlashCandidates,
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
import type { PluginCommandSpec } from "../plugin/kernel.ts";
import { getActiveTheme } from "./theme.ts";
import {
  buildWorkspacePathCandidates,
  computePathCompletions,
  invalidateWorkspacePathCache,
} from "./commands/path-completion.ts";
import {
  MODEL_COMMANDS,
  SESSION_COMMANDS,
  SKILL_COMMANDS,
} from "./commands/specs-core.ts";
import { GENERAL_COMMANDS_CORE } from "./commands/specs-general.ts";
import { GENERAL_COMMANDS_OPS } from "./commands/specs-ops.ts";
import {
  POPULAR_SLASH_COMMANDS,
  type CompletionCandidate,
  type CompletionContext,
  type CompletionResult,
  type SlashCommandSpec,
} from "./commands/types.ts";

export {
  CommandRegistry,
  formatCommandNodeHelp,
  invalidateWorkspacePathCache,
  POPULAR_SLASH_COMMANDS,
  resolveCommandTreeCompletions,
  type CommandCompleteContext,
  type CommandNode,
  type CompletionCandidate,
  type CompletionContext,
  type CompletionResult,
  type SlashCommandSpec,
};

/**
 * 全局内置命令注册中心（去中心化组装，支持二开动态 register/unregister）
 */
export const defaultCommandRegistry = new CommandRegistry();
defaultCommandRegistry.registerMany([
  ...SESSION_COMMANDS,
  ...SKILL_COMMANDS,
  ...MODEL_COMMANDS,
  ...GENERAL_COMMANDS_CORE,
  ...GENERAL_COMMANDS_OPS,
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

