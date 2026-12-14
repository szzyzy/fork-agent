import type {
  LLMClient,
  ModelInfo,
  StreamChatOptions,
  StreamEvent,
} from "./types.ts";

export interface FallbackEventInfo {
  fromModel: string;
  toModel: string;
  attempt: number;
  error: string;
}

export interface FallbackLLMClientOptions {
  /** 底层真实客户端（如 MultiProviderLLMClient 或 OpenAICompatClient） */
  inner: LLMClient;
  /**
   * 候选备用模型解析器：
   * - 可传静态数组（所有请求共享备胎链）
   * - 或传动态函数 `(requestedModel) => string[]`（实现慢车道只切备用旗舰、快车道可升档旗舰的策略隔离）
   */
  fallbackModels: string[] | ((requestedModel: string) => string[]);
  /** 触发容灾切换时的观测回调（绝不抛异常影响主流程） */
  onFallback?: (info: FallbackEventInfo) => void;
}

/**
 * 透明模型容灾装饰器（Decorator Pattern，实现统一 LLMClient 接口）：
 * - 当主模型在**首包到达前**发生网络/5xx/429/鉴权故障时，自动按序切换下一个备用模型；
 * - 一旦已向下游吐出任意有效输出（text / reasoning / tool_call），绝不中途静默切模型，防止拼接错乱；
 * - AbortSignal 主动取消时立即终止，不触发容灾切换。
 */
export class FallbackLLMClient implements LLMClient {
  private readonly inner: LLMClient;
  private readonly resolveFallbacks: (requestedModel: string) => string[];
  private readonly onFallback?: (info: FallbackEventInfo) => void;

  constructor(options: FallbackLLMClientOptions) {
    this.inner = options.inner;
    this.resolveFallbacks = Array.isArray(options.fallbackModels)
      ? () => options.fallbackModels as string[]
      : options.fallbackModels;
    this.onFallback = options.onFallback;
  }

  private buildCandidates(primaryModel: string): string[] {
    const seen = new Set<string>();
    const list: string[] = [];
    const pushUnique = (m: string) => {
      const trimmed = m.trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      list.push(trimmed);
    };
    pushUnique(primaryModel);
    for (const fb of this.resolveFallbacks(primaryModel)) {
      pushUnique(fb);
    }
    return list;
  }

  async *streamChat(options: StreamChatOptions): AsyncGenerator<StreamEvent> {
    const candidates = this.buildCandidates(options.model);
    let lastError: unknown;

    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i]!;
      let emittedContent = false;

      try {
        for await (const event of this.inner.streamChat({
          ...options,
          model: candidate,
        })) {
          if (
            event.type === "text_delta" ||
            event.type === "reasoning_delta" ||
            event.type === "tool_call_delta"
          ) {
            emittedContent = true;
          }
          yield event;
        }
        return;
      } catch (err) {
        lastError = err;
        // 用户主动中断或已输出部分内容：直接向上抛出，绝不重复/错乱拼接
        if (options.signal?.aborted || emittedContent) {
          throw err;
        }
        const nextModel = candidates[i + 1];
        if (!nextModel) {
          throw err;
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        try {
          this.onFallback?.({
            fromModel: candidate,
            toModel: nextModel,
            attempt: i + 1,
            error: errMsg,
          });
        } catch {
          // 观测回调异常绝不影响容灾主流程
        }
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error(String(lastError ?? "所有候选模型均调用失败"));
  }

  async listModels(): Promise<ModelInfo[]> {
    return this.inner.listModels ? this.inner.listModels() : [];
  }
}
