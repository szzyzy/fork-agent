import type { PermissionMode } from "../agent/permission.ts";
import { parseLogLevel, type LogLevel } from "../logger.ts";
import type { ExecBackendName } from "../tools/exec-backend.ts";
import {
  parseReasoningEffortSetting,
  type ReasoningEffortSetting,
} from "../llm/types.ts";

export type HeadlessOutputFormat = "text" | "json" | "jsonl";

export interface CliArgs {
  printPrompt: string | null;
  goalPrompt: string | null;
  goalSpecFile?: string;
  verifyCmds: string[];
  maxRounds?: number;
  outputFormat: HeadlessOutputFormat;
  maxCostUsd?: number;
  maxSteps?: number;
  vars: Record<string, string>;
  model?: string;
  fastModel?: string;
  reasoningEffort?: ReasoningEffortSetting;
  promptProfile?: string;
  theme?: string;
  noTheme: boolean;
  pattern?: string;
  mode?: PermissionMode;
  sandbox?: ExecBackendName;
  sandboxNoNetwork: boolean;
  cwd?: string;
  configPath?: string;
  logDir?: string;
  logLevel?: LogLevel;
  listModels: boolean;
  listPrompts: boolean;
  listSkills: boolean;
  listThemes: boolean;
  listPatterns: boolean;
  listSessions: boolean;
  completeSessions: boolean;
  completionsShell?: string;
  sessionTarget?: string | true;
  debugMode: boolean;
  rpcMode: boolean;
  serveMode: boolean;
  servePort?: number;
  serveToken?: string;
  docMode: boolean;
  docPort?: number;
  noOpen: boolean;
  showVersion: boolean;
  initMode: boolean;
  doctorMode: boolean;
  upgradeAction?: "check" | "apply" | "rollback";
  upgradeStash: boolean;
  help: boolean;
}

type FlagAction = (
  result: CliArgs,
  argv: string[],
  index: number,
) => number;

interface FlagSpec {
  flags: string[];
  apply: FlagAction;
}

const setBool = (key: keyof CliArgs): FlagAction => (res, _argv, i) => {
  (res as unknown as Record<string, unknown>)[key] = true;
  return i;
};

const setString = (
  key: keyof CliArgs,
  transform?: (val: string) => string,
): FlagAction => (res, argv, i) => {
  const raw = argv[i + 1];
  if (raw !== undefined) {
    (res as unknown as Record<string, unknown>)[key] = transform
      ? transform(raw)
      : raw;
  }
  return i + 1;
};

const setModeWithOptionalPort = (
  modeKey: "serveMode" | "docMode",
  portKey: "servePort" | "docPort",
): FlagAction => (res, argv, i) => {
  res[modeKey] = true;
  const next = argv[i + 1];
  if (next && /^\d+$/.test(next)) {
    res[portKey] = Number(next);
    return i + 1;
  }
  return i;
};

/**
 * 声明式 CLI 参数规格表（消除 28 分支 if/else 链，新增参数只需追加 1 条规格）
 */
