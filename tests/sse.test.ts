import { describe, expect, test } from "bun:test";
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
});
