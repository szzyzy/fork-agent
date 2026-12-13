/**
 * 零依赖、去中心化的命令树与无限级递归补全 / 子帮助引擎
 *
 * 位于底层独立模块 `src/command/tree.ts`（不依赖 agent/plugin/cli/rpc），
 * 供内置命令与 Mini-Cordis 插件共同声明任意深度的子命令树：
 *   根命令 -> 子命令 -> 二级子命令 -> ... -> 位置参数 / --选项 / --选项值
 */

export type CommandGroup =
  | "session"
  | "context"
  | "skill"
  | "model"
  | "general"
  | "plugin";

export interface CommandCompletionCandidate {
  value: string;
  label: string;
  desc: string;
  /** 选中并按 Enter 后是否自动提交 */
  submitOnEnter?: boolean;
}

export interface CommandCompleteContext {
  /** 原始输入整行 */
  line: string;
  /** 已走过的命令路径（如 ["/provider", "add"]） */
  path: string[];
  /** 当前节点下已输入的位置参数列表 */
  positionalArgs: string[];
  /** 当前光标正在输入的未完成词 */
  currentToken: string;
  /** 上一个已完成词 */
  prevToken: string;
  /** 当前位置参数序号（0-based） */
  argIndex: number;
  /** 已使用的选项名集合 */
  usedFlags: ReadonlySet<string>;
  /** 宿主注入的运行时动态数据源（Skills/Models/Providers/Subagents/Plans 等） */
  host?: Record<string, unknown>;
}

export interface CommandOptionSpec {
  /** 主选项名（如 "--api" / "-u"） */
  flag: string;
  /** 选项别名（如 ["-a"]） */
  aliases?: string[];
  /** 参数占位提示（如 "<协议>"）；省略表示布尔开关 */
  valueHint?: string;
  desc: string;
  /** 选项值的静态或动态补全候选 */
  choices?:
    | CommandCompletionCandidate[]
    | ((ctx: CommandCompleteContext) => CommandCompletionCandidate[]);
}

export interface CommandArgSpec {
  name: string;
  desc: string;
  required?: boolean;
  /** 当前位置参数的动态补全候选 */
  complete?: (ctx: CommandCompleteContext) => CommandCompletionCandidate[];
}

export interface CommandNode {
  /** 命令或子命令名（根命令以 `/` 开头，子命令不带 `/`） */
  name: string;
  aliases?: string[];
  usage?: string;
  desc: string;
  group?: CommandGroup;
  takesArgs?: boolean;
  /** 递归子命令列表（支持 2 级、3 级、无限级嵌套） */
  subcommands?: CommandNode[];
  /** 位置参数定义（按顺序匹配未消耗的非 flag token） */
  args?: CommandArgSpec[];
  /** 选项/标志定义（自动支持选项名与选项值补全，以及自动生成子帮助） */
  options?: CommandOptionSpec[];
  /** 当前节点的自定义动态补全钩子（与 subcommands/options 协同生效） */
  complete?: (ctx: CommandCompleteContext) => CommandCompletionCandidate[];
}

export interface TokenizedLine {
  /** 命令路径与参数词（已剥离引号） */
  tokens: string[];
  /** 输入是否以空白字符结尾（表示光标在新词起点） */
  trailingSpace: boolean;
  /** 当前光标所在词的原始子串（用于精确替换） */
  currentRawToken: string;
}

/**
 * 轻量命令行分词器（支持单/双引号包裹带空格参数，保留光标处未闭合词）
 */
export function tokenizeCommandLine(line: string): TokenizedLine {
  const trailingSpace = /\s$/.test(line);
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let inToken = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < line.length) {
        current += line[++i]!;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) {
    tokens.push(current);
  }

  let currentRawToken = "";
  if (!trailingSpace) {
    const m = line.match(/(\S+)$/);
    currentRawToken = m ? m[1]! : "";
  }

  return { tokens, trailingSpace, currentRawToken };
}

function findSubcommand(
  node: CommandNode,
  token: string,
): CommandNode | undefined {
  if (!node.subcommands?.length) return undefined;
  const lower = token.toLowerCase();
  return node.subcommands.find(
    (sub) =>
      sub.name.toLowerCase() === lower ||
      sub.aliases?.some((a) => a.toLowerCase() === lower),
  );
}

function findOption(
  node: CommandNode,
  token: string,
): CommandOptionSpec | undefined {
  if (!node.options?.length) return undefined;
  const lower = token.toLowerCase();
  return node.options.find(
    (opt) =>
      opt.flag.toLowerCase() === lower ||
      opt.aliases?.some((a) => a.toLowerCase() === lower),
  );
}

