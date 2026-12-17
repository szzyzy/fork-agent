import { describe, expect, test } from "bun:test";
import {
  classifyToolTransportError,
  executeToolWithRetry,
  parseRetryAfterMs,
  type ToolRetryEvent,
} from "../src/agent/tool-retry.ts";

describe("T5 工具层传输异常分类重试（tool-retry）", () => {
  test("假 MCP Server 注入 429 → 503 → 200，模型侧仅看到 1 次成功结果并触发 2 次 tool_retry 事件", async () => {
    const responses = [
      { output: "HTTP 429 Too Many Requests (Retry-After: 10ms)", isError: true },
      { output: "HTTP 503 Service Unavailable: upstream overloaded", isError: true },
      { output: '{"ok":true,"orderId":"ORD-100"}', isError: false },
    ];
    let calls = 0;
    const retryEvents: ToolRetryEvent[] = [];

    const result = await executeToolWithRetry({
      toolName: "mcp_erp_get_order",
      baseDelayMs: 5,
      onRetry: (ev) => retryEvents.push(ev),
      run: async () => {
        const next = responses[calls++]!;
        return next;
      },
    });

    expect(calls).toBe(3);
    expect(result.isError).toBe(false);
    expect(result.output).toContain("ORD-100");
    expect(retryEvents.length).toBe(2);
    expect(retryEvents[0]!.errorClass).toBe("rate_limit");
    expect(retryEvents[1]!.errorClass).toBe("server_error");
  });

  test("MCP stdio 进程崩溃（EPIPE）触发一次 listTools 重连后再重试成功", async () => {
    let calls = 0;
    let reconnected = 0;
    const retryEvents: ToolRetryEvent[] = [];

    const result = await executeToolWithRetry({
      toolName: "mcp_local_search",
      baseDelayMs: 2,
      onRetry: (ev) => retryEvents.push(ev),
      onReconnect: async () => {
        reconnected++;
      },
      run: async () => {
        calls++;
        if (calls === 1) {
          throw new Error("write EPIPE: MCP stdio process closed");
        }
        return { output: "recovered_ok", isError: false };
      },
    });

    expect(calls).toBe(2);
    expect(reconnected).toBe(1);
    expect(result.isError).toBe(false);
    expect(result.output).toBe("recovered_ok");
    expect(retryEvents[0]?.reconnected).toBe(true);
    expect(retryEvents[0]?.errorClass).toBe("process_crashed");
  });

  test("不可恢复错误（401 auth / 404 not_found）不重试并直接返回精简错误摘要", async () => {
    let authCalls = 0;
    const authRes = await executeToolWithRetry({
      toolName: "mcp_api_secret",
      baseDelayMs: 2,
      run: async () => {
        authCalls++;
        return { output: "HTTP 401 Unauthorized: invalid_api_key", isError: true };
      },
    });
    expect(authCalls).toBe(1);
    expect(authRes.isError).toBe(true);
    expect(authRes.output).toContain("鉴权失败");

    expect(classifyToolTransportError("404 resource not found")).toBe("not_found");
    expect(parseRetryAfterMs("Retry-After: 2s")).toBe(2000);
    expect(parseRetryAfterMs("retry-after: 50ms")).toBe(50);
  });
});
