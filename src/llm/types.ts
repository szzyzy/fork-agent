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
  /** 命中 Prompt Cache 的输入 Token 数（包含在 promptTokens 内） */
  cachedInputTokens?: number;
  /** 写入 Prompt Cache 的输入 Token 数（如 Anthropic cache_creation_input_tokens） */
  cacheCreationInputTokens?: number;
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

/**
 * 模型思考级别真实值（如 none / minimal / low / medium / high / xhigh / max 等，
 * 具体合法值以各模型 /v1/models 返回的 reasoning_levels 或配置为准）。
 */
export type ReasoningEffort = string;

/** 用户可控思考级别档位：auto=按车道自动取当前模型合法档位 | 具体档位名=为当前模型显式锁定 */
export type ReasoningEffortSetting = "auto" | ReasoningEffort;

/** 兜底默认思考级别列表（仅当网关 /v1/models 未返回 reasoning_levels 时使用） */
export const DEFAULT_REASONING_LEVELS: readonly string[] = [
  "none",
  "low",
  "medium",
  "high",
];

/** 归一化解析思考级别字符串（支持 off→none 别名），空串返回 undefined */
export function parseReasoningEffortSetting(
  raw: string | undefined,
): ReasoningEffortSetting | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (!v) return undefined;
  if (v === "off") return "none";
  if (!/^[a-z0-9_-]{1,24}$/.test(v)) return undefined;
  return v;
}

/**
 * 结合模型真实能力（ModelInfo）解析当前模型实际支持的固定思考级别列表：
 * - 若模型明确不支持思考（supportsReasoning === false）返回 []；
 * - 若网关返回了真实 reasoningLevels 则原样返回（去重保序）；
 * - 否则回退到 DEFAULT_REASONING_LEVELS。
 */
export function getModelSupportedReasoningLevels(
  modelInfo?: Pick<ModelInfo, "supportsReasoning" | "reasoningLevels">,
): string[] {
  if (modelInfo?.supportsReasoning === false) return [];
  if (modelInfo?.reasoningLevels && modelInfo.reasoningLevels.length > 0) {
    return [...new Set(modelInfo.reasoningLevels.map((l) => l.trim().toLowerCase()).filter(Boolean))];
  }
  return [...DEFAULT_REASONING_LEVELS];
}

/**
 * 为指定模型从其真实支持的固定列表中挑选合法思考级别：
 * - 显式指定且在合法列表内：原样返回（如 "max" / "xhigh"）；
 * - auto 模式：快车道取该模型合法列表最低档，慢车道优先 "high" 否则取最高档；
 * - 显式指定但不在该模型合法列表内：返回 undefined（调用方拒绝或提示）。
 */
export function resolveEffortForModel(options: {
  setting: ReasoningEffortSetting;
  lane: "fast" | "slow";
  supportedLevels: string[];
  fallbackFast?: string;
  fallbackSlow?: string;
}): string | undefined {
  const { setting, lane, supportedLevels } = options;
  if (supportedLevels.length === 0) return undefined;

  const normalized = parseReasoningEffortSetting(setting) ?? "auto";
  if (normalized !== "auto") {
    return supportedLevels.includes(normalized) ? normalized : undefined;
  }

  if (lane === "fast") {
    if (options.fallbackFast && supportedLevels.includes(options.fallbackFast)) {
      return options.fallbackFast;
    }
    return supportedLevels[0];
  }

  if (options.fallbackSlow && supportedLevels.includes(options.fallbackSlow)) {
    return options.fallbackSlow;
  }
  if (supportedLevels.includes("high")) return "high";
  return supportedLevels[supportedLevels.length - 1];
}

export type PromptCacheRejectedFeature =
  | "explicit_1h"
  | "anthropic_cache_control"
  | "openai_cache_control"
  | "openai_prompt_cache_key";

export interface StreamChatOptions {
  model: string;
  messages: Message[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
  /** 可选调用用途标记（供健康监测区分大脑/小脑，以及隔离进程内 subagent / wrapup 收尾请求不污染主会话缓存时钟） */
  purpose?: "main" | "fast" | "subagent" | "wrapup";
  /** 可选 Prompt Cache TTL 提示（由 PromptCacheManager 解析并透传给支持显式 TTL 的协议层） */
  cacheTtl?: "5m" | "1h" | "off";
  /** OpenAI 协议会话级缓存粘性路由键（遇不支持网关返回 400/422 自动剥离并记忆） */
  promptCacheKey?: string;
  /** 内部标记：本次请求属于后台轻量保活重放 */
  isKeepalive?: boolean;
  /** 协议层遇 400/422 自动降级缓存扩展字段时通知 PromptCacheManager 持久化记忆 */
  onCacheFeatureRejected?: (feature: PromptCacheRejectedFeature) => void;
  signal?: AbortSignal;
}

/** 协议适配层统一请求别名（与 StreamChatOptions 保持同一契约） */
export type ChatRequest = StreamChatOptions;

export interface ModelInfo {
  id: string;
  displayName?: string;
  label?: string;
  ownedBy?: string;
  contextWindow?: number;
  supportsTools?: boolean;
  supportsReasoning?: boolean;
  /** 网关 /v1/models 返回的真实固定思考级别列表（如 ["low","high","max"] 或 ["high","xhigh"]） */
  reasoningLevels?: string[];
  /** 网关 /v1/models 返回的真实单价（USD / 1M tokens） */
  pricing?: {
    inputPer1M: number;
    outputPer1M: number;
  };
}

/** LLM 客户端最小接口，方便 AgentLoop 解耦具体实现及编写 Mock 测试 */
export interface LLMClient {
  streamChat(options: StreamChatOptions): AsyncGenerator<StreamEvent>;
  listModels?(): Promise<ModelInfo[]>;
}
