import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetGuard, DEFAULT_BUDGET_CONFIG } from "../src/agent/budget-guard.ts";
import { HookManager } from "../src/agent/hooks.ts";
import { runAgentLoop } from "../src/agent/loop.ts";
import {
  classifyByRules,
  classifyRoute,
  DEFAULT_ROUTING_CONFIG,
  resolveRouteDecision,
  shouldEscalateFastLane,
} from "../src/agent/model-router.ts";
import {
  summarizeDailyTraces,
  summarizeTrace,
  TraceRecorder,
} from "../src/agent/trace.ts";
import {
  executeRoutedTurnStream,
  prepareRoutedTurn,
} from "../src/agent/routed-turn.ts";
import { AgentRuntime } from "../src/agent/runtime.ts";
import { parseArgs } from "../src/cli/args.ts";
import { loadConfig } from "../src/config.ts";
import {
  loadUserPreferences,
  saveUserPreferences,
} from "../src/config/preferences.ts";
import { FallbackLLMClient } from "../src/llm/fallback-client.ts";
import { OpenAICompatClient } from "../src/llm/openai-client.ts";
import { estimateTokenCostUsd, formatUsd } from "../src/llm/pricing.ts";
import {
  parseReasoningEffortSetting,
  type LLMClient,
  type StreamChatOptions,
  type StreamEvent,
} from "../src/llm/types.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { RpcEngine } from "../src/rpc/engine.ts";
import { SessionTree } from "../src/session/tree.ts";
import { ToolRegistry } from "../src/tools/types.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("T0: 模型成本估算与路由 Trace 观测底座", () => {
  test("estimateTokenCostUsd 支持内置单价、provider 前缀剥离与自定义覆盖", () => {
    const costSonnet = estimateTokenCostUsd(
      "anthropic/claude-sonnet-4",
      100_000,
      10_000,
    );
    expect(costSonnet).toBeCloseTo(0.45, 5);

    const costLocal = estimateTokenCostUsd("ollama/qwen3:8b", 50_000, 5_000);
    expect(costLocal).toBe(0);

    const costCustom = estimateTokenCostUsd("my-gw/corp-fast", 1_000_000, 500_000, {
      "corp-fast": { inputPer1M: 0.2, outputPer1M: 0.8 },
    });
    expect(costCustom).toBeCloseTo(0.6, 5);
    expect(formatUsd(costCustom)).toBe("$0.600");
  });

  test("TraceRecorder 记录车道/升档/容灾/费用并支持单会话与按天聚合", () => {
    const tracesDir = makeTempDir("forkagent-trace-");
    const recorder = new TraceRecorder("sess-001", tracesDir);

    recorder.startTurn({
      model: "gpt-4o-mini",
      pattern: "react",
      lane: "fast",
      readonly: true,
      toolCount: 4,
    });
    recorder.recordEvent({ type: "text_delta", text: "ok" });
    recorder.recordEvent({
      type: "usage",
      usage: { promptTokens: 2000, completionTokens: 500, totalTokens: 2500 },
    });
    recorder.recordEvent({
      type: "done",
      steps: 1,
      finishReason: "stop",
      hitMaxSteps: false,
      stopReason: "completed",
    });

    recorder.startTurn({
      model: "claude-sonnet-4",
      pattern: "react",
      lane: "slow",
      readonly: false,
      routerFallback: true,
      toolCount: 10,
    });
    recorder.annotateTurn({ escalated: true, fallbackUsed: true });
    recorder.recordEvent({ type: "text_delta", text: "done" });
    recorder.recordEvent({
      type: "usage",
      usage: { promptTokens: 10_000, completionTokens: 2_000, totalTokens: 12_000 },
    });
    recorder.recordEvent({
      type: "done",
      steps: 2,
      finishReason: "stop",
      hitMaxSteps: false,
      stopReason: "completed",
    });

    const summary = summarizeTrace(recorder.filePath);
    expect(summary.turns).toBe(2);
    expect(summary.fastTurns).toBe(1);
    expect(summary.slowTurns).toBe(1);
    expect(summary.escalatedTurns).toBe(1);
    expect(summary.fallbackUsedTurns).toBe(1);
    expect(summary.routerFallbackTurns).toBe(1);
    expect(summary.estimatedCostUsd).toBeGreaterThan(0.05);

    const daily = summarizeDailyTraces(tracesDir);
    expect(daily.turns).toBe(2);
    expect(daily.fastTurns).toBe(1);
    expect(daily.slowTurns).toBe(1);
    expect(daily.estimatedCostUsd).toBeCloseTo(summary.estimatedCostUsd, 6);
  });
});

