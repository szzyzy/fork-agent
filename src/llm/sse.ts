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

export async function* parseSSEStream(
  stream: ReadableStream<Uint8Array>,
  options?: ParseSSEOptions,
): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await readChunkWithGuard(reader, options);
      if (done) break;

      // stream: true 告诉解码器：末尾如果出现不完整的多字节 UTF-8，暂存等下一个 chunk 拼齐
      buffer += decoder.decode(value, { stream: true });

      // 兼容 \r\n 和 \n 两种换行符
      const lines = buffer.split(/\r?\n/);
      // 最后一段可能是不完整的行，留到下一轮拼接
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        const payload = extractSSEData(line);
        if (payload === null) continue;
        if (payload === "[DONE]") return;
        yield payload;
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