const FLAG_SPECS: FlagSpec[] = [
  { flags: ["-h", "--help"], apply: setBool("help") },
  { flags: ["-v", "--version"], apply: setBool("showVersion") },
  { flags: ["--init"], apply: setBool("initMode") },
  { flags: ["--doctor"], apply: setBool("doctorMode") },
  { flags: ["--rpc"], apply: setBool("rpcMode") },
  { flags: ["--serve"], apply: setModeWithOptionalPort("serveMode", "servePort") },
  { flags: ["--doc", "--docs"], apply: setModeWithOptionalPort("docMode", "docPort") },
  { flags: ["--no-open"], apply: setBool("noOpen") },
  { flags: ["--stash"], apply: setBool("upgradeStash") },
  { flags: ["-d", "--debug"], apply: setBool("debugMode") },
  { flags: ["--models"], apply: setBool("listModels") },
  { flags: ["--prompts"], apply: setBool("listPrompts") },
  { flags: ["--skills"], apply: setBool("listSkills") },
  { flags: ["--themes"], apply: setBool("listThemes") },
  { flags: ["--patterns"], apply: setBool("listPatterns") },
  { flags: ["--sessions"], apply: setBool("listSessions") },
  { flags: ["--complete-sessions"], apply: setBool("completeSessions") },
  {
    flags: ["--upgrade", "--update"],
    apply: (res, argv, i) => {
      const next = argv[i + 1]?.toLowerCase();
      if (next === "check" || next === "apply" || next === "rollback") {
        res.upgradeAction = next;
        return i + 1;
      }
      res.upgradeAction = "apply";
      return i;
    },
  },
  {
    flags: ["--port"],
    apply: (res, argv, i) => {
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) {
        res.servePort = Number(next);
        return i + 1;
      }
      return i;
    },
  },
  { flags: ["--token"], apply: setString("serveToken") },
  {
    flags: ["--completions"],
    apply: (res, argv, i) => {
      res.completionsShell = argv[i + 1] ?? "zsh";
      return i + 1;
    },
  },
  {
    flags: ["-s", "--session", "--resume", "-r"],
    apply: (res, argv, i) => {
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        res.sessionTarget = next;
        return i + 1;
      }
      res.sessionTarget = true;
      return i;
    },
  },
  {
    flags: ["-p", "--print"],
    apply: (res, argv, i) => {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        res.printPrompt = next;
        return i + 1;
      }
      res.printPrompt = "";
      return i;
    },
  },
  {
    flags: ["--goal"],
    apply: (res, argv, i) => {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        res.goalPrompt = next;
        return i + 1;
      }
      res.goalPrompt = "";
      return i;
    },
  },
  {
    flags: ["--goal-file", "--spec"],
    apply: setString("goalSpecFile"),
  },
  {
    flags: ["--verify"],
    apply: (res, argv, i) => {
      const next = argv[i + 1]?.trim();
      if (next) res.verifyCmds.push(next);
      return i + 1;
    },
  },
  {
    flags: ["--max-rounds"],
    apply: (res, argv, i) => {
      const val = Number(argv[i + 1]);
      if (Number.isInteger(val) && val >= 1 && val <= 100) {
        res.maxRounds = val;
      }
      return i + 1;
    },
  },
  {
    flags: ["-o", "--output"],
    apply: (res, argv, i) => {
      const raw = argv[i + 1]?.trim().toLowerCase();
      if (raw === "text" || raw === "json" || raw === "jsonl") {
        res.outputFormat = raw;
      }
      return i + 1;
    },
  },
  {
    flags: ["--max-cost"],
    apply: (res, argv, i) => {
      const val = Number(argv[i + 1]);
      if (Number.isFinite(val) && val > 0) {
        res.maxCostUsd = val;
      }
      return i + 1;
    },
  },
  {
    flags: ["--max-steps", "--max-turns"],
    apply: (res, argv, i) => {
      const val = Number(argv[i + 1]);
      if (Number.isInteger(val) && val > 0) {
        res.maxSteps = val;
      }
      return i + 1;
    },
  },
  {
    flags: ["--var"],
    apply: (res, argv, i) => {
      const raw = argv[i + 1] ?? "";
      const eq = raw.indexOf("=");
      if (eq > 0) {
        const k = raw.slice(0, eq).trim();
        const v = raw.slice(eq + 1);
        if (k) res.vars[k] = v;
      }
      return i + 1;
    },
  },
  { flags: ["-m", "--model"], apply: setString("model") },
  { flags: ["--fast-model"], apply: setString("fastModel") },
  {
    flags: ["--think", "--reasoning"],
    apply: (res, argv, i) => {
      const parsed = parseReasoningEffortSetting(argv[i + 1]);
      if (parsed) {
        res.reasoningEffort = parsed;
      }
      return i + 1;
    },
  },
  { flags: ["--prompt"], apply: setString("promptProfile") },
  { flags: ["--theme"], apply: setString("theme") },
  { flags: ["--notheme", "--no-theme"], apply: setBool("noTheme") },
  {
    flags: ["--pattern"],
    apply: setString("pattern", (v) => v.trim().toLowerCase()),
  },
  {
    flags: ["--mode"],
    apply: (res, argv, i) => {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) return i;
      const m = next.trim().toLowerCase();
      if (m === "auto" || m === "plan" || m === "ask") {
        res.mode = m;
      }
      return i + 1;
    },
  },
  { flags: ["-c", "--config"], apply: setString("configPath") },
  {
    flags: ["--sandbox"],
    apply: (res, argv, i) => {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) return i;
      const val = next.trim().toLowerCase();
      if (
        val === "auto" ||
        val === "local" ||
        val === "bun-sandbox" ||
        val === "docker"
      ) {
        res.sandbox = val;
      }
      return i + 1;
    },
  },
  { flags: ["--no-network"], apply: setBool("sandboxNoNetwork") },
  { flags: ["-C", "--cwd"], apply: setString("cwd", (v) => v.trim()) },
  { flags: ["--log", "--log-dir"], apply: setString("logDir", (v) => v.trim()) },
  {
    flags: ["--log-level"],
    apply: (res, argv, i) => {
      const raw = argv[i + 1];
      if (!raw || raw.startsWith("-")) return i;
      res.logLevel = parseLogLevel(raw, "info");
      return i + 1;
    },
  },
];

