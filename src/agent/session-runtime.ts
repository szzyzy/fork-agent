import type { LLMClient, Message, ToolDefinition } from "../llm/types.ts";
import {
  getPromptCacheManager,
  type PromptCacheState,
  type PromptCacheWireTier,
} from "../llm/prompt-cache.ts";
import type { SessionTree } from "../session/tree.ts";
import type { CerebellumHub } from "./cerebellum/index.ts";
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
 * 缓存感知的自动压缩阈值策略（Cache-Aware Compaction Timing）：
 * - 若当前 Prompt Cache 已过期（cold）：反正下轮要重新冷写，提前 8% 顺手压缩最划算；
 * - 若当前处于 1h 热态（warm + 1h）：已付 2x 写缓存成本，延后 4%（上限 92%）充分榨干热缓存；
 * - 其余场景维持原阈值不变。
 */
export function resolveEffectiveCompactThreshold(params: {
  baseThreshold: number;
  cacheState?: PromptCacheState;
  cacheTier?: PromptCacheWireTier | null;
}): number {
  const base = Math.min(0.95, Math.max(0.3, params.baseThreshold));
  if (params.cacheState === "cold") {
    return Math.max(0.5, Math.round((base - 0.08) * 100) / 100);
  }
  if (params.cacheState === "warm" && params.cacheTier === "1h") {
    return Math.min(0.92, Math.round((base + 0.04) * 100) / 100);
  }
  return base;
}

/**
 * 统一自动上下文压缩门禁（CLI 主循环 / /goal / RPC 共用）：
 * 触发判断优先使用 API 实测窗口占用（含 Tool Schema），并结合 Prompt Cache 热/冷态动态调整触发点。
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
  /** 可选：统一小脑协作中枢（启用时经由 P0 通道执行并记录真实省 Token ROI） */
  cerebellum?: CerebellumHub;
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
  const cacheSnap = getPromptCacheManager(options.client)?.getSnapshot();
  const effectiveThreshold = resolveEffectiveCompactThreshold({
    baseThreshold: options.compactThreshold,
    cacheState: cacheSnap?.state,
    cacheTier: cacheSnap?.tier,
  });
  const triggerLimit = Math.floor(options.maxTokens * effectiveThreshold);

  if (win.tokens < triggerLimit) {
    return { compacted: false, activeMessages };
  }

  options.onBeforeCompact?.({
    usedTokens: win.tokens,
    source: win.source,
    triggerLimit,
  });

  try {
    let result: CompactResult;
    if (options.cerebellum) {
      const res = await options.cerebellum.runAdhoc<CompactResult>({
        id: "context.compact",
        priority: "P0",
        degradePolicy: "fallback-main",
        timeoutMs: 25_000,
        execute: async (execCtx) => {
          const compactRes = await compactHistoryWithFastModel({
            client: execCtx.client,
            fastModel: execCtx.model,
            historyMessages: historyOnly,
            keepRecentMessages: options.keepRecentMessages,
          });
          const afterEst = analyzeContextBudget(
            [
              { role: "system", content: options.systemPrompt },
              { role: "user", content: compactRes.summary },
              ...compactRes.keptMessages,
            ],
            options.toolDefinitions,
          ).totalTokens;
          return {
            value: compactRes,
            estimatedSavedTokens: Math.max(0, win.tokens - afterEst),
            summary: `压缩 ${compactRes.compactedCount} 条早期历史`,
          };
        },
      });
      if (!res.ok || !res.value) {
        return { compacted: false, activeMessages };
      }
      result = res.value;
    } else {
      result = await compactHistoryWithFastModel({
        client: options.client,
        fastModel: options.fastModel,
        historyMessages: historyOnly,
        keepRecentMessages: options.keepRecentMessages,
      });
    }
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
