import { fetchWithRetry, parseSSEStream, readResponseTextSafe } from "../sse.ts";
import type {
  ChatRequest,
  LLMClient,
  Message,
  ModelInfo,
  StreamEvent,
} from "../types.ts";
import type { LLMProtocolAdapter, ProviderConfig } from "./types.ts";

const ANTHROPIC_API_VERSION = "2023-06-01";

const ANTHROPIC_THINKING_BUDGETS: Record<string, number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 32768,
};

function buildCacheControl(
  ttl: "5m" | "1h" | "off" | undefined,
): { type: "ephemeral"; ttl?: "1h" } | undefined {
  if (ttl === "off") return undefined;
  return ttl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
}

function appendAnthropicUserContent(
  messages: Array<{ role: "user" | "assistant"; content: unknown }>,
  content: string | unknown[],
): void {
  const prev = messages[messages.length - 1];
  if (!prev || prev.role !== "user") {
    messages.push({ role: "user", content });
    return;
  }
  const prevBlocks: unknown[] = Array.isArray(prev.content)
    ? (prev.content as unknown[])
    : typeof prev.content === "string" && prev.content.length > 0
      ? [{ type: "text", text: prev.content }]
      : [];
  const nextBlocks: unknown[] = Array.isArray(content)
    ? content
    : content.length > 0
      ? [{ type: "text", text: content }]
      : [];
  prev.content = [...prevBlocks, ...nextBlocks];
}

export function toAnthropicPayload(req: ChatRequest) {
  const systemParts: string[] = [];
  const messages: Array<{ role: "user" | "assistant"; content: unknown }> = [];

  for (const m of req.messages) {
    if (m.role === "system") {
      if (m.content.trim()) systemParts.push(m.content);
      continue;
    }

    if (m.role === "user") {
      if (m.images && m.images.length > 0) {
        const blocks: unknown[] = [];
        for (const img of m.images) {
          if (img.dataBase64) {
            blocks.push({
              type: "image",
              source: {
                type: "base64",
                media_type: img.mimeType || "image/png",
                data: img.dataBase64,
              },
            });
          }
        }
        if (m.content) blocks.push({ type: "text", text: m.content });
        appendAnthropicUserContent(messages, blocks);
      } else {
        appendAnthropicUserContent(messages, m.content);
      }
      continue;
    }

    if (m.role === "assistant") {
      const blocks: unknown[] = [];
      if (m.content) blocks.push({ type: "text", text: m.content });
      if (m.toolCalls && m.toolCalls.length > 0) {
        for (const tc of m.toolCalls) {
          let inputObj: Record<string, unknown> = {};
          try {
            inputObj = JSON.parse(tc.arguments || "{}") as Record<string, unknown>;
          } catch {
            inputObj = {};
          }
          blocks.push({
            type: "tool_use",
            id: tc.id,
            name: tc.name,
            input: inputObj,
          });
        }
      }
      messages.push({
        role: "assistant",
        content: blocks.length > 0 ? blocks : "",
      });
      continue;
    }

    if (m.role === "tool") {
      const toolResultBlock = {
        type: "tool_result",
        tool_use_id: m.toolCallId,
        content: m.content,
      };
      // Anthropic 要求连续 user / tool_result 合并在同一个 user 消息中
      appendAnthropicUserContent(messages, [toolResultBlock]);
    }
  }

  const cacheControl = buildCacheControl(req.cacheTtl);

  const tools =
    req.tools && req.tools.length > 0
      ? req.tools.map((t, idx, arr) => ({
          name: t.name,
          description: t.description,
          input_schema: t.parameters,
          ...(cacheControl && idx === arr.length - 1
            ? { cache_control: cacheControl }
            : {}),
        }))
      : undefined;

  // 多轮/多步工具链中采用双滑动缓存断点（倒数第 2 条 + 最后 1 条 user/tool_result），
  // 连同 system(1) + tools(1) 总计严格 ≤ 4 个断点（吃满 Anthropic 4 断点上限且不越界）
  if (cacheControl && messages.length >= 2) {
    let markedUsers = 0;
    for (let i = messages.length - 1; i >= 0 && markedUsers < 2; i--) {
      const m = messages[i]!;
      if (m.role !== "user") continue;
      if (typeof m.content === "string" && m.content.length > 0) {
        m.content = [
          { type: "text", text: m.content, cache_control: cacheControl },
        ];
        markedUsers++;
      } else if (Array.isArray(m.content) && m.content.length > 0) {
        const last = m.content[m.content.length - 1] as Record<string, unknown>;
        if (last && typeof last === "object") {
          last.cache_control = cacheControl;
          markedUsers++;
        }
      }
    }
  }

  const systemBlocks =
    systemParts.length > 0
      ? [
          {
            type: "text",
            text: systemParts.join("\n\n"),
            ...(cacheControl ? { cache_control: cacheControl } : {}),
          },
        ]
      : undefined;

  const normalizedEffort = req.reasoningEffort?.trim().toLowerCase();
  const thinkingBudget =
    normalizedEffort && normalizedEffort !== "none"
      ? (ANTHROPIC_THINKING_BUDGETS[normalizedEffort] ?? 8192)
      : undefined;
  const maxTokens = thinkingBudget
    ? Math.max(req.maxTokens ?? 8192, thinkingBudget + 4096)
    : (req.maxTokens ?? 8192);

  return {
    model: req.model,
    max_tokens: maxTokens,
    ...(!thinkingBudget && req.temperature !== undefined
      ? { temperature: req.temperature }
      : {}),
    ...(thinkingBudget
      ? { thinking: { type: "enabled", budget_tokens: thinkingBudget } }
      : {}),
    ...(systemBlocks ? { system: systemBlocks } : {}),
    messages,
    ...(tools ? { tools } : {}),
    stream: true,
  };
}

