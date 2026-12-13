import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookManager } from "../src/agent/hooks.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { createMcpPlugin } from "../src/plugin/mcp-plugin.ts";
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
});
