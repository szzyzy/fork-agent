import type { LLMClient, Message, ReasoningEffort, TokenUsage } from "./types.ts";

export interface CompleteTextOptions {
  client: LLMClient;
  model: string;
  prompt: string;
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
  signal?: AbortSignal;
}

/**
 * 一次性文本补全辅助函数（主要供“小脑模型”在后台调用：起标题、压缩摘要、提炼记忆、安全预检等）
 */
export async function completeText(
  options: CompleteTextOptions,
): Promise<{ text: string; usage: TokenUsage | null }> {
  const messages: Message[] = [];
  if (options.systemPrompt) {
    messages.push({ role: "system", content: options.systemPrompt });
  }
  messages.push({ role: "user", content: options.prompt });

  let text = "";
  let usage: TokenUsage | null = null;

  for await (const event of options.client.streamChat({
    model: options.model,
    messages,
    temperature: options.temperature ?? 0.2,
    ...(options.maxTokens !== undefined && options.maxTokens > 0
      ? { maxTokens: options.maxTokens }
      : {}),
    ...(options.reasoningEffort
      ? { reasoningEffort: options.reasoningEffort }
      : {}),
    signal: options.signal,
  })) {
    if (event.type === "text_delta") {
      text += event.text;
    } else if (event.type === "usage") {
      usage = event.usage;
    }
  }

  return { text: text.trim(), usage };
}
