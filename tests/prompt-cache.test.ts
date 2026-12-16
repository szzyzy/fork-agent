import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runContextPipeline, shouldPreserveWarmPrefix } from "../src/agent/context-pipeline.ts";
import { DEFAULT_ROUTING_CONFIG } from "../src/agent/model-router.ts";
import { prepareRoutedTurn } from "../src/agent/routed-turn.ts";
import { resolveEffectiveCompactThreshold } from "../src/agent/session-runtime.ts";
import { SystemPromptFreezeTracker } from "../src/agent/system-delta.ts";
import { createFilePromptCacheProfileStore } from "../src/config/prompt-cache-profiles.ts";
import { buildOpenAIMessagesWithCacheControl } from "../src/llm/openai-client.ts";
import {
  estimateNetCacheSavingsUsd,
  estimateTokenCostUsd,
} from "../src/llm/pricing.ts";
import { ToolRegistry } from "../src/tools/types.ts";
import {
  PromptCacheManager,
  PromptCacheObservingLLMClient,
  computeKeepaliveDelayMs,
  formatPromptCacheStatusLine,
  getPromptCacheManager,
  isClaudeModelId,
  isLocalBaseUrl,
  isOneShotRequest,
  parsePromptCacheTtlSetting,
  resolveCachePolicy,
  resolveInitialAutoPrefixTtlMs,
  TTL_MS,
  type PromptCacheRouteDescriptor,
} from "../src/llm/prompt-cache.ts";
import { toAnthropicPayload } from "../src/llm/protocols/anthropic.ts";
import type {
  LLMClient,
  Message,
  StreamChatOptions,
  StreamEvent,
  ToolDefinition,
} from "../src/llm/types.ts";

const SAMPLE_TOOL: ToolDefinition = {
  name: "read",
  description: "read a file",
  parameters: { type: "object", properties: { path: { type: "string" } } },
};

const MULTI_TURN_MESSAGES: Message[] = [
  { role: "system", content: "You are a helpful coding assistant." },
  { role: "user", content: "List files" },
  { role: "assistant", content: "Sure, reading..." },
  { role: "user", content: "Now explain main.ts" },
];

function createStubClient(
  handler: (opts: StreamChatOptions) => {
    promptTokens: number;
    cachedInputTokens?: number;
    cacheCreationInputTokens?: number;
  },
): { client: LLMClient; calls: StreamChatOptions[] } {
  const calls: StreamChatOptions[] = [];
  const client: LLMClient = {
    async *streamChat(options: StreamChatOptions): AsyncGenerator<StreamEvent> {
      calls.push(options);
      const usage = handler(options);
      yield { type: "text_delta", delta: "ok" };
      yield {
        type: "usage",
        usage: {
          promptTokens: usage.promptTokens,
          completionTokens: 1,
          totalTokens: usage.promptTokens + 1,
          cachedInputTokens: usage.cachedInputTokens ?? 0,
          cacheCreationInputTokens: usage.cacheCreationInputTokens ?? 0,
        },
      };
      yield { type: "done", finishReason: "stop" };
    },
  };
  return { client, calls };
}

async function drain(gen: AsyncGenerator<StreamEvent>): Promise<void> {
  for await (const _ev of gen) {
    // consume
  }
}

