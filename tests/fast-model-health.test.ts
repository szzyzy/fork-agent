import { describe, expect, test } from "bun:test";
import { compactHistoryWithFastModel } from "../src/agent/compactor.ts";
import { analyzeErrorWithFastModel } from "../src/agent/error-analyzer.ts";
import { classifyIntentClarity } from "../src/agent/intent-gate.ts";
import { routeSkillsWithFastModel } from "../src/agent/skill-router.ts";
import { renderStatusBar } from "../src/cli/status-bar.ts";
import {
  FastModelHealthTracker,
  HealthObservingLLMClient,
  isFastModelFatallyUnhealthy,
  resolveHealthyFastModel,
} from "../src/llm/health.ts";
import type { LLMClient } from "../src/llm/types.ts";
import { generateShortTitle } from "../src/session/namer.ts";

describe("小脑健康监测与底栏告警（严格防误报/错报）", () => {
  test("防误报 1：用户主动 Abort 与单次请求上下文/内容过滤报错绝不计入小脑故障", () => {
    const tracker = new FastModelHealthTracker({
      getFastModel: () => "fast-mini",
    });

    const ac = new AbortController();
    ac.abort();
    tracker.recordFailure(new Error("Request aborted"), ac.signal);
    tracker.recordFailure(new Error("maximum context length exceeded"));
    tracker.recordFailure(new Error("blocked by content_filter"));

    expect(tracker.getSnapshot().status).toBe("healthy");
    expect(tracker.getSnapshot().consecutiveFailures).toBe(0);
  });

  test("防误报 2：软故障（429/网络/5xx）单次抖动不亮灯，连续 2 次才告警且 TTL 自动过期", () => {
    let now = 1_000_000;
    const tracker = new FastModelHealthTracker({
      getFastModel: () => "fast-mini",
      transientThreshold: 2,
      transientTtlMs: 60_000,
      nowFn: () => now,
    });

    // 第 1 次偶发网络超时：静默计数，底栏保持 healthy
    tracker.recordFailure(new Error("fetch failed: ETIMEDOUT"));
    expect(tracker.getSnapshot().status).toBe("healthy");
    expect(tracker.getSnapshot().consecutiveFailures).toBe(1);

    // 第 2 次连续失败：升级为 error
    now += 2_000;
    tracker.recordFailure(new Error("fetch failed: ETIMEDOUT"));
    const errSnap = tracker.getSnapshot();
    expect(errSnap.status).toBe("error");
    expect(errSnap.shortReason).toBe("网络/超时");
    expect(errSnap.consecutiveFailures).toBe(2);

    // 超过 TTL 未再复发：自动过期恢复 healthy
    now += 61_000;
    expect(tracker.getSnapshot().status).toBe("healthy");
  });

  test("防错报 3：硬故障（401/404/402）首次即报；不追踪大脑主模型调用；成功后或切换模型立即自愈", async () => {
    let currentFast = "deepseek-fast";
    const tracker = new FastModelHealthTracker({
      getFastModel: () => currentFast,
    });

    let failMode: "none" | "404" = "404";
    const inner: LLMClient = {
      async *streamChat(opts) {
        if (failMode === "404") {
          throw new Error(`HTTP 404 model ${opts.model} not found`);
        }
        yield { type: "text_delta", text: "ok" };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const observed = new HealthObservingLLMClient(inner, tracker);

    // 大脑模型报错：不应错报成小脑故障
    try {
      for await (const _ of observed.streamChat({
        model: "claude-sonnet",
        messages: [{ role: "user", content: "hi" }],
      })) {
        // noop
      }
    } catch {
      // expected
    }
    expect(tracker.getSnapshot().status).toBe("healthy");

    // 明确 purpose: "main" 的调用即使与小脑同名也不错报
    try {
      for await (const _ of observed.streamChat({
        model: "deepseek-fast",
        purpose: "main",
        messages: [{ role: "user", content: "hi" }],
      })) {
        // noop
      }
    } catch {
      // expected
    }
    expect(tracker.getSnapshot().status).toBe("healthy");

    // 小脑硬故障 404：首次即亮灯
    try {
      for await (const _ of observed.streamChat({
        model: "default/deepseek-fast",
        messages: [{ role: "user", content: "hi" }],
      })) {
        // noop
      }
    } catch {
      // expected
    }
    expect(tracker.getSnapshot().status).toBe("error");
    expect(tracker.getSnapshot().shortReason).toBe("404 不存在");

    // 小脑恢复成功：立即自愈清零
    failMode = "none";
    for await (const _ of observed.streamChat({
      model: "deepseek-fast",
      messages: [{ role: "user", content: "hi" }],
    })) {
      // noop
    }
    expect(tracker.getSnapshot().status).toBe("healthy");

    // 再次故障后切换小脑模型：旧告警立刻失效
    failMode = "404";
    try {
      for await (const _ of observed.streamChat({
        model: "deepseek-fast",
        messages: [{ role: "user", content: "hi" }],
      })) {
        // noop
      }
    } catch {
      // expected
    }
    expect(tracker.getSnapshot().status).toBe("error");
    currentFast = "gpt-4o-mini";
    expect(tracker.getSnapshot().status).toBe("healthy");
  });

  test("底栏状态栏在健康态零噪声，小脑故障态醒目展示原因与次数", () => {
    const cleanLine = renderStatusBar(
      {
        model: "claude-sonnet",
        contextUsedTokens: 1000,
        contextMaxTokens: 64000,
        fastModelHealth: {
          status: "healthy",
          model: "fast-mini",
          consecutiveFailures: 0,
          isFatal: false,
          lastFailedAt: 0,
        },
      },
      120,
    );
    expect(cleanLine).not.toContain("小脑异常");

    const errLine = renderStatusBar(
      {
        model: "claude-sonnet",
        contextUsedTokens: 1000,
        contextMaxTokens: 64000,
        fastModelHealth: {
          status: "error",
          model: "fast-mini",
          kind: "model_not_found",
          shortReason: "404 不存在",
          lastError: "model fast-mini not found",
          consecutiveFailures: 2,
          isFatal: true,
          lastFailedAt: Date.now(),
        },
      },
      120,
    );
    expect(errLine).toContain("⚠ 小脑异常(404 不存在×2)");
  });

  test("全链路小脑硬故障 0ms 熔断：404/401 态下意图门禁、技能路由、压缩、命名、错误分析与范式均零网络撞墙并在 reset 后自动恢复", async () => {
    const tracker = new FastModelHealthTracker({
      getFastModel: () => "dead-fast",
    });
    let calls = 0;
    const inner: LLMClient = {
      async *streamChat() {
        calls++;
        yield { type: "text_delta", text: "ok" };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const observed = new HealthObservingLLMClient(inner, tracker);
    tracker.recordFailure(new Error("HTTP 404 model dead-fast not found"));

    expect(isFastModelFatallyUnhealthy(observed)).toBe(true);
    expect(resolveHealthyFastModel(observed, "dead-fast", "brain-main")).toBe("brain-main");

    // 1. 意图门禁 0ms 熔断放行
    const gate = await classifyIntentClarity({
      client: observed,
      fastModel: "dead-fast",
      userQuery: "帮我全面重构一下整个登录模块并补充完整测试覆盖",
      mode: "auto",
    });
    expect(gate.tier).toBe("clear");
    expect(gate.usedFastModel).toBe(false);
    expect(gate.fallback).toBe(true);

    // 2. 技能路由 0ms 熔断跳过
    const routed = await routeSkillsWithFastModel({
      client: observed,
      fastModel: "dead-fast",
      skills: [
        { name: "tdd", description: "测试驱动开发", filePath: "/tmp/tdd/SKILL.md", source: "builtin" },
      ],
      userQuery: "写个单测",
    });
    expect(routed.usedFastModel).toBe(false);
    expect(routed.selected).toEqual([]);

    // 3. 上下文压缩 0ms 直走离线摘要
    const compacted = await compactHistoryWithFastModel({
      client: observed,
      fastModel: "dead-fast",
      historyMessages: [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "q2" },
        { role: "assistant", content: "a2" },
        { role: "user", content: "q3" },
      ],
      keepRecentMessages: 2,
    });
    expect(compacted.summary).toContain("离线降级摘要");

    // 4. 会话命名 0ms 回退本地截断标题
    const title = await generateShortTitle({
      client: observed,
      fastModel: "dead-fast",
      text: "重构登录认证模块",
    });
    expect(title).toBe("重构登录认证模块");

    // 5. 错误诊断 0ms 回退规则诊断
    const diag = await analyzeErrorWithFastModel({
      error: new Error("some unexpected runtime boom"),
      stage: "turn",
      client: observed,
      fastModel: "dead-fast",
      llmConfigured: true,
    });
    expect(diag.analyzedBy).toBe("rule");

    // 全程 0 次撞墙网络调用
    expect(calls).toBe(0);

    // 切换小脑或 reset 后立即恢复健康
    tracker.reset();
    expect(isFastModelFatallyUnhealthy(observed)).toBe(false);
    expect(resolveHealthyFastModel(observed, "new-fast", "brain-main")).toBe("new-fast");

    // 回归：FallbackLLMClient 包裹在 HealthObservingLLMClient 外层时仍能穿透识别健康追踪器
    const { FallbackLLMClient } = await import("../src/llm/fallback-client.ts");
    const wrapped = new FallbackLLMClient({ inner: observed, fallbackModels: [] });
    tracker.recordFailure(new Error("HTTP 401 unauthorized"));
    expect(isFastModelFatallyUnhealthy(wrapped)).toBe(true);
  });
});
