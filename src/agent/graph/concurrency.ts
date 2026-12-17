/**
 * 零依赖有界并发池与全局超时/中止联动原语：
 * 同时供 Graph Engine 波次调度、动态 Fan-out 与 SubagentManager.runParallel 复用。
 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (items.length === 0) return [];
  const concurrency = Math.max(1, Math.min(items.length, Math.floor(limit) || 1));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      if (signal?.aborted) break;
      const idx = nextIndex++;
      results[idx] = await worker(items[idx]!, idx);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
  return results;
}

export interface LinkedAbortHandle {
  controller: AbortController;
  signal: AbortSignal;
  getReason: () => "external" | "global_timeout" | "budget_exceeded" | undefined;
  abortWithReason: (reason: "external" | "global_timeout" | "budget_exceeded") => void;
  dispose: () => void;
}

/**
 * 派生图级统一 AbortController，串联外部 signal、全局超时定时器与预算硬熔断。
 */
export function createLinkedAbortController(
  parentSignal?: AbortSignal,
  globalTimeoutMs?: number,
): LinkedAbortHandle {
  const controller = new AbortController();
  let reason: "external" | "global_timeout" | "budget_exceeded" | undefined;

  const abortWithReason = (r: "external" | "global_timeout" | "budget_exceeded") => {
    if (controller.signal.aborted) return;
    reason = r;
    controller.abort(r);
  };

  const onParentAbort = () => abortWithReason("external");
  if (parentSignal) {
    if (parentSignal.aborted) {
      abortWithReason("external");
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  if (
    typeof globalTimeoutMs === "number" &&
    Number.isFinite(globalTimeoutMs) &&
    globalTimeoutMs > 0 &&
    !controller.signal.aborted
  ) {
    timer = setTimeout(() => abortWithReason("global_timeout"), globalTimeoutMs);
  }

  const dispose = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  };

  return {
    controller,
    signal: controller.signal,
    getReason: () => reason,
    abortWithReason,
    dispose,
  };
}
