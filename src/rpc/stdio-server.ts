import type { PatternEvent } from "../agent/patterns/types.ts";
import type { JsonRpcRequest, RpcEngine } from "./engine.ts";

export interface StdioRpcServerOptions {
  engine: RpcEngine;
  /** 可选自定义输出函数（默认写 process.stdout，测试时可注入内存收集器） */
  writeLine?: (line: string) => void;
  /** 可选自定义输入流（默认 Bun.stdin.stream()） */
  inputStream?: ReadableStream<Uint8Array>;
}

/**
 * 零依赖无头 stdio JSON-RPC 2.0 服务端（`bun start -- --rpc`）：
 * - 输入：stdin 换行分隔的 JSON-RPC 2.0 请求（NDJSON）
 * - 输出：stdout 实时推送 `agent.event` 单向通知（无 id），以及每个请求最终的 JSON-RPC 2.0 响应
 * - 并发安全：在 `agent.prompt` 运行期间不阻塞读取 stdin，客户端可随时发送 `agent.abort` 立即中止！
 */
export async function startStdioRpcServer(
  options: StdioRpcServerOptions,
): Promise<void> {
  const writeLine =
    options.writeLine ?? ((line: string) => process.stdout.write(`${line}\n`));

  const sendJson = (payload: Record<string, unknown>) => {
    writeLine(JSON.stringify(payload));
  };

  // 订阅控制面主动推送事件（interaction.requested / interaction.resolved / tasks.updated）
  const unsubNotifications = options.engine.onNotification((ev) => {
    sendJson({
      jsonrpc: "2.0",
      method: ev.method,
      params: ev.params,
    });
  });

  // 就绪握手通知：让外部父进程知道 ForkAgent RPC 内核已启动完毕
  sendJson({
    jsonrpc: "2.0",
    method: "rpc.ready",
    params: options.engine.getInfo(),
  });

  const handleLine = async (rawLine: string): Promise<void> => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      sendJson({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON" },
      });
      return;
    }

    if (!req || typeof req.method !== "string") {
      sendJson({
        jsonrpc: "2.0",
        id: req?.id ?? null,
        error: { code: -32600, message: "Invalid Request: missing method" },
      });
      return;
    }

    const res = await options.engine.dispatch(req, (event: PatternEvent) => {
      sendJson({
        jsonrpc: "2.0",
        method: "agent.event",
        params: {
          requestId: req.id ?? null,
          event,
        },
      });
    });

    // 若请求带有 id（非单向通知），回发标准 JSON-RPC 2.0 响应
    if (req.id !== undefined) {
      sendJson(res as unknown as Record<string, unknown>);
    }
  };

  const stream = options.inputStream ?? Bun.stdin.stream();
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  const inFlight = new Set<Promise<void>>();

  const scheduleLine = (line: string) => {
    // 非阻塞并发调度，确保 agent.prompt 执行期间仍能立即响应 agent.abort / ping / agent.info
    const p = handleLine(line).finally(() => inFlight.delete(p));
    inFlight.add(p);
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        scheduleLine(line);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      scheduleLine(buffer);
    }
    await Promise.allSettled([...inFlight]);
  } finally {
    unsubNotifications();
    reader.releaseLock();
  }
}