const FLAG_MAP = new Map<string, FlagAction>();
for (const spec of FLAG_SPECS) {
  for (const flag of spec.flags) {
    FLAG_MAP.set(flag, spec.apply);
  }
}

export function parseArgs(argv: string[]): CliArgs {
  const result: CliArgs = {
    printPrompt: null,
    goalPrompt: null,
    verifyCmds: [],
    outputFormat: "text",
    vars: {},
    sandboxNoNetwork: false,
    listModels: false,
    listPrompts: false,
    listSkills: false,
    listThemes: false,
    noTheme: false,
    listPatterns: false,
    listSessions: false,
    completeSessions: false,
    debugMode: false,
    rpcMode: false,
    serveMode: false,
    docMode: false,
    noOpen: false,
    showVersion: false,
    initMode: false,
    doctorMode: false,
    upgradeStash: false,
    help: false,
  };

  // 兼容 --flag=value 写法（如 --log=./logs、--log-level=debug、--model=auto/glm-5.4）
  const normalized: string[] = [];
  for (const token of argv) {
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq > 2 && FLAG_MAP.has(token.slice(0, eq))) {
        normalized.push(token.slice(0, eq), token.slice(eq + 1));
        continue;
      }
    }
    normalized.push(token);
  }

  for (let i = 0; i < normalized.length; i++) {
    const handler = FLAG_MAP.get(normalized[i]!);
    if (handler) {
      i = handler(result, normalized, i);
    }
  }

  return result;
}

