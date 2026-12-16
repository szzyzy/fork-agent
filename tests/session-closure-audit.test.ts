import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetGuard, DEFAULT_BUDGET_CONFIG } from "../src/agent/budget-guard.ts";
import { HookManager } from "../src/agent/hooks.ts";
import { createDefaultPatternRegistry } from "../src/agent/patterns/registry.ts";
import { DEFAULT_ROUTING_CONFIG } from "../src/agent/model-router.ts";
import { summarizeTrace } from "../src/agent/trace.ts";
import { evaluateGoalDoneCriteria } from "../src/agent/goal-runner.ts";
import { distillProfileWithFastModel } from "../src/agent/profile-distiller.ts";
import { computeSlashCompletions } from "../src/cli/commands.ts";
import { runDoctorChecks } from "../src/cli/doctor.ts";
import { runHeadlessPrintMode } from "../src/cli/headless.ts";
import { CopyBuffer } from "../src/cli/markdown.ts";
import { handleReplGoalCommand } from "../src/cli/repl-goal.ts";
import { buildSlashCommandContext } from "../src/cli/repl-slash-bridge.ts";
import { ReplSessionState } from "../src/cli/repl-state.ts";
import { executeReplUserTurn } from "../src/cli/repl-turn-pipeline.ts";
import type { AppConfig } from "../src/config.ts";
import { EMBEDDED_FILES } from "../src/embedded-assets.ts";
import {
  FastModelHealthTracker,
  HealthObservingLLMClient,
} from "../src/llm/health.ts";
import type { ChatRequest, LLMClient, StreamChunk } from "../src/llm/types.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { createMemoryPlugin } from "../src/plugin/memory-plugin.ts";
import { RpcEngine } from "../src/rpc/engine.ts";
import { startHttpRpcServer } from "../src/rpc/http-server.ts";
import { WEB_UI_HTML } from "../src/rpc/web-ui.ts";
import { SessionTree } from "../src/session/tree.ts";
import { SnapshotManager } from "../src/snapshot/manager.ts";
import { createBatchReadTool } from "../src/tools/batch-read.ts";
import { createWebSearchTool } from "../src/tools/web-search.ts";
import { ToolRegistry } from "../src/tools/types.ts";

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), "forkagent-closure-"));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

function createMockConfig(cwd: string, overrides?: Partial<AppConfig>): AppConfig {
  return {
    apiKey: "sk-test",
    baseUrl: "http://127.0.0.1:9999/v1",
    clientName: "ForkAgent",
    model: "base-brain",
    fastModel: "base-fast",
    llmConfigured: true,
    llmSource: "test",
    providers: {},
    defaultProvider: "default",
    cwd,
    maxSteps: 8,
    systemPrompt: "BASE_SYSTEM\n\n<user_profile>\n- 偏好中文\n</user_profile>",
    promptName: "coding",
    promptTemplateFile: join(process.cwd(), "prompts", "coding.md"),
    agentsMdFiles: [],
    skills: [],
    userProfileBlock: "<user_profile>\n- 偏好中文\n</user_profile>",
    skillRouterMode: "off",
    intentGateMode: "auto",
    reasoningEffort: "auto",
    modelReasoning: { "base-brain": "low" },
    routing: { ...DEFAULT_ROUTING_CONFIG, mode: "off" },
    budget: { ...DEFAULT_BUDGET_CONFIG },
    pricing: {},
    skillRouterThreshold: 5,
    skillMaxSelected: 2,
    disabledSkills: [],
    sessionRetentionDays: 3,
    planRetentionDays: 3,
    contextMaxTokens: 64000,
    contextCompactThreshold: 0.75,
    contextKeepRecent: 6,
    disabledHooks: [],
    disabledPlugins: [],
    pluginConfigs: {},
    mcpServers: {},
    subagents: {},
    memory: {
      provider: "sqlite",
      mcpServer: "shared-memory",
      profilePath: join(cwd, "USER.md"),
      autoDistill: false,
      maxInject: 10,
    },
    themeName: "tokyo-night",
    userName: "you",
    configFiles: [],
    ...overrides,
  };
}

