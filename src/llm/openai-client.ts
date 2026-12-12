import { parseSSEStream } from "./sse.ts";
import type { StreamChatOptions, StreamEvent } from "./types.ts";

interface OpenAIChatChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      /** DeepSeek-R1 / 部分推理模型返回的思考过程字段 */
      reasoning_content?: string | null;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  } | null;
}

export interface OpenAIClientConfig {
  apiKey: string;
  baseUrl: string;
}

/**
 * OpenAI 兼容协议客户端（零第三方 SDK 依赖）
 * 任何实现 /v1/chat/completions 的服务（DeepSeek / OpenRouter / Kimi / Ollama / OpenAI）都能直接接入。
 */
export class OpenAICompatClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(config: OpenAIClientConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl;
  }

  async *streamChat(options: StreamChatOptions): AsyncGenerator<StreamEvent> {
    if (!this.apiKey) {
      throw new Error(
        "未配置 API Key。请复制 .env.example 为 .env 并填写 LLM_API_KEY（或设置 OPENAI_API_KEY）。",
      );
    }

    const url = `${this.baseUrl}/chat/completions`;
    const body = {
      model: options.model,
      messages: options.messages,
      stream: true,
      // 请求在最后一个 chunk 附带 token 用量（不支持该字段的服务通常会忽略）
      stream_options: { include_usage: true },
      ...(options.temperature !== undefined
        ? { temperature: options.temperature }
        : {}),
    };

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: options.signal,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(
        `LLM API 请求失败 (${response.status} ${response.statusText}): ${errorText.slice(0, 400)}`,
      );
    }

    if (!response.body) {
      throw new Error("LLM API 响应体为空，无法读取流式数据。");
    }

    let finishReason: string | null = null;

    for await (const data of parseSSEStream(response.body)) {
      let chunk: OpenAIChatChunk;
      try {
        chunk = JSON.parse(data) as OpenAIChatChunk;
      } catch {
        // 某些兼容服务可能发非 JSON 心跳负载，容错跳过
        continue;
      }

      if (chunk.usage) {
        yield {
          type: "usage",
          usage: {
            promptTokens: chunk.usage.prompt_tokens ?? 0,
            completionTokens: chunk.usage.completion_tokens ?? 0,
            totalTokens: chunk.usage.total_tokens ?? 0,
          },
        };
      }

      const choice = chunk.choices?.[0];
      if (!choice) continue;

      if (choice.delta?.reasoning_content) {
        yield {
          type: "reasoning_delta",
          text: choice.delta.reasoning_content,
        };
      }

      if (choice.delta?.content) {
        yield {
          type: "text_delta",
          text: choice.delta.content,
        };
      }

      if (choice.finish_reason) {
        finishReason = choice.finish_reason;
      }
    }

    yield { type: "done", finishReason };
  }
}
