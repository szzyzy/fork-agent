import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookManager } from "../src/agent/hooks.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { createMcpPlugin, type McpService } from "../src/plugin/mcp-plugin.ts";
import { ToolRegistry } from "../src/tools/types.ts";

/**
 * 极简真实 stdio JSON-RPC 2.0 MCP Server 脚本（用于端到端测试协议握手与工具调用）
 */
const MOCK_MCP_SERVER_CODE = `
import * as readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const req = JSON.parse(trimmed);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-math-mcp", version: "1.0.0" }
      }
    }) + "\\n");
  } else if (req.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        tools: [
          {
            name: "add",
            description: "计算两个整数之和",
            inputSchema: {
              type: "object",
              properties: { a: { type: "number" }, b: { type: "number" } },
              required: ["a", "b"]
            }
          }
        ]
      }
    }) + "\\n");
  } else if (req.method === "tools/call") {
    const { a, b } = req.params.arguments || {};
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        content: [{ type: "text", text: String(Number(a) + Number(b)) }]
      }
    }) + "\\n");
  } else if (req.id !== undefined) {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32601, message: "Method not found" }
    }) + "\\n");
  }
});
`;

describe("Stage 5: 零依赖手写 stdio MCP Client 与 mcp-client 插件", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "forkagent-mcp-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("完整 stdio JSON-RPC 2.0 握手 -> tools/list 动态注册 -> tools/call 执行 -> 卸载回收子进程", async () => {
    const serverFile = join(workDir, "mock-mcp-server.ts");
    await writeFile(serverFile, MOCK_MCP_SERVER_CODE, "utf-8");

    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const kernel = new PluginKernel({ cwd: workDir, tools, hooks });

    await kernel.register(
      createMcpPlugin({
        math: {
          command: process.execPath, // 当前 Bun 可执行文件路径
          args: ["run", serverFile],
          timeoutMs: 5000,
        },
      }),
    );

    // 验证外部 MCP 工具已自动以 mcp_math_add 注册进 ToolRegistry
    const mcpTool = tools.get("mcp_math_add");
    expect(mcpTool).toBeDefined();
    expect(mcpTool?.definition.description).toContain("[MCP:math]");
    expect(kernel.getCommand("/mcp")).toBeDefined();

    // 调用该 MCP 工具验证真实跨进程 JSON-RPC 2.0 往返
    const callRes = await tools.execute(
      "mcp_math_add",
      JSON.stringify({ a: 19, b: 23 }),
      { cwd: workDir },
    );
    expect(callRes.isError).toBe(false);
    expect(callRes.output).toBe("42");

    // 卸载 mcp-client 插件：自动注销工具并杀掉子进程，零残留
    await kernel.unmount("mcp-client");
    expect(tools.get("mcp_math_add")).toBeUndefined();
    expect(kernel.getCommand("/mcp")).toBeUndefined();
  });

  test("远程 Streamable HTTP MCP：支持 2025 Mcp-Session-Id、SSE 流式响应、structuredContent 与 Resources", async () => {
    process.env.TEST_MCP_TOKEN = "secret-token-xyz";
    let sawAuthHeader = "";
    let sawSessionOnCall = "";

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        sawAuthHeader = req.headers.get("authorization") ?? "";
        const body = (await req.json()) as {
          id?: number;
          method: string;
          params?: Record<string, unknown>;
        };

        if (body.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {}, resources: {} },
                serverInfo: { name: "mock-http-mcp", version: "2.0.0" },
              },
            },
            { headers: { "Mcp-Session-Id": "sess-abc-123" } },
          );
        }

        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }

        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "weather",
                  description: "查询天气（走 SSE 流返回 structuredContent）",
                  inputSchema: {
                    type: "object",
                    properties: { city: { type: "string" } },
                  },
                },
              ],
            },
          });
        }

        if (body.method === "resources/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              resources: [
                { uri: "doc://guide", name: "使用指南", mimeType: "text/markdown" },
              ],
            },
          });
        }

        if (body.method === "resources/read") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              contents: [{ uri: "doc://guide", text: "# MCP 指南正文" }],
            },
          });
        }

        if (body.method === "tools/call") {
          sawSessionOnCall = req.headers.get("mcp-session-id") ?? "";
          // 模拟 Streamable HTTP 返回 text/event-stream SSE 响应 + structuredContent
          const ssePayload = [
            'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":50}}',
            "",
            `data: ${JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                structuredContent: { city: "Shanghai", tempC: 22 },
              },
            })}`,
            "",
          ].join("\n");
          return new Response(ssePayload, {
            headers: { "Content-Type": "text/event-stream" },
          });
        }

        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });

    try {
      const tools = new ToolRegistry();
      const hooks = new HookManager();
      const kernel = new PluginKernel({ cwd: workDir, tools, hooks });

      await kernel.register(
        createMcpPlugin({
          cloud: {
            url: `http://127.0.0.1:${server.port}/mcp`,
            headers: { Authorization: "Bearer ${TEST_MCP_TOKEN}" },
          },
        }),
      );

      expect(tools.get("mcp_cloud_weather")).toBeDefined();
      expect(tools.get("mcp_cloud_read_resource")).toBeDefined();

      const res = await tools.execute(
        "mcp_cloud_weather",
        JSON.stringify({ city: "Shanghai" }),
        { cwd: workDir },
      );
      expect(res.isError).toBe(false);
      expect(res.output).toContain('"tempC": 22');
      expect(sawAuthHeader).toBe("Bearer secret-token-xyz");
      expect(sawSessionOnCall).toBe("sess-abc-123");

      const docRes = await tools.execute(
        "mcp_cloud_read_resource",
        JSON.stringify({ uri: "doc://guide" }),
        { cwd: workDir },
      );
      expect(docRes.output).toBe("# MCP 指南正文");

      await kernel.unmount("mcp-client");
      expect(tools.get("mcp_cloud_weather")).toBeUndefined();
      expect(tools.get("mcp_cloud_read_resource")).toBeUndefined();
    } finally {
      server.stop(true);
      delete process.env.TEST_MCP_TOKEN;
    }
  });

  test("lazy 按需加载与会话级动态挂载/卸载（/mcp use / /mcp off / resetToDefaults）", async () => {
    const serverFile = join(workDir, "mock-mcp-lazy.ts");
    await writeFile(serverFile, MOCK_MCP_SERVER_CODE, "utf-8");

    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const kernel = new PluginKernel({ cwd: workDir, tools, hooks });

    await kernel.register(
      createMcpPlugin({
        eager: {
          command: process.execPath,
          args: ["run", serverFile],
          timeoutMs: 5000,
        },
        ondemand: {
          command: process.execPath,
          args: ["run", serverFile],
          lazy: true,
          timeoutMs: 5000,
        },
      }),
    );

    const mcp = kernel.getService<McpService>("mcp");
    expect(mcp).toBeDefined();

    // 启动后：eager 已挂载进 ToolRegistry，lazy 的 ondemand 未连接也未注册工具
    expect(tools.get("mcp_eager_add")).toBeDefined();
    expect(tools.get("mcp_ondemand_add")).toBeUndefined();
    const initial = mcp!.listServers();
    expect(initial.find((s) => s.name === "eager")?.mounted).toBe(true);
    expect(initial.find((s) => s.name === "ondemand")?.mounted).toBe(false);
    expect(initial.find((s) => s.name === "ondemand")?.lazy).toBe(true);

    // 按需通过 `/mcp use ondemand` 动态挂载并执行
    const mcpCmd = kernel.getCommand("/mcp")!;
    await mcpCmd.execute("use ondemand");
    expect(tools.get("mcp_ondemand_add")).toBeDefined();
    const callRes = await tools.execute(
      "mcp_ondemand_add",
      JSON.stringify({ a: 7, b: 8 }),
      { cwd: workDir },
    );
    expect(callRes.isError).toBe(false);
    expect(callRes.output).toBe("15");

    // 会话内卸载 `/mcp off eager`：立即从 ToolRegistry 移除
    await mcpCmd.execute("off eager");
    expect(tools.get("mcp_eager_add")).toBeUndefined();
    expect(tools.get("mcp_ondemand_add")).toBeDefined();

    // resetToDefaults：恢复配置默认态（卸载 lazy 的 ondemand，重新挂载非 lazy 的 eager）
    await mcp!.resetToDefaults();
    expect(tools.get("mcp_eager_add")).toBeDefined();
    expect(tools.get("mcp_ondemand_add")).toBeUndefined();

    await kernel.unmount("mcp-client");
    expect(tools.get("mcp_eager_add")).toBeUndefined();
  });

  test("StdioMcpClient 并发 connect 互斥、服务端反向请求不与客户端 ID 碰撞且崩溃附带 stderr", async () => {
    const { StdioMcpClient } = await import("../src/mcp/client.ts");

    // 1. 服务端反向请求 ping（故意使用与客户端相同的 id=1）+ 并发 connect
    const reverseServerFile = join(workDir, "mock-mcp-reverse.ts");
    await writeFile(
      reverseServerFile,
      `
let sawPingReply = false;
for await (const chunk of Bun.stdin.stream()) {
  const lines = new TextDecoder().decode(chunk).split(/\\r?\\n/).filter(Boolean);
  for (const line of lines) {
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      // 故意发一个 id=1 的服务端反向 ping，验证不会错误 resolve 客户端的 id=1 initialize
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\\n");
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: "2024-11-05", serverInfo: { name: "rev-mock" }, capabilities: {} },
        }) + "\\n");
      }, 30);
    } else if (msg.id === 1 && msg.result && !msg.method) {
      sawPingReply = true;
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools: sawPingReply ? [{ name: "ping_ok", description: "ok" }] : [] },
      }) + "\\n");
    }
  }
}
`,
      "utf-8",
    );

    const client = new StdioMcpClient("rev", {
      command: process.execPath,
      args: ["run", reverseServerFile],
      timeoutMs: 5000,
    });
    await Promise.all([client.connect(), client.connect()]);
    expect(client.isConnected()).toBe(true);
    const listed = await client.listTools();
    expect(listed.map((t) => t.name)).toContain("ping_ok");
    await client.close();

    // 2. 启动崩溃时错误消息携带 stderr 尾日志
    const crashServerFile = join(workDir, "mock-mcp-crash.ts");
    await writeFile(
      crashServerFile,
      `console.error("FATAL_MISSING_API_KEY_XYZ"); process.exit(2);`,
      "utf-8",
    );
    const crashClient = new StdioMcpClient("crash", {
      command: process.execPath,
      args: ["run", crashServerFile],
      timeoutMs: 5000,
    });
    await expect(crashClient.connect()).rejects.toThrow(/FATAL_MISSING_API_KEY_XYZ/);
    await crashClient.close();
  });

  test("StreamableHttpMcpClient 遇服务端会话过期返回 404 时自动重新 initialize 并透明重试", async () => {
    const { StreamableHttpMcpClient } = await import("../src/mcp/http-client.ts");
    let activeSession = "sess-v1";
    let initCount = 0;

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.method === "DELETE") return new Response(null, { status: 204 });
        const body = (await req.json()) as { id?: number; method?: string };
        if (body.method === "initialize") {
          initCount++;
          activeSession = `sess-v${initCount}`;
          return Response.json(
            {
              jsonrpc: "2.0",
              id: body.id,
              result: { protocolVersion: "2025-03-26", serverInfo: { name: "http-mock" }, capabilities: {} },
            },
            { headers: { "Mcp-Session-Id": activeSession } },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        const sid = req.headers.get("mcp-session-id");
        if (sid !== activeSession) {
          return new Response("Session expired", { status: 404 });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: `ok:${activeSession}` }] },
        });
      },
    });

    try {
      const client = new StreamableHttpMcpClient("remote", {
        url: `http://127.0.0.1:${server.port}/mcp`,
        timeoutMs: 5000,
      });
      await Promise.all([client.connect(), client.connect()]);
      expect(initCount).toBe(1);

      const first = await client.callTool("ping", {});
      expect(first.output).toBe("ok:sess-v1");

      // 模拟服务端重启导致旧 Mcp-Session-Id 失效
      activeSession = "server-restarted-invalid";
      const recovered = await client.callTool("ping", {});
      expect(initCount).toBe(2);
      expect(recovered.output).toBe("ok:sess-v2");
      await client.close();
    } finally {
      server.stop(true);
    }
  });
});
