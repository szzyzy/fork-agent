import { getProjectDataDir } from "../paths.ts";
import {
  CerebellumHub,
  FileCerebellumStore,
  getDefaultCerebellumDir,
} from "../agent/cerebellum/index.ts";
import {
  analyzeErrorWithFastModel,
  formatErrorDiagnosisLines,
} from "../agent/error-analyzer.ts";
import {
  discoverCustomHooks,
  HookManager,
  type ContextHook,
} from "../agent/hooks.ts";
import {
  createDefaultPatternRegistry,
  type PatternRegistry,
} from "../agent/patterns/registry.ts";
import { createFilePromptCacheProfileStore } from "../config/prompt-cache-profiles.ts";
import { createLLMClientFromConfig, type AppConfig } from "../config.ts";
import {
  FastModelHealthTracker,
  HealthObservingLLMClient,
} from "../llm/health.ts";
import {
  getPromptCacheManager,
  PromptCacheManager,
  PromptCacheObservingLLMClient,
} from "../llm/prompt-cache.ts";
import type { LLMClient } from "../llm/types.ts";
import { createLogger } from "../logger.ts";

const log = createLogger("bootstrap");
import { createCoreGuardrailsPlugin } from "../plugin/builtin-plugins.ts";
import { createCerebellumPlugin } from "../plugin/cerebellum-plugin.ts";
import { discoverPlugins, PluginKernel } from "../plugin/kernel.ts";
import { createLoopToolsPlugin } from "../plugin/loop-tools-plugin.ts";
import { createLspPlugin } from "../plugin/lsp-plugin.ts";
import { createMcpPlugin } from "../plugin/mcp-plugin.ts";
import { createMemoryPlugin } from "../plugin/memory-plugin.ts";
import { createSandboxPlugin } from "../plugin/sandbox-plugin.ts";
import { createSubagentPlugin } from "../plugin/subagent-plugin.ts";
import { RpcEngine } from "../rpc/engine.ts";
import { startHttpRpcServer } from "../rpc/http-server.ts";
import { startStdioRpcServer } from "../rpc/stdio-server.ts";
import { configureDlpService } from "../security/service.ts";
import { SessionTree } from "../session/tree.ts";
import {
  setActiveSnapshotManager,
  SnapshotManager,
} from "../snapshot/manager.ts";
import { createBuiltinRegistry } from "../tools/builtin.ts";
import type { ToolRegistry } from "../tools/types.ts";
import type { CliArgs } from "./args.ts";
import { pruneWorkspaceArtifacts } from "./entry-commands.ts";
import { runHeadlessGoalMode } from "./headless-goal.ts";
import { runHeadlessPrintMode } from "./headless.ts";
import { startRepl } from "./repl.ts";
import { runCommandSelector } from "./selector-engine.ts";
import { pickSessionInteractively } from "./session-picker.ts";
import { NO_THEME_NAME } from "./theme.ts";

export interface BootstrappedRuntime {
  config: AppConfig;
  client: LLMClient;
  tools: ToolRegistry;
  hooks: HookManager;
  patterns: PatternRegistry;
  snapshots: SnapshotManager;
  plugins: PluginKernel;
  cerebellum: CerebellumHub;
  customHooks: ContextHook[];
  sessionsDir: string;
}

/**
 * 统一装配 ForkAgent 完整运行时（工具、Hook、范式、快照、Mini-Cordis 插件内核）
 */
