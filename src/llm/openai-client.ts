import { parseSSEStream } from "./sse.ts";
import type {
  LLMClient,
  Message,
  ModelInfo,
  StreamChatOptions,
  StreamEvent,
} from "./types.ts";

interface OpenAIToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

interface OpenAIChatChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      /** DeepSeek-R1 / 部分推理模型返回的思考过程字段 */
      reasoning_content?: string | null;
      /** OpenRouter 等兼容网关返回的思考过程字段 */
      reasoning?: string | null;
      tool_calls?: OpenAIToolCallDelta[];
    };
    finish_reason?: string | null;
  }>;
  error?: {
    message?: string;
    type?: string;
    code?: string | number;
  } | string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
    /** DeepSeek 原生缓存命中字段 */
    prompt_cache_hit_tokens?: number;
  } | null;
}

interface OpenAIModelsResponse {
  data?: Array<{
    id: string;
    display_name?: string;
    magpie_label?: string;
    owned_by?: string;
    context_window?: number;
    context_length?: number;
    tool_call?: boolean;
    reasoning?: boolean;
    reasoning_levels?: string[];
    supported_reasoning_levels?: Array<{ effort?: string }>;
    pricing?: {
      prompt?: string | number;
      completion?: string | number;
    };
  }>;
}

export interface OpenAIClientConfig {
  apiKey: string;
  baseUrl: string;
  /** 发送给网关（如 Magpie / OpenRouter）的客户端标识，默认 ForkAgent/0.3 */
  userAgent?: string;
  clientName?: string;
  /** 可恢复错误（429/5xx/网络抖动）最大自动重试次数，默认 2 */
  maxRetries?: number;
  /** 指数退避初始延迟（毫秒），默认 600 */
  baseRetryDelayMs?: number;
  /** 流式响应单 chunk 间最大静默超时（毫秒），默认 90000（防半开连接永久挂死） */
  streamIdleTimeoutMs?: number;
}

const RETRYABLE_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504]);

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (!trimmed) return null;
  const sec = Number(trimmed);
  if (Number.isFinite(sec) && sec > 0) {
    return Math.min(10_000, sec * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return Math.min(10_000, delta);
  }
  return null;
}

function jitteredBackoffMs(baseMs: number, attempt: number): number {
  const exp = baseMs * Math.pow(2, attempt);
  const jitter = 0.8 + Math.random() * 0.4; // ±20% 防并发惊群
  return Math.max(10, Math.round(exp * jitter));
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 把内部统一 Message 转换成 OpenAI /v1/chat/completions 要求的线格式（wire format）
 */
function toOpenAIMessage(msg: Message): Record<string, unknown> {
  switch (msg.role) {
    case "system":
      return { role: "system", content: msg.content };

    case "user":
      if (msg.images && msg.images.length > 0) {
        const parts: Array<Record<string, unknown>> = [];
        if (msg.content) {
          parts.push({ type: "text", text: msg.content });
        }
        for (const img of msg.images) {
          parts.push({
            type: "image_url",
            image_url: {
              url: `data:${img.mimeType};base64,${img.dataBase64}`,
            },
          });
        }
        return { role: "user", content: parts };
      }
      return { role: "user", content: msg.content };

    case "assistant": {
      const out: Record<string, unknown> = {
        role: "assistant",
        // 当只调用工具而无正文时，部分兼容服务端更偏好 null 而非空串
        content: msg.content || null,
      };
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        out.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: tc.arguments,
          },
        }));
      }
      return out;
    }

    case "tool":
      return {
        role: "tool",
        tool_call_id: msg.toolCallId,
        content: msg.content,
      };
  }
}

/**
 * OpenAI 兼容协议客户端（零第三方 SDK 依赖）
 * 任何实现 /v1/chat/completions 的服务（DeepSeek / OpenRouter / Kimi / Ollama / OpenAI）都能直接接入。
 */