class AnthropicNativeClient implements LLMClient {
  /** 记录不支持显式 ttl: "1h" 的模型/代理路由，避免后续重复 400 */
  private readonly unsupported1hModels = new Set<string>();
  /** 记录完全不支持 cache_control 的第三方 /v1/messages 转换代理 */
  private readonly unsupportedCacheControlModels = new Set<string>();

  constructor(private readonly provider: ProviderConfig) {}

  async listModels(): Promise<ModelInfo[]> {
    const base = this.provider.baseUrl.replace(/\/+$/, "");
    const url = base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
    try {
      const res = await fetch(url, {
        headers: {
          "x-api-key": this.provider.apiKey,
          "anthropic-version": ANTHROPIC_API_VERSION,
          ...(this.provider.headers ?? {}),
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return [];
      const json = (await res.json()) as {
        data?: Array<{ id?: string; display_name?: string }>;
      };
      return (json.data ?? [])
        .filter((m): m is { id: string; display_name?: string } => Boolean(m.id))
        .map((m) => ({
          id: m.id,
          displayName: m.display_name,
          contextWindow: 200_000,
        }));
    } catch {
      return [];
    }
  }

  async *streamChat(request: ChatRequest): AsyncGenerator<StreamEvent> {
    const base = this.provider.baseUrl.replace(/\/+$/, "");
    const url = base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`;
    let effectiveCacheTtl: ChatRequest["cacheTtl"] =
      this.unsupportedCacheControlModels.has(request.model)
        ? "off"
        : request.cacheTtl === "1h" && this.unsupported1hModels.has(request.model)
          ? "5m"
          : request.cacheTtl;
    const headers = {
      "content-type": "application/json",
      "x-api-key": this.provider.apiKey,
      "anthropic-version": ANTHROPIC_API_VERSION,
      ...(this.provider.headers ?? {}),
    };

    const sendReq = (ttl: ChatRequest["cacheTtl"]) =>
      fetchWithRetry(
        url,
        {
          method: "POST",
          headers,
          body: JSON.stringify(toAnthropicPayload({ ...request, cacheTtl: ttl })),
          signal: request.signal,
        },
        { timeoutMs: 90_000, maxRetries: 2 },
      );

    let res = await sendReq(effectiveCacheTtl);

    if (!res.ok || !res.body) {
      let errText = await readResponseTextSafe(res, request.signal);
      // 1. 第三方 Anthropic 代理/旧版网关明确拒绝 ttl: "1h" 时，自动降级 5m 重试
      if (
        effectiveCacheTtl === "1h" &&
        (res.status === 400 || res.status === 422) &&
        /\b(ttl|1h)\b/i.test(errText)
      ) {
        this.unsupported1hModels.add(request.model);
        request.onCacheFeatureRejected?.("explicit_1h");
        effectiveCacheTtl = "5m";
        res = await sendReq("5m");
        if (!res.ok || !res.body) {
          errText = await readResponseTextSafe(res, request.signal);
        }
      }
      // 2. 若代理连 5m cache_control 块都不支持（如极简转换网关），自动剥离 cache_control 重试并记忆
      if (
        (!res.ok || !res.body) &&
        effectiveCacheTtl !== "off" &&
        (res.status === 400 || res.status === 422) &&
        /\b(cache_control|ephemeral)\b/i.test(errText)
      ) {
        this.unsupportedCacheControlModels.add(request.model);
        request.onCacheFeatureRejected?.("anthropic_cache_control");
        effectiveCacheTtl = "off";
        res = await sendReq("off");
        if (!res.ok || !res.body) {
          errText = await readResponseTextSafe(res, request.signal);
        }
      }
      if (!res.ok || !res.body) {
        throw new Error(
          `Anthropic API 请求失败 (HTTP ${res.status}): ${errText.slice(0, 300)}`,
        );
      }
    }

    let promptTokens = 0;
    let cachedInputTokens = 0;
    let cacheCreationInputTokens = 0;
    let completionTokens = 0;
    let finishReason: string | null = null;
    let toolIndex = 0;
    const blockToToolIdx = new Map<number, number>();

    for await (const rawData of parseSSEStream(res.body, {
      idleTimeoutMs: 90_000,
      signal: request.signal,
    })) {
      if (!rawData || rawData === "[DONE]") continue;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(rawData) as Record<string, unknown>;
      } catch {
        continue;
      }

      const type = String(ev.type ?? "");
      if (type === "error") {
        const errObj = ev.error as { type?: string; message?: string } | undefined;
        const msg = errObj?.message || JSON.stringify(ev.error ?? ev);
        throw new Error(
          `Anthropic API 流式响应错误${errObj?.type ? ` (${errObj.type})` : ""}: ${String(msg).slice(0, 300)}`,
        );
      }
      if (type === "message_start") {
        const msg = ev.message as {
          usage?: {
            input_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          };
        } | undefined;
        const u = msg?.usage;
        if (u) {
          const rawIn = typeof u.input_tokens === "number" ? u.input_tokens : 0;
          cachedInputTokens =
            typeof u.cache_read_input_tokens === "number"
              ? u.cache_read_input_tokens
              : 0;
          cacheCreationInputTokens =
            typeof u.cache_creation_input_tokens === "number"
              ? u.cache_creation_input_tokens
              : 0;
          promptTokens = rawIn + cachedInputTokens + cacheCreationInputTokens;
        }
        continue;
      }
      if (type === "content_block_start") {
        const idx = Number(ev.index ?? 0);
        const block = ev.content_block as
          | { type?: string; id?: string; name?: string }
          | undefined;
        if (block?.type === "tool_use" && block.id && block.name) {
          const curIdx = toolIndex++;
          blockToToolIdx.set(idx, curIdx);
          yield {
            type: "tool_call_delta",
            index: curIdx,
            id: block.id,
            name: block.name,
            argumentsDelta: "",
          };
        }
        continue;
      }
      if (type === "content_block_delta") {
        const idx = Number(ev.index ?? 0);
        const delta = ev.delta as
          | {
              type?: string;
              text?: string;
              thinking?: string;
              partial_json?: string;
            }
          | undefined;
        if (delta?.type === "text_delta" && delta.text) {
          yield { type: "text_delta", text: delta.text };
          continue;
        }
        if (delta?.type === "thinking_delta" && delta.thinking) {
          yield { type: "reasoning_delta", text: delta.thinking };
          continue;
        }
        if (
          delta?.type === "input_json_delta" &&
          delta.partial_json !== undefined
        ) {
          const mappedIdx = blockToToolIdx.get(idx) ?? 0;
          yield {
            type: "tool_call_delta",
            index: mappedIdx,
            argumentsDelta: delta.partial_json,
          };
        }
        continue;
      }
      if (type === "message_delta") {
        const delta = ev.delta as { stop_reason?: string } | undefined;
        if (delta?.stop_reason) finishReason = delta.stop_reason;
        const usage = ev.usage as { output_tokens?: number } | undefined;
        if (typeof usage?.output_tokens === "number") {
          completionTokens = usage.output_tokens;
        }
      }
    }

    if (promptTokens > 0 || completionTokens > 0) {
      yield {
        type: "usage",
        usage: {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
          ...(cacheCreationInputTokens > 0 ? { cacheCreationInputTokens } : {}),
        },
      };
    }
    yield { type: "done", finishReason: finishReason ?? "stop" };
  }
}

export const anthropicProtocolAdapter: LLMProtocolAdapter = {
  name: "anthropic",
  label: "Anthropic Messages",
  description: "零依赖 Anthropic 原生 /v1/messages SSE 流式协议（按需懒加载）",
  source: "lazy-builtin",
  createClient(provider: ProviderConfig): LLMClient {
    return new AnthropicNativeClient(provider);
  },
};

export default anthropicProtocolAdapter;
