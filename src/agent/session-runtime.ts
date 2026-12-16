import type { LLMClient, Message, ToolDefinition } from "../llm/types.ts";
import { getPromptCacheManager } from "../llm/prompt-cache.ts";
import type { SessionTree } from "../session/tree.ts";
import { compactHistoryWithFastModel, type CompactResult } from "./compactor.ts";
import { analyzeContextBudget } from "./context.ts";

export interface ContextWindowInfo {
  tokens: number;
  source: "api" | "estimate";
}

/**
 * 统一解析当前会话的上下文窗口占用（CLI REPL / /goal / RPC / Web UI 共用同一口径）：
 * 1. 优先采用最近一步 API 真实回传值（或 SessionTree HEAD 节点持久化值）；
 * 2. 无实测值时（root / compaction / 旧会话）回退本地启发式估算（含 Tool Definitions Schema）。
 */
export function resolveContextWindowInfo(options: {
  session: SessionTree;
  systemPrompt: string;
  toolDefinitions: ToolDefinition[];
  lastReportedWindowTokens: number | null | undefined;
}): ContextWindowInfo {
  if (typeof options.lastReportedWindowTokens === "number" && options.lastReportedWindowTokens > 0) {
    return { tokens: options.lastReportedWindowTokens, source: "api" };
  }
  const persisted = options.session.getHeadWindowTokens();
  if (persisted > 0) {
    return { tokens: persisted, source: "api" };
  }
  const estimated = analyzeContextBudget(
    options.session.getActiveMessages(options.systemPrompt),
    options.toolDefinitions,
  ).totalTokens;
  return { tokens: estimated, source: "estimate" };
}

/**
 * 将单轮新产生的消息落盘至 SessionTree，并在末尾 assistant 节点持久化真实 API 窗口占用。
 */
export function appendTurnMessagesWithWindowTokens(
  session: SessionTree,
  newMessages: Message[],
  lastWindowTokens: number,
): void {
  newMessages.forEach((msg, idx) => {
    const isFinalAssistant =
      idx === newMessages.length - 1 &&
      msg.role === "assistant" &&
      lastWindowTokens > 0;
    session.appendMessage(
      msg,
      isFinalAssistant ? { windowTokens: lastWindowTokens } : undefined,
    );
  });
}

/**
 * 统一自动上下文压缩门禁（CLI 主循环 / /goal / RPC 共用）：
 * 触发判断优先使用 API 实测窗口占用（含 Tool Schema），达到阈值时由小脑执行无损 Compaction。
 */
export async function maybeAutoCompact(options: {
  session: SessionTree;
  client: LLMClient;
  fastModel: string;
  systemPrompt: string;
  toolDefinitions: ToolDefinition[];
  lastReportedWindowTokens: number | null | undefined;
  maxTokens: number;
  compactThreshold: number;
  keepRecentMessages: number;
  onBeforeCompact?: (info: {
    usedTokens: number;
    source: "api" | "estimate";
    triggerLimit: number;
  }) => void;
  onCompacted?: (result: CompactResult) => void;
}): Promise<{
  compacted: boolean;
  activeMessages: Message[];
  result?: CompactResult;
}> {
  let activeMessages = options.session.getActiveMessages(options.systemPrompt);
  const historyOnly = activeMessages.filter((m) => m.role !== "system");
  if (historyOnly.length <= options.keepRecentMessages) {
    return { compacted: false, activeMessages };
  }

  const win = resolveContextWindowInfo({
    session: options.session,
    systemPrompt: options.systemPrompt,
    toolDefinitions: options.toolDefinitions,
    lastReportedWindowTokens: options.lastReportedWindowTokens,
  });
  const triggerLimit = Math.floor(options.maxTokens * options.compactThreshold);

  if (win.tokens < triggerLimit) {
    return { compacted: false, activeMessages };
  }

  options.onBeforeCompact?.({
    usedTokens: win.tokens,
    source: win.source,
    triggerLimit,
  });

  try {
    const result = await compactHistoryWithFastModel({
      client: options.client,
      fastModel: options.fastModel,
      historyMessages: historyOnly,
      keepRecentMessages: options.keepRecentMessages,
    });
    options.session.appendCompaction({
      summary: result.summary,
      compactedCount: result.compactedCount,
      keptMessages: result.keptMessages,
    });
    getPromptCacheManager(options.client)?.invalidate("compact");
    activeMessages = options.session.getActiveMessages(options.systemPrompt);
    options.onCompacted?.(result);
    return { compacted: true, activeMessages, result };
  } catch {
    // 压缩失败不影响主对话继续
    return { compacted: false, activeMessages };
  }
}