export interface TreeWalkResult {
  /** 当前命中的最深命令节点 */
  node: CommandNode;
  /** 从根节点到当前节点的名称链（如 ["/provider", "add"]） */
  path: string[];
  /** 当前节点下已输入的位置参数 */
  positionalArgs: string[];
  /** 当前节点下已使用过的选项名 */
  usedFlags: Set<string>;
  /** 若上一个已完成词是带值选项（如 `--api`），则指向该选项 */
  pendingOption: CommandOptionSpec | null;
}

/**
 * 无限级递归下钻命令树：
 * 沿 completedTokens 逐层匹配 subcommands，同时消费 `--flag [value]` 与位置参数
 */
export function walkCommandTree(
  root: CommandNode,
  completedTokens: string[],
): TreeWalkResult {
  let node = root;
  const path = [root.name];
  let positionalArgs: string[] = [];
  let usedFlags = new Set<string>();
  let pendingOption: CommandOptionSpec | null = null;

  for (const tok of completedTokens) {
    if (pendingOption) {
      pendingOption = null;
      continue;
    }

    const opt = findOption(node, tok);
    if (opt) {
      usedFlags.add(opt.flag.toLowerCase());
      if (opt.valueHint) {
        pendingOption = opt;
      }
      continue;
    }

    // 仅在尚未输入位置参数时尝试向子命令下钻，支持 2 级、3 级、无限级嵌套
    if (positionalArgs.length === 0) {
      const sub = findSubcommand(node, tok);
      if (sub) {
        node = sub;
        path.push(sub.name);
        positionalArgs = [];
        usedFlags = new Set<string>();
        pendingOption = null;
        continue;
      }
    }

    positionalArgs.push(tok);
  }

  return { node, path, positionalArgs, usedFlags, pendingOption };
}

