import { describe, expect, test } from "bun:test";
import { buildFallbackSummary } from "../src/agent/compactor.ts";
import { classifyRoute, DEFAULT_ROUTING_CONFIG } from "../src/agent/model-router.ts";
import { prepareRoutedTurn } from "../src/agent/routed-turn.ts";
import {
  FastModelHealthTracker,
  HealthObservingLLMClient,
} from "../src/llm/health.ts";
import type { LLMClient, Message } from "../src/llm/types.ts";
import { WEB_UI_HTML } from "../src/rpc/web-ui.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";

describe("Wave-4 优化：小脑硬故障路由旁路、离线压缩文件锚点、Git 快道与 Web UI 搜索", () => {
  test("小脑处于确定硬故障（如 404）时，prepareRoutedTurn 自动旁路小脑分类并回退主模型，不白撞墙", async () => {
    let llmCalls = 0;
    const inner: LLMClient = {
      async *streamChat() {
        llmCalls++;
        yield { type: "done", finishReason: "stop" };
      },
    };
    const tracker = new FastModelHealthTracker({
      getFastModel: () => "broken-fast-model",
    });
    tracker.recordFailure(new Error("HTTP 404 model broken-fast-model not found"));
    expect(tracker.getSnapshot().status).toBe("error");
    expect(tracker.getSnapshot().isFatal).toBe(true);

    const observed = new HealthObservingLLMClient(inner, tracker);
    const prepared = await prepareRoutedTurn({
      userQuery: "帮我看一下这个模块的设计是否合理",
      client: observed,
      mainModel: "claude-sonnet",
      fastModel: "broken-fast-model",
      routing: { ...DEFAULT_ROUTING_CONFIG, mode: "auto" },
      tools: createBuiltinRegistry(),
    });

    // 跳过了小脑分类调用且目标模型安全回退主模型
    expect(llmCalls).toBe(0);
    expect(prepared.decision.model).toBe("claude-sonnet");
  });

  test("只读 Git 查询 0ms 命中快车道，写操作 Git 命令仍强制走慢车道", async () => {
    const dummyClient: LLMClient = {
      async *streamChat() {
        yield { type: "done", finishReason: "stop" };
      },
    };
    const ro = await classifyRoute({
      userQuery: "git diff --stat",
      routing: { ...DEFAULT_ROUTING_CONFIG, mode: "auto" },
      client: dummyClient,
      fastModel: "fast-m",
      rulesOnly: true,
    });
    expect(ro.tier).toBe("simple");
    expect(ro.readonly).toBe(true);

    const wr = await classifyRoute({
      userQuery: "git commit -m 'test'",
      routing: { ...DEFAULT_ROUTING_CONFIG, mode: "auto" },
      client: dummyClient,
      fastModel: "fast-m",
      rulesOnly: true,
    });
    expect(wr.tier).toBe("complex");
    expect(wr.readonly).toBe(false);
  });

  test("buildFallbackSummary 离线降级摘要保留已修改文件、已查阅文件与工具调用统计", () => {
    const msgs: Message[] = [
      { role: "user", content: "修复登录鉴权逻辑" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "1", name: "read", arguments: JSON.stringify({ path: "src/auth.ts" }) },
          { id: "2", name: "edit", arguments: JSON.stringify({ path: "src/auth.ts" }) },
          {
            id: "3",
            name: "batch_read",
            arguments: JSON.stringify({ files: [{ path: "src/config.ts" }] }),
          },
        ],
      },
    ];
    const summary = buildFallbackSummary(msgs);
    expect(summary).toContain("已修改文件: src/auth.ts");
    expect(summary).toContain("已查阅文件: src/config.ts");
    expect(summary).toContain("历史工具调用:");
  });

  test("Web UI 侧边栏已集成 session-search 实时跨会话搜索框", () => {
    expect(WEB_UI_HTML).toContain('id="session-search"');
    expect(WEB_UI_HTML).toContain('callRpc("session.search"');
  });
});