export async function bootstrapRuntime(
  config: AppConfig,
): Promise<BootstrappedRuntime> {
  configureDlpService(config.dlp, config.cwd);
  const sessionsDir = pruneWorkspaceArtifacts(config);
  const fastHealthTracker = new FastModelHealthTracker({
    getFastModel: () => config.fastModel,
  });
  const promptCacheManager = new PromptCacheManager({
    config: config.promptCache,
    humanPaced: true,
    profileStore: createFilePromptCacheProfileStore(),
    resolveRoute: (model) => {
      const trimmed = model.trim();
      const slash = trimmed.indexOf("/");
      let providerName = config.defaultProvider;
      let bareModel = trimmed;
      if (slash > 0) {
        const prefix = trimmed.slice(0, slash).toLowerCase();
        if (config.providers[prefix]) {
          providerName = prefix;
          bareModel = trimmed.slice(slash + 1);
        }
      }
      const prov = config.providers[providerName];
      const api = prov?.api ?? "openai";
      const baseUrl = prov?.baseUrl ?? config.baseUrl;
      return {
        routeKey: `${providerName}|${api}|${baseUrl}|${bareModel}`,
        provider: providerName,
        api,
        baseUrl,
        model: bareModel,
      };
    },
  });
  const healthClient = new HealthObservingLLMClient(
    createLLMClientFromConfig(config),
    fastHealthTracker,
  );
  const client = new PromptCacheObservingLLMClient(
    healthClient,
    promptCacheManager,
  );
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

  const cerebellumCfg = config.pluginConfigs.cerebellum;
  const bpWindowMs =
    typeof cerebellumCfg?.backpressure_window_ms === "number" &&
    Number.isFinite(cerebellumCfg.backpressure_window_ms) &&
    cerebellumCfg.backpressure_window_ms >= 1_000
      ? Math.floor(cerebellumCfg.backpressure_window_ms)
      : undefined;

  const cerebellum = new CerebellumHub({
    client,
    getFastModel: () => config.fastModel,
    getMainModel: () => config.model,
    cwd: config.cwd,
    store: new FileCerebellumStore(getDefaultCerebellumDir(config.cwd)),
    ...(bpWindowMs !== undefined ? { backpressureWindowMs: bpWindowMs } : {}),
  });

  const allPlugins = [
    // core-guardrails 必须先于 cerebellum 挂载，确保 afterTool 严格按「脱敏 -> 隔离 -> 溢出落盘 -> 小脑感官提纯」顺序执行
    createCoreGuardrailsPlugin(config.disabledHooks, {
      quarantinedReader: config.quarantinedReader,
      trustedMcpServers: config.trustedMcpServers,
      client,
      fastModel: config.fastModel,
    }),
    ...(config.shellSandbox.backend !== "local"
      ? [createSandboxPlugin(config.shellSandbox)]
      : []),
    createCerebellumPlugin({
      hub: cerebellum,
      disabledHooks: config.disabledHooks,
    }),
    createMcpPlugin(config.mcpServers),
    createMemoryPlugin({
      memoryConfig: config.memory,
      client,
      fastModel: config.fastModel,
      userName: config.userName,
      sessionsDir,
    }),
    createSubagentPlugin({
      client,
      model: config.model,
      fastModel: config.fastModel,
      tools,
      hooks,
      customProfiles: config.subagents,
      tracesDir: getProjectDataDir(config.cwd, "traces"),
      pricing: config.pricing,
    }),
    createLoopToolsPlugin({
      client,
      config,
      tools,
      hooks,
      snapshots,
      sessionsDir,
    }),
    createLspPlugin(),
    ...(await discoverPlugins(config.cwd)),
  ];
  const mountErrors = await plugins.registerAll(
    allPlugins,
    config.disabledPlugins,
  );
  for (const e of mountErrors) {
    log.error(`[Plugin:${e.name}] 启动挂载失败（已原子回滚）: ${e.error}`);
  }

  // 启动后异步续跑上次退出或 429 背压遗留的 P3 持久化后台任务
  void cerebellum.drainPendingJobs(3).catch(() => {});

  return {
    config,
    client,
    tools,
    hooks,
    patterns,
    snapshots,
    plugins,
    cerebellum,
    customHooks,
    sessionsDir,
  };
}

function installDaemonCrashGuards(
  rt: BootstrappedRuntime,
  modeName: string,
): () => void {
  const onFatal = (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`[${modeName} 运行时异常已拦截，服务保持存活] ${msg}`);
    void analyzeErrorWithFastModel({
      error: err,
      stage: "uncaught",
      client: rt.client,
      fastModel: rt.config.fastModel,
      llmConfigured: rt.config.llmConfigured,
      activeModel: rt.config.model,
      contextHint: `${modeName} daemon`,
    }).then((diag) => {
      for (const line of formatErrorDiagnosisLines(diag)) {
        log.error(line);
      }
    });
  };
  process.on("uncaughtException", onFatal);
  process.on("unhandledRejection", onFatal);
  return () => {
    process.off("uncaughtException", onFatal);
    process.off("unhandledRejection", onFatal);
  };
}

async function runRpcMode(
  args: CliArgs,
  rt: BootstrappedRuntime,
): Promise<void> {
  const engine = new RpcEngine({
    client: rt.client,
    config: rt.config,
    tools: rt.tools,
    hooks: rt.hooks,
    plugins: rt.plugins,
    sessionsDir: rt.sessionsDir,
    patterns: rt.patterns,
    snapshots: rt.snapshots,
    initialPattern: args.pattern,
    initialMode: args.mode,
  });
  const uninstallGuards = installDaemonCrashGuards(rt, "RPC");
  const onStop = () => {
    engine.abort();
    process.stdin.destroy();
  };
  process.once("SIGINT", onStop);
  process.once("SIGTERM", onStop);
  try {
    await startStdioRpcServer({ engine });
  } finally {
    uninstallGuards();
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
    getPromptCacheManager(rt.client)?.dispose();
    await rt.plugins.disposeAll();
  }
}

