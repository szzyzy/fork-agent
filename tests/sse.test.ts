import { describe, expect, test } from "bun:test";
import { OpenAICompatClient } from "../src/llm/openai-client.ts";
import { parseSSEStream } from "../src/llm/sse.ts";

function makeStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      controller.close();
    },
  });
}

describe("parseSSEStream", () => {
  test("解析标准多行 SSE 并在 [DONE] 停止", async () => {
    const encoder = new TextEncoder();
    const stream = makeStream([
      encoder.encode(
        [
          ": keep-alive ping",
          'data: {"choices":[{"delta":{"content":"你"}}]}',
          "",
          'data: {"choices":[{"delta":{"content":"好"}}]}',
          "",
          "data: [DONE]",
          'data: {"choices":[{"delta":{"content":"不应被读取"}}]}',
          "",
        ].join("\n"),
      ),
    ]);

    const payloads: string[] = [];
    for await (const item of parseSSEStream(stream)) {
      payloads.push(item);
    }

    expect(payloads).toEqual([
      '{"choices":[{"delta":{"content":"你"}}]}',
      '{"choices":[{"delta":{"content":"好"}}]}',
    ]);
  });

  test("正确处理 TCP 拆包：单行被劈成两半 + 中文 UTF-8 字节被劈断", async () => {
    const fullBytes = new TextEncoder().encode(
      'data: {"text":"从零实现Agent"}\r\n\r\ndata: [DONE]\r\n',
    );
    // 故意按 3 字节切分，把 UTF-8 中文和行尾都劈开
    const tinyChunks: Uint8Array[] = [];
    for (let i = 0; i < fullBytes.length; i += 3) {
      tinyChunks.push(fullBytes.slice(i, i + 3));
    }

    const payloads: string[] = [];
    for await (const item of parseSSEStream(makeStream(tinyChunks))) {
      payloads.push(item);
    }

    expect(payloads).toEqual(['{"text":"从零实现Agent"}']);
  });

  test("OpenAICompatClient 遇到 503/429 时自动指数退避重试直至成功", async () => {
    let attempts = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        attempts++;
        if (attempts === 1) {
          return new Response("busy", { status: 503 });
        }
        if (attempts === 2) {
          return new Response("rate limited", { status: 429 });
        }
        const sse = [
          'data: {"choices":[{"delta":{"content":"重试成功"},"finish_reason":null}]}',
          "",
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
          "",
          "data: [DONE]",
          "",
        ].join("\n");
        return new Response(sse, {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });

    try {
      const client = new OpenAICompatClient({
        apiKey: "test",
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        maxRetries: 2,
        baseRetryDelayMs: 20,
      });
      let out = "";
      for await (const ev of client.streamChat({
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
      })) {
        if (ev.type === "text_delta") out += ev.text;
      }
      expect(attempts).toBe(3);
      expect(out).toBe("重试成功");
    } finally {
      server.stop(true);
    }
  });

  test("parseSSEStream 在半开静默连接时触发 idleTimeoutMs 防永久挂死", async () => {
    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"ok":1}\n\n'));
        // 故意不关闭流也不再推送数据，模拟网关半开挂死
      },
    });
    const received: string[] = [];
    const run = async () => {
      for await (const item of parseSSEStream(stalledStream, { idleTimeoutMs: 80 })) {
        received.push(item);
      }
    };
    await expect(run()).rejects.toThrow(/空闲超时/);
    expect(received).toEqual(['{"ok":1}']);
  });

  test("OpenAICompatClient 遇旧网关不支持 stream_options(400) 自动降级重试并缓存", async () => {
    let calls = 0;
    let sawStreamOptionsOnSecond = true;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        calls++;
        const payload = (await req.json()) as Record<string, unknown>;
        if (payload.stream_options !== undefined) {
          return new Response("unknown field: stream_options", { status: 400 });
        }
        sawStreamOptionsOnSecond = payload.stream_options !== undefined;
        return new Response(
          'data: {"choices":[{"delta":{"content":"兼容通过"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { "Content-Type": "text/event-stream" } },
        );
      },
    });
    try {
      const client = new OpenAICompatClient({
        apiKey: "test",
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        maxRetries: 1,
        baseRetryDelayMs: 10,
      });
      let out = "";
      for await (const ev of client.streamChat({
        model: "legacy-model",
        messages: [{ role: "user", content: "hi" }],
      })) {
        if (ev.type === "text_delta") out += ev.text;
      }
      expect(out).toBe("兼容通过");
      expect(calls).toBe(2);
      expect(sawStreamOptionsOnSecond).toBe(false);

      // 第二次请求直接记忆不再带 stream_options（仅 1 次请求即成功）
      out = "";
      for await (const ev of client.streamChat({
        model: "legacy-model",
        messages: [{ role: "user", content: "hi again" }],
      })) {
        if (ev.type === "text_delta") out += ev.text;
      }
      expect(out).toBe("兼容通过");
      expect(calls).toBe(3);
    } finally {
      server.stop(true);
    }
  });
});
