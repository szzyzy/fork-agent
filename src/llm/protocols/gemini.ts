import { fetchWithRetry, parseSSEStream, readResponseTextSafe } from "../sse.ts";
import type {
  ChatRequest,
  LLMClient,
  ModelInfo,
  ReasoningEffort,
  StreamEvent,
} from "../types.ts";
import type { LLMProtocolAdapter, ProviderConfig } from "./types.ts";

const GEMINI_THINKING_BUDGETS: Record<string, number> = {
  none: 0,
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 24576,
  xhigh: 24576,
  max: 32768,
};

function appendGeminiUserParts(
  contents: Array<{ role: "user" | "model"; parts: unknown[] }>,
  parts: unknown[],
): void {
  const safeParts = parts.length > 0 ? parts : [{ text: "" }];
  const prev = contents[contents.length - 1];
  if (prev && prev.role === "user") {
    prev.parts.push(...safeParts);
    return;
  }
  contents.push({ role: "user", parts: [...safeParts] });
}

export function toGeminiPayload(req: ChatRequest) {
  const systemTexts: string[] = [];
  const contents: Array<{ role: "user" | "model"; parts: unknown[] }> = [];

  for (const m of req.messages) {
    if (m.role === "system") {
      if (m.content.trim()) systemTexts.push(m.content);
      continue;
    }
    if (m.role === "user") {
      const parts: unknown[] = [];
      if (m.images && m.images.length > 0) {
        for (const img of m.images) {
          if (img.dataBase64) {
            parts.push({
              inlineData: {
                mimeType: img.mimeType || "image/png",
                data: img.dataBase64,
              },
            });
          }
        }
      }
      if (m.content) parts.push({ text: m.content });
      appendGeminiUserParts(contents, parts);
      continue;
    }
    if (m.role === "assistant") {
      const parts: unknown[] = [];
      if (m.content) parts.push({ text: m.content });
      if (m.toolCalls && m.toolCalls.length > 0) {
        for (const tc of m.toolCalls) {
          let argsObj: Record<string, unknown> = {};
          try {
            argsObj = JSON.parse(tc.arguments || "{}") as Record<string, unknown>;
          } catch {
            argsObj = {};
          }
          parts.push({ functionCall: { name: tc.name, args: argsObj } });
        }
      }
      contents.push({ role: "model", parts: parts.length > 0 ? parts : [{ text: "" }] });
      continue;
    }
    if (m.role === "tool") {
      const fnRespPart = {
        functionResponse: {
          name: m.name,
          response: { output: m.content },
        },
      };
      // Gemini 要求连续 user / functionResponse 合并在同一条 user 消息的 parts 数组中
      appendGeminiUserParts(contents, [fnRespPart]);
    }
  }

  const tools =
    req.tools && req.tools.length > 0
      ? [
          {
            functionDeclarations: req.tools.map((t) => ({
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            })),
          },
        ]
      : undefined;

  return {
    ...(systemTexts.length > 0
      ? { systemInstruction: { parts: [{ text: systemTexts.join("\n\n") }] } }
      : {}),
    contents,
    ...(tools ? { tools } : {}),
    generationConfig: {
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.maxTokens !== undefined ? { maxOutputTokens: req.maxTokens } : {}),
      ...(req.reasoningEffort !== undefined
        ? {
            thinkingConfig: {
              thinkingBudget:
                GEMINI_THINKING_BUDGETS[req.reasoningEffort.trim().toLowerCase()] ??
                8192,
            },
          }
        : {}),
    },
  };
}

class GeminiNativeClient implements LLMClient {
  constructor(private readonly provider: ProviderConfig) {}

