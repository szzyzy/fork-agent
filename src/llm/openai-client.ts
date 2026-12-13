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
      tool_calls?: OpenAIToolCallDelta[];
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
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
  }>;
}

export interface OpenAIClientConfig {
  apiKey: string;
  baseUrl: string;
  /** 发送给网关（如 Magpie / OpenRouter）的客户端标识，默认 ForkAgent/0.3 */
  userAgent?: string;
  clientName?: string;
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

  constructor(config: OpenAIClientConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl;
    this.clientName = config.clientName ?? "ForkAgent";
    this.userAgent = config.userAgent ?? `${this.clientName}/0.3`;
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

    const response = await fetch(url, { headers });
    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(
        `拉取模型列表失败 (${response.status} ${response.statusText}): ${errorText.slice(0, 300)}`,
      );
    }

    const json = (await response.json()) as OpenAIModelsResponse;
    return (json.data ?? []).map((m) => ({
      id: m.id,
      displayName: m.display_name,
      label: m.magpie_label,
      ownedBy: m.owned_by,
      contextWindow: m.context_window ?? m.context_length,
      supportsTools: m.tool_call,
      supportsReasoning: m.reasoning,
    }));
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
      // 请求在最后一个 chunk 附带 token 用量（不支持该字段的服务通常会忽略）
      stream_options: { include_usage: true },
    };

    if (options.temperature !== undefined) {
      body.temperature = options.temperature;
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

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
        "User-Agent": this.userAgent,
        "X-Title": this.clientName,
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
