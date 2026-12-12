/**
 * 统一的消息与流式事件类型（借鉴 Pi 的 pi-ai 协议抽象思想）
 * 后续 Stage 2 会在这里扩展 tool_calls 与 tool 角色消息。
 */

export type Role = "system" | "user" | "assistant";

export interface Message {
  role: Role;
  content: string;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/**
 * 上层消费的标准化流式事件：
 * 把底层 OpenAI SSE 的 JSON 结构解耦，未来接入 Anthropic / Gemini 只需改适配层。
 */
export type StreamEvent =
  | { type: "reasoning_delta"; text: string }
  | { type: "text_delta"; text: string }
  | { type: "usage"; usage: TokenUsage }
  | { type: "done"; finishReason: string | null };

export interface StreamChatOptions {
  model: string;
  messages: Message[];
  temperature?: number;
  signal?: AbortSignal;
}
