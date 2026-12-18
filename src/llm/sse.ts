/**
 * 从零手写 SSE (Server-Sent Events) 流式解析器
 *
 * 为什么不能直接把网络 chunk 当成一整行 JSON 解析？
 * 因为 TCP/HTTP 分包是任意字节边界的：
 * 1. 一个 UTF-8 中文字符（3 字节）可能被拆在两个 chunk 里 -> 必须用 TextDecoder({ stream: true })
 * 2. 一行 `data: {...}\n` 可能被拆成两半到达 -> 必须用 buffer 暂存未闭合的残余行
 * 3. 一个 chunk 里也可能一次包含多条 `data: ...` 事件
 */
export interface ParseSSEOptions {
  /** 单次 chunk 之间最大允许静默时长（毫秒），超时主动取消流并抛错防止半开连接永久挂死 */
  idleTimeoutMs?: number;
  /** 可选外部中止信号，触发时立即取消 reader 并退出 */
  signal?: AbortSignal;
}

function readChunkWithGuard(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  options?: ParseSSEOptions,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  const idleMs = options?.idleTimeoutMs;
  const signal = options?.signal;
  if ((!idleMs || idleMs <= 0) && !signal) {
    return reader.read();
  }
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("SSE 流已被中断"));
  }

  return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      void reader.cancel().catch(() => {});
      reject(err);
    };

    const onAbort = () => {
      const reason = signal?.reason;
      fail(reason instanceof Error ? reason : new Error("SSE 流已被中断"));
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (idleMs && idleMs > 0) {
      timer = setTimeout(() => {
        fail(new Error(`LLM 流式响应空闲超时 (${idleMs}ms 未收到任何数据)`));
      }, idleMs);
    }

    reader.read().then(
      (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

const RETRYABLE_HTTP_STATUS = new Set([408, 429, 499, 500, 502, 503, 504, 529]);

/**
 * 带响应头超时保护的 fetch：
 * - 响应头返回后清理超时定时器，但保留 outerSignal 联动中止能力（流式正文期间仍可切断底层连接）
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 90_000,
): Promise<Response> {
  if (!timeoutMs || timeoutMs <= 0) {
    return fetch(url, init);
  }
  const outerSignal = init.signal;
  if (outerSignal?.aborted) {
    throw outerSignal.reason ?? new Error("请求已被中止");
  }
  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort(new Error(`LLM 网关响应头超时 (${timeoutMs}ms)`));
  }, timeoutMs);

  const combinedSignal =
    outerSignal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([outerSignal, timeoutController.signal])
      : timeoutController.signal;
  const onOuterAbort =
    outerSignal && typeof AbortSignal.any !== "function"
      ? () => timeoutController.abort(outerSignal.reason ?? new Error("请求已被中止"))
      : undefined;
  if (onOuterAbort) {
    outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
  }

  try {
    return await fetch(url, { ...init, signal: combinedSignal });
  } catch (err) {
    if (onOuterAbort) outerSignal?.removeEventListener("abort", onOuterAbort);
    if (timedOut) {
      throw new Error(`LLM 网关响应头超时 (${timeoutMs}ms)`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 带超时与 AbortSignal 保护的响应文本读取（防止非 2xx 错误响应体挂起导致永久阻塞）
 */
export async function readResponseTextSafe(
  res: Response,
  signal?: AbortSignal,
  timeoutMs = 15_000,
): Promise<string> {
  if (signal?.aborted) return "";
  return new Promise<string>((resolve) => {
    let settled = false;
    const finish = (val: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(val);
    };
    const onAbort = () => finish("");
    const timer = setTimeout(() => finish(""), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    res.text().then(finish, () => finish(""));
  });
}

/**
 * 带瞬态错误指数退避重试的 fetch（供 Anthropic / Gemini 原生客户端复用）
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options?: { timeoutMs?: number; maxRetries?: number; baseDelayMs?: number },
): Promise<Response> {
  const timeoutMs = options?.timeoutMs ?? 90_000;
  const maxRetries = options?.maxRetries ?? 2;
  const baseDelayMs = options?.baseDelayMs ?? 600;
  let lastErr: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (init.signal?.aborted) {
      throw init.signal.reason ?? new Error("请求已被中止");
    }
    try {
      const res = await fetchWithTimeout(url, init, timeoutMs);
      if (res.ok || !RETRYABLE_HTTP_STATUS.has(res.status) || attempt >= maxRetries) {
        return res;
      }
      const retryAfterSec = Number(res.headers.get("retry-after"));
      const delayMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(15_000, retryAfterSec * 1000)
          : Math.min(10_000, baseDelayMs * 2 ** attempt);
      void res.body?.cancel().catch(() => {});
      await sleepWithSignal(delayMs, init.signal);
    } catch (err) {
      lastErr = err;
      if (init.signal?.aborted || attempt >= maxRetries) throw err;
      const delayMs = Math.min(10_000, baseDelayMs * 2 ** attempt);
      await sleepWithSignal(delayMs, init.signal);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function sleepWithSignal(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("请求已被中止"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("请求已被中止"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function* parseSSEStream(
  stream: ReadableStream<Uint8Array>,
  options?: ParseSSEOptions,
): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  const idleMs = options?.idleTimeoutMs ?? 0;
  let lastDataAt = Date.now();

  try {
    while (true) {
      const remainingIdleMs =
        idleMs > 0 ? Math.max(1, idleMs - (Date.now() - lastDataAt)) : 0;
      const { value, done } = await readChunkWithGuard(reader, {
        signal: options?.signal,
        idleTimeoutMs: remainingIdleMs,
      });
      if (done) break;

      // stream: true 告诉解码器：末尾如果出现不完整的多字节 UTF-8，暂存等下一个 chunk 拼齐
      buffer += decoder.decode(value, { stream: true });

      // 兼容 \r\n 和 \n 两种换行符
      const lines = buffer.split(/\r?\n/);
      // 最后一段可能是不完整的行，留到下一轮拼接
      buffer = lines.pop() ?? "";

      let yieldedInChunk = false;
      for (const line of lines) {
        const payload = extractSSEData(line);
        if (payload === null) continue;
        if (payload === "[DONE]") return;
        lastDataAt = Date.now();
        yieldedInChunk = true;
        yield payload;
      }

      // 防网关持续发 `: keep-alive` 空注释心跳掩盖上游卡死：仅收到有效 data 负载才刷新空闲时钟
      if (!yieldedInChunk && idleMs > 0 && Date.now() - lastDataAt >= idleMs) {
        void reader.cancel().catch(() => {});
        throw new Error(
          `LLM 流式响应空闲超时 (${idleMs}ms 仅收到心跳/空行，未收到有效数据)`,
        );
      }
    }

    // 流结束时冲刷解码器和残余 buffer
    buffer += decoder.decode();
    if (buffer.length > 0) {
      const payload = extractSSEData(buffer);
      if (payload !== null && payload !== "[DONE]") {
        yield payload;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * 提取单行 SSE 中的 data 负载；忽略空行、注释行（: ping）以及其他字段。
 */
function extractSSEData(line: string): string | null {
  if (!line || line.startsWith(":")) return null;
  if (!line.startsWith("data:")) return null;

  // SSE 规范：data: 后若紧跟一个可选空格，只剥离这一个空格
  const raw = line.slice(5);
  return raw.startsWith(" ") ? raw.slice(1) : raw;
}
