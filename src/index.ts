#!/usr/bin/env bun
import { join } from "node:path";
import { discoverCustomHooks, HookManager } from "./agent/hooks.ts";
import { createDefaultPatternRegistry } from "./agent/patterns/registry.ts";
import { discoverWorkflows } from "./agent/patterns/workflow.ts";
import { createPermissionHook, type PermissionMode } from "./agent/permission.ts";
import { pruneExpiredGoals } from "./agent/goal-runner.ts";
import {
  pruneExpiredPlans,
  startPlanCleanupTimer,
} from "./agent/plan-store.ts";
import { listPromptProfiles } from "./agent/prompt.ts";
import { createCoreGuardrailsPlugin } from "./plugin/builtin-plugins.ts";
import { discoverPlugins, PluginKernel } from "./plugin/kernel.ts";
import { createMcpPlugin } from "./plugin/mcp-plugin.ts";
import { createMemoryPlugin } from "./plugin/memory-plugin.ts";
import { createSubagentPlugin } from "./plugin/subagent-plugin.ts";
import {
  extractInlineSkillMentions,
  formatAssembledSkillsForTurn,
  routeSkillsWithFastModel,
  shouldUseSkillRouter,
} from "./agent/skill-router.ts";
import { createLLMClientFromConfig, loadConfig } from "./config.ts";
import { RpcEngine } from "./rpc/engine.ts";
import { startHttpRpcServer } from "./rpc/http-server.ts";
import { startStdioRpcServer } from "./rpc/stdio-server.ts";
import { SessionTree } from "./session/tree.ts";
import {
  setActiveSnapshotManager,
  SnapshotManager,
} from "./snapshot/manager.ts";
import { createBuiltinRegistry } from "./tools/builtin.ts";
import { startDocsServer } from "./cli/doc-server.ts";
import { runInitWizard } from "./cli/init-wizard.ts";
import { runCommandSelector } from "./cli/selector-engine.ts";
import {
  applyUpgrade,
  checkForUpdates,
  getCurrentVersionInfo,
  rollbackUpgrade,
} from "./cli/updater.ts";
import { runAgentTurn, startRepl } from "./cli/repl.ts";
import {
  formatRelativeTime,
  pickSessionInteractively,
  renderZshCompletionScript,
} from "./cli/session-picker.ts";
import { listThemes, loadTheme, setActiveTheme } from "./cli/theme.ts";

interface CliArgs {
  printPrompt: string | null;
  model?: string;
  fastModel?: string;
  promptProfile?: string;
  theme?: string;
  pattern?: string;
  mode?: PermissionMode;
  configPath?: string;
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
  upgradeAction?: "check" | "apply" | "rollback";
  upgradeStash: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const result: CliArgs = {
    printPrompt: null,
    listModels: false,
    listPrompts: false,
    listSkills: false,
    listThemes: false,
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
    upgradeStash: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      result.help = true;
    } else if (arg === "--rpc") {
      result.rpcMode = true;
    } else if (arg === "--serve") {
      result.serveMode = true;
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) {
        result.servePort = Number(next);
        i++;
      }
    } else if (arg === "--doc" || arg === "--docs") {
      result.docMode = true;
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) {
        result.docPort = Number(next);
        i++;
      }
    } else if (arg === "--no-open") {
      result.noOpen = true;
    } else if (arg === "-v" || arg === "--version") {
      result.showVersion = true;
    } else if (arg === "--init") {
      result.initMode = true;
    } else if (arg === "--upgrade" || arg === "--update") {
      const next = argv[i + 1]?.toLowerCase();
      if (next === "check" || next === "apply" || next === "rollback") {
        result.upgradeAction = next;
        i++;
      } else {
        result.upgradeAction = "apply";
      }
    } else if (arg === "--stash") {
      result.upgradeStash = true;
    } else if (arg === "--port") {
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) {
        result.servePort = Number(next);
        i++;
      }
    } else if (arg === "--token") {
      result.serveToken = argv[i + 1];
      i++;
    } else if (arg === "--debug" || arg === "-d") {
      result.debugMode = true;
    } else if (arg === "--models") {
      result.listModels = true;
    } else if (arg === "--prompts") {
      result.listPrompts = true;
    } else if (arg === "--skills") {
      result.listSkills = true;
    } else if (arg === "--themes") {
      result.listThemes = true;
    } else if (arg === "--patterns") {
      result.listPatterns = true;
    } else if (arg === "--sessions") {
      result.listSessions = true;
    } else if (arg === "--complete-sessions") {
      result.completeSessions = true;
    } else if (arg === "--completions") {
      result.completionsShell = argv[i + 1] ?? "zsh";
      i++;
    } else if (
      arg === "-s" ||
      arg === "--session" ||
      arg === "--resume" ||
      arg === "-r"
    ) {
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        result.sessionTarget = next;
        i++;
      } else {
        result.sessionTarget = true;
      }
    } else if (arg === "-p" || arg === "--print") {
      result.printPrompt = argv[i + 1] ?? "";
      i++;
    } else if (arg === "-m" || arg === "--model") {
      result.model = argv[i + 1];
      i++;
    } else if (arg === "--fast-model") {
      result.fastModel = argv[i + 1];
      i++;
    } else if (arg === "--prompt") {
      result.promptProfile = argv[i + 1];
      i++;
    } else if (arg === "--theme") {
      result.theme = argv[i + 1];
      i++;
    } else if (arg === "--pattern") {
      result.pattern = argv[i + 1]?.trim().toLowerCase();
      i++;
    } else if (arg === "--mode") {
      const m = argv[i + 1]?.trim().toLowerCase();
      if (m === "auto" || m === "plan" || m === "ask") {
        result.mode = m;
      }
      i++;
    } else if (arg === "-c" || arg === "--config") {
      result.configPath = argv[i + 1];
      i++;
    }
  }

  return result;
}