async function runServeMode(
  args: CliArgs,
  rt: BootstrappedRuntime,
): Promise<void> {
  const engine = new RpcEngine({
    client: rt.client,
    config: rt.config,
    tools: rt.tools,
    hooks: rt.hooks,
    plugins: rt.plugins,
    sessionsDir: rt.sessionsDir,
    patterns: rt.patterns,
    snapshots: rt.snapshots,
    initialPattern: args.pattern,
    initialMode: args.mode,
  });
  const uninstallGuards = installDaemonCrashGuards(rt, "Web/HTTP");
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
  try {
    await new Promise<void>((resolve) => {
      const shutdown = () => {
        engine.abort();
        handle.stop();
        resolve();
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
  } finally {
    uninstallGuards();
    getPromptCacheManager(rt.client)?.dispose();
    await rt.plugins.disposeAll();
  }
}

async function runPrintMode(
  args: CliArgs,
  rt: BootstrappedRuntime,
): Promise<void> {
  getPromptCacheManager(rt.client)?.setHumanPaced(false);
  try {
    await runHeadlessPrintMode(args, rt);
  } finally {
    getPromptCacheManager(rt.client)?.dispose();
  }
}

async function runGoalMode(
  args: CliArgs,
  rt: BootstrappedRuntime,
): Promise<void> {
  getPromptCacheManager(rt.client)?.setHumanPaced(false);
  try {
    await runHeadlessGoalMode(args, rt);
  } finally {
    getPromptCacheManager(rt.client)?.dispose();
  }
}

async function runReplMode(
  args: CliArgs,
  rt: BootstrappedRuntime,
): Promise<void> {
  let session: SessionTree;
  if (args.sessionTarget === true) {
    const list = SessionTree.listSessions(rt.sessionsDir);
    if (list.length === 0) {
      console.error(
        `暂无可恢复的历史会话（自动保留最近 ${rt.config.sessionRetentionDays} 天）。`,
      );
      process.exitCode = 1;
      await rt.plugins.disposeAll();
      return;
    }
    const picked = await pickSessionInteractively(list);
    if (!picked) {
      await rt.plugins.disposeAll();
      return;
    }
    session = SessionTree.load(picked.filePath);
  } else if (typeof args.sessionTarget === "string") {
    const found = SessionTree.findSession(rt.sessionsDir, args.sessionTarget);
    if (!found) {
      console.error(
        `未找到可恢复的会话: ${args.sessionTarget}（用 -s 不带参数可上下键选择，或用 --sessions 查看列表）。`,
      );
      process.exitCode = 1;
      await rt.plugins.disposeAll();
      return;
    }
    session = SessionTree.load(found.filePath);
  } else {
    session = SessionTree.create(rt.sessionsDir, rt.config.cwd);
  }

  try {
    await startRepl({
      client: rt.client,
      config: rt.config,
      tools: rt.tools,
      hooks: rt.hooks,
      patterns: rt.patterns,
      snapshots: rt.snapshots,
      plugins: rt.plugins,
      customHooks: rt.customHooks,
      session,
      sessionsDir: rt.sessionsDir,
      debugMode: args.debugMode,
      initialPattern: args.pattern,
      initialMode: args.mode,
      reloadOverrides: {
        configPath: args.configPath,
        prompt: args.promptProfile,
        theme: args.noTheme ? NO_THEME_NAME : args.theme,
        model: args.model,
        fastModel: args.fastModel,
        reasoningEffort: args.reasoningEffort,
        sandbox: args.sandbox,
        sandboxNoNetwork: args.sandboxNoNetwork,
      },
    });
  } finally {
    getPromptCacheManager(rt.client)?.dispose();
  }
}

const MODE_RUNNERS: Array<{
  match: (args: CliArgs) => boolean;
  run: (args: CliArgs, rt: BootstrappedRuntime) => Promise<void>;
}> = [
  { match: (a) => a.rpcMode, run: runRpcMode },
  { match: (a) => a.serveMode, run: runServeMode },
  { match: (a) => a.goalPrompt !== null || Boolean(a.goalSpecFile), run: runGoalMode },
  { match: (a) => a.printPrompt !== null, run: runPrintMode },
  { match: () => true, run: runReplMode },
];

export async function dispatchRunMode(
  args: CliArgs,
  rt: BootstrappedRuntime,
): Promise<void> {
  const runner = MODE_RUNNERS.find((m) => m.match(args))!;
  await runner.run(args, rt);
}
