import { describe, expect, test } from "bun:test";
import {
  analyzeErrorWithFastModel,
  classifyErrorByRules,
  formatErrorDiagnosisLines,
} from "../src/agent/error-analyzer.ts";
import type { LLMClient } from "../src/llm/types.ts";

describe("运行态分级错误诊断与小脑根因分析 (error-analyzer)", () => {
  test("认证/网络/限流/余额错误 0ms 规则秒判且跳过小脑，避免二次报错雪崩", async () => {
    let called = 0;
    const mockClient: LLMClient = {
      async *streamChat() {
        called++;
        yield { type: "done", finishReason: "stop" };
      },
    };

    const cases = [
      { err: new Error("HTTP 401 Unauthorized: invalid_api_key"), cat: "auth" },
      { err: new Error("HTTP 429 Too Many Requests rate limit"), cat: "rate_limit" },
      { err: new Error("HTTP 402 insufficient_balance"), cat: "quota" },
      { err: new Error("fetch failed: ECONNREFUSED 127.0.0.1:11434"), cat: "network" },
    ];

    for (const c of cases) {
      const diag = await analyzeErrorWithFastModel({
        error: c.err,
        stage: "turn",
        client: mockClient,
        fastModel: "fast-m",
        llmConfigured: true,
      });
      expect(diag.category).toBe(c.cat);
      expect(diag.analyzedBy).toBe("rule");
      expect(diag.suggestions.length).toBeGreaterThan(0);
    }
    expect(called).toBe(0);
  });

  test("运行时/工具/协议异常自动交由小脑 (fastModel) 分析根因并解析结构化建议", async () => {
    let seenModel = "";
    const mockClient: LLMClient = {
      async *streamChat(opts) {
        seenModel = opts.model;
        yield {
          type: "text_delta",
          text: JSON.stringify({
            category: "tool_error",
            rootCause: "目标文件被外部进程锁定导致写入失败。",
            suggestions: [
              "检查是否有编辑器占用该文件",
              "运行 /undo 确认工作区状态后重试",
            ],
          }),
        };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const diag = await analyzeErrorWithFastModel({
      error: new Error("EBUSY: resource busy or locked, open 'foo.ts'"),
      stage: "turn",
      client: mockClient,
      fastModel: "deepseek-chat-fast",
      llmConfigured: true,
      activeModel: "claude-sonnet",
    });

    expect(seenModel).toBe("deepseek-chat-fast");
    expect(diag.analyzedBy).toBe("fast-model");
    expect(diag.category).toBe("tool_error");
    expect(diag.rootCause).toContain("锁定");
    expect(diag.suggestions.length).toBe(2);

    const lines = formatErrorDiagnosisLines(diag);
    expect(lines[0]).toContain("小脑根因分析");
  });

  test("小脑调用本身异常或返回非 JSON 时静默降级为本地规则，绝不抛异常", async () => {
    const failingClient: LLMClient = {
      async *streamChat() {
        throw new Error("fast model down");
      },
    };

    const diag = await analyzeErrorWithFastModel({
      error: new Error("maximum context length exceeded"),
      stage: "goal",
      client: failingClient,
      fastModel: "fast-m",
      llmConfigured: true,
    });

    expect(diag.analyzedBy).toBe("rule");
    expect(diag.category).toBe("context_overflow");
    expect(diag.recoverable).toBe(true);

    const ruleOnly = classifyErrorByRules("未知崩溃");
    expect(ruleOnly.diagnosis.category).toBe("runtime");
  });
});