function printUsage(): void {
  console.log(`ForkAgent - 从零实现的 CLI Agent (Bun + TypeScript)

用法:
  bun run src/index.ts                   启动交互式 Agent REPL（自动创建树形 JSONL 会话）
  bun run src/index.ts -s                弹出交互式列表（↑/↓ + Enter）选择最近 3 天会话恢复
  bun run src/index.ts -s <id前缀>       直接恢复指定 ID 的历史会话（兼容 --session / --resume / -r）
  bun run src/index.ts --sessions        列出 .forkagent/sessions/ 下所有未过期历史会话
  bun run src/index.ts --completions zsh 输出 Zsh 补全脚本（支持 forkagent -s <Tab> 补全会话）
  bun run src/index.ts -p "你的任务"      单次执行模式（Print Mode，完整支持工具调用）
  bun run src/index.ts --prompt <name>   选择 Prompt 预设（如 coding / research / review 或 .md 路径）
  bun run src/index.ts --prompts         列出 prompts/*.md 全部可用角色预设
  bun run src/index.ts --skills          列出已自动发现的 Skills（渐进式披露索引）
  bun run src/index.ts --theme <name>    选择配色主题（如 tokyo-night / catppuccin / dracula / minimal）
  bun run src/index.ts --themes          列出 themes/*.yml 全部可用配色主题（带色板预览）
  bun run src/index.ts --pattern <name>  指定 Agent 执行范式（react / plan-execute / reflexion / workflow，兼容 -p 无头运行）
  bun run src/index.ts --patterns        列出全部已注册执行范式与确定性 YAML 工作流
  bun run src/index.ts --mode <mode>     指定启动权限模式（auto / plan / ask）
  bun run src/index.ts --debug           启动单步上下文调试模式（简写 -d，每步按 Enter 继续）
  bun run src/index.ts --rpc             启动无头 stdio JSON-RPC 2.0 服务（供 IDE / 桌面端 / 脚本接入）
  bun run src/index.ts --serve [port]    启动 HTTP/SSE + JSON-RPC + 内嵌 Web UI（默认 127.0.0.1:4321，可选 --token）
  bun run src/index.ts --init            运行交互式首次配置向导（选择服务商并生成 ~/.forkagent/config.yml）
  bun run src/index.ts --doc [port]      在浏览器打开本地文档中心（默认 127.0.0.1:4322，别名 --docs，可加 --no-open）
  bun run src/index.ts --upgrade [cmd]   检查或升级 ForkAgent（check / apply / rollback，脏工作区可加 --stash）
  bun run src/index.ts -v / --version    查看当前版本号、Git 提交与 Bun 运行时信息
  bun run src/index.ts -c <path>         指定自定义 YAML 配置文件路径
  bun run src/index.ts -m <model>        临时覆盖大脑模型（如 auto/glm-5.4）
  bun run src/index.ts --fast-model <m>  临时覆盖小脑模型（如 auto/deepseek-v4.1-flash）
  bun run src/index.ts --models          列出 Magpie / 网关当前可用模型
  bun run src/index.ts --help            显示帮助

配置文件（零依赖手写 YAML 解析器，优先级：CLI > 环境变量 > forkagent.local.yml > forkagent.yml）:
  forkagent.yml                          项目主配置（修改保存后自动热更新；默认会话保留 3 天）
  prompts/*.md                           多套 Markdown System Prompt 预设（新建即自动发现）`);
}