describe("T1 + T3: 双控路由分级、快车道工具裁剪与升档", () => {
  test("0ms 规则快路径：写操作必走 slow/readonly=false，简短只读直出 fast/readonly=true", () => {
    const rWrite = classifyByRules("帮我重构 src/agent/loop.ts 并修复测试");
    expect(rWrite?.tier).toBe("complex");
    expect(rWrite?.readonly).toBe(false);

    const rSimple = classifyByRules("解释一下什么是 SSE 流式协议？");
    expect(rSimple?.tier).toBe("simple");
    expect(rSimple?.readonly).toBe(true);

    const rAudit = classifyByRules("请做一次全面审查和架构评估");
    expect(rAudit?.tier).toBe("complex");
    expect(rAudit?.readonly).toBe(true);
  });

  test("classifyRoute：小脑正常分类 / 低置信度兜底 / 超时兜底均符合宁贵不错", async () => {
    const mockClient = (reply: string, delayMs = 0): LLMClient => ({
      async *streamChat() {
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        yield { type: "text_delta", text: reply };
        yield { type: "done", finishReason: "stop" };
      },
    });

    // 1. 正常小脑分类为 simple
    const c1 = await classifyRoute({
      userQuery: "src/config.ts 里默认上下文窗口大小是多少行配置",
      routing: DEFAULT_ROUTING_CONFIG,
      client: mockClient(
        '{"tier":"simple","readonly":true,"confidence":0.92,"reason":"单点配置查询"}',
      ),
      fastModel: "fast-m",
    });
    expect(c1.tier).toBe("simple");
    expect(c1.readonly).toBe(true);
    expect(c1.source).toBe("classifier");

    // 2. 低置信度兜底 complex
    const c2 = await classifyRoute({
      userQuery: "处理一下那个模块的问题",
      routing: DEFAULT_ROUTING_CONFIG,
      client: mockClient(
        '{"tier":"simple","readonly":true,"confidence":0.42,"reason":"不确定"}',
      ),
      fastModel: "fast-m",
    });
    expect(c2.tier).toBe("complex");
    expect(c2.source).toBe("fallback");

    // 3. 超时兜底 complex
    const c3 = await classifyRoute({
      userQuery: "整理一下当前会话状态",
      routing: { ...DEFAULT_ROUTING_CONFIG, classifierTimeoutMs: 25 },
      client: mockClient('{"tier":"simple","readonly":true,"confidence":0.99}', 120),
      fastModel: "fast-m",
    });
    expect(c3.tier).toBe("complex");
    expect(c3.source).toBe("fallback");
  });

  test("resolveRouteDecision + ToolRegistry.filter/subset：快车道 thinking=none 且裁剪写工具", () => {
    const decision = resolveRouteDecision({
      classification: {
        tier: "simple",
        readonly: true,
        confidence: 1,
        source: "rule",
        reason: "只读查询",
        durationMs: 0,
      },
      mainModel: "claude-sonnet-4",
      fastModel: "gpt-4o-mini",
      routing: DEFAULT_ROUTING_CONFIG,
    });
    expect(decision.lane).toBe("fast");
    expect(decision.model).toBe("gpt-4o-mini");
    expect(decision.reasoningEffort).toBe("none");
    expect(decision.toolFilter).toBe("readonly");
    expect(decision.fallbackModels).toContain("claude-sonnet-4");

    const reg = new ToolRegistry();
    reg.register({
      definition: { name: "read", description: "r", parameters: {} },
      readOnly: true,
      execute: async () => ({ output: "ok" }),
    });
    reg.register({
      definition: { name: "write", description: "w", parameters: {} },
      readOnly: false,
      execute: async () => ({ output: "ok" }),
    });

    const roView = reg.filter((t) => Boolean(t.readOnly));
    expect(roView.definitions().map((d) => d.name)).toEqual(["read"]);
    expect(reg.definitions().map((d) => d.name)).toEqual(["read", "write"]);

    const subView = reg.subset(["write"]);
    expect(subView.definitions().map((d) => d.name)).toEqual(["write"]);

    expect(shouldEscalateFastLane("当前只读模式无法修改文件", false)).toBe(true);
    expect(shouldEscalateFastLane("普通正常回答", false)).toBe(false);
  });
});

