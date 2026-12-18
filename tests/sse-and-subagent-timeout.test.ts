import { describe, expect, test } from "bun:test";
import { parseSSEStream } from "../src/llm/sse.ts";
import { classifyErrorByRules } from "../src/agent/error-analyzer.ts";
import { BUILTIN_SUBAGENT_PROFILES } from "../src/subagent/runner.ts";

describe("SSE 僵尸心跳超时、HTTP 499 分类与 Subagent 活跃度超时回归测试", () => {
  test("parseSSEStream：网关持续发 : keep-alive 注释心跳但无有效 data 负载时触发空闲超时", async () => {
    const encoder = new TextEncoder();
    let timer: ReturnType<typeof setInterval> | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(": keep-alive\n\n"));
        timer = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(": keep-alive\n\n"));
          } catch {
            if (timer) clearInterval(timer);
          }
        }, 25);
      },
      cancel() {
        if (timer) clearInterval(timer);
      },
    });

    const received: string[] = [];
    let caught: Error | null = null;
    try {
      for await (const data of parseSSEStream(stream, { idleTimeoutMs: 80 })) {
        received.push(data);
      }
    } catch (err) {
      caught = err instanceof Error ? err : new Error(String(err));
    } finally {
      if (timer) clearInterval(timer);
    }

    expect(received).toEqual([]);
    expect(caught).not.toBeNull();
    expect(caught!.message).toContain("空闲超时");
  });

  test("classifyErrorByRules：HTTP 499 归类为 network（瞬态网络/网关超时）", () => {
    const { diagnosis, skipFastModel } = classifyErrorByRules(
      new Error("LLM API 请求失败 (499 Client Closed Request)"),
    );
    expect(diagnosis.category).toBe("network");
    expect(skipFastModel).toBe(true);
  });

  test("BUILTIN_SUBAGENT_PROFILES：coder 默认配置 batch_write 与 600s 总硬顶超时", () => {
    const coder = BUILTIN_SUBAGENT_PROFILES.find((p) => p.name === "coder");
    expect(coder).toBeDefined();
    expect(coder!.tools).toContain("batch_write");
    expect(coder!.timeoutMs).toBeGreaterThanOrEqual(600_000);
  });
});