function createFakeClient(
  onRequest?: (req: ChatRequest) => void,
): LLMClient {
  return {
    async *streamChat(req: ChatRequest): AsyncGenerator<StreamChunk> {
      onRequest?.(req);
      yield { type: "text_delta", text: "ok-reply" };
      yield {
        type: "usage",
        usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
      };
      yield { type: "done", finishReason: "stop" };
    },
  };
}

describe("本地改动核查与三端闭环验证", () => {
  test("1. ReplSessionState 合并 session.reasoningOverrides 并同步启动期 Subagent 运行时", async () => {
    const dir = makeTmpDir();
    const sessionsDir = join(dir, "sessions");
    const session = SessionTree.create(sessionsDir, dir);
    session.setModelOverrides({ model: "session-brain", fastModel: "session-fast" });
    session.setReasoningOverride("session-brain", "xhigh");

    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const plugins = new PluginKernel({ cwd: dir, tools, hooks });
    let syncedPayload: { model: string; fastModel: string } | null = null;
    await plugins.register({
      name: "mock-subagent",
      setup(ctx) {
        ctx.provide("subagent", {
          updateRuntimeLLM: (p: { model: string; fastModel: string }) => {
            syncedPayload = { model: p.model, fastModel: p.fastModel };
          },
        });
      },
    });

    const state = new ReplSessionState({
      client: createFakeClient(),
      config: createMockConfig(dir),
      tools,
      hooks,
      plugins,
      session,
      sessionsDir,
      snapshots: new SnapshotManager({ cwd: dir }),
    });

    // 构造期即同步 Subagent 使用会话还原后的大小脑
    expect(syncedPayload).toEqual({
      model: "session-brain",
      fastModel: "session-fast",
    });
    // /think -s 的会话级思考覆盖必须出现在 getEffectiveModelReasoning() 中供推理管线消费
    expect(state.getEffectiveModelReasoning()["session-brain"]).toBe("xhigh");
    expect(state.getEffectiveModelReasoning()["base-brain"]).toBe("low");
    state.dispose();
  });

  test("2. 全局/项目级 /model 切换后执行 /new 不会回退到启动旧模型", () => {
    const dir = makeTmpDir();
    const sessionsDir = join(dir, "sessions");
    const session = SessionTree.create(sessionsDir, dir);
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const plugins = new PluginKernel({ cwd: dir, tools, hooks });

    const state = new ReplSessionState({
      client: createFakeClient(),
      config: createMockConfig(dir),
      tools,
      hooks,
      plugins,
      session,
      sessionsDir,
      snapshots: new SnapshotManager({ cwd: dir }),
      reloadOverrides: { model: "cli-override-model" },
    });

    const slashCtx = buildSlashCommandContext(state);
    // 模拟 /model persisted-brain（非 -s 持久化切换）
    slashCtx.setModel("persisted-brain", true);
    slashCtx.setFastModel("persisted-fast", true);

    expect(state.currentModel).toBe("persisted-brain");
    expect(state.config.model).toBe("persisted-brain");
    expect(state.opts.reloadOverrides?.model).toBeUndefined();

    // 开启新会话（/new）应继承新持久化模型而非回退 base-brain
    const fresh = SessionTree.create(sessionsDir, dir);
    state.switchSession(fresh);
    expect(state.currentModel).toBe("persisted-brain");
    expect(state.currentFastModel).toBe("persisted-fast");
    state.dispose();
  });

  test("3. /prompt 热切换与会话还原均保留 ~/.forkagent/USER.md 用户画像块", () => {
    const dir = makeTmpDir();
    const sessionsDir = join(dir, "sessions");
    const session = SessionTree.create(sessionsDir, dir);
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const plugins = new PluginKernel({ cwd: dir, tools, hooks });

    const state = new ReplSessionState({
      client: createFakeClient(),
      config: createMockConfig(dir),
      tools,
      hooks,
      plugins,
      session,
      sessionsDir,
      snapshots: new SnapshotManager({ cwd: dir }),
    });

    const slashCtx = buildSlashCommandContext(state);
    slashCtx.switchPrompt("review");
    expect(state.config.promptName).toBe("review");
    expect(state.config.systemPrompt).toContain("<user_profile>");
    expect(state.config.systemPrompt).toContain("偏好中文");

    // 重新从磁盘加载并恢复该会话时也保留 userProfileBlock
    const reloaded = SessionTree.load(session.filePath);
    const fresh = SessionTree.create(sessionsDir, dir);
    state.switchSession(fresh);
    expect(state.config.promptName).toBe("coding");

    state.switchSession(reloaded);
    expect(state.config.promptName).toBe("review");
    expect(state.config.systemPrompt).toContain("<user_profile>");
    state.dispose();
  });

  test("4. /think 行内补全动态对齐当前模型真实支持档位并置顶当前项", () => {
    const res = computeSlashCompletions("/think ", {
      getPromptProfiles: () => [],
      getSkills: () => [],
      getCachedModels: () => [],
      getCurrentReasoning: () => "xhigh",
      getModelReasoningLevels: () => ["high", "xhigh"],
    });

    const values = res.candidates.map((c) => c.value);
    expect(values).toEqual(["xhigh", "auto", "high"]);
    expect(res.candidates[0]?.isCurrent).toBe(true);
    expect(res.candidates[0]?.desc).toContain("✓ 当前");
    expect(values).not.toContain("none");
    expect(values).not.toContain("medium");
  });

  test("5. RpcEngine 闭环会话级 model/prompt/reasoning 持久化、隔离与还原", async () => {
    const dir = makeTmpDir();
    const sessionsDir = join(dir, "sessions");
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const plugins = new PluginKernel({ cwd: dir, tools, hooks });

    const engine = new RpcEngine({
      client: createFakeClient(),
      config: createMockConfig(dir),
      tools,
      hooks,
      plugins,
      sessionsDir,
      patterns: createDefaultPatternRegistry(),
      snapshots: new SnapshotManager({ cwd: dir }),
    });

    const s1 = engine.getCurrentSession();
    s1.appendMessage({ role: "user", content: "hello s1" });

    await engine.dispatch({
      id: 1,
      method: "agent.setModel",
      params: { model: "rpc-custom-brain" },
    });
    await engine.dispatch({
      id: 2,
      method: "agent.setPrompt",
      params: { prompt: "research" },
    });
    await engine.dispatch({
      id: 3,
      method: "agent.setReasoning",
      params: { level: "high", scope: "session" },
    });

    // 切换到新会话：应隔离回退默认配置
    await engine.dispatch({ id: 4, method: "session.create" });
    const infoNew = engine.getInfo();
    expect(infoNew.model).toBe("base-brain");
    expect(infoNew.promptProfile).toBe("coding");
    expect(infoNew.reasoningEffort).toBe("low");

    // 切回 s1：应自动还原 s1 专属配置
    await engine.dispatch({
      id: 5,
      method: "session.switch",
      params: { sessionId: s1.sessionId },
    });
    const infoRestored = engine.getInfo();
    expect(infoRestored.model).toBe("rpc-custom-brain");
    expect(infoRestored.promptProfile).toBe("research");
    expect(infoRestored.reasoningEffort).toBe("high");
  });

  test("6. Headless -p -s <sessionId> 续聊历史会话并还原会话级模型/思考覆盖", async () => {
    const dir = makeTmpDir();
    const sessionsDir = join(dir, "sessions");
    const existing = SessionTree.create(sessionsDir, dir, "续聊测试");
    existing.appendMessage({ role: "user", content: "第一轮问题" });
    existing.appendMessage({ role: "assistant", content: "第一轮回答" });
    existing.setModelOverrides({ model: "session-headless-model" });
    existing.setReasoningOverride("session-headless-model", "high");

    const captured: ChatRequest[] = [];
    const client = createFakeClient((req) => captured.push(req));
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const plugins = new PluginKernel({ cwd: dir, tools, hooks });
    const patterns = createDefaultPatternRegistry();
    const snapshots = new SnapshotManager({ cwd: dir });

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    };
    let res;
    try {
      res = await runHeadlessPrintMode(
        {
          printPrompt: "继续第二轮",
          sessionTarget: existing.sessionId,
          outputFormat: "json",
          listSessions: false,
          listModels: false,
          listSkills: false,
          listThemes: false,
          listPatterns: false,
          listWorkflows: false,
          doctorMode: false,
          initMode: false,
          docMode: false,
          rpcMode: false,
          serveMode: false,
          debugMode: false,
          noTheme: false,
          upgradeMode: null,
          upgradeStash: false,
          vars: {},
          showHelp: false,
        },
        {
          config: createMockConfig(dir),
          client,
          tools,
          hooks,
          patterns,
          snapshots,
          plugins,
          customHooks: [],
          sessionsDir,
        },
        { stdinText: "" },
      );
    } finally {
      console.log = origLog;
    }

    if (!res) {
      throw new Error(`headless returned null, logs=${logs.join("\n")}`);
    }
    expect(res.ok).toBe(true);
    expect(res?.sessionId).toBe(existing.sessionId);
    expect(res?.model).toBe("session-headless-model");
    expect(captured.length).toBe(1);
    expect(captured[0]!.model).toBe("session-headless-model");
    expect(captured[0]!.messages.some((m) => m.content === "第一轮问题")).toBe(true);
    expect(captured[0]!.messages.some((m) => m.content === "继续第二轮")).toBe(true);

    // 验证新消息已落盘回原会话 JSONL
    const reloaded = SessionTree.load(existing.filePath);
    expect(reloaded.getNodeCount()).toBe(4);
  });

  test("7. /goal 接入 TraceRecorder、reasoningEffort、afterTurn Hook 与 BudgetGuard 熔断", async () => {
    const dir = makeTmpDir();
    const sessionsDir = join(dir, "sessions");
    const tracesDir = join(dir, ".forkagent", "traces");
    const session = SessionTree.create(sessionsDir, dir);
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    let afterTurnFired = 0;
    hooks.use({
      name: "test-after-turn",
      afterTurn: () => {
        afterTurnFired++;
      },
    });

    const captured: ChatRequest[] = [];
    const client: LLMClient = {
      async *streamChat(req: ChatRequest): AsyncGenerator<StreamChunk> {
        captured.push(req);
        yield { type: "text_delta", text: "任务已完成 <GOAL_DONE>" };
        yield {
          type: "usage",
          usage: { promptTokens: 100, completionTokens: 40, totalTokens: 140 },
        };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const origLog = console.log;
    console.log = () => {};
    try {
      await handleReplGoalCommand("--max-rounds 2 修复单测", {
        config: createMockConfig(dir),
        client,
        session,
        tools,
        hooks,
        copyBuffer: new CopyBuffer(),
        currentModel: "goal-brain",
        currentFastModel: "goal-fast",
        tracesDir,
        budgetGuard: new BudgetGuard(tracesDir, { ...DEFAULT_BUDGET_CONFIG }, {}),
        getReasoningEffort: () => "high",
        getLastReportedWindowTokens: () => null,
        getEffectiveContextMaxTokens: () => 64000,
        syncWindowTokensFromSession: () => {},
        getPermissionMode: () => "auto",
        unlockPlanMode: () => {},
        recordTurnUsage: () => {},
        bindTurnActivity: () => undefined,
        bindTurnUsageUpdates: () => () => {},
      });
    } finally {
      console.log = origLog;
    }

    expect(captured.length).toBe(1);
    expect(captured[0]!.reasoningEffort).toBe("high");
    expect(afterTurnFired).toBe(1);
    const traceSum = summarizeTrace(join(tracesDir, `${session.sessionId}.jsonl`));
    expect(traceSum.turns).toBe(1);
    expect(traceSum.totalPromptTokens).toBe(100);
  });

  test("8. Web UI 包含动态思考深度选择器 sel-reasoning 并绑定会话级 agent.setReasoning", () => {
    expect(WEB_UI_HTML).toContain('id="sel-reasoning"');
    expect(WEB_UI_HTML).toContain("info.reasoningLevels");
    expect(WEB_UI_HTML).toContain('callRpc("agent.setReasoning", { level: selReasoning.value, scope: "session" })');
  });

  test("9. /profile add 与 clear 即时热刷新当前会话 System Prompt，且小脑硬故障时画像蒸馏 0ms 熔断", async () => {
    const dir = makeTmpDir();
    const sessionsDir = join(dir, "sessions");
    const profilePath = join(dir, "USER.md");
    const session = SessionTree.create(sessionsDir, dir);
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const plugins = new PluginKernel({ cwd: dir, tools, hooks });

    await plugins.register(
      createMemoryPlugin({
        projectDbPath: join(dir, "proj.db"),
        globalDbPath: join(dir, "global.db"),
        memoryConfig: { provider: "sqlite", profilePath, autoDistill: false, maxInject: 5 },
        client: createFakeClient(),
        fastModel: "init-fast",
        userName: "you",
        sessionsDir,
      }),
    );

    const state = new ReplSessionState({
      client: createFakeClient(),
      config: createMockConfig(dir, {
        userProfileBlock: undefined,
        systemPrompt: "INITIAL_SYSTEM",
      }),
      tools,
      hooks,
      plugins,
      session,
      sessionsDir,
      snapshots: new SnapshotManager({ cwd: dir }),
    });

    const profileCmd = plugins.getCommand("/profile");
    expect(profileCmd).toBeDefined();

    const origLog = console.log;
    console.log = () => {};
    try {
      await profileCmd!.execute("add 我在深圳，偏好结论先行");
    } finally {
      console.log = origLog;
    }

    // 无需重启：当前会话 systemPrompt 与 userProfileBlock 已即时注入新画像
    expect(state.config.userProfileBlock).toContain("我在深圳，偏好结论先行");
    expect(state.config.systemPrompt).toContain("<user_profile>");
    expect(state.config.systemPrompt).toContain("我在深圳，偏好结论先行");

    // 清空画像后也立即从当前会话 systemPrompt 移除
    console.log = () => {};
    try {
      await profileCmd!.execute("clear");
    } finally {
      console.log = origLog;
    }
    expect(state.config.userProfileBlock).toBeUndefined();
    expect(state.config.systemPrompt).not.toContain("我在深圳，偏好结论先行");

    // 小脑硬故障时 distillProfileWithFastModel 0ms 熔断（0 次网络请求）
    let calls = 0;
    const tracker = new FastModelHealthTracker({ getFastModel: () => "dead-fast" });
    const observed = new HealthObservingLLMClient(
      createFakeClient(() => {
        calls++;
      }),
      tracker,
    );
    tracker.recordFailure(new Error("HTTP 401 unauthorized"));
    const distilled = await distillProfileWithFastModel({
      client: observed,
      fastModel: "dead-fast",
      existingProfile: "",
      conversationText: "我叫阿强，我在杭州，喜欢 TypeScript",
    });
    expect(distilled).toBeNull();
    expect(calls).toBe(0);

    state.dispose();
    await plugins.disposeAll();
  });

  test("10. RpcEngine agent.setFastModel 持久化并重置健康追踪且同步子代理/记忆插件，DoD 验收在小脑硬故障时回退主模型", async () => {
    const dir = makeTmpDir();
    const sessionsDir = join(dir, "sessions");
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const plugins = new PluginKernel({ cwd: dir, tools, hooks });
    let syncedSub: { model: string; fastModel: string } | null = null;
    await plugins.register({
      name: "mock-sub",
      setup(ctx) {
        ctx.provide("subagent", {
          updateRuntimeLLM: (p: { model: string; fastModel: string }) => {
            syncedSub = { model: p.model, fastModel: p.fastModel };
          },
        });
      },
    });

    const tracker = new FastModelHealthTracker({ getFastModel: () => "bad-fast" });
    const capturedModels: string[] = [];
    const observed = new HealthObservingLLMClient(
      {
        async *streamChat(req: ChatRequest): AsyncGenerator<StreamChunk> {
          capturedModels.push(req.model);
          yield { type: "text_delta", text: '{"passed": true, "missing": []}' };
          yield { type: "done", finishReason: "stop" };
        },
      },
      tracker,
    );
    tracker.recordFailure(new Error("HTTP 404 model bad-fast not found"));

    // DoD 验收在小脑硬故障时回退主大脑模型
    const dod = await evaluateGoalDoneCriteria({
      client: observed,
      fastModel: "bad-fast",
      fallbackModel: "healthy-brain",
      goal: "修复单测",
      doneCriteria: ["测试全绿"],
      finalReply: "已完成并运行 bun test 全绿",
    });
    expect(dod.passed).toBe(true);
    expect(capturedModels).toEqual(["healthy-brain"]);

    // RpcEngine agent.setFastModel 重置小脑健康态、写入会话并同步 subagent
    const engine = new RpcEngine({
      client: observed,
      config: createMockConfig(dir),
      tools,
      hooks,
      plugins,
      sessionsDir,
      patterns: createDefaultPatternRegistry(),
      snapshots: new SnapshotManager({ cwd: dir }),
    });
    const res = await engine.dispatch({
      id: 10,
      method: "agent.setFastModel",
      params: { fastModel: "recovered-fast" },
    });
    expect("result" in res).toBe(true);
    expect(engine.getInfo().fastModel).toBe("recovered-fast");
    expect(tracker.getSnapshot().status).toBe("healthy");
    expect(tracker.getSnapshot().model).toBe("recovered-fast");
    expect(syncedSub?.fastModel).toBe("recovered-fast");

    // 切换后新小脑若发生 404，FastModelHealthTracker 必须按新小脑名称精准追踪并上报
    expect(
      tracker.isTrackedRequest({ model: "recovered-fast", messages: [] }),
    ).toBe(true);
    expect(
      tracker.isTrackedRequest({ model: "bad-fast", messages: [] }),
    ).toBe(false);
  });

  test("11. RpcEngine 订阅 MemoryService.onProfileChange，USER.md 变更后实时刷新 System Prompt", async () => {
    const dir = makeTmpDir();
    const sessionsDir = join(dir, "sessions");
    const profilePath = join(dir, "USER.md");
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const plugins = new PluginKernel({ cwd: dir, tools, hooks });

    await plugins.register(
      createMemoryPlugin({
        projectDbPath: join(dir, "proj.db"),
        globalDbPath: join(dir, "global.db"),
        memoryConfig: { provider: "sqlite", profilePath, autoDistill: false, maxInject: 5 },
        client: createFakeClient(),
        fastModel: "base-fast",
        userName: "you",
        sessionsDir,
      }),
    );

    const capturedSystem: string[] = [];
    const engine = new RpcEngine({
      client: createFakeClient((req) => {
        const sys = req.messages.find((m) => m.role === "system");
        if (sys) capturedSystem.push(sys.content);
      }),
      config: createMockConfig(dir, {
        userProfileBlock: undefined,
        systemPrompt: "RPC_INITIAL_SYSTEM",
      }),
      tools,
      hooks,
      plugins,
      sessionsDir,
      patterns: createDefaultPatternRegistry(),
      snapshots: new SnapshotManager({ cwd: dir }),
    });

    const profileCmd = plugins.getCommand("/profile");
    const origLog = console.log;
    console.log = () => {};
    try {
      await profileCmd!.execute("add Web端偏好精简表格输出");
    } finally {
      console.log = origLog;
    }

    await engine.runPrompt({ prompt: "你好" });
    expect(capturedSystem[0]).toContain("<user_profile>");
    expect(capturedSystem[0]).toContain("Web端偏好精简表格输出");
    await plugins.disposeAll();
  });

  test("12. /doctor 正确识别 Record 形态 mcpServers、自定义 profilePath 与会话级活跃模型", () => {
    const dir = makeTmpDir();
    const customProfile = join(dir, "custom-user.md");
    writeFileSync(customProfile, "# 用户画像\n- 测试", "utf-8");
    const cfg = createMockConfig(dir, {
      mcpServers: {
        "shared-memory": { command: "bun", args: ["run", "server.ts"] },
        context7: { url: "http://127.0.0.1:8080/mcp" },
      },
      memory: {
        provider: "sqlite",
        mcpServer: "shared-memory",
        profilePath: customProfile,
        autoDistill: false,
        maxInject: 5,
      },
    });
    const report = runDoctorChecks(cfg, {
      activeModel: "session-brain-x",
      activeFastModel: "session-fast-y",
    });
    const mcpItem = report.items.find((i) => i.id === "mcp");
    const memItem = report.items.find((i) => i.id === "memory");
    const llmItem = report.items.find((i) => i.id === "llm");
    expect(mcpItem?.detail).toContain("已配置 2 个");
    expect(mcpItem?.detail).toContain("shared-memory");
    expect(memItem?.detail).toContain("USER.md=已配置");
    expect(llmItem?.detail).toContain("大脑=session-brain-x");
    expect(llmItem?.detail).toContain("小脑=session-fast-y");
  });

  test("13. 上下文超限 (context_overflow) 自动触发一次无损压缩并重试成功", async () => {
    const dir = makeTmpDir();
    const sessionsDir = join(dir, "sessions");
    const session = SessionTree.create(sessionsDir, dir);
    session.appendMessage({ role: "user", content: "历史问题 1" });
    session.appendMessage({ role: "assistant", content: "历史回答 1" });
    session.appendMessage({ role: "user", content: "历史问题 2" });
    session.appendMessage({ role: "assistant", content: "历史回答 2" });
    session.appendMessage({ role: "user", content: "历史问题 3" });
    session.appendMessage({ role: "assistant", content: "历史回答 3" });

    let mainCalls = 0;
    const client: LLMClient = {
      async *streamChat(req: ChatRequest): AsyncGenerator<StreamChunk> {
        if (req.model === "base-fast") {
          yield { type: "text_delta", text: "### 压缩摘要\n- 已完成历史 1~2" };
          yield { type: "done", finishReason: "stop" };
          return;
        }
        mainCalls++;
        if (mainCalls === 1) {
          throw new Error("HTTP 400: maximum context length exceeded");
        }
        yield { type: "text_delta", text: "自愈重试成功" };
        yield {
          type: "usage",
          usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 },
        };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const plugins = new PluginKernel({ cwd: dir, tools, hooks });
    const state = new ReplSessionState({
      client,
      config: createMockConfig(dir, { intentGateMode: "off" }),
      tools,
      hooks,
      plugins,
      session,
      sessionsDir,
      snapshots: new SnapshotManager({ cwd: dir }),
    });

    const origLog = console.log;
    const origErr = console.error;
    console.log = () => {};
    console.error = () => {};
    try {
      await executeReplUserTurn(
        { trimmed: "继续修复", userInput: "继续修复", pendingImages: [] },
        state,
      );
    } finally {
      console.log = origLog;
      console.error = origErr;
    }

    expect(mainCalls).toBe(2);
    const msgs = session.getActiveMessages("SYS");
    expect(msgs.some((m) => m.content.includes("压缩摘要"))).toBe(true);
    expect(msgs.some((m) => m.content.includes("自愈重试成功"))).toBe(true);
    state.dispose();
  });

  test("14. 单文件二进制内嵌资源门禁：prompts/themes/workflows/docs 全量覆盖无遗漏", () => {
    const repoRoot = process.cwd();
    const dirs = ["prompts", "themes", "workflows", "docs"];
    const collectFiles = (dirRel: string): string[] => {
      const result: string[] = [];
      for (const entry of readdirSync(join(repoRoot, dirRel), { withFileTypes: true })) {
        const rel = `${dirRel}/${entry.name}`;
        if (entry.isDirectory()) {
          result.push(...collectFiles(rel));
        } else {
          result.push(rel);
        }
      }
      return result;
    };
    for (const d of dirs) {
      for (const rel of collectFiles(d)) {
        expect(EMBEDDED_FILES[rel]).toBeDefined();
      }
    }
  });

  test("15. web_search & memory_search 标记 readOnly，batch_read 遇目录不崩溃整批并发读", async () => {
    const dir = makeTmpDir();
    const okFile = join(dir, "hello.txt");
    writeFileSync(okFile, "line1\nline2", "utf-8");

    expect(createWebSearchTool().readOnly).toBe(true);

    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const plugins = new PluginKernel({ cwd: dir, tools, hooks });
    await plugins.register(
      createMemoryPlugin({
        projectDbPath: join(dir, "p.db"),
        globalDbPath: join(dir, "g.db"),
      }),
    );
    expect(tools.get("memory_search")?.readOnly).toBe(true);
    await plugins.disposeAll();

    const batchTool = createBatchReadTool();
    const res = await batchTool.execute(
      { files: [{ path: dir }, { path: okFile }] },
      { cwd: dir },
    );
    expect(res.isError).toBeUndefined();
    expect(res.output).toContain("目标是目录而非文件");
    expect(res.output).toContain("1: line1");
  });

  test("16. AgentRuntime 上下文超限自动压缩重试 & HTTP /api/attachments 畸形 URL 与 Token 鉴权保护", async () => {
    const dir = makeTmpDir();
    const sessionsDir = join(dir, "sessions");
    const session = SessionTree.create(sessionsDir, dir);
    session.appendMessage({ role: "user", content: "h1" });
    session.appendMessage({ role: "assistant", content: "a1" });
    session.appendMessage({ role: "user", content: "h2" });
    session.appendMessage({ role: "assistant", content: "a2" });
    session.appendMessage({ role: "user", content: "h3" });
    session.appendMessage({ role: "assistant", content: "a3" });

    let calls = 0;
    const client: LLMClient = {
      async *streamChat(req: ChatRequest): AsyncGenerator<StreamChunk> {
        if (req.model === "base-fast") {
          yield { type: "text_delta", text: "### RPC 压缩摘要\n- h1~h2" };
          yield { type: "done", finishReason: "stop" };
          return;
        }
        calls++;
        if (calls === 1) throw new Error("context_length_exceeded");
        yield { type: "text_delta", text: "rpc-recovered" };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const plugins = new PluginKernel({ cwd: dir, tools, hooks });
    const engine = new RpcEngine({
      client,
      config: createMockConfig(dir),
      tools,
      hooks,
      plugins,
      sessionsDir,
      session,
      patterns: createDefaultPatternRegistry(),
      snapshots: new SnapshotManager({ cwd: dir }),
    });

    const turn = await engine.runPrompt({ prompt: "继续" });
    expect(calls).toBe(2);
    expect(turn.text).toBe("rpc-recovered");

    // HTTP /api/attachments 鉴权与畸形 URI 400 保护 + Web UI 携带 ?token=
    expect(WEB_UI_HTML).toContain('"?token=" + encodeURIComponent(tk)');
    const srv = startHttpRpcServer({ engine, port: 0, token: "secret-123" });
    try {
      const unauth = await fetch(`${srv.url}/api/attachments/foo.png`);
      expect(unauth.status).toBe(401);
      const badUri = await fetch(`${srv.url}/api/attachments/%ZZ?token=secret-123`);
      expect(badUri.status).toBe(400);
      const missing = await fetch(`${srv.url}/api/attachments/none.png?token=secret-123`);
      expect(missing.status).toBe(404);
    } finally {
      srv.stop();
    }
  });
});