describe("T4 + T5: Fallback 容灾、单轮 Token 熔断与预算防抖", () => {
  test("FallbackLLMClient 首包前失败透明切备用模型，首包后不静默切换", async () => {
    const called: string[] = [];
    const fallbacks: string[] = [];

    const flakyInner: LLMClient = {
      async *streamChat(opts: StreamChatOptions): AsyncGenerator<StreamEvent> {
        called.push(opts.model);
        if (opts.model === "primary-flagship") {
          throw new Error("HTTP 503 upstream down");
        }
        yield { type: "text_delta", text: `from:${opts.model}` };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const fbClient = new FallbackLLMClient({
      inner: flakyInner,
      fallbackModels: ["backup-flagship"],
      onFallback: (info) => fallbacks.push(`${info.fromModel}->${info.toModel}`),
    });

    let out = "";
    for await (const ev of fbClient.streamChat({
      model: "primary-flagship",
      messages: [{ role: "user", content: "hi" }],
    })) {
      if (ev.type === "text_delta") out += ev.text;
    }

    expect(called).toEqual(["primary-flagship", "backup-flagship"]);
    expect(fallbacks).toEqual(["primary-flagship->backup-flagship"]);
    expect(out).toBe("from:backup-flagship");

    // 首包已吐出后报错：绝不静默切换造成半截拼接
    const midFailInner: LLMClient = {
      async *streamChat() {
        yield { type: "text_delta", text: "partial" };
        throw new Error("stream broken mid-way");
      },
    };
    const fbMid = new FallbackLLMClient({
      inner: midFailInner,
      fallbackModels: ["backup-flagship"],
    });
    let threw = false;
    try {
      for await (const _ of fbMid.streamChat({
        model: "primary-flagship",
        messages: [{ role: "user", content: "hi" }],
      })) {
        // consume
      }
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });

  test("AgentLoop 透传 reasoningEffort 并在超 maxTurnTokens 时触发 budget_exceeded 收尾", async () => {
    const receivedEfforts: Array<string | undefined> = [];
    let callCount = 0;

    const client: LLMClient = {
      async *streamChat(opts: StreamChatOptions): AsyncGenerator<StreamEvent> {
        callCount++;
        receivedEfforts.push(opts.reasoningEffort);
        if (callCount === 1) {
          yield {
            type: "tool_call_delta",
            index: 0,
            id: "c1",
            name: "read",
            argumentsDelta: "{}",
          };
          yield {
            type: "usage",
            usage: { promptTokens: 800, completionTokens: 300, totalTokens: 1100 },
          };
          yield { type: "done", finishReason: "tool_calls" };
          return;
        }
        // 第 2 次是无工具收尾调用
        yield { type: "text_delta", text: "已完成第 1 步读取，因预算上限先收尾。" };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const tools = new ToolRegistry();
    tools.register({
      definition: { name: "read", description: "read", parameters: {} },
      readOnly: true,
      execute: async () => ({ output: "file content" }),
    });

    const events: string[] = [];
    let stopReason: string | undefined;
    for await (const ev of runAgentLoop({
      client,
      model: "m1",
      messages: [{ role: "user", content: "read it" }],
      tools,
      cwd: process.cwd(),
      maxSteps: 10,
      maxTurnTokens: 1000,
      reasoningEffort: "high",
    })) {
      events.push(ev.type);
      if (ev.type === "done") stopReason = ev.stopReason;
    }

    expect(receivedEfforts[0]).toBe("high");
    expect(stopReason).toBe("budget_exceeded");
    expect(events).toContain("text_delta");
  });

  test("BudgetGuard：80% 降级 / 100% 拦截 / 5 分钟防抖锁", () => {
    const tracesDir = makeTempDir("forkagent-budget-");
    const today = "2026-12-14";
    const traceFile = join(tracesDir, "s1.jsonl");
    let fakeNow = Date.parse(`${today}T10:00:00.000Z`);

    const guard = new BudgetGuard(
      tracesDir,
      {
        ...DEFAULT_BUDGET_CONFIG,
        dailyUsd: 1.0,
        warnRatio: 0.8,
        cooldownMs: 5 * 60 * 1000,
      },
      undefined,
      () => fakeNow,
    );

    // 1. 写入 $0.85 -> 触发 degraded
    writeFileSync(
      traceFile,
      `${JSON.stringify({
        type: "turn_end",
        ts: `${today}T09:50:00.000Z`,
        sessionId: "s1",
        estimatedCostUsd: 0.85,
        steps: 1,
        durationMs: 100,
        ttftMs: 50,
        lastWindowTokens: 100,
      })}\n`,
    );
    expect(guard.evaluate(today).status).toBe("degraded");

    // 2. 即使模拟用量回落到 $0.10，但在 5 分钟防抖期内仍保持 degraded
    writeFileSync(
      traceFile,
      `${JSON.stringify({
        type: "turn_end",
        ts: `${today}T09:50:00.000Z`,
        sessionId: "s1",
        estimatedCostUsd: 0.1,
        steps: 1,
        durationMs: 100,
        ttftMs: 50,
        lastWindowTokens: 100,
      })}\n`,
    );
    fakeNow += 2 * 60 * 1000;
    expect(guard.evaluate(today).status).toBe("degraded");

    // 3. 超过 5 分钟冷却期后恢复 normal
    fakeNow += 4 * 60 * 1000;
    expect(guard.evaluate(today).status).toBe("normal");

    // 4. 达到 100% ($1.05) -> exhausted
    writeFileSync(
      traceFile,
      `${JSON.stringify({
        type: "turn_end",
        ts: `${today}T10:05:00.000Z`,
        sessionId: "s1",
        estimatedCostUsd: 1.05,
        steps: 1,
        durationMs: 100,
        ttftMs: 50,
        lastWindowTokens: 100,
      })}\n`,
    );
    expect(guard.evaluate(today).status).toBe("exhausted");
  });

  test("loadConfig 正确解析 routing / budget / pricing 配置段", () => {
    const dir = makeTempDir("forkagent-cfg-");
    writeFileSync(
      join(dir, "forkagent.yml"),
      [
        "routing:",
        "  mode: auto",
        "  fast_reasoning: none",
        "  slow_reasoning: high",
        "  fast_max_steps: 8",
        "  fallback_models: [backup-pro]",
        "  readonly_tool_trim: true",
        "budget:",
        "  daily_usd: 5.5",
        "  warn_ratio: 0.85",
        "  max_tokens_per_turn: 40000",
        "  cooldown_minutes: 10",
        "pricing:",
        "  custom-fast:",
        "    input_per_1m: 0.1",
        "    output_per_1m: 0.4",
      ].join("\n"),
    );

    const cfg = loadConfig({ cwd: dir, includeGlobal: false });
    expect(cfg.routing.mode).toBe("auto");
    expect(cfg.routing.fastMaxSteps).toBe(8);
    expect(cfg.routing.fallbackModels).toEqual(["backup-pro"]);
    expect(cfg.budget.dailyUsd).toBe(5.5);
    expect(cfg.budget.warnRatio).toBe(0.85);
    expect(cfg.budget.maxTokensPerTurn).toBe(40000);
    expect(cfg.budget.cooldownMs).toBe(10 * 60 * 1000);
    expect(cfg.pricing["custom-fast"]).toEqual({
      inputPer1M: 0.1,
      outputPer1M: 0.4,
    });
  });

  test("executeRoutedTurnStream 升档时只写 1 条 turn_end 且累计快+慢两段全部 Token 与费用", async () => {
    const tracesDir = makeTempDir("forkagent-escalate-");
    const calls: string[] = [];
    const client: LLMClient = {
      async *streamChat(opts: StreamChatOptions): AsyncGenerator<StreamEvent> {
        calls.push(opts.model);
        if (opts.model === "gpt-4o-mini") {
          yield { type: "text_delta", text: "当前只读模式无法修改文件" };
          yield {
            type: "usage",
            usage: { promptTokens: 1000, completionTokens: 200, totalTokens: 1200 },
          };
          yield { type: "done", finishReason: "stop" };
          return;
        }
        yield { type: "text_delta", text: "已用慢车道完整修改完成" };
        yield {
          type: "usage",
          usage: { promptTokens: 4000, completionTokens: 800, totalTokens: 4800 },
        };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const tools = new ToolRegistry();
    tools.register({
      definition: { name: "read", description: "r", parameters: {} },
      readOnly: true,
      execute: async () => ({ output: "ok" }),
    });
    tools.register({
      definition: { name: "write", description: "w", parameters: {} },
      readOnly: false,
      execute: async () => ({ output: "ok" }),
    });

    const prepared = await prepareRoutedTurn({
      userQuery: "看看 README.md",
      client,
      mainModel: "claude-sonnet-4",
      fastModel: "gpt-4o-mini",
      routing: DEFAULT_ROUTING_CONFIG,
      tools,
    });
    expect(prepared.decision.lane).toBe("fast");

    const tracer = new TraceRecorder("esc-sess", tracesDir);
    tracer.startTurn({
      model: prepared.decision.model,
      pattern: "react",
      lane: prepared.decision.lane,
      readonly: prepared.decision.readonly,
      toolCount: prepared.turnTools.list().length,
    });

    const messages: Array<{ role: "user" | "assistant"; content: string }> = [
      { role: "user", content: "看看 README.md" },
    ];
    let doneCount = 0;
    for await (const ev of executeRoutedTurnStream({
      client,
      prepared,
      mainModel: "claude-sonnet-4",
      fastModel: "gpt-4o-mini",
      routing: DEFAULT_ROUTING_CONFIG,
      messages,
      fullTools: tools,
      cwd: process.cwd(),
      trace: tracer,
    })) {
      if (ev.type === "done") doneCount++;
    }

    expect(calls).toEqual(["gpt-4o-mini", "claude-sonnet-4"]);
    expect(doneCount).toBe(1);

    const summary = summarizeTrace(tracer.filePath);
    expect(summary.turns).toBe(1);
    expect(summary.escalatedTurns).toBe(1);
    // 快车道(1000+200) + 慢车道(4000+800) 全部入账不丢账
    expect(summary.totalPromptTokens).toBe(5000);
    expect(summary.totalCompletionTokens).toBe(1000);
    const expectedCost =
      estimateTokenCostUsd("gpt-4o-mini", 1000, 200) +
      estimateTokenCostUsd("claude-sonnet-4", 4000, 800);
    expect(summary.estimatedCostUsd).toBeCloseTo(expectedCost, 5);
  });

  test("OpenAICompatClient 遇 400 不支持 reasoning_effort 时自动剥离重试并缓存该模型", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as Record<string, unknown>;
        seenBodies.push(body);
        if (body.reasoning_effort !== undefined) {
          return new Response(
            JSON.stringify({ error: "Unknown parameter: reasoning_effort" }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
        const sse = [
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
          "data: [DONE]",
          "",
        ].join("\n\n");
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });

    try {
      const client = new OpenAICompatClient({
        apiKey: "test-key",
        baseUrl: `http://127.0.0.1:${server.port}`,
        maxRetries: 1,
      });

      // 第 1 次调用：先带 reasoning_effort 吃 400，自动剥离原地重试成功
      let text1 = "";
      for await (const ev of client.streamChat({
        model: "legacy-chat",
        messages: [{ role: "user", content: "hi" }],
        reasoningEffort: "high",
      })) {
        if (ev.type === "text_delta") text1 += ev.text;
      }
      expect(text1).toBe("ok");
      expect(seenBodies.length).toBe(2);
      expect(seenBodies[0]?.reasoning_effort).toBe("high");
      expect(seenBodies[1]?.reasoning_effort).toBeUndefined();

      // 第 2 次调用同一模型：命中缓存，直接不发 reasoning_effort（零额外 400）
      for await (const _ of client.streamChat({
        model: "legacy-chat",
        messages: [{ role: "user", content: "hi again" }],
        reasoningEffort: "none",
      })) {
        // consume
      }
      expect(seenBodies.length).toBe(3);
      expect(seenBodies[2]?.reasoning_effort).toBeUndefined();
    } finally {
      server.stop(true);
    }
  });

  test("AgentRuntime 统一内核：自动走双控路由并共享单例 BudgetGuard", async () => {
    const dir = makeTempDir("forkagent-rt-");
    const session = SessionTree.create(join(dir, "sessions"));
    const usedModels: string[] = [];
    const client: LLMClient = {
      async *streamChat(opts: StreamChatOptions): AsyncGenerator<StreamEvent> {
        usedModels.push(opts.model);
        yield { type: "text_delta", text: `reply:${opts.model}` };
        yield {
          type: "usage",
          usage: { promptTokens: 500, completionTokens: 100, totalTokens: 600 },
        };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const tools = new ToolRegistry();
    tools.register({
      definition: { name: "read", description: "r", parameters: {} },
      readOnly: true,
      execute: async () => ({ output: "ok" }),
    });

    const rt = new AgentRuntime({
      client,
      session,
      tools,
      cwd: dir,
      model: "claude-sonnet-4",
      fastModel: "gpt-4o-mini",
      systemPrompt: "sys",
      maxSteps: 10,
      contextMaxTokens: 32_000,
      contextCompactThreshold: 0.75,
      contextKeepRecent: 4,
      routing: DEFAULT_ROUTING_CONFIG,
      budget: DEFAULT_BUDGET_CONFIG,
    });

    const r1 = await rt.runTurn({ prompt: "解释一下什么是 SSE？" });
    expect(r1.text).toBe("reply:gpt-4o-mini");

    const r2 = await rt.runTurn({ prompt: "帮我重构 src/config.ts 并补全测试" });
    expect(r2.text).toBe("reply:claude-sonnet-4");
    expect(usedModels).toEqual(["gpt-4o-mini", "claude-sonnet-4"]);
  });

  test("可控思考级别全链路：CLI --think / 偏好持久化 / 锁定覆盖快慢车道 / RPC agent.setReasoning", async () => {
    // 1. CLI 参数解析（含 off -> none 别名）
    expect(parseArgs(["--think", "medium"]).reasoningEffort).toBe("medium");
    expect(parseArgs(["--reasoning", "off"]).reasoningEffort).toBe("none");
    expect(parseReasoningEffortSetting("HIGH")).toBe("high");
    expect(parseReasoningEffortSetting("xhigh")).toBe("xhigh");
    expect(parseReasoningEffortSetting("max")).toBe("max");
    expect(parseReasoningEffortSetting("bad level!")).toBeUndefined();

    // 2. 按模型固定的偏好持久化读写
    const dir = makeTempDir("forkagent-think-");
    const prefsPath = join(dir, "preferences.yml");
    saveUserPreferences(
      {
        modelReasoning: {
          "auto/glm-5.4": "max",
          "auto/deepseek-v4-pro": "xhigh",
        },
      },
      prefsPath,
    );
    expect(loadUserPreferences(prefsPath).modelReasoning).toEqual({
      "auto/glm-5.4": "max",
      "auto/deepseek-v4-pro": "xhigh",
    });

    // 3. 按模型真实 reasoningLevels 校验与固定配置映射（如 glm-5.4=[low,high,max], deepseek-v4-pro=[high,xhigh]）
    const realCaps = {
      "auto/glm-5.4": {
        supportsReasoning: true,
        reasoningLevels: ["low", "high", "max"],
      },
      "auto/deepseek-v4-pro": {
        supportsReasoning: true,
        reasoningLevels: ["high", "xhigh"],
      },
      "auto/deepseek-v4.1-flash": {
        supportsReasoning: true,
        reasoningLevels: ["none", "low", "high", "max"],
      },
      "plain-chat": {
        supportsReasoning: false,
      },
    };

    const glmDecision = resolveRouteDecision({
      classification: {
        tier: "complex",
        readonly: false,
        confidence: 1,
        source: "rule",
        reason: "重构",
        durationMs: 0,
      },
      mainModel: "auto/glm-5.4",
      fastModel: "auto/deepseek-v4.1-flash",
      routing: DEFAULT_ROUTING_CONFIG,
      modelReasoning: { "auto/glm-5.4": "max" },
      modelCapabilities: realCaps,
    });
    expect(glmDecision.reasoningEffort).toBe("max");

    // auto 模式下：glm-5.4 若走快车道，自动选其真实最低档 "low"（绝不发非法的 "none"）
    const glmFastAuto = resolveRouteDecision({
      classification: {
        tier: "simple",
        readonly: true,
        confidence: 1,
        source: "rule",
        reason: "简单问答",
        durationMs: 0,
      },
      mainModel: "auto/glm-5.4",
      fastModel: "auto/glm-5.4",
      routing: DEFAULT_ROUTING_CONFIG,
      modelCapabilities: realCaps,
    });
    expect(glmFastAuto.reasoningEffort).toBe("low");

    // 不支持思考的模型返回 undefined（绝不发思考字段）
    const plainDecision = resolveRouteDecision({
      classification: {
        tier: "complex",
        readonly: false,
        confidence: 1,
        source: "rule",
        reason: "写代码",
        durationMs: 0,
      },
      mainModel: "plain-chat",
      fastModel: "plain-chat",
      routing: DEFAULT_ROUTING_CONFIG,
      modelCapabilities: realCaps,
    });
    expect(plainDecision.reasoningEffort).toBeUndefined();

    // 4. RPC agent.setReasoning 按模型校验真实合法值并拒绝非法值
    const seenEfforts: Array<string | undefined> = [];
    const client: LLMClient = {
      async *streamChat(opts: StreamChatOptions): AsyncGenerator<StreamEvent> {
        seenEfforts.push(opts.reasoningEffort);
        yield { type: "text_delta", text: "ok" };
        yield { type: "done", finishReason: "stop" };
      },
      async listModels() {
        return [
          {
            id: "auto/deepseek-v4-pro",
            supportsReasoning: true,
            reasoningLevels: ["high", "xhigh"],
          },
          {
            id: "auto/deepseek-v4.1-flash",
            supportsReasoning: true,
            reasoningLevels: ["none", "low", "high", "max"],
          },
        ];
      },
    };
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const plugins = new PluginKernel({ cwd: dir, tools, hooks });
    const cfg = loadConfig({
      cwd: dir,
      includeGlobal: false,
      model: "auto/deepseek-v4-pro",
      fastModel: "auto/deepseek-v4.1-flash",
    });
    const rpc = new RpcEngine({
      client,
      config: cfg,
      tools,
      hooks,
      plugins,
      sessionsDir: join(dir, "sessions"),
    });
    await rpc.dispatch({ jsonrpc: "2.0", id: 0, method: "agent.models" });

    // 非法级别（deepseek-v4-pro 不支持 low）被明确拒绝
    const badRes = await rpc.dispatch({
      jsonrpc: "2.0",
      id: 10,
      method: "agent.setReasoning",
      params: { level: "low" },
    });
    expect("error" in badRes).toBe(true);

    // 合法真实级别 xhigh 被接受并固定写入该模型
    const setRes = await rpc.dispatch({
      jsonrpc: "2.0",
      id: 1,
      method: "agent.setReasoning",
      params: { level: "xhigh" },
    });
    expect("result" in setRes).toBe(true);
    expect(rpc.getInfo().reasoningEffort).toBe("xhigh");
    expect(rpc.getInfo().reasoningLevels).toEqual(["high", "xhigh"]);

    await rpc.dispatch({
      jsonrpc: "2.0",
      id: 2,
      method: "agent.prompt",
      params: { prompt: "帮我重构 src/config.ts" },
    });
    await rpc.dispatch({
      jsonrpc: "2.0",
      id: 3,
      method: "agent.prompt",
      params: { prompt: "帮我重构 src/config.ts", reasoningEffort: "high" },
    });
    expect(seenEfforts).toEqual(["xhigh", "high"]);
  });
});
