import { completeText } from "../llm/complete.ts";
import { isFastModelFatallyUnhealthy } from "../llm/health.ts";
import type { LLMClient } from "../llm/types.ts";

/**
 * 小脑模型实战场景 #1：自动给会话或分叉生成简洁短标题（4~12 字）。
 * 带超时与容错降级：绝不因为起标题失败而阻塞主对话流程。
 */
export async function generateShortTitle(options: {
  client: LLMClient;
  fastModel: string;
  text: string;
  timeoutMs?: number;
}): Promise<string> {
  const fallback = options.text.replace(/\s+/g, " ").trim().slice(0, 14) || "新会话";
  if (isFastModelFatallyUnhealthy(options.client)) {
    return fallback;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 5000);

  try {
    const { text } = await completeText({
      client: options.client,
      model: options.fastModel,
      systemPrompt:
        "你是一个标题生成器。根据用户的输入，返回一个 4 到 12 个字的简短中文标题。不要加引号、句号或任何解释。",
      prompt: options.text.slice(0, 300),
      temperature: 0.2,
      signal: controller.signal,
    });
    const cleaned = text
      .replace(/^["'「『【]+|["'」』】.。!！]+$/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 20);
    return cleaned || fallback;
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}
