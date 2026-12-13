/**
 * 统一的消息、工具定义与流式事件类型（借鉴 Pi 的 pi-ai 协议抽象）
 */

export interface ToolCall {
  id: string;
  name: string;
  /** 模型生成的 JSON 参数字符串（流式阶段会分片到达，拼齐后交给工具解析） */
  arguments: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** 标准 JSON Schema 对象，描述工具入参结构 */
  parameters: Record<string, unknown>;
}

export interface ImageAttachment {
  mimeType: string;
  dataBase64: string;
  filePath?: string;
  label?: string;
  sizeBytes?: number;
}

export type Message =
  | { role: "system"; content: string }
  | { role: "user"; content: string; images?: ImageAttachment[] }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/**
 * 上层消费的标准化流式事件：
 * Stage 2 新增 tool_call_delta，用来承载流式分片到达的工具调用。
 */
export type StreamEvent =
  | { type: "reasoning_delta"; text: string }
  | { type: "text_delta"; text: string }
  | {
      type: "tool_call_delta";
      index: number;
      id?: string;
      name?: string;
      argumentsDelta?: string;
    }
  | { type: "usage"; usage: TokenUsage }
  | { type: "done"; finishReason: string | null };

export interface StreamChatOptions {
  model: string;
  messages: Message[];
  tools?: ToolDefinition[];
  temperature?: number;
  reasoningEffort?: "low" | "medium" | "high";
  signal?: AbortSignal;
}

export interface ModelInfo {
  id: string;
  displayName?: string;
  label?: string;
  ownedBy?: string;
  contextWindow?: number;
  supportsTools?: boolean;
  supportsReasoning?: boolean;
}

/** LLM 客户端最小接口，方便 AgentLoop 解耦具体实现及编写 Mock 测试 */
export interface LLMClient {
  streamChat(options: StreamChatOptions): AsyncGenerator<StreamEvent>;
  listModels?(): Promise<ModelInfo[]>;
}
