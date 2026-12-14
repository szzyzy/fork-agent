import {
  discoverCustomHooks,
  HookManager,
  type ContextHook,
} from "../agent/hooks.ts";
import {
  createDefaultPatternRegistry,
  type PatternRegistry,
} from "../agent/patterns/registry.ts";
import { BudgetGuard } from "../agent/budget-guard.ts";
import { loadModelCapabilitiesCache } from "../config/preferences.ts";
import { createPermissionHook } from "../agent/permission.ts";
import {
  executeRoutedTurnStream,
  prepareRoutedTurn,
} from "../agent/routed-turn.ts";
import { TraceRecorder } from "../agent/trace.ts";
import {
  extractInlineSkillMentions,
  formatAssembledSkillsForTurn,
  routeSkillsWithFastModel,
  shouldUseSkillRouter,
} from "../agent/skill-router.ts";
import { createLLMClientFromConfig, type AppConfig } from "../config.ts";
import type { LLMClient } from "../llm/types.ts";
import { createCoreGuardrailsPlugin } from "../plugin/builtin-plugins.ts";
import { discoverPlugins, PluginKernel } from "../plugin/kernel.ts";
import { createMcpPlugin } from "../plugin/mcp-plugin.ts";
import { createMemoryPlugin } from "../plugin/memory-plugin.ts";
import { createSubagentPlugin } from "../plugin/subagent-plugin.ts";
import { RpcEngine } from "../rpc/engine.ts";
import { startHttpRpcServer } from "../rpc/http-server.ts";
import { startStdioRpcServer } from "../rpc/stdio-server.ts";
import { SessionTree } from "../session/tree.ts";
import {
  setActiveSnapshotManager,
  SnapshotManager,
} from "../snapshot/manager.ts";
import { createBuiltinRegistry } from "../tools/builtin.ts";
import type { ToolRegistry } from "../tools/types.ts";
import type { CliArgs } from "./args.ts";
import { pruneWorkspaceArtifacts } from "./entry-commands.ts";
import { runAgentTurn, startRepl } from "./repl.ts";
import { runCommandSelector } from "./selector-engine.ts";
import { pickSessionInteractively } from "./session-picker.ts";

export interface BootstrappedRuntime {
  config: AppConfig;
  client: LLMClient;
  tools: ToolRegistry;
  hooks: HookManager;
  patterns: PatternRegistry;
  snapshots: SnapshotManager;
  plugins: PluginKernel;
  customHooks: ContextHook[];
  sessionsDir: string;
}

/**
 * 统一装配 ForkAgent 完整运行时（工具、Hook、范式、快照、Mini-Cordis 插件内核）
 */