export function printUsage(): void {
  console.log(`ForkAgent - 从零实现的 CLI Agent (Bun + TypeScript)

用法:
  bun run src/index.ts                   启动交互式 Agent REPL（自动创建树形 JSONL 会话）
  bun run src/index.ts -s                弹出交互式列表（↑/↓ + Enter）选择最近 3 天会话恢复
  bun run src/index.ts -s <id前缀>       直接恢复指定 ID 的历史会话（兼容 --session / --resume / -r，支持配合 -p 续聊）
  bun run src/index.ts --sessions        列出当前项目在 ~/.forkagent/projects/ 下所有未过期历史会话
  bun run src/index.ts --completions zsh 输出 Zsh 补全脚本（支持 forkagent -s <Tab> 补全会话）
  bun run src/index.ts -p "你的任务"      单次执行模式（支持 stdin 管道输入，如 git diff | forkagent -p "审查"）
  bun run src/index.ts --goal "你的目标"  无头持久自治目标模式（支持多 --verify "<cmd>"、--max-rounds N、-o text|json|jsonl）
  bun run src/index.ts --goal-file <spec> 从 Spec-First 契约文件启动无头自治目标（含 verify / done_criteria / forbidden_paths）
  bun run src/index.ts -o <text|json|jsonl> 指定 -p / --goal 无头输出格式（CI/脚本集成用，配合 --max-cost / --max-steps）
  bun run src/index.ts --var <k=v>       向确定性 YAML 工作流注入变量（可重复传入）
  bun run src/index.ts --prompt <name>   选择 Prompt 预设（如 coding / research / review 或 .md 路径）
  bun run src/index.ts --prompts         列出 prompts/*.md 全部可用角色预设
  bun run src/index.ts --skills          列出已自动发现的 Skills（渐进式披露索引）
  bun run src/index.ts --theme <name>    选择配色主题（如 tokyo-night / catppuccin / dracula / github-light / nord / minimal）
  bun run src/index.ts --notheme         无皮肤纯文本安全模式启动（主题显示异常时用于应急进入并重选 /theme）
  bun run src/index.ts --themes          列出 themes/*.yml 全部可用配色主题（带色板预览）
  bun run src/index.ts --pattern <name>  指定 Agent 执行范式（react / plan-execute / reflexion / workflow，兼容 -p 无头运行）
  bun run src/index.ts --patterns        列出全部已注册执行范式与确定性 YAML 工作流
  bun run src/index.ts --mode <mode>     指定启动权限模式（auto / plan / ask）
  bun run src/index.ts --sandbox <kind>  指定 Shell 执行隔离后端（auto / bun-sandbox / docker / local，可配 --no-network 断网）
  bun run src/index.ts --debug           启动单步上下文调试模式（简写 -d，每步按 Enter 继续）
  bun run src/index.ts --rpc             启动无头 stdio JSON-RPC 2.0 服务（供 IDE / 桌面端 / 脚本接入）
  bun run src/index.ts --serve [port]    启动 HTTP/SSE + JSON-RPC + 内嵌 Web UI（默认 127.0.0.1:4321，可选 --token）
  bun run src/index.ts --init            运行交互式首次配置向导（选择服务商并生成 ~/.forkagent/provider.yml）
  bun run src/index.ts --doctor          运行环境与配置体检（Bun/模型/Provider/Git/快照/MCP/子代理）
  bun run src/index.ts --doc [port]      在浏览器打开本地文档中心（默认 127.0.0.1:4322，别名 --docs，可加 --no-open）
  bun run src/index.ts --upgrade [cmd]   检查或升级 ForkAgent（check / apply / rollback，脏工作区可加 --stash）
  bun run src/index.ts -v / --version    查看当前版本号、Git 提交与 Bun 运行时信息
  bun run src/index.ts -C <dir>          指定目标项目工作区目录（别名 --cwd=<dir>，彻底隔离 AGENTS.md、配置与会话）
  bun run src/index.ts -c <path>         指定自定义 YAML 配置文件路径
  bun run src/index.ts --log=<dir>       指定按天日志根目录（默认 ~/.forkagent/logs，保留 7 天自动清理，兼容 --log <dir>）
  bun run src/index.ts --log-level <lv>  指定日志级别（debug / info / warn / error / silent，兼容 --log-level=<lv>）
  bun run src/index.ts -m <model>        临时覆盖大脑模型（如 auto/glm-5.4）
  bun run src/index.ts --fast-model <m>  临时覆盖小脑模型（如 auto/deepseek-v4.1-flash）
  bun run src/index.ts --think <level>   指定模型思考级别（auto / none / low / medium / high，别名 --reasoning）
  bun run src/index.ts --models          列出当前网关 / 提供商可用模型
  bun run src/index.ts --help            显示帮助

配置文件（零依赖手写 YAML 解析器，优先级：CLI > 环境变量 > forkagent.local.yml > forkagent.yml > ~/.forkagent/config.yml > ~/.forkagent/provider.yml）:
  forkagent.yml                          项目主配置（修改保存后自动热更新；默认会话保留 3 天）
  prompts/*.md                           多套 Markdown System Prompt 预设（新建即自动发现）`);
}
