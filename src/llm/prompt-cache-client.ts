import type { PromptCacheManager } from "./prompt-cache.ts";
import { isOneShotRequest } from "./prompt-cache-policy.ts";
import type {
  LLMClient,
  ModelInfo,
  StreamChatOptions,
  StreamEvent,
} from "./types.ts";

/**
 * 零侵入 Prompt Cache 生命周期装饰器（与 HealthObservingLLMClient / FallbackLLMClient 同构）
 */
export class PromptCacheObservingLLMClient implements LLMClient {
  constructor(
    public readonly inner: LLMClient,
    public readonly cacheManager: PromptCacheManager,
  ) {}

  listModels(): Promise<ModelInfo[]> {
    return this.inner.listModels ? this.inner.listModels() : Promise.resolve([]);
  }

  async *streamChat(options: StreamChatOptions): AsyncGenerator<StreamEvent> {
    const isKeepalive = Boolean(options.isKeepalive);
    const isIsolated =
      options.purpose === "subagent" ||
      options.purpose === "fast" ||
      options.purpose === "wrapup";
    const isMain = !isIsolated && !isOneShotRequest(options.messages, options.tools);
    const resolvedTtl = this.cacheManager.resolveRequestCacheTtl(options);
    const resolvedPromptCacheKey = this.cacheManager.resolveRequestPromptCacheKey(options);

    if (isMain && !isKeepalive) {
      this.cacheManager.onMainRequestStart(options.model, false, options.tools);
    }

    let promptTokens = 0;
    let cachedInputTokens = 0;
    let cacheCreationInputTokens = 0;
    let sawUsage = false;

    const forwardedOptions: StreamChatOptions = {
      ...options,
      cacheTtl: resolvedTtl,
      ...(resolvedPromptCacheKey ? { promptCacheKey: resolvedPromptCacheKey } : {}),
    };

    for await (const ev of this.inner.streamChat({
      ...forwardedOptions,
      onCacheFeatureRejected: (feat) => {
        this.cacheManager.recordFeatureRejected(options.model, feat);
        options.onCacheFeatureRejected?.(feat);
      },
    })) {
      if (ev.type === "usage") {
        sawUsage = true;
        promptTokens = ev.usage.promptTokens;
        cachedInputTokens = ev.usage.cachedInputTokens ?? 0;
        cacheCreationInputTokens = ev.usage.cacheCreationInputTokens ?? 0;
      }
      yield ev;
    }

    if (isMain && !isKeepalive && sawUsage && !options.signal?.aborted) {
      this.cacheManager.recordResponseUsage({
        client: this.inner,
        options: forwardedOptions,
        resolvedTtl,
        promptTokens,
        cachedInputTokens,
        cacheCreationInputTokens,
        isKeepalive: false,
      });
    }
  }
}

/** 沿装饰器链递归提取 PromptCacheManager */
export function getPromptCacheManager(
  client: LLMClient | undefined,
): PromptCacheManager | undefined {
  let cursor: unknown = client;
  const seen = new Set<unknown>();
  while (cursor && typeof cursor === "object" && !seen.has(cursor)) {
    seen.add(cursor);
    if (cursor instanceof PromptCacheObservingLLMClient) {
      return cursor.cacheManager;
    }
    cursor = "inner" in cursor ? (cursor as { inner?: unknown }).inner : undefined;
  }
  return undefined;
}