describe("Prompt Cache 策略与基础判定", () => {
  test("isOneShotRequest 准确区分单轮辅助请求与主对话", () => {
    expect(isOneShotRequest([{ role: "user", content: "summarize" }], undefined)).toBe(true);
    expect(
      isOneShotRequest(
        [
          { role: "system", content: "sys" },
          { role: "user", content: "title" },
        ],
        [],
      ),
    ).toBe(true);
    // 有工具定义视为多轮 Agent 主会话
    expect(isOneShotRequest([{ role: "user", content: "hi" }], [SAMPLE_TOOL])).toBe(false);
    // 包含 assistant 历史视为多轮会话
    expect(isOneShotRequest(MULTI_TURN_MESSAGES, undefined)).toBe(false);
  });

  test("isLocalBaseUrl 与 resolveCachePolicy 识别 Anthropic / 自动前缀 / 本地推理节点", () => {
    expect(isLocalBaseUrl("http://127.0.0.1:11434/v1")).toBe(true);
    expect(isLocalBaseUrl("http://localhost:8000/v1")).toBe(true);
    expect(isLocalBaseUrl("http://192.168.1.20:11434/v1")).toBe(true);
    expect(isLocalBaseUrl("https://api.anthropic.com")).toBe(false);

    expect(
      resolveCachePolicy({
        routeKey: "anth|anthropic|claude-sonnet-4",
        provider: "anthropic",
        api: "anthropic",
        baseUrl: "https://api.anthropic.com",
        model: "claude-sonnet-4",
      }).kind,
    ).toBe("anthropic_explicit");

    expect(
      resolveCachePolicy({
        routeKey: "ds|openai|deepseek-chat",
        provider: "deepseek",
        api: "openai",
        baseUrl: "https://api.deepseek.com",
        model: "deepseek-chat",
      }).kind,
    ).toBe("auto_prefix");

    expect(
      resolveCachePolicy({
        routeKey: "ollama|openai|qwen3:32b",
        provider: "ollama",
        api: "openai",
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "qwen3:32b",
      }).kind,
    ).toBe("local_vram");
  });

  test("computeKeepaliveDelayMs 与 parsePromptCacheTtlSetting 边界正确", () => {
    expect(computeKeepaliveDelayMs(TTL_MS["5m"])).toBe(250_000);
    expect(computeKeepaliveDelayMs(TTL_MS["30m"])).toBe(25 * 60 * 1000);
    expect(computeKeepaliveDelayMs(TTL_MS["1h"])).toBe(50 * 60 * 1000);
    expect(computeKeepaliveDelayMs(5_000)).toBeNull();

    expect(parsePromptCacheTtlSetting("1H")).toBe("1h");
    expect(parsePromptCacheTtlSetting("none")).toBe("off");
    expect(parsePromptCacheTtlSetting("invalid", "5m")).toBe("5m");
  });

  test("Anthropic 线格式 toAnthropicPayload 严格遵循 cacheTtl (off / 5m / 1h)", () => {
    const baseReq = {
      model: "claude-sonnet-4",
      messages: MULTI_TURN_MESSAGES,
      tools: [SAMPLE_TOOL],
    };

    const offPayload = toAnthropicPayload({ ...baseReq, cacheTtl: "off" }) as Record<string, unknown>;
    const offSystem = offPayload.system as Array<Record<string, unknown>>;
    const offTools = offPayload.tools as Array<Record<string, unknown>>;
    expect(offSystem[0]!.cache_control).toBeUndefined();
    expect(offTools[0]!.cache_control).toBeUndefined();

    const m5Payload = toAnthropicPayload({ ...baseReq, cacheTtl: "5m" }) as Record<string, unknown>;
    const m5System = m5Payload.system as Array<Record<string, unknown>>;
    expect(m5System[0]!.cache_control).toEqual({ type: "ephemeral" });

    const h1Payload = toAnthropicPayload({ ...baseReq, cacheTtl: "1h" }) as Record<string, unknown>;
    const h1System = h1Payload.system as Array<Record<string, unknown>>;
    const h1Tools = h1Payload.tools as Array<Record<string, unknown>>;
    expect(h1System[0]!.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(h1Tools[0]!.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });
});

describe("PromptCacheManager 多模型隔离、自适应升档与有界保活", () => {
  const multiRouteResolver = (model: string): PromptCacheRouteDescriptor => {
    if (model.startsWith("claude")) {
      return {
        routeKey: `anth|anthropic|https://api.anthropic.com|${model}`,
        provider: "anthropic",
        api: "anthropic",
        baseUrl: "https://api.anthropic.com",
        model,
      };
    }
    if (model.startsWith("ollama/")) {
      return {
        routeKey: `local|openai|http://127.0.0.1:11434/v1|${model}`,
        provider: "ollama",
        api: "openai",
        baseUrl: "http://127.0.0.1:11434/v1",
        model,
      };
    }
    return {
      routeKey: `ds|openai|https://api.deepseek.com|${model}`,
      provider: "deepseek",
      api: "openai",
      baseUrl: "https://api.deepseek.com",
      model,
    };
  };

  test("One-shot 与 fast 辅助请求强制 cacheTtl=off，不污染主路由时钟", async () => {
    let now = 1_000_000;
    const { client, calls } = createStubClient(() => ({
      promptTokens: 6000,
      cacheCreationInputTokens: 6000,
    }));
    const mgr = new PromptCacheManager({
      humanPaced: true,
      resolveRoute: multiRouteResolver,
      nowFn: () => now,
    });
    const observed = new PromptCacheObservingLLMClient(client, mgr);

    await drain(
      observed.streamChat({
        model: "claude-sonnet-4",
        messages: [{ role: "user", content: "生成标题" }],
      }),
    );
    await drain(
      observed.streamChat({
        model: "claude-sonnet-4",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
        purpose: "fast",
      }),
    );

    expect(calls[0]!.cacheTtl).toBe("off");
    expect(calls[1]!.cacheTtl).toBe("off");
    expect(mgr.getSnapshot().state).toBe("unknown");
    mgr.dispose();
  });

  test("ttl=auto 人机交互在首次停顿 >=5m 后自动从 5m 升档 1h；机器节奏始终保持 5m", async () => {
    let now = 10_000_000;
    const humanStub = createStubClient(() => ({
      promptTokens: 8000,
      cacheCreationInputTokens: 8000,
    }));
    const humanMgr = new PromptCacheManager({
      config: { ttl: "auto", keepalive: true },
      humanPaced: true,
      resolveRoute: multiRouteResolver,
      nowFn: () => now,
    });
    const humanClient = new PromptCacheObservingLLMClient(humanStub.client, humanMgr);

    // 第 1 轮：5m 起步
    await drain(
      humanClient.streamChat({
        model: "claude-sonnet-4",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
      }),
    );
    expect(humanStub.calls[0]!.cacheTtl).toBe("5m");
    expect(humanMgr.getSnapshot().adaptiveUpgraded).toBe(false);

    // 停顿 2 分钟（<5m）：保持 5m，不破坏热前缀
    now += 2 * 60 * 1000;
    await drain(
      humanClient.streamChat({
        model: "claude-sonnet-4",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
      }),
    );
    expect(humanStub.calls[1]!.cacheTtl).toBe("5m");
    expect(humanMgr.getSnapshot().adaptiveUpgraded).toBe(false);

    // 停顿 6 分钟（>=5m，旧 5m 已自然过期）：自动升档 1h
    now += 6 * 60 * 1000;
    await drain(
      humanClient.streamChat({
        model: "claude-sonnet-4",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
      }),
    );
    expect(humanStub.calls[2]!.cacheTtl).toBe("1h");
    expect(humanMgr.getSnapshot().adaptiveUpgraded).toBe(true);
    expect(humanMgr.getSnapshot().tier).toBe("1h");
    humanMgr.dispose();

    // 机器节奏（humanPaced=false）：即使停顿 10 分钟仍保持 5m
    let botNow = 20_000_000;
    const botStub = createStubClient(() => ({
      promptTokens: 8000,
      cacheCreationInputTokens: 8000,
    }));
    const botMgr = new PromptCacheManager({
      config: { ttl: "auto", keepalive: true },
      humanPaced: false,
      resolveRoute: multiRouteResolver,
      nowFn: () => botNow,
    });
    const botClient = new PromptCacheObservingLLMClient(botStub.client, botMgr);
    await drain(
      botClient.streamChat({
        model: "claude-sonnet-4",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
      }),
    );
    botNow += 10 * 60 * 1000;
    await drain(
      botClient.streamChat({
        model: "claude-sonnet-4",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
      }),
    );
    expect(botStub.calls[1]!.cacheTtl).toBe("5m");
    botMgr.dispose();
  });

  test("多模型切换（Claude -> DeepSeek -> Ollama -> Claude）按路由隔离热态与策略", async () => {
    let now = 30_000_000;
    const { client } = createStubClient(() => ({
      promptTokens: 7000,
      cachedInputTokens: 5000,
    }));
    const mgr = new PromptCacheManager({
      config: { ttl: "1h", keepalive: false },
      humanPaced: true,
      resolveRoute: multiRouteResolver,
      nowFn: () => now,
    });
    const observed = new PromptCacheObservingLLMClient(client, mgr);

    // 1. Claude (1h)
    await drain(
      observed.streamChat({
        model: "claude-sonnet-4",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
      }),
    );
    expect(mgr.getSnapshot("claude-sonnet-4").tier).toBe("1h");
    expect(mgr.getSnapshot("claude-sonnet-4").state).toBe("warm");

    // 2. 切到 DeepSeek (auto_prefix 初始 15m)
    now += 60_000;
    await drain(
      observed.streamChat({
        model: "deepseek-chat",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
      }),
    );
    expect(mgr.getSnapshot().model).toBe("deepseek-chat");
    expect(mgr.getSnapshot().policyKind).toBe("auto_prefix");
    expect(mgr.getSnapshot().tier).toBe("15m");

    // 3. 切到本地 Ollama (local_vram)
    now += 60_000;
    await drain(
      observed.streamChat({
        model: "ollama/qwen3:32b",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
      }),
    );
    expect(mgr.getSnapshot().state).toBe("local");
    expect(formatPromptCacheStatusLine(mgr.getSnapshot())).toContain("LOCAL");

    // 4. 此时检查 Claude 路由仍在 1h 热窗内且完全隔离
    const claudeSnap = mgr.getSnapshot("claude-sonnet-4");
    expect(claudeSnap.state).toBe("warm");
    expect(claudeSnap.remainingMs).toBe(TTL_MS["1h"] - 120_000);
    expect(claudeSnap.trackedRoutes).toBe(3);
    mgr.dispose();
  });

  test("有界保活（maxTokens=1、次数上限、连续 2 次未命中自动熔断、invalidate 清理）", async () => {
    let now = 40_000_000;
    let nextCachedTokens = 6000;
    const { client, calls } = createStubClient(() => ({
      promptTokens: 8000,
      cachedInputTokens: nextCachedTokens,
      cacheCreationInputTokens: nextCachedTokens > 0 ? 0 : 8000,
    }));
    const mgr = new PromptCacheManager({
      config: { ttl: "1h", keepalive: true, maxIdleWarms: 3, minWarmTokens: 4096 },
      humanPaced: true,
      resolveRoute: multiRouteResolver,
      nowFn: () => now,
    });
    const observed = new PromptCacheObservingLLMClient(client, mgr);

    // 初始主请求激活缓存
    await drain(
      observed.streamChat({
        model: "claude-sonnet-4",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
      }),
    );

    // 第 1 次保活命中：maxTokens=1 & isKeepalive=true
    now += 10_000;
    const hit1 = await mgr.runKeepaliveOnce();
    expect(hit1).toBe(true);
    expect(calls[calls.length - 1]!.maxTokens).toBe(1);
    expect(calls[calls.length - 1]!.isKeepalive).toBe(true);
    expect(mgr.getSnapshot().keepaliveUsed).toBe(1);

    // 第 2、3 次保活返回 0 命中 -> 触发连续 2 次真实未命中自动熔断
    nextCachedTokens = 0;
    now += 10_000;
    expect(await mgr.runKeepaliveOnce()).toBe(false);
    now += 10_000;
    expect(await mgr.runKeepaliveOnce()).toBe(false);
    expect(mgr.getSnapshot().keepaliveDisabledReason).toContain("连续 2 次");
    expect(formatPromptCacheStatusLine(mgr.getSnapshot())).toContain("已停用");

    // 熔断后不再触发保活
    expect(await mgr.runKeepaliveOnce()).toBe(false);

    // compact / clear 失效后重置热态
    mgr.invalidate("compact");
    expect(mgr.getSnapshot().state).toBe("unknown");
    mgr.dispose();
  });

  test("getPromptCacheManager 沿多层装饰器链递归提取实例", () => {
    const { client } = createStubClient(() => ({ promptTokens: 100 }));
    const mgr = new PromptCacheManager();
    const wrapped = new PromptCacheObservingLLMClient(client, mgr);
    const outerWrapper: LLMClient & { inner: LLMClient } = {
      inner: wrapped,
      streamChat: (opts) => wrapped.streamChat(opts),
    };
    expect(getPromptCacheManager(outerWrapper)).toBe(mgr);
    expect(getPromptCacheManager(client)).toBeUndefined();
    mgr.dispose();
  });
});

describe("Prompt Cache 自动探测、被动 TTL 自校准、400 降级与跨会话持久化", () => {
  test("按模型族解析隐式初始窗口与 OpenAI 网关 Claude 显式断点", () => {
    expect(isClaudeModelId("anthropic/claude-sonnet-4")).toBe(true);
    expect(isClaudeModelId("deepseek-chat")).toBe(false);

    expect(
      resolveInitialAutoPrefixTtlMs({
        routeKey: "g|gemini|gemini-2.5-pro",
        provider: "google",
        api: "gemini",
        model: "gemini-2.5-pro",
      }),
    ).toBe(TTL_MS["5m"]);
    expect(
      resolveInitialAutoPrefixTtlMs({
        routeKey: "o|openai|gpt-4.1",
        provider: "openai",
        api: "openai",
        model: "gpt-4.1",
      }),
    ).toBe(TTL_MS["10m"]);

    // OpenRouter 走 OpenAI 协议调 Claude 自动启用 anthropic_explicit 策略
    expect(
      resolveCachePolicy({
        routeKey: "or|openai|https://openrouter.ai/api/v1|anthropic/claude-sonnet-4",
        provider: "openrouter",
        api: "openai",
        baseUrl: "https://openrouter.ai/api/v1",
        model: "anthropic/claude-sonnet-4",
      }).kind,
    ).toBe("anthropic_explicit");

    // buildOpenAIMessagesWithCacheControl 准确在 system 与末尾 user 注入断点
    const wire = buildOpenAIMessagesWithCacheControl(MULTI_TURN_MESSAGES, "1h");
    const sysContent = wire[0]!.content as Array<Record<string, unknown>>;
    const lastUserContent = wire[wire.length - 1]!.content as Array<Record<string, unknown>>;
    expect(sysContent[0]!.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(lastUserContent[0]!.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  test("被动实测自校准 TTL（提前过期自动收紧、超期命中自动放宽）并跨会话持久化", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "forkagent-cache-profile-"));
    const profilePath = join(tmpDir, "prompt-cache-profiles.json");
    try {
      const store = createFilePromptCacheProfileStore(profilePath);
      let now = 100_000_000;
      let nextCached = 5000;
      const { client } = createStubClient(() => ({
        promptTokens: 8000,
        cachedInputTokens: nextCached,
      }));
      const resolveRoute = (model: string): PromptCacheRouteDescriptor => ({
        routeKey: `ds|openai|https://api.deepseek.com|${model}`,
        provider: "deepseek",
        api: "openai",
        baseUrl: "https://api.deepseek.com",
        model,
      });

      const mgr1 = new PromptCacheManager({
        config: { ttl: "auto", keepalive: false },
        humanPaced: true,
        resolveRoute,
        profileStore: store,
        nowFn: () => now,
      });
      const observed1 = new PromptCacheObservingLLMClient(client, mgr1);

      // 第 1 轮命中：初始 15m 估算
      await drain(
        observed1.streamChat({
          model: "deepseek-chat",
          messages: MULTI_TURN_MESSAGES,
          tools: [SAMPLE_TOOL],
        }),
      );
      expect(mgr1.getSnapshot().effectiveTtlMs).toBe(TTL_MS["15m"]);
      expect(mgr1.getSnapshot().calibrated).toBe(false);

      // 第 1 次间隔 6m 返回 0 命中（单次偶发抖动）-> 抗噪保护不立即污染画像
      now += 6 * 60 * 1000;
      nextCached = 0;
      await drain(
        observed1.streamChat({
          model: "deepseek-chat",
          messages: MULTI_TURN_MESSAGES,
          tools: [SAMPLE_TOOL],
        }),
      );
      expect(mgr1.getSnapshot().calibrated).toBe(false);
      expect(mgr1.getSnapshot().effectiveTtlMs).toBe(TTL_MS["15m"]);

      // 第 2 次间隔 6m 再次返回 0 命中（连续确认提前过期）-> 自动收紧为 6m * 0.85 = 306_000ms 并落盘
      now += 6 * 60 * 1000;
      nextCached = 0;
      await drain(
        observed1.streamChat({
          model: "deepseek-chat",
          messages: MULTI_TURN_MESSAGES,
          tools: [SAMPLE_TOOL],
        }),
      );
      expect(mgr1.getSnapshot().calibrated).toBe(true);
      expect(mgr1.getSnapshot().effectiveTtlMs).toBe(Math.floor(6 * 60 * 1000 * 0.85));
      mgr1.dispose();

      // 模拟重启：新 PromptCacheManager 直接从磁盘加载实测校准值
      const mgr2 = new PromptCacheManager({
        config: { ttl: "auto", keepalive: false },
        humanPaced: true,
        resolveRoute,
        profileStore: createFilePromptCacheProfileStore(profilePath),
        nowFn: () => now,
      });
      const observed2 = new PromptCacheObservingLLMClient(client, mgr2);
      nextCached = 5000;
      await drain(
        observed2.streamChat({
          model: "deepseek-chat",
          messages: MULTI_TURN_MESSAGES,
          tools: [SAMPLE_TOOL],
        }),
      );
      expect(mgr2.getSnapshot().calibrated).toBe(true);
      expect(mgr2.getSnapshot().effectiveTtlMs).toBe(Math.floor(6 * 60 * 1000 * 0.85));
      expect(formatPromptCacheStatusLine(mgr2.getSnapshot())).toContain("实测校准");
      mgr2.dispose();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("400 协议降级（explicit_1h 与 openai_cache_control）即时生效并跨会话记忆", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "forkagent-cache-downgrade-"));
    const profilePath = join(tmpDir, "prompt-cache-profiles.json");
    try {
      const resolveRoute = (model: string): PromptCacheRouteDescriptor => ({
        routeKey: `proxy|openai|https://proxy.example.com/v1|${model}`,
        provider: "proxy",
        api: "openai",
        baseUrl: "https://proxy.example.com/v1",
        model,
      });

      const mgr1 = new PromptCacheManager({
        config: { ttl: "1h", keepalive: false },
        resolveRoute,
        profileStore: createFilePromptCacheProfileStore(profilePath),
      });

      // 初始对 OpenAI 网关 Claude 尝试 1h
      expect(
        mgr1.resolveRequestCacheTtl({
          model: "anthropic/claude-sonnet-4",
          messages: MULTI_TURN_MESSAGES,
          tools: [SAMPLE_TOOL],
        }),
      ).toBe("1h");

      // 网关拒绝 1h -> 立即降级为 5m 并落盘
      mgr1.recordFeatureRejected("anthropic/claude-sonnet-4", "explicit_1h");
      expect(
        mgr1.resolveRequestCacheTtl({
          model: "anthropic/claude-sonnet-4",
          messages: MULTI_TURN_MESSAGES,
          tools: [SAMPLE_TOOL],
        }),
      ).toBe("5m");
      mgr1.dispose();

      // 重启后新实例直接跳过 1h，仅使用 5m
      const mgr2 = new PromptCacheManager({
        config: { ttl: "1h", keepalive: false },
        resolveRoute,
        profileStore: createFilePromptCacheProfileStore(profilePath),
      });
      expect(
        mgr2.resolveRequestCacheTtl({
          model: "anthropic/claude-sonnet-4",
          messages: MULTI_TURN_MESSAGES,
          tools: [SAMPLE_TOOL],
        }),
      ).toBe("5m");

      // 若网关连 cache_control 块也拒绝 -> 切回 auto_prefix 并永久返回 off（不再注入断点）
      mgr2.recordFeatureRejected("anthropic/claude-sonnet-4", "openai_cache_control");
      expect(
        mgr2.resolveRequestCacheTtl({
          model: "anthropic/claude-sonnet-4",
          messages: MULTI_TURN_MESSAGES,
          tools: [SAMPLE_TOOL],
        }),
      ).toBe("off");
      mgr2.dispose();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("ToolRegistry.definitions() 确定性字典序稳定，避免异步插件/MCP 破坏前缀缓存", () => {
    const reg = new ToolRegistry();
    for (const name of ["write", "bash", "read", "grep", "edit"]) {
      reg.register({
        definition: { name, description: name, parameters: { type: "object" } },
        execute: async () => ({ output: "ok" }),
      });
    }
    expect(reg.definitions().map((d) => d.name)).toEqual([
      "bash",
      "edit",
      "grep",
      "read",
      "write",
    ]);
  });

  test("OpenAI prompt_cache_key 会话粘性路由、400 降级记忆与 resetProfiles 清理", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "forkagent-cache-key-"));
    const profilePath = join(tmpDir, "prompt-cache-profiles.json");
    try {
      const resolveRoute = (model: string): PromptCacheRouteDescriptor => ({
        routeKey: `oa|openai|https://api.openai.com/v1|${model}`,
        provider: "openai",
        api: "openai",
        baseUrl: "https://api.openai.com/v1",
        model,
      });
      const mgr = new PromptCacheManager({
        resolveRoute,
        profileStore: createFilePromptCacheProfileStore(profilePath),
      });
      mgr.setSessionCacheKey("sess-abc-123");

      // 主多轮请求返回稳定 prompt_cache_key；one-shot 跳过
      expect(
        mgr.resolveRequestPromptCacheKey({
          model: "gpt-4.1",
          messages: MULTI_TURN_MESSAGES,
          tools: [SAMPLE_TOOL],
        }),
      ).toBe("forkagent-sess-abc-123");
      expect(
        mgr.resolveRequestPromptCacheKey({
          model: "gpt-4.1",
          messages: [{ role: "user", content: "one shot" }],
        }),
      ).toBeUndefined();

      // 网关 400 拒绝后立即停用并持久化；resetProfiles 后恢复
      mgr.recordFeatureRejected("gpt-4.1", "openai_prompt_cache_key");
      expect(
        mgr.resolveRequestPromptCacheKey({
          model: "gpt-4.1",
          messages: MULTI_TURN_MESSAGES,
          tools: [SAMPLE_TOOL],
        }),
      ).toBeUndefined();
      expect(mgr.listRouteProfiles().length).toBe(1);

      const removed = mgr.resetProfiles("gpt-4.1");
      expect(removed).toBe(1);
      expect(
        mgr.resolveRequestPromptCacheKey({
          model: "gpt-4.1",
          messages: MULTI_TURN_MESSAGES,
          tools: [SAMPLE_TOOL],
        }),
      ).toBe("forkagent-sess-abc-123");
      mgr.dispose();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("长耗时工具执行期（setInFlightTool）允许 auto 5m Anthropic 路由触发保活", async () => {
    let now = 50_000_000;
    const { client, calls } = createStubClient(() => ({
      promptTokens: 8000,
      cachedInputTokens: 6000,
    }));
    const mgr = new PromptCacheManager({
      config: { ttl: "auto", keepalive: true, maxIdleWarms: 3, minWarmTokens: 4096 },
      humanPaced: true,
      resolveRoute: (model) => ({
        routeKey: `anth|anthropic|https://api.anthropic.com|${model}`,
        provider: "anthropic",
        api: "anthropic",
        baseUrl: "https://api.anthropic.com",
        model,
      }),
      nowFn: () => now,
    });
    const observed = new PromptCacheObservingLLMClient(client, mgr);
    await drain(
      observed.streamChat({
        model: "claude-sonnet-4",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
      }),
    );

    // 正常空闲态（未升档 1h 前）不触发保活
    expect(await mgr.runKeepaliveOnce()).toBe(false);

    // 进入长工具执行期后，允许 5m 路由保活防工具跑完前过期
    mgr.setInFlightTool(true);
    now += 250_000;
    expect(await mgr.runKeepaliveOnce()).toBe(true);
    expect(calls[calls.length - 1]!.isKeepalive).toBe(true);
    mgr.setInFlightTool(false);
    mgr.dispose();
  });

  test("pricing.ts 精确区分 5m (1.25x) 与 1h (2.0x) 缓存写入成本与净节省金额", () => {
    // claude-sonnet: input=$3/1M, cached=$0.3/1M, 5m write=$3.75/1M, 1h write=$6.0/1M
    const cost5m = estimateTokenCostUsd("claude-sonnet-4", 1_000_000, 0, undefined, {
      cacheCreationInputTokens: 1_000_000,
      cacheWriteTtl: "5m",
    });
    const cost1h = estimateTokenCostUsd("claude-sonnet-4", 1_000_000, 0, undefined, {
      cacheCreationInputTokens: 1_000_000,
      cacheWriteTtl: "1h",
    });
    expect(cost5m).toBe(3.75);
    expect(cost1h).toBe(6.0);

    // 命中 1M 省 $2.70，1h 写入 200k 溢价 $0.60 -> 净省 $2.10
    const netSaved = estimateNetCacheSavingsUsd(
      "claude-sonnet-4",
      1_000_000,
      200_000,
      undefined,
      "1h",
    );
    expect(netSaved).toBe(2.1);
  });
});

describe("Agent 端 6 项 Prompt Cache 架构级优化回归测试", () => {
  test("Arch 1: 热态低压力时 runContextPipeline 跳过历史回溯折叠保 Append-Only 前缀；冷态/高压力正常折叠", () => {
    expect(shouldPreserveWarmPrefix({ cacheWarm: true, contextPressureRatio: 0.45 })).toBe(true);
    expect(shouldPreserveWarmPrefix({ cacheWarm: true, contextPressureRatio: 0.75 })).toBe(false);
    expect(shouldPreserveWarmPrefix({ cacheWarm: false, contextPressureRatio: 0.2 })).toBe(false);

    const bigBody = "const line = 1;\n".repeat(40);
    const msgs: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "read a.ts" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "read", arguments: JSON.stringify({ path: "src/a.ts" }) }],
      },
      { role: "tool", toolCallId: "c1", content: bigBody },
      { role: "user", content: "read a.ts again" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c2", name: "read", arguments: JSON.stringify({ path: "src/a.ts" }) }],
      },
      { role: "tool", toolCallId: "c2", content: bigBody },
    ];

    const warmRes = runContextPipeline({
      messages: msgs,
      cacheWarm: true,
      contextPressureRatio: 0.4,
    });
    expect(warmRes.prefixPreservedForCache).toBe(true);
    expect(warmRes.foldedReadCount).toBe(0);
    expect(warmRes.messages[3]!.content).toBe(bigBody);

    const coldRes = runContextPipeline({
      messages: msgs,
      cacheWarm: false,
      contextPressureRatio: 0.4,
    });
    expect(coldRes.prefixPreservedForCache).toBe(false);
    expect(coldRes.foldedReadCount).toBe(1);
    expect(coldRes.messages[3]!.content).toContain("已折叠旧版 read");
  });

  test("Arch 2: preserveToolSchemaForCache=true 时讨论态保持完整 tools Schema 不抖动前缀，写安全交由 permission-guard", async () => {
    const reg = new ToolRegistry();
    for (const [name, readOnly] of [
      ["read", true],
      ["write", false],
      ["edit", false],
    ] as const) {
      reg.register({
        definition: { name, description: name, parameters: { type: "object" } },
        readOnly,
        execute: async () => ({ output: "ok" }),
      });
    }
    const { client } = createStubClient(() => ({ promptTokens: 100 }));
    const prepared = await prepareRoutedTurn({
      userQuery: "讨论一下架构方案利弊，先别改代码",
      rulesOnly: true,
      client,
      mainModel: "claude-sonnet-4",
      fastModel: "claude-haiku",
      routing: { ...DEFAULT_ROUTING_CONFIG, mode: "off" },
      tools: reg,
      writeGuardMode: "auto",
      permissionMode: "auto",
      preserveToolSchemaForCache: true,
    });
    expect(prepared.writeGuard.action).toBe("strip_write_tools");
    expect(prepared.writeGuard.turnPermissionModeOverride).toBe("plan");
    expect(prepared.toolSchemaPreservedForCache).toBe(true);
    expect(prepared.turnTools.definitions().map((d) => d.name)).toEqual([
      "edit",
      "read",
      "write",
    ]);
  });

  test("Arch 3: Anthropic 与 OpenAI-Claude 双滑动断点吃满 4 断点且严格不越界", () => {
    const payload = toAnthropicPayload({
      model: "claude-sonnet-4",
      messages: MULTI_TURN_MESSAGES,
      tools: [SAMPLE_TOOL],
      cacheTtl: "1h",
    }) as Record<string, unknown>;
    const msgs = payload.messages as Array<{ role: string; content: unknown }>;
    // MULTI_TURN_MESSAGES 有 2 条 user（索引 0 与 2），两条均应打上 1h 断点
    const u0 = msgs[0]!.content as Array<Record<string, unknown>>;
    const u2 = msgs[2]!.content as Array<Record<string, unknown>>;
    expect(u0[0]!.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(u2[0]!.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });

    // 统计整个 payload 的 cache_control 断点总数 <= 4
    const jsonStr = JSON.stringify(payload);
    const matches = jsonStr.match(/"cache_control"/g) ?? [];
    expect(matches.length).toBe(4);

    // OpenAI 兼容协议同样支持双滑动 user 断点
    const oaWire = buildOpenAIMessagesWithCacheControl(MULTI_TURN_MESSAGES, "5m");
    const oaMatches = JSON.stringify(oaWire).match(/"cache_control"/g) ?? [];
    expect(oaMatches.length).toBe(3); // system + 2 users
  });

  test("Arch 4: 缓存感知自动压缩阈值策略（cold 提前 8%，warm+1h 延后 4%）", () => {
    expect(
      resolveEffectiveCompactThreshold({
        baseThreshold: 0.75,
        cacheState: "cold",
        cacheTier: "5m",
      }),
    ).toBe(0.67);
    expect(
      resolveEffectiveCompactThreshold({
        baseThreshold: 0.75,
        cacheState: "warm",
        cacheTier: "1h",
      }),
    ).toBe(0.79);
    expect(
      resolveEffectiveCompactThreshold({
        baseThreshold: 0.75,
        cacheState: "warm",
        cacheTier: "5m",
      }),
    ).toBe(0.75);
  });

  test("Arch 5: SystemPromptFreezeTracker 冻结基线并通过 <context_delta> 增量透传中途变更", () => {
    const tracker = new SystemPromptFreezeTracker();
    const base = "Line A\nLine B";
    const r1 = tracker.resolveForTurn(base);
    expect(r1.systemPrompt).toBe(base);
    expect(r1.deltaBlock).toBeUndefined();

    // 中途 USER.md 更新了新偏好：保持 messages[0] 冻结基线不变，产出一次 <context_delta>
    const updated = "Line A\nLine B\n用户偏好: 回答尽量简洁";
    const r2 = tracker.resolveForTurn(updated);
    expect(r2.systemPrompt).toBe(base);
    expect(r2.deltaBlock).toContain("<context_delta");
    expect(r2.deltaBlock).toContain("用户偏好: 回答尽量简洁");

    // 同一版本不重复下发 delta
    const r3 = tracker.resolveForTurn(updated);
    expect(r3.systemPrompt).toBe(base);
    expect(r3.deltaBlock).toBeUndefined();

    // reset 后合入最新基线
    tracker.reset(updated);
    const r4 = tracker.resolveForTurn(updated);
    expect(r4.systemPrompt).toBe(updated);
    expect(r4.deltaBlock).toBeUndefined();
  });

  test("Arch 6: warm 窗口内主对话连续 3 轮 0 命中触发异常自诊断告警，命中后自动消除", async () => {
    let now = 80_000_000;
    let nextCached = 0;
    let nextCreate = 6000;
    const { client } = createStubClient(() => ({
      promptTokens: 8000,
      cachedInputTokens: nextCached,
      cacheCreationInputTokens: nextCreate,
    }));
    const mgr = new PromptCacheManager({
      config: { ttl: "1h", keepalive: false, minWarmTokens: 4096 },
      resolveRoute: (model) => ({
        routeKey: `anth|anthropic|https://api.anthropic.com|${model}`,
        provider: "anthropic",
        api: "anthropic",
        baseUrl: "https://api.anthropic.com",
        model,
      }),
      nowFn: () => now,
    });
    const observed = new PromptCacheObservingLLMClient(client, mgr);

    // 首轮写入激活 warm 窗口
    await drain(
      observed.streamChat({
        model: "claude-sonnet-4",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
      }),
    );
    expect(mgr.getSnapshot().anomalyWarning).toBeNull();

    // 在 warm 窗口内连续 3 轮主对话均返回 cachedInputTokens=0
    nextCreate = 8000;
    for (let i = 0; i < 3; i++) {
      now += 15_000;
      await drain(
        observed.streamChat({
          model: "claude-sonnet-4",
          messages: MULTI_TURN_MESSAGES,
          tools: [SAMPLE_TOOL],
        }),
      );
    }
    expect(mgr.getSnapshot().anomalyWarning).toContain("连续 3 轮");
    expect(formatPromptCacheStatusLine(mgr.getSnapshot())).toContain("⚠");

    // 恢复命中后告警自动消除
    nextCached = 7000;
    nextCreate = 0;
    now += 15_000;
    await drain(
      observed.streamChat({
        model: "claude-sonnet-4",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
      }),
    );
    expect(mgr.getSnapshot().anomalyWarning).toBeNull();
    mgr.dispose();
  });
});

describe("Prompt Cache 深度核查闭环回归测试（7 项边界修复）", () => {
  test("保活重放强制剥离 reasoningEffort（防 thinking 放大 max_tokens）并完整保留 promptCacheKey", async () => {
    let now = 90_000_000;
    const { client, calls } = createStubClient(() => ({
      promptTokens: 8000,
      cachedInputTokens: 6000,
    }));
    const mgr = new PromptCacheManager({
      config: { ttl: "auto", keepalive: true, maxIdleWarms: 3, minWarmTokens: 4096 },
      humanPaced: true,
      resolveRoute: (model) => ({
        routeKey: `oa|openai|https://api.openai.com/v1|${model}`,
        provider: "openai",
        api: "openai",
        baseUrl: "https://api.openai.com/v1",
        model,
      }),
      nowFn: () => now,
    });
    mgr.setSessionCacheKey("sess-sticky-99");
    const observed = new PromptCacheObservingLLMClient(client, mgr);

    await drain(
      observed.streamChat({
        model: "o3",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
        reasoningEffort: "high",
      }),
    );
    expect(calls[0]!.reasoningEffort).toBe("high");
    expect(calls[0]!.promptCacheKey).toBe("forkagent-sess-sticky-99");

    now += 60_000;
    expect(await mgr.runKeepaliveOnce()).toBe(true);
    const keepaliveCall = calls[calls.length - 1]!;
    expect(keepaliveCall.isKeepalive).toBe(true);
    expect(keepaliveCall.maxTokens).toBe(1);
    expect(keepaliveCall.reasoningEffort).toBeUndefined();
    expect(keepaliveCall.promptCacheKey).toBe("forkagent-sess-sticky-99");
    mgr.dispose();
  });

  test("从未产生真实缓存读写的网关（hadCacheActivity=false）绝不白发后台保活请求", async () => {
    let now = 95_000_000;
    const { client, calls } = createStubClient(() => ({
      promptTokens: 12000,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
    }));
    const mgr = new PromptCacheManager({
      config: { ttl: "1h", keepalive: true, maxIdleWarms: 3, minWarmTokens: 4096 },
      humanPaced: true,
      resolveRoute: (model) => ({
        routeKey: `proxy|anthropic|https://proxy.example.com|${model}`,
        provider: "proxy",
        api: "anthropic",
        baseUrl: "https://proxy.example.com",
        model,
      }),
      nowFn: () => now,
    });
    const observed = new PromptCacheObservingLLMClient(client, mgr);

    await drain(
      observed.streamChat({
        model: "claude-sonnet-4",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
      }),
    );
    expect(calls.length).toBe(1);
    expect(await mgr.runKeepaliveOnce()).toBe(false);
    expect(calls.length).toBe(1);

    // 原生 Anthropic 代理拒绝 cache_control 后自动降级 off
    mgr.recordFeatureRejected("claude-sonnet-4", "anthropic_cache_control");
    expect(
      mgr.resolveRequestCacheTtl({
        model: "claude-sonnet-4",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
      }),
    ).toBe("off");
    mgr.dispose();
  });

  test("进程内 subagent (purpose=subagent) 隔离缓存通道：固定 5m 且绝不覆盖主会话重放上下文与热窗状态", async () => {
    let now = 100_000_000;
    let nextCached = 6000;
    const { client, calls } = createStubClient(() => ({
      promptTokens: 8000,
      cachedInputTokens: nextCached,
    }));
    const mgr = new PromptCacheManager({
      config: { ttl: "auto", keepalive: true, minWarmTokens: 4096 },
      humanPaced: true,
      resolveRoute: (model) => ({
        routeKey: `anth|anthropic|https://api.anthropic.com|${model}`,
        provider: "anthropic",
        api: "anthropic",
        baseUrl: "https://api.anthropic.com",
        model,
      }),
      nowFn: () => now,
    });
    const observed = new PromptCacheObservingLLMClient(client, mgr);

    // 主会话两轮（间隔 >5m 触发主会话升档 1h）
    await drain(
      observed.streamChat({
        model: "claude-sonnet-4",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
      }),
    );
    now += 6 * 60 * 1000;
    await drain(
      observed.streamChat({
        model: "claude-sonnet-4",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
      }),
    );
    expect(mgr.getSnapshot().tier).toBe("1h");

    // 期间跑 3 次进程内 subagent（全部 0 命中且 messages 完全不同）
    nextCached = 0;
    for (let i = 0; i < 3; i++) {
      await drain(
        observed.streamChat({
          model: "claude-sonnet-4",
          messages: [
            { role: "system", content: "subagent sys" },
            { role: "user", content: "subagent task" },
          ],
          tools: [SAMPLE_TOOL],
          purpose: "subagent",
          promptCacheKey: "forkagent-sub-test",
        }),
      );
    }
    // subagent 固定走 5m，且主会话 1h 热窗、无异常告警、保活重放消息均不受污染
    expect(calls[calls.length - 1]!.cacheTtl).toBe("5m");
    expect(mgr.getSnapshot().tier).toBe("1h");
    expect(mgr.getSnapshot().anomalyWarning).toBeNull();

    nextCached = 6000;
    expect(await mgr.runKeepaliveOnce()).toBe(true);
    const replayMsgs = calls[calls.length - 1]!.messages;
    expect(replayMsgs[0]!.content).toBe(MULTI_TURN_MESSAGES[0]!.content);
    mgr.dispose();
  });

  test("动态挂载/卸载工具（tools Schema 变更）自动重置路由旧热态，不误报异常未命中", async () => {
    let now = 110_000_000;
    let nextCached = 6000;
    const { client } = createStubClient(() => ({
      promptTokens: 8000,
      cachedInputTokens: nextCached,
      cacheCreationInputTokens: nextCached > 0 ? 0 : 8000,
    }));
    const mgr = new PromptCacheManager({
      config: { ttl: "1h", keepalive: false, minWarmTokens: 4096 },
      resolveRoute: (model) => ({
        routeKey: `anth|anthropic|https://api.anthropic.com|${model}`,
        provider: "anthropic",
        api: "anthropic",
        baseUrl: "https://api.anthropic.com",
        model,
      }),
      nowFn: () => now,
    });
    const observed = new PromptCacheObservingLLMClient(client, mgr);

    await drain(
      observed.streamChat({
        model: "claude-sonnet-4",
        messages: MULTI_TURN_MESSAGES,
        tools: [SAMPLE_TOOL],
      }),
    );
    expect(mgr.getSnapshot().state).toBe("warm");

    // 模拟 /mcp use 新增了一个工具 -> 工具签名变化自动清空旧 guaranteedUntil，当轮 miss 属于正常冷写不计入异常
    const mcpTool: ToolDefinition = {
      name: "mcp_github_list_issues",
      description: "list issues",
      parameters: { type: "object" },
    };
    nextCached = 0;
    now += 10_000;
    await drain(
      observed.streamChat({
        model: "claude-sonnet-4",
        messages: MULTI_TURN_MESSAGES,
        tools: [mcpTool, SAMPLE_TOOL],
      }),
    );
    expect(mgr.getSnapshot().anomalyWarning).toBeNull();
    mgr.dispose();
  });
});