async function main(): Promise<void> {
  const args = parseArgs(Bun.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  const config = loadConfig({
    model: args.model,
    fastModel: args.fastModel,
    prompt: args.promptProfile,
    theme: args.theme,
    configPath: args.configPath,
  });

  // 应用终端主题（支持内置 / ~/.forkagent/themes/ / 项目 themes/）
  try {
    setActiveTheme(loadTheme(config.cwd, config.themeName));
  } catch (err) {
    console.warn(
      `[主题警告] ${err instanceof Error ? err.message : String(err)}，已回退默认主题。`,
    );
  }

  if (args.showVersion) {
    const info = await getCurrentVersionInfo();
    const gitPart = info.isGitRepo
      ? ` (${info.commit ?? "unknown"} @ ${info.branch ?? "detached"}${info.latestTag ? ` · ${info.latestTag}` : ""})`
      : "";
    console.log(`ForkAgent v${info.version}${gitPart} | Bun ${Bun.version}`);
    return;
  }

  if (args.initMode) {
    await runInitWizard({ cwd: process.cwd() });
    return;
  }

  if (args.upgradeAction) {
    const githubRepo = config.updateGithubRepo;
    if (args.upgradeAction === "check") {
      const res = await checkForUpdates({ githubRepo });
      if (res.error) {
        console.error(`检查更新失败: ${res.error}`);
        process.exit(1);
      }
      if (!res.hasUpdate) {
        console.log(
          `✓ 当前已是最新版本 (v${res.currentVersion}${res.currentCommit ? ` @ ${res.currentCommit}` : ""}${res.aheadCount > 0 ? `，本地领先远端 ${res.aheadCount} 个提交` : ""})`,
        );
      } else if (res.mode === "github" || res.mode === "release") {
        console.log(
          `⬆ GitHub 发现新版本: ${res.latestVersion}（当前 v${res.currentVersion}）`,
        );
        if (res.releaseUrl) console.log(`  Release: ${res.releaseUrl}`);
        if (res.assetName) console.log(`  本机产物: ${res.assetName}`);
        for (const c of res.commits) console.log(`  - ${c}`);
        console.log("\n运行 `bun start -- --upgrade` 立即升级。");
      } else {
        console.log(
          `⬆ 发现更新：落后远端 ${res.behindCount} 个提交 (${res.currentCommit ?? "?"} → ${res.latestCommit ?? "latest"})`,
        );
        for (const c of res.commits) console.log(`  - ${c}`);
        console.log("\n运行 `bun start -- --upgrade` 立即升级（本地有未提交改动可加 `--stash`）。");
      }
      return;
    }
    if (args.upgradeAction === "rollback") {
      const res = await rollbackUpgrade();
      if (!res.ok) {
        console.error(`回退失败: ${res.message}`);
        process.exit(1);
      }
      console.log(`✓ ${res.message}`);
      return;
    }
    const res = await applyUpgrade({ autoStash: args.upgradeStash, githubRepo });
    if (!res.ok) {
      console.error(`升级失败: ${res.message}`);
      process.exit(1);
    }
    console.log(`✓ ${res.message}`);
    if (res.commits && res.commits.length > 0) {
      for (const c of res.commits) console.log(`  - ${c}`);
    }
    return;
  }

  if (args.docMode) {
    const handle = startDocsServer({
      cwd: process.cwd(),
      port: args.docPort ?? args.servePort ?? 4322,
      autoOpen: !args.noOpen,
    });
    console.log(`📚 ForkAgent 文档中心已启动: ${handle.url}`);
    console.log("   实时直读本地 README.md / docs/*.md / skills / workflows（按 Ctrl+C 退出）");
    await new Promise<void>((resolve) => {
      const stop = () => {
        handle.stop();
        resolve();
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
    return;
  }

  if (args.listPatterns) {
    const pats = createDefaultPatternRegistry().list();
    console.log(`可用 Agent 执行范式 (${pats.length}):\n`);
    for (const p of pats) {
      console.log(`  ${p.icon} ${p.name.padEnd(14)} — ${p.description}`);
    }
    const wfs = discoverWorkflows(config.cwd);
    if (wfs.length > 0) {
      console.log(`\n已发现确定性工作流 (${wfs.length}，用法: --pattern workflow -p "<名称> [参数]"):\n`);
      for (const w of wfs) {
        console.log(`  ⛓ ${w.name.padEnd(14)} [${w.source}] (${w.steps.length} 节点) — ${w.description}`);
      }
    }
    return;
  }

  if (args.listThemes) {
    const themes = listThemes(config.cwd);
    console.log(`可用配色主题 (${themes.length}):\n`);
    for (const t of themes) {
      const mark = t.name === config.themeName ? "*" : " ";
      console.log(` ${mark} ${t.swatches}  ${t.name} [${t.source}] — ${t.description}`);
    }
    return;
  }

  if (args.listPrompts) {
    const profiles = listPromptProfiles(config.cwd);
    console.log(`可用 Prompt 预设 (${profiles.length}):\n`);
    for (const p of profiles) {
      const mark = p.name === config.promptName ? "*" : " ";
      console.log(` ${mark} ${p.name} — ${p.summary} (${p.filePath})`);
    }
    return;
  }

  if (args.listSkills) {
    console.log(`已发现 Skills (${config.skills.length}):\n`);
    for (const s of config.skills) {
      console.log(`  - ${s.name} [${s.source}] — ${s.description}`);
      console.log(`    ${s.filePath}`);
    }
    return;
  }

  const sessionsDir = join(config.cwd, ".forkagent", "sessions");
  const plansDir = join(config.cwd, ".forkagent", "plans");
  const goalsDir = join(config.cwd, ".forkagent", "goals");
  // 启动时自动清理超过保留天数（默认 3 天）的过期会话与过期/已拒绝 Plan/Goal 方案，并开启后台定时清理器（unref 不阻塞退出）
  SessionTree.pruneExpired(sessionsDir, config.sessionRetentionDays);
  pruneExpiredPlans(plansDir, config.planRetentionDays);
  pruneExpiredGoals(goalsDir);
  startPlanCleanupTimer(plansDir, config.planRetentionDays);

  if (args.completionsShell) {
    console.log(renderZshCompletionScript("forkagent"));
    return;
  }

  if (args.completeSessions) {
    const list = SessionTree.listSessions(sessionsDir);
    for (const s of list) {
      const desc = `${s.title} (${formatRelativeTime(s.updatedAt)}, ${s.nodeCount}节点)`.replace(
        /:/g,
        " ",
      );
      console.log(`${s.sessionId}:${desc}`);
    }
    return;
  }

  if (args.listSessions) {
    const list = SessionTree.listSessions(sessionsDir);
    if (list.length === 0) {
      console.log(`暂无历史会话（自动保留 ${config.sessionRetentionDays} 天）。`);
      return;
    }
    console.log(
      `历史会话 (${list.length}，自动保留 ${config.sessionRetentionDays} 天) — 目录: ${sessionsDir}\n`,
    );
    for (const s of list) {
      console.log(
        `  ${s.sessionId}  ${s.title}  (${formatRelativeTime(s.updatedAt)}, nodes=${s.nodeCount}, branches=${s.branchCount})`,
      );
    }
    return;
  }

  const client = createLLMClientFromConfig(config);

  if (args.listModels) {
    const models = await client.listModels();
    console.log(`Endpoint: ${config.baseUrl} (${models.length} 个模型)\n`);
    for (const m of models) {
      const mark = m.id === config.model ? "*" : " ";
      const label = m.label ? ` — ${m.label}` : "";
      console.log(` ${mark} ${m.id}${label}`);
    }
    return;
  }

  const tools = createBuiltinRegistry();
  const hooks = new HookManager();
  const patterns = createDefaultPatternRegistry();
  const snapshots = new SnapshotManager({ cwd: config.cwd });
  setActiveSnapshotManager(snapshots);
  snapshots.pruneExpired();
  snapshots.startCleanupTimer();
  const customHooks = await discoverCustomHooks(config.cwd);
  const disabledHookSet = new Set(
    config.disabledHooks.map((n) => n.toLowerCase()),
  );
  for (const h of customHooks) {
    hooks.use({ ...h, enabled: !disabledHookSet.has(h.name.toLowerCase()) });
  }

  // 启动 Mini-Cordis 插件内核：按 requires 拓扑顺序挂载内置护栏 + 自动发现的 plugins/*.ts
  const plugins = new PluginKernel({
    cwd: config.cwd,
    tools,
    hooks,
    patterns,
    pluginConfigs: config.pluginConfigs,
    select: async (req) => {
      let chosenId: string | undefined;
      let isCustom = false;
      const status = await runCommandSelector({
        title: req.title,
        items: req.items,
        allowCustom: req.allowCustom,
        searchable: req.searchable,
        onSelect: (sel) => {
          chosenId = sel.id;
          isCustom = sel.isCustom;
        },
      });
      return status === "selected" && chosenId
        ? { cancelled: false, id: chosenId, isCustom }
        : { cancelled: true };
    },
  });
  const allPlugins = [
    createCoreGuardrailsPlugin(config.disabledHooks),
    createMemoryPlugin(),
    createMcpPlugin(config.mcpServers),
    createSubagentPlugin({
      client,
      model: config.model,
      fastModel: config.fastModel,
      tools,
      hooks,
      customProfiles: config.subagents,
    }),
    ...(await discoverPlugins(config.cwd)),
  ];
  const mountErrors = await plugins.registerAll(
    allPlugins,
    config.disabledPlugins,
  );
  for (const e of mountErrors) {
    console.error(`[Plugin:${e.name}] 启动挂载失败（已原子回滚）: ${e.error}`);
  }

  // Stage 7: 无头 stdio JSON-RPC 2.0 模式（stdout 严格仅输出协议帧）
  if (args.rpcMode) {
    const engine = new RpcEngine({
      client,
      config,
      tools,
      hooks,
      plugins,
      sessionsDir,
      patterns,
      snapshots,
      initialPattern: args.pattern,
    });
    const onStop = () => {
      engine.abort();
      void plugins.disposeAll().finally(() => process.exit(0));
    };
    process.on("SIGINT", onStop);
    process.on("SIGTERM", onStop);
    try {
      await startStdioRpcServer({ engine });
    } finally {
      await plugins.disposeAll();
    }
    return;
  }

  // Stage 7: HTTP/SSE + JSON-RPC + 零构建内嵌 Web UI 模式
  if (args.serveMode) {
    const engine = new RpcEngine({
      client,
      config,
      tools,
      hooks,
      plugins,
      sessionsDir,
      patterns,
      snapshots,
      initialPattern: args.pattern,
    });
    const handle = startHttpRpcServer({
      engine,
      port: args.servePort ?? 4321,
      token: args.serveToken ?? process.env.FORKAGENT_RPC_TOKEN,
    });
    console.log(
      `🚀 ForkAgent Headless Server 已启动: ${handle.url}\n` +
        `   Web UI:   ${handle.url}/\n` +
        `   SSE Chat: POST ${handle.url}/api/chat\n` +
        `   JSON-RPC: POST ${handle.url}/rpc\n` +
        `   按 Ctrl+C 优雅停止服务。`,
    );
    await new Promise<void>((resolve) => {
      const shutdown = () => {
        engine.abort();
        handle.stop();
        void plugins.disposeAll().finally(() => resolve());
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    return;
  }

  if (args.printPrompt !== null) {
    if (!args.printPrompt.trim()) {
      console.error("错误: -p / --print 需要提供提示词内容。");
      process.exit(1);
    }
    if (!config.llmConfigured && args.pattern !== "workflow") {
      console.error(
        `⚠ 尚未配置大模型（${config.llmMissingReason ?? "未配置"}）。\n` +
          `  方式 1（推荐）：运行 \`forkagent --init\` 快速生成隔离的全局配置 (~/.forkagent/config.yml)\n` +
          `  方式 2（环境变量）：设置 LLM_BASE_URL、LLM_API_KEY、LLM_MODEL（或使用 -m <model>）`,
      );
      await plugins.disposeAll();
      process.exit(1);
    }

    let userContent = args.printPrompt;
    const inlineMentions = extractInlineSkillMentions(
      args.printPrompt,
      config.skills,
    );
    if (inlineMentions.length > 0) {
      console.log(
        `\x1b[2m⚡ [行内挂载技能] ${inlineMentions.map((s) => s.name).join(", ")}\x1b[0m`,
      );
      userContent = formatAssembledSkillsForTurn(
        inlineMentions,
        args.printPrompt,
      );
    } else if (
      shouldUseSkillRouter(
        config.skills.length,
        config.skillRouterMode,
        config.skillRouterThreshold,
      )
    ) {
      const routed = await routeSkillsWithFastModel({
        client,
        fastModel: config.fastModel,
        skills: config.skills,
        userQuery: args.printPrompt,
        maxSelected: config.skillMaxSelected,
      });
      if (routed.selected.length > 0) {
        console.log(
          `\x1b[2m🧠 [小脑装配技能] ${routed.selected.map((s) => s.name).join(", ")} (${routed.durationMs}ms)\x1b[0m`,
        );
        userContent = formatAssembledSkillsForTurn(
          routed.selected,
          args.printPrompt,
        );
      }
    }

    let selectedPattern = args.pattern ? patterns.get(args.pattern) : undefined;
    if (args.pattern && !selectedPattern) {
      console.error(
        `错误: 未找到执行范式 "${args.pattern}"，可用: ${patterns
          .list()
          .map((p) => p.name)
          .join(" | ")}`,
      );
      await plugins.disposeAll();
      process.exit(1);
    }
    if (args.mode) {
      hooks.use(
        createPermissionHook({
          getMode: () => args.mode!,
          askApproval: async () => "allow_once",
        }),
      );
    }

    try {
      await runAgentTurn({
        client,
        model: config.model,
        fastModel: config.fastModel,
        messages: [
          { role: "system", content: config.systemPrompt },
          { role: "user", content: userContent },
        ],
        tools,
        hooks,
        cwd: config.cwd,
        maxSteps: config.maxSteps,
        pattern: selectedPattern,
        patternArgs:
          selectedPattern?.name === "workflow" ? args.printPrompt : undefined,
      });
    } finally {
      await plugins.disposeAll();
    }
    return;
  }

  let session: SessionTree;
  if (args.sessionTarget) {
    if (args.sessionTarget === true) {
      const list = SessionTree.listSessions(sessionsDir);
      if (list.length === 0) {
        console.error(
          `暂无可恢复的历史会话（自动保留最近 ${config.sessionRetentionDays} 天）。`,
        );
        process.exit(1);
      }
      const picked = await pickSessionInteractively(list);
      if (!picked) {
        return;
      }
      session = SessionTree.load(picked.filePath);
    } else {
      const found = SessionTree.findSession(sessionsDir, args.sessionTarget);
      if (!found) {
        console.error(
          `未找到可恢复的会话: ${args.sessionTarget}（用 -s 不带参数可上下键选择，或用 --sessions 查看列表）。`,
        );
        process.exit(1);
      }
      session = SessionTree.load(found.filePath);
    }
  } else {
    session = SessionTree.create(sessionsDir, config.cwd);
  }

  await startRepl({
    client,
    config,
    tools,
    hooks,
    patterns,
    snapshots,
    plugins,
    customHooks,
    session,
    sessionsDir,
    debugMode: args.debugMode,
    initialPattern: args.pattern,
    initialMode: args.mode,
    reloadOverrides: {
      configPath: args.configPath,
      prompt: args.promptProfile,
      theme: args.theme,
    },
  });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