export class OpenAICompatClient implements LLMClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly userAgent: string;
  private readonly clientName: string;
  private readonly maxRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly streamIdleTimeoutMs: number;
  /** 记录明确不支持 reasoning_effort 参数的模型，避免重复触发 HTTP 400 */
  private readonly unsupportedReasoningModels = new Set<string>();
  /** 网关是否支持 stream_options（遇旧网关 400/422 时自动降级并缓存） */
  private supportsStreamOptions = true;

  constructor(config: OpenAIClientConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.clientName = config.clientName ?? "ForkAgent";
    this.userAgent = config.userAgent ?? `${this.clientName}/0.3`;
    this.maxRetries = Math.max(0, config.maxRetries ?? 2);
    this.baseRetryDelayMs = Math.max(10, config.baseRetryDelayMs ?? 600);
    this.streamIdleTimeoutMs = Math.max(0, config.streamIdleTimeoutMs ?? 90_000);
  }

  /**
   * 调用 GET /v1/models 动态拉取可用模型列表（适配 Magpie 等 OpenAI 兼容网关）
   */
  async listModels(): Promise<ModelInfo[]> {
    const url = `${this.baseUrl}/models`;
    const headers: Record<string, string> = {
      "User-Agent": this.userAgent,
      "X-Title": this.clientName,
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(
        `拉取模型列表失败 (${response.status} ${response.statusText}): ${errorText.slice(0, 300)}`,
      );
    }

    const json = (await response.json()) as OpenAIModelsResponse;
    return (json.data ?? []).map((m) => {
      const levelsRaw =
        Array.isArray(m.reasoning_levels) && m.reasoning_levels.length > 0
          ? m.reasoning_levels
          : Array.isArray(m.supported_reasoning_levels)
            ? m.supported_reasoning_levels
                .map((x) => x?.effort)
                .filter((x): x is string => typeof x === "string" && x.trim() !== "")
            : undefined;
      const reasoningLevels = levelsRaw
        ? [...new Set(levelsRaw.map((l) => l.trim().toLowerCase()).filter(Boolean))]
        : undefined;

      const promptPerTok = Number(m.pricing?.prompt);
      const completionPerTok = Number(m.pricing?.completion);
      const pricing =
        Number.isFinite(promptPerTok) &&
        Number.isFinite(completionPerTok) &&
        (promptPerTok > 0 || completionPerTok > 0)
          ? {
              inputPer1M: Math.round(promptPerTok * 1_000_000 * 1000) / 1000,
              outputPer1M: Math.round(completionPerTok * 1_000_000 * 1000) / 1000,
            }
          : undefined;

      return {
        id: m.id,
        displayName: m.display_name,
        label: m.magpie_label,
        ownedBy: m.owned_by,
        contextWindow: m.context_window ?? m.context_length,
        supportsTools: m.tool_call,
        supportsReasoning: m.reasoning,
        ...(reasoningLevels && reasoningLevels.length > 0
          ? { reasoningLevels }
          : {}),
        ...(pricing ? { pricing } : {}),
      };
    });
  }

  async *streamChat(options: StreamChatOptions): AsyncGenerator<StreamEvent> {
    if (!this.apiKey) {
      throw new Error(
        "未配置 API Key。请复制 .env.example 为 .env 并填写 LLM_API_KEY（或设置 OPENAI_API_KEY）。",
      );
    }

    const url = `${this.baseUrl}/chat/completions`;
    const body: Record<string, unknown> = {
      model: options.model,
      messages: options.messages.map(toOpenAIMessage),
      stream: true,
      // 请求在最后一个 chunk 附带 token 用量（旧网关若报 400/422 会自动降级剥离并缓存）
      ...(this.supportsStreamOptions ? { stream_options: { include_usage: true } } : {}),
    };

    if (options.temperature !== undefined) {
      body.temperature = options.temperature;
    }
    if (options.maxTokens !== undefined && options.maxTokens > 0) {
      body.max_tokens = options.maxTokens;
    }
    if (
      options.reasoningEffort &&
      !this.unsupportedReasoningModels.has(options.model)
    ) {
      body.reasoning_effort = options.reasoningEffort;
    }

    if (options.tools && options.tools.length > 0) {
      body.tools = options.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }

    let requestBody = JSON.stringify(body);
    let strippedReasoningOnce = false;
    let strippedStreamOptionsOnce = false;
    let response: Response | null = null;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
            "User-Agent": this.userAgent,
            "X-Title": this.clientName,
          },
          body: requestBody,
          signal: options.signal,
        });

        if (res.ok) {
          response = res;
          break;
        }

        const errorText = await res.text().catch(() => "");
        // 兼容不支持 reasoning_effort 的 OpenAI 兼容网关/模型：遇到 400/422 时自动剥离该字段原地重试 1 次并缓存
        if (
          !strippedReasoningOnce &&
          body.reasoning_effort !== undefined &&
          (res.status === 400 || res.status === 422) &&
          /reasoning|effort|unknown|unrecognized|unsupported|invalid|extra/i.test(
            errorText,
          )
        ) {
          strippedReasoningOnce = true;
          this.unsupportedReasoningModels.add(options.model);
          delete body.reasoning_effort;
          requestBody = JSON.stringify(body);
          attempt--;
          continue;
        }

        // 兼容不支持 stream_options 的旧 OpenAI 兼容网关/本地推理服务：400/422 自动剥离并缓存
        if (
          !strippedStreamOptionsOnce &&
          body.stream_options !== undefined &&
          (res.status === 400 || res.status === 422) &&
          /stream_options|include_usage/i.test(errorText)
        ) {
          strippedStreamOptionsOnce = true;
          this.supportsStreamOptions = false;
          delete body.stream_options;
          requestBody = JSON.stringify(body);
          attempt--;
          continue;
        }

        lastError = new Error(
          `LLM API 请求失败 (${res.status} ${res.statusText}): ${errorText.slice(0, 400)}`,
        );

        if (!RETRYABLE_HTTP_STATUS.has(res.status) || attempt >= this.maxRetries) {
          throw lastError;
        }

        const delayMs =
          parseRetryAfterMs(res.headers.get("retry-after")) ??
          jitteredBackoffMs(this.baseRetryDelayMs, attempt);
        await sleepWithAbort(delayMs, options.signal);
      } catch (err) {
        if (options.signal?.aborted) {
          throw err;
        }
        const errObj = err instanceof Error ? err : new Error(String(err));
        if (lastError && errObj === lastError) {
          throw errObj;
        }
        lastError = errObj;
        if (attempt >= this.maxRetries) {
          throw errObj;
        }
        await sleepWithAbort(
          jitteredBackoffMs(this.baseRetryDelayMs, attempt),
          options.signal,
        );
      }
    }

    if (!response) {
      throw lastError ?? new Error("LLM API 请求失败");
    }

    if (!response.body) {
      throw new Error("LLM API 响应体为空，无法读取流式数据。");
    }

    let finishReason: string | null = null;

    for await (const data of parseSSEStream(response.body, {
      idleTimeoutMs: this.streamIdleTimeoutMs,
      signal: options.signal,
    })) {
      let chunk: OpenAIChatChunk;
      try {
        chunk = JSON.parse(data) as OpenAIChatChunk;
      } catch {
        // 某些兼容服务可能发非 JSON 心跳负载，容错跳过
        continue;
      }

      if (chunk.error) {
        const errMsg =
          typeof chunk.error === "string"
            ? chunk.error
            : chunk.error.message || JSON.stringify(chunk.error);
        throw new Error(`LLM API 流式响应错误: ${errMsg.slice(0, 400)}`);
      }

      if (chunk.usage) {
        const cachedInputTokens =
          chunk.usage.prompt_tokens_details?.cached_tokens ??
          chunk.usage.prompt_cache_hit_tokens ??
          0;
        yield {
          type: "usage",
          usage: {
            promptTokens: chunk.usage.prompt_tokens ?? 0,
            completionTokens: chunk.usage.completion_tokens ?? 0,
            totalTokens: chunk.usage.total_tokens ?? 0,
            ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
          },
        };
      }

      const choice = chunk.choices?.[0];
      if (!choice) continue;

      const reasoningText =
        choice.delta?.reasoning_content ?? choice.delta?.reasoning;
      if (reasoningText) {
        yield {
          type: "reasoning_delta",
          text: reasoningText,
        };
      }

      if (choice.delta?.content) {
        yield {
          type: "text_delta",
          text: choice.delta.content,
        };
      }

      if (choice.delta?.tool_calls) {
        for (const tc of choice.delta.tool_calls) {
          yield {
            type: "tool_call_delta",
            index: tc.index ?? 0,
            id: tc.id,
            name: tc.function?.name,
            argumentsDelta: tc.function?.arguments,
          };
        }
      }

      if (choice.finish_reason) {
        finishReason = choice.finish_reason;
      }
    }

    yield { type: "done", finishReason };
  }
}
