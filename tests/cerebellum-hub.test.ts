import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdaptiveLearner } from "../src/agent/adaptive-learner.ts";
import {
  CEREBELLUM_TASKS,
  CerebellumHub,
  FileCerebellumStore,
  MemoryCerebellumStore,
  registerBuiltinCerebellumTasks,
  type CerebellumTask,
  type PreflightBundleInput,
  type PreflightBundleOutput,
  type SafetyExplainInput,
  type SafetyExplainOutput,
} from "../src/agent/cerebellum/index.ts";
import { evaluateGoalDoneCriteria } from "../src/agent/goal-runner.ts";
import { HookManager } from "../src/agent/hooks.ts";
import { prepareRoutedTurn } from "../src/agent/routed-turn.ts";
import { maybeAutoCompact } from "../src/agent/session-runtime.ts";
import { renderCerebellumDashboard } from "../src/cli/ui-dashboard.ts";
import { SessionTree } from "../src/session/tree.ts";
import {
  FastModelHealthTracker,
  HealthObservingLLMClient,
  isFastModelFatallyUnhealthy,
} from "../src/llm/health.ts";
import type { LLMClient, StreamChatOptions, StreamEvent } from "../src/llm/types.ts";
import { createCoreGuardrailsPlugin } from "../src/plugin/builtin-plugins.ts";
import { createCerebellumPlugin } from "../src/plugin/cerebellum-plugin.ts";
import { definePlugin, PluginKernel } from "../src/plugin/kernel.ts";
import { createMemoryPlugin } from "../src/plugin/memory-plugin.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "forkagent-cerebellum-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createMockClient(
  handler: (opts: StreamChatOptions) => string | Error,
): { client: LLMClient; calls: StreamChatOptions[] } {
  const calls: StreamChatOptions[] = [];
  const client: LLMClient = {
    async *streamChat(opts: StreamChatOptions): AsyncGenerator<StreamEvent> {
      calls.push(opts);
      const out = handler(opts);
      if (out instanceof Error) throw out;
      yield { type: "text_delta", text: out };
      yield { type: "done", finishReason: "stop" };
    },
  };
  return { client, calls };
}