export async function bootstrapRuntime(
  config: AppConfig,
): Promise<BootstrappedRuntime> {
  const sessionsDir = pruneWorkspaceArtifacts(config);
  const client = createLLMClientFromConfig(config);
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

  const allPlugins = [
    createCoreGuardrailsPlugin(config.disabledHooks),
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

  return {
    config,
    client,
    tools,
    hooks,
    patterns,
    snapshots,
    plugins,
    customHooks,
    sessionsDir,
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
  });
  const onStop = () => {
    engine.abort();
    void rt.plugins.disposeAll().finally(() => process.exit(0));
  };
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);
  try {
    await startStdioRpcServer({ engine });
  } finally {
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
      void rt.plugins.disposeAll().finally(() => resolve());
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

async function runPrintMode(
  args: CliArgs,
  rt: BootstrappedRuntime,
): Promise<void> {
  const prompt = args.printPrompt ?? "";
  if (!prompt.trim()) {
    console.error("错误: -p / --print 需要提供提示词内容。");
    process.exit(1);
  }
  if (!rt.config.llmConfigured && args.pattern !== "workflow") {
    console.error(
      `⚠ 尚未配置大模型（${rt.config.llmMissingReason ?? "未配置"}）。\n` +
        `  方式 1（推荐）：运行 \`forkagent --init\` 快速生成隔离的全局配置 (~/.forkagent/config.yml)\n` +
        `  方式 2（环境变量）：设置 LLM_BASE_URL、LLM_API_KEY、LLM_MODEL（或使用 -m <model>）`,
    );
    await rt.plugins.disposeAll();
    process.exit(1);
  }

  let userContent = prompt;
  const inlineMentions = extractInlineSkillMentions(prompt, rt.config.skills);
  if (inlineMentions.length > 0) {
    console.log(
      `\x1b[2m⚡ [行内挂载技能] ${inlineMentions.map((s) => s.name).join(", ")}\x1b[0m`,
    );
    userContent = formatAssembledSkillsForTurn(inlineMentions, prompt);
  } else if (
    shouldUseSkillRouter(
      rt.config.skills.length,
      rt.config.skillRouterMode,
      rt.config.skillRouterThreshold,
    )
  ) {
    const routed = await routeSkillsWithFastModel({
      client: rt.client,
      fastModel: rt.config.fastModel,
      skills: rt.config.skills,
      userQuery: prompt,
      maxSelected: rt.config.skillMaxSelected,
    });
    if (routed.selected.length > 0) {
      console.log(
        `\x1b[2m🧠 [小脑装配技能] ${routed.selected.map((s) => s.name).join(", ")} (${routed.durationMs}ms)\x1b[0m`,
      );
      userContent = formatAssembledSkillsForTurn(routed.selected, prompt);
    }
  }

  const selectedPattern = args.pattern
    ? rt.patterns.get(args.pattern)
    : undefined;
  if (args.pattern && !selectedPattern) {
    console.error(
      `错误: 未找到执行范式 "${args.pattern}"，可用: ${rt.patterns
        .list()
        .map((p) => p.name)
        .join(" | ")}`,
    );
    await rt.plugins.disposeAll();
    process.exit(1);
  }
  if (args.mode) {
    rt.hooks.use(
      createPermissionHook({
        getMode: () => args.mode!,
        askApproval: async () => "allow_once",
      }),
    );
  }

  try {
    const tracesDir = join(rt.config.cwd, ".forkagent", "traces");
    const budgetGuard = new BudgetGuard(
      tracesDir,
      rt.config.budget,
      rt.config.pricing,
    );
    const modelCapabilities = loadModelCapabilitiesCache();
    const preparedRoute = await prepareRoutedTurn({
      userQuery: prompt,
      client: rt.client,
      mainModel: rt.config.model,
      fastModel: rt.config.fastModel,
      routing: rt.config.routing,
      reasoningEffort: rt.config.reasoningEffort,
      modelReasoning: rt.config.modelReasoning,
      modelCapabilities,
      budgetGuard,
      tools: rt.tools,
    });
    if (preparedRoute.decision.blocked) {
      console.error(
        `[预算熔断] ${preparedRoute.decision.blockReason ?? "已达到每日费用预算上限"}`,
      );
      process.exitCode = 1;
      return;
    }

    const messages: Array<{ role: "system" | "user"; content: string }> = [
      { role: "system", content: rt.config.systemPrompt },
      { role: "user", content: userContent },
    ];
    const tracer = new TraceRecorder(
      `oneshot-${Date.now()}`,
      tracesDir,
      rt.config.pricing,
    );
    tracer.startTurn({
      model: preparedRoute.decision.model,
      pattern: selectedPattern?.name ?? "react",
      lane: preparedRoute.decision.lane,
      readonly: preparedRoute.decision.readonly,
      routerFallback: preparedRoute.decision.routerFallback,
      degraded: preparedRoute.decision.degraded,
      toolCount: preparedRoute.turnTools.list().length,
    });
    const routedStream = executeRoutedTurnStream({
      client: rt.client,
      prepared: preparedRoute,
      mainModel: rt.config.model,
      fastModel: rt.config.fastModel,
      routing: rt.config.routing,
      reasoningEffort: rt.config.reasoningEffort,
      modelReasoning: rt.config.modelReasoning,
      modelCapabilities,
      messages,
      fullTools: rt.tools,
      cwd: rt.config.cwd,
      maxTurnTokens: rt.config.budget.maxTokensPerTurn,
      hooks: rt.hooks,
      pattern: selectedPattern,
      patternArgs: selectedPattern?.name === "workflow" ? prompt : undefined,
      trace: tracer,
      pricingOverrides: rt.config.pricing,
    });

    await runAgentTurn({
      client: rt.client,
      model: preparedRoute.decision.model,
      fastModel: rt.config.fastModel,
      messages,
      tools: preparedRoute.turnTools,
      hooks: rt.hooks,
      cwd: rt.config.cwd,
      maxSteps: preparedRoute.decision.maxSteps,
      maxTurnTokens: rt.config.budget.maxTokensPerTurn,
      reasoningEffort: preparedRoute.decision.reasoningEffort,
      lane: preparedRoute.decision.lane,
      pricingOverrides: rt.config.pricing,
      pattern: selectedPattern,
      patternArgs: selectedPattern?.name === "workflow" ? prompt : undefined,
      eventStream: routedStream,
      trace: tracer,
    });
  } finally {
    await rt.plugins.disposeAll();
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
      process.exit(1);
    }
    const picked = await pickSessionInteractively(list);
    if (!picked) return;
    session = SessionTree.load(picked.filePath);
  } else if (typeof args.sessionTarget === "string") {
    const found = SessionTree.findSession(rt.sessionsDir, args.sessionTarget);
    if (!found) {
      console.error(
        `未找到可恢复的会话: ${args.sessionTarget}（用 -s 不带参数可上下键选择，或用 --sessions 查看列表）。`,
      );
      process.exit(1);
      return;
    }
    session = SessionTree.load(found.filePath);
  } else {
    session = SessionTree.create(rt.sessionsDir, rt.config.cwd);
  }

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
      theme: args.theme,
    },
  });
}

const MODE_RUNNERS: Array<{
  match: (args: CliArgs) => boolean;
  run: (args: CliArgs, rt: BootstrappedRuntime) => Promise<void>;
}> = [
  { match: (a) => a.rpcMode, run: runRpcMode },
  { match: (a) => a.serveMode, run: runServeMode },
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