function filterCandidates(
  items: CommandCompletionCandidate[],
  currentToken: string,
): CommandCompletionCandidate[] {
  const lower = currentToken.toLowerCase();
  const seen = new Set<string>();
  const out: CommandCompletionCandidate[] = [];
  for (const item of items) {
    const key = `${item.value}\0${item.label}`;
    if (seen.has(key)) continue;
    const matchVal = item.value.trim().toLowerCase();
    const matchLabel = item.label.trim().toLowerCase();
    if (!lower || matchVal.startsWith(lower) || matchLabel.startsWith(lower)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

function subcommandToCandidate(sub: CommandNode): CommandCompletionCandidate {
  const needsMore =
    Boolean(sub.takesArgs) ||
    Boolean(sub.subcommands?.length) ||
    Boolean(sub.args?.some((a) => a.required));
  return {
    value: needsMore ? `${sub.name} ` : sub.name,
    label: sub.usage ?? sub.name,
    desc: sub.desc,
    submitOnEnter: !needsMore,
  };
}

function optionToCandidate(opt: CommandOptionSpec): CommandCompletionCandidate {
  const hasVal = Boolean(opt.valueHint);
  return {
    value: hasVal ? `${opt.flag} ` : `${opt.flag} `,
    label: hasVal ? `${opt.flag} ${opt.valueHint}` : opt.flag,
    desc: opt.desc,
    submitOnEnter: false,
  };
}

/**
 * 通用递归补全解析器：针对已匹配到的根命令节点，按当前深度返回精准候选列表
 */
export function resolveCommandTreeCompletions(
  root: CommandNode,
  line: string,
  host?: Record<string, unknown>,
): {
  completions: string[];
  substring: string;
  candidates: CommandCompletionCandidate[];
} {
  const { tokens, trailingSpace, currentRawToken } = tokenizeCommandLine(line);
  // tokens[0] 是根命令（如 "/provider"）
  const argTokens = tokens.slice(1);
  const completedTokens = trailingSpace ? argTokens : argTokens.slice(0, -1);
  const currentToken = trailingSpace ? "" : (argTokens[argTokens.length - 1] ?? "");
  const prevToken = completedTokens[completedTokens.length - 1] ?? "";

  const walk = walkCommandTree(root, completedTokens);
  const ctx: CommandCompleteContext = {
    line,
    path: walk.path,
    positionalArgs: walk.positionalArgs,
    currentToken,
    prevToken,
    argIndex: walk.positionalArgs.length,
    usedFlags: walk.usedFlags,
    host,
  };

  let rawCandidates: CommandCompletionCandidate[] = [];

  // 1. 正在补全某个选项的值（如 `/provider add foo url key --api <Tab>`）
  if (walk.pendingOption) {
    const ch = walk.pendingOption.choices;
    if (typeof ch === "function") {
      rawCandidates = ch(ctx);
    } else if (Array.isArray(ch)) {
      rawCandidates = ch;
    }
    const filtered = filterCandidates(rawCandidates, currentToken);
    return {
      completions: filtered.map((c) => c.value),
      substring: currentRawToken,
      candidates: filtered,
    };
  }

  const unusedOptions = (walk.node.options ?? []).filter(
    (opt) => !walk.usedFlags.has(opt.flag.toLowerCase()),
  );

  // 2. 用户显式在输入 `--` / `-` 选项
  if (currentToken.startsWith("-")) {
    rawCandidates = [
      ...unusedOptions.map(optionToCandidate),
      {
        value: "--help",
        label: "--help",
        desc: `查看 ${walk.path.join(" ")} 的详细用法与参数说明`,
        submitOnEnter: true,
      },
    ];
    const filtered = filterCandidates(rawCandidates, currentToken);
    return {
      completions: filtered.map((c) => c.value),
      substring: currentRawToken,
      candidates: filtered,
    };
  }

  // 3. 当前节点有子命令且尚未开始输入位置参数 -> 展示当前层级的子命令（绝不泄漏父级菜单！）
  if (walk.node.subcommands?.length && walk.positionalArgs.length === 0) {
    if (walk.node.complete) {
      rawCandidates.push(...walk.node.complete(ctx));
    }
    rawCandidates.push(...walk.node.subcommands.map(subcommandToCandidate));
    if (unusedOptions.length > 0) {
      rawCandidates.push(...unusedOptions.map(optionToCandidate));
    }
    rawCandidates.push({
      value: "help",
      label: "help",
      desc: `查看 ${walk.path.join(" ")} 的全部子命令与参数说明`,
      submitOnEnter: true,
    });
    const filtered = filterCandidates(rawCandidates, currentToken);
    return {
      completions: filtered.map((c) => c.value),
      substring: currentRawToken,
      candidates: filtered,
    };
  }

  // 4. 当前节点是叶子命令或正在填写位置参数
  if (walk.node.complete) {
    rawCandidates.push(...walk.node.complete(ctx));
  }

  const activeArg = walk.node.args?.[walk.positionalArgs.length];
  if (activeArg?.complete) {
    rawCandidates.push(...activeArg.complete(ctx));
  }

  // 附带当前节点的可用选项（如 `/provider add ` 下直接弹出 --api / --model / --fast-model / --help）
  if (unusedOptions.length > 0) {
    rawCandidates.push(...unusedOptions.map(optionToCandidate));
  }

  // 若该节点本身有参数或选项说明，提供 --help 快速查看当前层级的子帮助
  if (
    rawCandidates.length > 0 ||
    (walk.node.args?.length ?? 0) > 0 ||
    (walk.node.options?.length ?? 0) > 0
  ) {
    const hasCustom = rawCandidates.length > 0;
    if (!hasCustom && activeArg) {
      // 仅用于展示当前需要填什么参数，不误弹父级子命令
      rawCandidates.push({
        value: "--help",
        label: `<${activeArg.name}> (--help)`,
        desc: `${activeArg.desc}（按 Enter 查看详细用法）`,
        submitOnEnter: true,
      });
    } else if (unusedOptions.length > 0) {
      rawCandidates.push({
        value: "--help",
        label: "--help",
        desc: `查看 ${walk.path.join(" ")} 的详细用法与参数说明`,
        submitOnEnter: true,
      });
    }
  }

  const filtered = filterCandidates(rawCandidates, currentToken);
  return {
    completions: filtered.map((c) => c.value),
    substring: currentRawToken,
    candidates: filtered,
  };
}

/**
 * 格式化任意深度命令节点的专属子帮助文本（支持 1 级、2 级、N 级）
 */
export function formatCommandNodeHelp(
  node: CommandNode,
  path: string[] = [node.name],
): string {
  const fullPath = path.join(" ");
  const parentPath = path.slice(0, -1).join(" ");
  const usageLine = node.usage
    ? node.usage.startsWith(fullPath) || node.usage.startsWith("/")
      ? node.usage
      : node.usage === node.name || node.usage.startsWith(`${node.name} `)
        ? parentPath
          ? `${parentPath} ${node.usage}`
          : node.usage
        : `${fullPath} ${node.usage}`
    : [
        fullPath,
        ...(node.subcommands?.length ? ["<子命令>"] : []),
        ...(node.args ?? []).map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`)),
        ...(node.options?.length ? ["[选项]"] : []),
      ].join(" ");

  const lines: string[] = [
    `用法: ${usageLine}`,
    `说明: ${node.desc}`,
  ];

  if (node.aliases?.length) {
    lines.push(`别名: ${node.aliases.join(", ")}`);
  }

  if (node.subcommands?.length) {
    lines.push("", "子命令:");
    for (const sub of node.subcommands) {
      const aliasStr = sub.aliases?.length ? ` (${sub.aliases.join("/")})` : "";
      const left = `${sub.name}${aliasStr}`.padEnd(22);
      lines.push(`  ${left} ${sub.desc}`);
    }
  }

  if (node.args?.length) {
    lines.push("", "位置参数:");
    for (const arg of node.args) {
      const req = arg.required ? "<必填>" : "[可选]";
      const left = `${arg.name} ${req}`.padEnd(22);
      lines.push(`  ${left} ${arg.desc}`);
    }
  }

  if (node.options?.length) {
    lines.push("", "可用选项:");
    for (const opt of node.options) {
      const spec = opt.valueHint ? `${opt.flag} ${opt.valueHint}` : opt.flag;
      const left = spec.padEnd(22);
      lines.push(`  ${left} ${opt.desc}`);
    }
  }

  if (node.subcommands?.length) {
    lines.push("", `提示: 输入 \`${fullPath} <子命令> --help\` 可继续查看下一级子帮助。`);
  }

  return `${lines.join("\n")}\n`;
}

/**
 * 去中心化命令注册中心：
 * - 支持内置领域模块与外部插件独立注册/注销 CommandNode
 * - 支持按命令名或别名 O(1) 查找
 * - 内置任意深度的 `--help` / `-h` / `help` 子帮助自动拦截解析
 */
export class CommandRegistry {
  private readonly nodes = new Map<string, CommandNode>();
  private readonly aliasMap = new Map<string, string>();

  register(node: CommandNode): () => void {
    const key = (node.name.startsWith("/") ? node.name : `/${node.name}`).toLowerCase();
    const normalized: CommandNode = { ...node, name: key };
    this.nodes.set(key, normalized);
    for (const alias of normalized.aliases ?? []) {
      const aKey = (alias.startsWith("/") ? alias : `/${alias}`).toLowerCase();
      this.aliasMap.set(aKey, key);
    }
    return () => {
      this.unregister(key);
    };
  }

  registerMany(list: CommandNode[]): () => void {
    const disposers = list.map((n) => this.register(n));
    return () => {
      for (const d of disposers) d();
    };
  }

  unregister(name: string): boolean {
    const key = (name.startsWith("/") ? name : `/${name}`).toLowerCase();
    const existing = this.nodes.get(key);
    if (!existing) return false;
    this.nodes.delete(key);
    for (const alias of existing.aliases ?? []) {
      const aKey = (alias.startsWith("/") ? alias : `/${alias}`).toLowerCase();
      if (this.aliasMap.get(aKey) === key) {
        this.aliasMap.delete(aKey);
      }
    }
    return true;
  }

  get(nameOrAlias: string): CommandNode | undefined {
    const key = (nameOrAlias.startsWith("/") ? nameOrAlias : `/${nameOrAlias}`).toLowerCase();
    const canonical = this.aliasMap.get(key) ?? key;
    return this.nodes.get(canonical);
  }

  list(): CommandNode[] {
    return [...this.nodes.values()];
  }

  /**
   * 检测用户是否请求了任意深度的子帮助（如 `/provider help`、`/provider add --help`、`/subagent run -h`）
   * 命中时返回格式化后的精准层级帮助文本；未命中返回 null。
   */
  resolveHelpRequest(cmd: string, rawArg: string): string | null {
    const key = cmd.toLowerCase();
    if (key === "/help") return null;
    const root = this.get(key);
    if (!root) return null;

    const { tokens } = tokenizeCommandLine(rawArg.trim());
    if (tokens.length === 0) return null;

    const last = tokens[tokens.length - 1]!.toLowerCase();
    const isHelpFlag = last === "--help" || last === "-h" || last === "help";
    if (!isHelpFlag) return null;

    // 避免误伤如 `/skill help`（若存在名为 help 的技能，且无子命令时仅拦截 --help/-h）
    if (last === "help" && !root.subcommands?.length && tokens.length === 1) {
      return null;
    }

    const walk = walkCommandTree(root, tokens.slice(0, -1));
    return formatCommandNodeHelp(walk.node, walk.path);
  }
}