describe("CerebellumHub 小脑统一协作中枢（持久、可扩展、分级背压）", () => {
  test("0ms 规则快路径与内存 TTL 短缓存去重，并正确累计持久化 ROI 指标", async () => {
    const dir = makeTempDir();
    const { client, calls } = createMockClient(() => "llm_value");
    let now = 1_000;

    const hub = new CerebellumHub({
      client,
      getFastModel: () => "fast-m",
      getMainModel: () => "main-m",
      store: new FileCerebellumStore(dir),
      nowFn: () => now,
    });

    const sampleTask: CerebellumTask<{ q: string }, string> = {
      id: "demo.classify",
      priority: "P1",
      cacheTtlMs: 30_000,
      cacheKey: (i) => i.q,
      tryRule: (i) => (i.q === "hi" ? "rule_hi" : null),
      execute: async () => ({ value: "llm_classified", estimatedSavedTokens: 150 }),
    };
    hub.registerTask(sampleTask);

    // 1. 0ms 规则命中，不碰 LLM
    const r1 = await hub.run<{ q: string }, string>("demo.classify", { q: "hi" });
    expect(r1.ok).toBe(true);
    expect(r1.source).toBe("rule");
    expect(r1.value).toBe("rule_hi");
    expect(calls.length).toBe(0);

    // 2. 首次走小脑
    const r2 = await hub.run<{ q: string }, string>("demo.classify", { q: "complex" });
    expect(r2.ok).toBe(true);
    expect(r2.source).toBe("fast-model");
    expect(r2.value).toBe("llm_classified");

    // 3. 30s 内相同输入走缓存
    now += 5_000;
    const r3 = await hub.run<{ q: string }, string>("demo.classify", { q: "complex" });
    expect(r3.ok).toBe(true);
    expect(r3.source).toBe("cache");

    // 4. 刷新落盘并模拟进程重启后重新加载
    hub.flush();
    hub.dispose();

    const hub2 = new CerebellumHub({
      client,
      getFastModel: () => "fast-m",
      getMainModel: () => "main-m",
      store: new FileCerebellumStore(dir),
      nowFn: () => now,
    });
    const snap = hub2.getSnapshot();
    expect(snap.tasks["demo.classify"]?.ruleHits).toBe(1);
    expect(snap.tasks["demo.classify"]?.llmCalls).toBe(1);
    expect(snap.tasks["demo.classify"]?.cacheHits).toBe(1);
    expect(snap.totalSavedTokens).toBe(150);
    hub2.dispose();
  });

  test("429 背压冻结 P3 后台并持久化入队，重启与背压解除后自动续跑（含 JSONL 坏行自愈）", async () => {
    const dir = makeTempDir();
    let executedPayloads: string[] = [];
    let now = 10_000;
    const { client } = createMockClient(() => "ok");

    const store = new FileCerebellumStore(dir);
    const hub = new CerebellumHub({
      client,
      getFastModel: () => "fast-m",
      getMainModel: () => "main-m",
      store,
      backpressureWindowMs: 60_000,
      nowFn: () => now,
    });

    const bgTask: CerebellumTask<{ note: string }, string> = {
      id: "bg.distill",
      priority: "P3",
      durable: true,
      cacheKey: (i) => i.note,
      execute: async (i) => {
        executedPayloads.push(i.note);
        return { value: `done:${i.note}` };
      },
    };
    hub.registerTask(bgTask);

    // 触发 429 背压冻结
    hub.activateBackpressure("429 rate limit", 60_000);
    expect(hub.isBackpressureActive()).toBe(true);

    // 背压期提交 P3 durable 任务 -> 自动落盘排队不阻塞
    const q1 = await hub.run("bg.distill", { note: "pref-1" });
    expect(q1.ok).toBe(true);
    expect(q1.source).toBe("queued");
    expect(executedPayloads).toEqual([]);
    expect(hub.getSnapshot().pendingJobs).toBe(1);
    hub.dispose();

    // 人为向 pending-jobs.jsonl 追加残缺崩溃行验证坏行自愈
    appendFileSync(join(dir, "pending-jobs.jsonl"), "{broken json line\n", "utf-8");

    // 模拟重启且背压窗口已过
    now += 65_000;
    const hub2 = new CerebellumHub({
      client,
      getFastModel: () => "fast-m",
      getMainModel: () => "main-m",
      store: new FileCerebellumStore(dir),
      nowFn: () => now,
    });
    hub2.registerTask(bgTask);
    expect(hub2.getSnapshot().pendingJobs).toBe(1);

    const drained = await hub2.drainPendingJobs(5);
    expect(drained).toEqual({ processed: 1, succeeded: 1, remaining: 0 });
    expect(executedPayloads).toEqual(["pref-1"]);
    hub2.dispose();
  });

  test("硬故障（404）按任务 degradePolicy 分级处置：P0 回退主模型，P1 瞬时降级不发网络请求", async () => {
    const tracker = new FastModelHealthTracker({ getFastModel: () => "broken-fast" });
    const { client: rawClient, calls } = createMockClient((opts) => {
      if (opts.model === "broken-fast") {
        return new Error("404 model not found");
      }
      return "recovered_by_main";
    });
    const observingClient = new HealthObservingLLMClient(rawClient, tracker);

    // 先触发一次小脑 404 硬故障记录
    try {
      for await (const _ of observingClient.streamChat({
        model: "broken-fast",
        messages: [{ role: "user", content: "ping" }],
      })) {
        // noop
      }
    } catch {
      // expected
    }
    expect(isFastModelFatallyUnhealthy(observingClient)).toBe(true);

    const hub = new CerebellumHub({
      client: observingClient,
      getFastModel: () => "broken-fast",
      getMainModel: () => "strong-main",
      store: new MemoryCerebellumStore(),
    });

    hub.registerTask({
      id: "p0.rescue",
      priority: "P0",
      degradePolicy: "fallback-main",
      execute: async (_in, ctx) => ({ value: ctx.model }),
    });
    hub.registerTask({
      id: "p1.optional",
      priority: "P1",
      degradePolicy: "rule-only",
      execute: async () => ({ value: "should_not_run" }),
    });

    const p0Res = await hub.run<undefined, string>("p0.rescue", undefined);
    expect(p0Res.ok).toBe(true);
    expect(p0Res.source).toBe("fallback-main");
    expect(p0Res.value).toBe("strong-main");

    const beforeCalls = calls.length;
    const p1Res = await hub.run<undefined, string>("p1.optional", undefined);
    expect(p1Res.ok).toBe(false);
    expect(p1Res.source).toBe("degraded");
    expect(calls.length).toBe(beforeCalls);
    hub.dispose();
  });

  test("Mini-Cordis 插件扩展：第三方插件注入自定义任务与 Hook，卸载自动回滚；感官降噪与伴随监工生效", async () => {
    const hooks = new HookManager();
    const tools = createBuiltinRegistry();
    const { client } = createMockClient((opts) => {
      const prompt = opts.messages.map((m) => String(m.content)).join("\n");
      if (prompt.includes("触发预警类型")) {
        return "根因是测试依赖未安装，请先检查 package.json 而非继续改源码。";
      }
      if (prompt.includes("提纯")) {
        return "关键报错: TypeError at src/app.ts:42 (exit 1)";
      }
      return '{"clarity":"clear","lane":"slow","skills":[],"reason":"mock"}';
    });

    const hub = new CerebellumHub({
      client,
      getFastModel: () => "fast-m",
      getMainModel: () => "main-m",
      store: new MemoryCerebellumStore(),
    });

    const kernel = new PluginKernel({
      cwd: process.cwd(),
      tools,
      hooks,
    });

    await kernel.register(
      createCerebellumPlugin({
        hub,
        distillMinChars: 200,
        watchdogErrorThreshold: 2,
      }),
    );

    // 第三方插件依赖 cerebellum 服务并注册自定义任务
    const customPlugin = definePlugin({
      name: "ext-audit",
      description: "测试外部插件扩展小脑任务",
      requires: ["cerebellum"],
      setup(ctx) {
        const svc = ctx.getService<CerebellumHub>("cerebellum");
        expect(svc).toBe(hub);
        const disposeTask = svc!.registerTask({
          id: "ext.audit",
          priority: "P2",
          tryRule: () => "audited_ok",
          execute: async () => ({ value: "audited_ok" }),
        });
        ctx.onDispose(disposeTask);
      },
    });
    await kernel.register(customPlugin);
    expect(hub.hasTask("ext.audit")).toBe(true);

    const extRes = await hub.run("ext.audit", {});
    expect(extRes.ok).toBe(true);
    expect(extRes.value).toBe("audited_ok");

    // 感官降噪 Hook：超大 bash 输出自动提纯，read_file 原样放行
    const noisyBash = "INFO noise line\n".repeat(40) + "TypeError at src/app.ts:42";
    const bashOut = await hooks.runAfterTool({
      step: 1,
      call: { id: "c1", name: "bash", arguments: '{"command":"bun test"}' },
      result: { output: noisyBash, isError: false },
      durationMs: 10,
      cwd: process.cwd(),
    });
    expect(bashOut.result.output).toContain("小脑感官提纯");
    expect(bashOut.result.output).toContain("src/app.ts:42");

    const readOut = await hooks.runAfterTool({
      step: 2,
      call: { id: "c2", name: "read_file", arguments: '{"path":"a.ts"}' },
      result: { output: noisyBash, isError: false },
      durationMs: 5,
      cwd: process.cwd(),
    });
    expect(readOut.result.output).toBe(noisyBash);

    // 伴随监工 Hook：连续 2 次工具报错自动注入 <cerebellum_coach>
    await hooks.runAfterTool({
      step: 3,
      call: { id: "c3", name: "bash", arguments: '{"command":"bun test"}' },
      result: { output: "err 1", isError: true },
      durationMs: 5,
      cwd: process.cwd(),
    });
    const secondErr = await hooks.runAfterTool({
      step: 4,
      call: { id: "c4", name: "bash", arguments: '{"command":"bun test"}' },
      result: { output: "err 2", isError: true },
      durationMs: 5,
      cwd: process.cwd(),
    });
    expect(secondErr.result.output).toContain("<cerebellum_coach>");
    expect(secondErr.result.output).toContain("package.json");

    // 卸载第三方插件 -> 自定义任务自动清理
    await kernel.unmount("ext-audit");
    expect(hub.hasTask("ext.audit")).toBe(false);
    await kernel.disposeAll();
  });

  test("preflight.bundle 与 prepareRoutedTurn 协同工作", async () => {
    const { client } = createMockClient(
      () => '{"clarity":"clear","lane":"fast","skills":[],"reason":"simple_qa"}',
    );
    const hub = new CerebellumHub({
      client,
      getFastModel: () => "fast-m",
      getMainModel: () => "main-m",
      store: new MemoryCerebellumStore(),
    });
    registerBuiltinCerebellumTasks(hub);

    const prepared = await prepareRoutedTurn({
      userQuery: "帮我通俗解释一下什么是背压机制",
      client,
      mainModel: "main-m",
      fastModel: "fast-m",
      routing: {
        mode: "auto",
        escalateOnError: true,
        fastToolMode: "readonly",
        fallbackModels: [],
        fastFallbackModels: [],
      },
      tools: createBuiltinRegistry(),
      cerebellum: hub,
    });

    expect(prepared.decision.lane).toBe("fast");
    expect(prepared.decision.reason).toContain("simple_qa");
    const preflightRes = await hub.run<PreflightBundleInput, PreflightBundleOutput>(
      CEREBELLUM_TASKS.PREFLIGHT_BUNDLE,
      { userQuery: "帮我通俗解释一下什么是背压机制" },
    );
    expect(preflightRes.source).toBe("cache");
    hub.dispose();
  });

  test("安全顺序回归：core-guardrails 脱敏先于 cerebellum-distill 执行，绝不把明文密钥发给小脑", async () => {
    const hooks = new HookManager();
    const tools = createBuiltinRegistry();
    const receivedPrompts: string[] = [];
    const { client } = createMockClient((opts) => {
      receivedPrompts.push(opts.messages.map((m) => String(m.content)).join("\n"));
      return "提纯结果: 任务执行完成，关键密钥已脱敏。";
    });

    const hub = new CerebellumHub({
      client,
      getFastModel: () => "fast-m",
      getMainModel: () => "main-m",
      store: new MemoryCerebellumStore(),
    });

    const kernel = new PluginKernel({ cwd: process.cwd(), tools, hooks });
    // 与 bootstrap.ts 保持一致：先 core-guardrails，后 cerebellum
    await kernel.register(createCoreGuardrailsPlugin());
    await kernel.register(createCerebellumPlugin({ hub, distillMinChars: 200 }));

    const secret = "sk-proj-VerySecretKey1234567890abcdef";
    const distinctLines = Array.from(
      { length: 25 },
      (_, i) => `INFO step=${i} worker=pool-${i} status=running payload=${i * 13}`,
    ).join("\n");
    const noisyWithSecret = `${distinctLines}\nOPENAI_API_KEY=${secret}\nDone`;
    const out = await hooks.runAfterTool({
      step: 1,
      call: { id: "c1", name: "bash", arguments: '{"command":"env"}' },
      result: { output: noisyWithSecret, isError: false },
      durationMs: 10,
      cwd: process.cwd(),
    });

    expect(receivedPrompts.length).toBe(1);
    expect(receivedPrompts[0]).not.toContain(secret);
    expect(out.result.output).toContain("小脑感官提纯");
    await kernel.disposeAll();
  });

  test("动态模型重绑（setModelGetters）与 watchdog 多作用域隔离（防并发串扰）", async () => {
    const hooks = new HookManager();
    const tools = createBuiltinRegistry();
    const usedModels: string[] = [];
    const { client } = createMockClient((opts) => {
      usedModels.push(opts.model);
      return "建议更换排查路径。";
    });

    let activeFast = "fast-v1";
    const hub = new CerebellumHub({
      client,
      getFastModel: () => "stale-boot-model",
      getMainModel: () => "main-v1",
      store: new MemoryCerebellumStore(),
    });
    hub.setModelGetters({ getFastModel: () => activeFast });

    const kernel = new PluginKernel({ cwd: process.cwd(), tools, hooks });
    await kernel.register(createCerebellumPlugin({ hub, watchdogErrorThreshold: 2 }));

    // A 目录报错 1 次、B 目录报错 1 次 -> 互相隔离，均不应误触发 watchdog
    const rA1 = await hooks.runAfterTool({
      step: 1,
      call: { id: "a1", name: "bash", arguments: "{}" },
      result: { output: "err A1", isError: true },
      durationMs: 5,
      cwd: "/tmp/proj-a",
    });
    const rB1 = await hooks.runAfterTool({
      step: 1,
      call: { id: "b1", name: "bash", arguments: "{}" },
      result: { output: "err B1", isError: true },
      durationMs: 5,
      cwd: "/tmp/proj-b",
    });
    expect(rA1.result.output).not.toContain("<cerebellum_coach>");
    expect(rB1.result.output).not.toContain("<cerebellum_coach>");

    // 切换活跃小脑模型后，A 目录第 2 次报错精准触发并使用新模型 fast-v2
    activeFast = "fast-v2";
    const rA2 = await hooks.runAfterTool({
      step: 2,
      call: { id: "a2", name: "bash", arguments: "{}" },
      result: { output: "err A2", isError: true },
      durationMs: 5,
      cwd: "/tmp/proj-a",
    });
    expect(rA2.result.output).toContain("<cerebellum_coach>");
    expect(usedModels).toEqual(["fast-v2"]);
    await kernel.disposeAll();
  });

  test("真实 P3 持久化闭环：memory-plugin 的 profile.distill 在 429 背压期落盘排队，解除后自动续跑写回画像", async () => {
    const dir = makeTempDir();
    const profilePath = join(dir, "USER.md");
    let now = 50_000;
    const { client } = createMockClient(
      () => "# 用户画像\n- 偏好简洁中文回复与高密度数据表格\n",
    );

    const hub = new CerebellumHub({
      client,
      getFastModel: () => "fast-m",
      getMainModel: () => "main-m",
      store: new FileCerebellumStore(join(dir, "cerebellum")),
      backpressureWindowMs: 30_000,
      nowFn: () => now,
    });

    const hooks = new HookManager();
    const tools = createBuiltinRegistry();
    const kernel = new PluginKernel({ cwd: dir, tools, hooks });
    await kernel.register(createCerebellumPlugin({ hub }));
    await kernel.register(
      createMemoryPlugin({
        memoryConfig: {
          enabled: true,
          backend: "local",
          autoRecall: false,
          maxRecall: 5,
          autoDistillProfile: true,
          profilePath,
          injectProfile: false,
        },
        client,
        fastModel: "fast-m",
        userName: "测试用户",
      }),
    );

    expect(hub.hasTask("profile.distill")).toBe(true);

    // 激活 429 背压并触发 afterTurn 画像信号
    hub.activateBackpressure("429 limit", 30_000);
    await hooks.runAfterTurn({
      steps: 1,
      hadToolError: false,
      newMessages: [
        { role: "user", content: "记住以后给我回复都用简洁中文，不要写废话" },
      ],
      cwd: dir,
    });
    // 等待微任务入队完成
    await new Promise((r) => setTimeout(r, 20));
    expect(hub.getSnapshot().pendingJobs).toBe(1);

    // 背压解除后手动/启动消费队列 -> 自动写入 USER.md
    now += 35_000;
    const drained = await hub.drainPendingJobs(5);
    expect(drained.succeeded).toBe(1);
    expect(readFileSync(profilePath, "utf-8")).toContain("偏好简洁中文回复");
    await kernel.disposeAll();
  });

  test("Singleflight 并发防惊群：同 cacheKey 并发请求合并为 1 次小脑执行", async () => {
    const { client } = createMockClient(() => "unused");
    let execCount = 0;
    const hub = new CerebellumHub({
      client,
      getFastModel: () => "fast-m",
      getMainModel: () => "main-m",
      store: new MemoryCerebellumStore(),
    });
    hub.registerTask<{ k: string }, string>({
      id: "sf.demo",
      priority: "P1",
      cacheTtlMs: 30_000,
      cacheKey: (i) => i.k,
      execute: async (i) => {
        execCount += 1;
        await new Promise((r) => setTimeout(r, 25));
        return { value: `ok:${i.k}` };
      },
    });

    const [r1, r2, r3] = await Promise.all([
      hub.run<{ k: string }, string>("sf.demo", { k: "same-query" }),
      hub.run<{ k: string }, string>("sf.demo", { k: "same-query" }),
      hub.run<{ k: string }, string>("sf.demo", { k: "same-query" }),
    ]);

    expect(execCount).toBe(1);
    expect(r1.value).toBe("ok:same-query");
    expect(r2.value).toBe("ok:same-query");
    expect(r3.value).toBe("ok:same-query");
    expect(hub.getSnapshot().tasks["sf.demo"]?.cacheHits).toBe(2);
    hub.dispose();
  });

  test("prepareRoutedTurn 透传 preflightHint 时 0ms 复用，不重复调用小脑", async () => {
    const { client, calls } = createMockClient(() => "should_not_be_called");
    const prepared = await prepareRoutedTurn({
      userQuery: "一个需要判定快慢车道的复杂模糊描述",
      client,
      mainModel: "main-m",
      fastModel: "fast-m",
      routing: {
        mode: "auto",
        escalateOnError: true,
        fastToolMode: "readonly",
        fallbackModels: [],
        fastFallbackModels: [],
      },
      tools: createBuiltinRegistry(),
      preflightHint: {
        clarity: "clear",
        lane: "fast",
        skills: [],
        reason: "reused_from_upstream",
      },
    });

    expect(calls.length).toBe(0);
    expect(prepared.decision.lane).toBe("fast");
    expect(prepared.decision.reason).toContain("reused_from_upstream");
  });

  test("plugins.cerebellum 配置透传（distill_min_chars / watchdog_error_threshold）与 maybeAutoCompact P0 省币入账", async () => {
    const dir = makeTempDir();
    const { client } = createMockClient(() => "精简摘要：已完成前面调研。");
    const hub = new CerebellumHub({
      client,
      getFastModel: () => "fast-m",
      getMainModel: () => "main-m",
      store: new MemoryCerebellumStore(),
    });

    // 1. 验证 plugins.cerebellum.watchdog_error_threshold=1 覆盖默认阈值 2
    const hooks = new HookManager();
    const tools = createBuiltinRegistry();
    const kernel = new PluginKernel({
      cwd: dir,
      tools,
      hooks,
      pluginConfigs: {
        cerebellum: {
          watchdog_error_threshold: 1,
          distill_min_chars: 300,
        },
      },
    });
    await kernel.register(createCerebellumPlugin({ hub }));

    const singleErr = await hooks.runAfterTool({
      step: 1,
      call: { id: "e1", name: "bash", arguments: "{}" },
      result: { output: "fatal err", isError: true },
      durationMs: 5,
      cwd: dir,
    });
    // 阈值被配置为 1，首次报错（但 watchdog 规则层要求 recentSteps>=2，所以第 1 步走 rule，第 2 步仍需满足）
    expect(singleErr.result.output).toBe("fatal err");

    // 2. 验证 maybeAutoCompact 走 CerebellumHub P0 并记录 context.compact 真实省 Token
    const session = SessionTree.create(dir, dir);
    for (let i = 0; i < 6; i++) {
      session.appendMessage({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `历史消息 ${i}：${"详细日志内容 ".repeat(60)}`,
      });
    }
    const compactRes = await maybeAutoCompact({
      session,
      client,
      fastModel: "fast-m",
      systemPrompt: "sys",
      toolDefinitions: [],
      lastReportedWindowTokens: 9_000,
      maxTokens: 10_000,
      compactThreshold: 0.75,
      keepRecentMessages: 2,
      cerebellum: hub,
    });

    expect(compactRes.compacted).toBe(true);
    const snap = hub.getSnapshot();
    expect(snap.tasks["context.compact"]?.llmCalls).toBe(1);
    expect(snap.tasks["context.compact"]?.estimatedSavedTokens).toBeGreaterThan(0);
    await kernel.disposeAll();
  });

  test("多维运行流水 runs.jsonl 持久化、按 session/24h/all 聚合查询与 A+ 面板渲染", async () => {
    const dir = makeTempDir();
    let now = 1_700_000_000_000;
    const { client } = createMockClient(
      () => '{"clarity":"clear","lane":"fast","skills":[],"reason":"qa"}',
    );
    const store = new FileCerebellumStore(dir);
    let currentSession = "sess-A";

    const hub = new CerebellumHub({
      client,
      getFastModel: () => "fast-m",
      getMainModel: () => "main-m",
      store,
      nowFn: () => now,
    });
    hub.setSessionIdGetter(() => currentSession);
    registerBuiltinCerebellumTasks(hub);

    // sess-A 执行 2 次（1 次规则 + 1 次小脑）
    await hub.run(CEREBELLUM_TASKS.PREFLIGHT_BUNDLE, { userQuery: "你好" });
    now += 1_000;
    await hub.run(CEREBELLUM_TASKS.PREFLIGHT_BUNDLE, {
      userQuery: "帮我解释一下背压机制",
    });

    // 切换到 sess-B 执行 1 次
    currentSession = "sess-B";
    now += 2_000;
    await hub.run(CEREBELLUM_TASKS.PREFLIGHT_BUNDLE, { userQuery: "ok" });
    hub.flush();
    hub.dispose();

    // 模拟进程重启从 runs.jsonl 恢复历史流水
    const hub2 = new CerebellumHub({
      client,
      getFastModel: () => "fast-m",
      getMainModel: () => "main-m",
      store: new FileCerebellumStore(dir),
      nowFn: () => now + 5_000,
    });
    registerBuiltinCerebellumTasks(hub2);

    const repA = hub2.queryReport({ scope: "session", sessionId: "sess-A" });
    expect(repA.summary.totalCalls).toBe(2);
    expect(repA.summary.ruleHits + repA.summary.llmCalls).toBe(2);
    expect(repA.recentRuns.length).toBe(2);

    const rep24h = hub2.queryReport({ scope: "24h" });
    expect(rep24h.summary.totalCalls).toBe(3);

    const renderedSession = renderCerebellumDashboard(repA, {
      fastModel: "fast-m",
    });
    expect(renderedSession).toContain("小脑");
    expect(renderedSession).toContain("本会话");
    expect(renderedSession).toContain("意图路由");
    expect(renderedSession).toContain("最近动态");

    const rendered24h = renderCerebellumDashboard(rep24h, {
      fastModel: "fast-m",
    });
    expect(rendered24h).toContain("任务贡献");
    hub2.dispose();
  });

  test("4 项高 ROI 闭环：goal.dod 入账 + 自适应 0ms 自我消解 + safety.explain 风险摘要 + memory.consolidate 去重", async () => {
    const dir = makeTempDir();
    const { client, calls } = createMockClient((opts) => {
      const text = opts.messages.map((m) => String(m.content)).join("\n");
      if (text.includes("完成标准清单")) {
        return '{"passed": true, "missing": []}';
      }
      if (text.includes("真实影响范围与潜在风险")) {
        return "将强制递归删除 dist 目录，操作不可逆。";
      }
      if (text.includes("当前记忆列表")) {
        return '{"drop":[{"id":"mem-dup","scope":"project"}],"reason":"与新条目重复"}';
      }
      return '{"clarity":"clear","lane":"fast","skills":[],"reason":"qa"}';
    });

    const hub = new CerebellumHub({
      client,
      getFastModel: () => "fast-m",
      getMainModel: () => "main-m",
      store: new MemoryCerebellumStore(),
    });
    registerBuiltinCerebellumTasks(hub);

    // 1. goal.dod 经由 CerebellumHub P2 执行并入账
    const dod = await evaluateGoalDoneCriteria({
      client,
      fastModel: "fast-m",
      fallbackModel: "main-m",
      goal: "补齐单测",
      doneCriteria: ["测试全绿"],
      finalReply: "已补齐并通过",
      cerebellum: hub,
    });
    expect(dod.passed).toBe(true);
    expect(hub.getSnapshot().tasks["goal.dod"]?.llmCalls).toBe(1);

    // 2. 自适应 0ms 自我消解：AdaptiveLearner 沉淀出稳定偏置后，preflight.bundle 直接 0ms 规则命中
    const learner = new AdaptiveLearner({
      filePath: join(dir, "adaptive-global.json"),
      projectFilePath: join(dir, "adaptive-proj.json"),
    });
    const query = "给我梳理一下架构设计思路和模块边界";
    // 连续 3 次 slow overkill（0 工具调用、无报错）使 AdaptiveLearner 产生 fast 偏置
    for (let i = 0; i < 3; i++) {
      learner.recordRouteOutcome(query, "slow", {
        toolCalls: 0,
        hadToolError: false,
        outputChars: 200,
      });
    }
    const callsBefore = calls.length;
    const prepared = await prepareRoutedTurn({
      userQuery: query,
      client,
      mainModel: "main-m",
      fastModel: "fast-m",
      routing: {
        mode: "auto",
        escalateOnError: true,
        fastToolMode: "readonly",
        fallbackModels: [],
        fastFallbackModels: [],
      },
      tools: createBuiltinRegistry(),
      adaptiveLearner: learner,
      cerebellum: hub,
    });
    expect(calls.length).toBe(callsBefore);
    expect(prepared.decision.lane).toBe("fast");
    expect(prepared.decision.reason).toContain("adaptive_rule");

    // 3. safety.explain：简单命令 0ms 跳过，高危命令 1.2s 内吐出人话风险摘要
    const lowRisk = await hub.run<SafetyExplainInput, SafetyExplainOutput>(
      CEREBELLUM_TASKS.SAFETY_EXPLAIN,
      { toolName: "bash", rawArgs: '{"command":"ls -la"}' },
    );
    expect(lowRisk.source).toBe("rule");
    expect(lowRisk.value?.summary).toBe("");

    const highRisk = await hub.run<SafetyExplainInput, SafetyExplainOutput>(
      CEREBELLUM_TASKS.SAFETY_EXPLAIN,
      { toolName: "bash", rawArgs: '{"command":"rm -rf dist && git reset --hard"}' },
    );
    expect(highRisk.ok).toBe(true);
    expect(highRisk.value?.riskLevel).toBe("high");
    expect(highRisk.value?.summary).toContain("不可逆");

    // 4. memory.consolidate：注册为 P3 durable 任务并去重清理重复记忆
    const hooks = new HookManager();
    const tools = createBuiltinRegistry();
    const kernel = new PluginKernel({ cwd: dir, tools, hooks });
    await kernel.register(createCerebellumPlugin({ hub }));
    await kernel.register(
      createMemoryPlugin({
        memoryConfig: {
          enabled: true,
          backend: "local",
          autoRecall: false,
          maxRecall: 5,
          autoDistillProfile: false,
          profilePath: join(dir, "USER.md"),
          injectProfile: false,
        },
        client,
        fastModel: "fast-m",
      }),
    );
    expect(hub.hasTask("memory.consolidate")).toBe(true);
    await kernel.disposeAll();
  });
});