  async listModels(): Promise<ModelInfo[]> {
    const base = this.provider.baseUrl.replace(/\/+$/, "");
    const url = `${base}/models?key=${encodeURIComponent(this.provider.apiKey)}`;
    try {
      const res = await fetch(url, {
        headers: this.provider.headers,
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return [];
      const json = (await res.json()) as {
        models?: Array<{
          name?: string;
          displayName?: string;
          inputTokenLimit?: number;
        }>;
      };
      return (json.models ?? [])
        .filter((m) => Boolean(m.name))
        .map((m) => ({
          id: m.name!.replace(/^models\//, ""),
          displayName: m.displayName,
          contextWindow: m.inputTokenLimit,
        }));
    } catch {
      return [];
    }
  }

  async *streamChat(request: ChatRequest): AsyncGenerator<StreamEvent> {
    const base = this.provider.baseUrl.replace(/\/+$/, "");
    const modelName = request.model.replace(/^models\//, "");
    const url = `${base}/models/${encodeURIComponent(modelName)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(this.provider.apiKey)}`;

    const res = await fetchWithRetry(
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.provider.headers ?? {}),
        },
        body: JSON.stringify(toGeminiPayload(request)),
        signal: request.signal,
      },
      { timeoutMs: 90_000, maxRetries: 2 },
    );

    if (!res.ok || !res.body) {
      const errText = await readResponseTextSafe(res, request.signal);
      throw new Error(
        `Gemini API 请求失败 (HTTP ${res.status}): ${errText.slice(0, 300)}`,
      );
    }

    let toolIndex = 0;
    let finishReason: string | null = null;
    let promptTokens = 0;
    let cachedInputTokens = 0;
    let completionTokens = 0;

    for await (const rawData of parseSSEStream(res.body, {
      idleTimeoutMs: 90_000,
      signal: request.signal,
    })) {
      if (!rawData || rawData === "[DONE]") continue;
      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(rawData) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (chunk.error) {
        const errObj = chunk.error as { status?: string; code?: number; message?: string };
        const msg = errObj.message || JSON.stringify(chunk.error);
        throw new Error(
          `Gemini API 流式响应错误${errObj.status || errObj.code ? ` (${errObj.status ?? errObj.code})` : ""}: ${String(msg).slice(0, 300)}`,
        );
      }

      const candidates = Array.isArray(chunk.candidates)
        ? (chunk.candidates as Array<{
            content?: {
              parts?: Array<{
                text?: string;
                thought?: boolean;
                functionCall?: { name?: string; args?: Record<string, unknown> };
              }>;
            };
            finishReason?: string;
          }>)
        : [];

      for (const cand of candidates) {
        if (cand.finishReason) finishReason = cand.finishReason;
        for (const part of cand.content?.parts ?? []) {
          if (part.thought && part.text) {
            yield { type: "reasoning_delta", text: part.text };
          } else if (part.text) {
            yield { type: "text_delta", text: part.text };
          } else if (part.functionCall?.name) {
            const idx = toolIndex++;
            yield {
              type: "tool_call_delta",
              index: idx,
              id: `gemini_call_${idx}_${Date.now().toString(36)}`,
              name: part.functionCall.name,
              argumentsDelta: JSON.stringify(part.functionCall.args ?? {}),
            };
          }
        }
      }

      const usage = chunk.usageMetadata as
        | {
            promptTokenCount?: number;
            candidatesTokenCount?: number;
            thoughtsTokenCount?: number;
            cachedContentTokenCount?: number;
          }
        | undefined;
      if (usage) {
        if (typeof usage.promptTokenCount === "number") {
          promptTokens = usage.promptTokenCount;
        }
        const candOut = typeof usage.candidatesTokenCount === "number" ? usage.candidatesTokenCount : 0;
        const thoughtOut = typeof usage.thoughtsTokenCount === "number" ? usage.thoughtsTokenCount : 0;
        if (candOut > 0 || thoughtOut > 0) {
          completionTokens = candOut + thoughtOut;
        }
        if (typeof usage.cachedContentTokenCount === "number") {
          cachedInputTokens = usage.cachedContentTokenCount;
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
        },
      };
    }
    yield { type: "done", finishReason: finishReason ?? "stop" };
  }
}

export const geminiProtocolAdapter: LLMProtocolAdapter = {
  name: "gemini",
  label: "Google Gemini",
  description: "零依赖 Google Gemini 原生 streamGenerateContent SSE 协议（按需懒加载）",
  source: "lazy-builtin",
  createClient(provider: ProviderConfig): LLMClient {
    return new GeminiNativeClient(provider);
  },
};

export default geminiProtocolAdapter;
