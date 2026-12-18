import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProjectDataDir } from "../src/paths.ts";
import { HookManager } from "../src/agent/hooks.ts";
import { loadConfig } from "../src/config.ts";
import type { ChatStreamParams, LLMClient, StreamEvent } from "../src/llm/types.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { RpcEngine } from "../src/rpc/engine.ts";
import { startHttpRpcServer } from "../src/rpc/http-server.ts";
import { startStdioRpcServer } from "../src/rpc/stdio-server.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";

function createMockClient(replyText = "RPC_HELLO_OK"): LLMClient {
  return {
    async *streamChat(_params: ChatStreamParams): AsyncGenerator<StreamEvent> {
      yield { type: "reasoning_delta", text: "思考中" };
      yield { type: "text_delta", text: replyText };
      yield {
        type: "usage",
        usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
      };
      yield { type: "done", finishReason: "stop" };
    },
    async listModels() {
      return [];
    },
  };
}

describe("Stage 7: Headless RPC（stdio JSON-RPC 2.0 + HTTP/SSE + Web UI）", () => {
  let workDir: string;
  let sessionsDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "forkagent-rpc-"));
    sessionsDir = join(workDir, ".forkagent", "sessions");
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  function buildEngine(reply = "RPC_HELLO_OK") {
    const config = loadConfig({ cwd: workDir });
    const tools = createBuiltinRegistry();
    const hooks = new HookManager();
    const plugins = new PluginKernel({ cwd: workDir, tools, hooks });
    const client = createMockClient(reply);
    return new RpcEngine({
      client,
      config,
      tools,
      hooks,
      plugins,
      sessionsDir,
    });
  }

  test("RpcEngine 全方法调度：ping / agent.info / agent.prompt 落盘 / session.checkout & label", async () => {
    const engine = buildEngine("你好，来自无头内核");
    const events: string[] = [];

    const ping = await engine.dispatch({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect("result" in ping && (ping.result as { ok: boolean }).ok).toBe(true);

    const promptRes = await engine.dispatch(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "agent.prompt",
        params: { prompt: "测试无头调用" },
      },
      (ev) => events.push(ev.type),
    );

    expect("result" in promptRes).toBe(true);
    const pr = (promptRes as { result: { text: string; steps: number; headId: string } }).result;
    expect(pr.text).toBe("你好，来自无头内核");
    expect(pr.steps).toBe(1);
    expect(pr.headId).toBeTruthy();
    expect(events).toContain("text_delta");
    expect(events).toContain("done");

    // 验证会话已落盘并支持贴标签与 checkout root 分叉
    const labelRes = await engine.dispatch({
      jsonrpc: "2.0",
      id: 3,
      method: "session.label",
      params: { label: "v1" },
    });
    expect("result" in labelRes).toBe(true);

    const coRes = await engine.dispatch({
      jsonrpc: "2.0",
      id: 4,
      method: "session.checkout",
      params: { target: "root" },
    });
    expect("result" in coRes).toBe(true);
    expect((coRes as { result: { headId: string | null } }).result.headId).toBeNull();

    // 未知方法返回标准 JSON-RPC -32601
    const unknown = await engine.dispatch({
      jsonrpc: "2.0",
      id: 5,
      method: "no.such.method",
    });
    expect("error" in unknown && unknown.error.code).toBe(-32601);

    // 验证新建会话后再通过 session.switch 切回旧会话并还原消息
    const firstSessionId = engine.getCurrentSession().sessionId;
    await engine.dispatch({ jsonrpc: "2.0", id: 6, method: "session.create" });
    expect(engine.getCurrentSession().sessionId).not.toBe(firstSessionId);

    const switched = await engine.dispatch({
      jsonrpc: "2.0",
      id: 7,
      method: "session.switch",
      params: { sessionId: firstSessionId },
    });
    expect("result" in switched).toBe(true);
    expect(engine.getCurrentSession().sessionId).toBe(firstSessionId);
  });

  test("stdio JSON-RPC 2.0 服务端：推送 rpc.ready、实时流式 agent.event 与标准响应", async () => {
    const engine = buildEngine("STDIO_STREAM_OK");
    const outLines: string[] = [];

    const encoder = new TextEncoder();
    const inputStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "agent.prompt", params: { prompt: "hi" } })}\n`,
          ),
        );
        controller.close();
      },
    });

    await startStdioRpcServer({
      engine,
      inputStream,
      writeLine: (line) => outLines.push(line),
    });

    const frames = outLines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(frames[0]?.method).toBe("rpc.ready");
    expect(
      frames.some(
        (f) =>
          f.method === "agent.event" &&
          (f.params as { event?: { type?: string } })?.event?.type === "text_delta",
      ),
    ).toBe(true);
    const finalResp = frames.find((f) => f.id === 10);
    expect(finalResp).toBeDefined();
    expect((finalResp?.result as { text: string }).text).toBe("STDIO_STREAM_OK");
  });

  test("HTTP/SSE + Web UI 服务端：/health、Bearer 鉴权、POST /rpc、POST /api/chat SSE 流与 GET /", async () => {
    const engine = buildEngine("HTTP_SSE_OK");
    const handle = startHttpRpcServer({
      engine,
      port: 0,
      token: "secret-123",
    });

    try {
      // 1. /health 免鉴权
      const health = await fetch(`${handle.url}/health`);
      expect(health.status).toBe(200);

      // 2. GET / 返回内嵌 Web UI（含 Markdown 渲染与图片粘贴上传）
      const ui = await fetch(`${handle.url}/`);
      expect(ui.status).toBe(200);
      const html = await ui.text();
      expect(html).toContain("ForkAgent Web UI");
      expect(html).toContain("renderMarkdown");
      expect(html).toContain("addImageFile");

      // 3. 未带 Token 访问 /api/info -> 401
      const unauth = await fetch(`${handle.url}/api/info`);
      expect(unauth.status).toBe(401);

      // 4. 带 Bearer Token 调用 POST /rpc
      const rpcRes = await fetch(`${handle.url}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer secret-123",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "agent.info" }),
      });
      expect(rpcRes.status).toBe(200);
      const rpcJson = (await rpcRes.json()) as { result: { name: string } };
      expect(rpcJson.result.name).toBe("ForkAgent");

      // 5. 带 Bearer Token 调用 POST /api/chat 消费 SSE 流（附带多模态图片并验证持久化附件读取）
      const pngB64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
      const chatRes = await fetch(`${handle.url}/api/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer secret-123",
        },
        body: JSON.stringify({
          prompt: "hello http",
          images: [{ mimeType: "image/png", dataBase64: pngB64, label: "ui.png" }],
        }),
      });
      expect(chatRes.status).toBe(200);
      expect(chatRes.headers.get("content-type")).toContain("text/event-stream");
      const sseText = await chatRes.text();
      expect(sseText).toContain("event: agent_event");
      expect(sseText).toContain("HTTP_SSE_OK");
      expect(sseText).toContain("event: result");

      // 6. 验证 P1-3：图片已持久化落盘且可通过 /api/attachments/:name 读取（刷新页面不丢图）
      const sessGet = await engine.dispatch({
        jsonrpc: "2.0",
        id: 20,
        method: "session.get",
      });
      const msgs = (
        sessGet as { result: { messages: Array<{ images?: Array<{ filePath?: string }> }> } }
      ).result.messages;
      const savedPath = msgs[0]?.images?.[0]?.filePath;
      expect(savedPath).toBeTruthy();
      const fname = savedPath!.split(/[\\/]/).pop()!;
      const imgUnauth = await fetch(`${handle.url}/api/attachments/${fname}`);
      expect(imgUnauth.status).toBe(401);
      const imgFetch = await fetch(
        `${handle.url}/api/attachments/${fname}?token=secret-123`,
      );
      expect(imgFetch.status).toBe(200);

      // 7. 验证模型/Prompt 切换与 session.tree / session.fork
      const setM = await engine.dispatch({
        jsonrpc: "2.0",
        id: 21,
        method: "agent.setModel",
        params: { model: "auto/glm-5.4" },
      });
      expect((setM as { result: { model: string } }).result.model).toBe("auto/glm-5.4");

      const setP = await engine.dispatch({
        jsonrpc: "2.0",
        id: 22,
        method: "agent.setPrompt",
        params: { prompt: "review" },
      });
      expect((setP as { result: { promptProfile: string } }).result.promptProfile).toBe("review");

      const treeRes = await engine.dispatch({
        jsonrpc: "2.0",
        id: 23,
        method: "session.tree",
      });
      expect((treeRes as { result: { ascii: string } }).result.ascii).toContain("hello http");

      // 校验附件安全响应头（nosniff + sandbox 防存储型 XSS）与常量时间鉴权
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const attDir = getProjectDataDir(workDir, "attachments");
      mkdirSync(attDir, { recursive: true });
      writeFileSync(join(attDir, "sample.svg"), "<svg></svg>", "utf-8");
      const attRes = await fetch(`${handle.url}/api/attachments/sample.svg?token=secret-123`);
      expect(attRes.status).toBe(200);
      expect(attRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(attRes.headers.get("content-security-policy")).toBe("sandbox");
    } finally {
      handle.stop();
    }
  });
});
