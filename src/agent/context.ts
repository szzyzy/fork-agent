import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "../llm/types.ts";

export interface ContextBudgetBreakdown {
  systemTokens: number;
  conversationTokens: number;
  toolOutputTokens: number;
  totalTokens: number;
  messageCount: number;
}

/**
 * 零依赖中英文混合 Token 估算器：
 * - 中文/全角字符按约 0.85 token/字 估算
 * - 英文/代码/数字按约 4 字符/token 估算
 * 用于上下文预算条展示与自动 Compaction 阈值判断（无需引入重型 tiktoken WASM）
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjkChars = 0;
  let otherChars = 0;

  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkChars++;
    } else {
      otherChars++;
    }
  }

  return Math.ceil(cjkChars * 0.85 + otherChars / 4);
}

/**
 * 估算整个 messages 数组的 Token 占用构成（System / 对话 / 工具输出）
 */
export function analyzeContextBudget(messages: Message[]): ContextBudgetBreakdown {
  let systemTokens = 0;
  let conversationTokens = 0;
  let toolOutputTokens = 0;

  for (const m of messages) {
    // 每条消息的 JSON 角色包装开销约 4 tokens
    let msgTokens = 4 + estimateTokens(m.content);
    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      for (const tc of m.toolCalls) {
        msgTokens += 6 + estimateTokens(tc.name) + estimateTokens(tc.arguments);
      }
    }

    if (m.role === "system") {
      systemTokens += msgTokens;
    } else if (m.role === "tool") {
      toolOutputTokens += msgTokens;
    } else {
      conversationTokens += msgTokens;
    }
  }

  return {
    systemTokens,
    conversationTokens,
    toolOutputTokens,
    totalTokens: systemTokens + conversationTokens + toolOutputTokens,
    messageCount: messages.length,
  };
}

/**
 * 大工具输出自动落盘截断（Tool Output Spilling）：
 * 超过 maxInlineChars 时，将完整原文保存到 `.forkagent/tool-outputs/<ts>-<tool>.log`，
 * 上下文中只保留头尾摘要 + 落盘文件路径，模型需要时可用 read 按行号精准查阅。
 */
export function spillLargeToolOutput(
  text: string,
  options: {
    spillDir: string;
    toolName: string;
    maxInlineChars?: number;
  },
): { output: string; spilledPath?: string } {
  const maxChars = options.maxInlineChars ?? 12_000;
  if (text.length <= maxChars) {
    return { output: text };
  }

  let spilledPath: string | undefined;
  try {
    mkdirSync(options.spillDir, { recursive: true });
    const stamp = Date.now().toString(36);
    const safeTool = options.toolName.replace(/[^a-zA-Z0-9_-]/g, "");
    spilledPath = join(options.spillDir, `${stamp}-${safeTool}.log`);
    writeFileSync(spilledPath, text, "utf-8");
  } catch {
    spilledPath = undefined;
  }

  const headSize = Math.floor(maxChars * 0.65);
  const tailSize = maxChars - headSize;
  const omitted = text.length - maxChars;
  const spillHint = spilledPath
    ? `完整输出已落盘: ${spilledPath}（如需中间细节请用 read 分段查看）`
    : "已截断以保护上下文窗口";

  return {
    output: `${text.slice(0, headSize)}\n\n... [已省略 ${omitted} 字符 | ${spillHint}] ...\n\n${text.slice(-tailSize)}`,
    spilledPath,
  };
}

/**
 * 渲染终端可视化 Token 预算进度条
 */
export function renderBudgetBar(
  usedTokens: number,
  maxTokens: number,
  width = 24,
): string {
  const ratio = maxTokens > 0 ? Math.min(1, usedTokens / maxTokens) : 0;
  const filled = Math.round(ratio * width);
  const empty = Math.max(0, width - filled);
  const pct = Math.round(ratio * 100);
  return `[${"█".repeat(filled)}${"░".repeat(empty)}] ${pct}%`;
}
