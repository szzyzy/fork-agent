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
});
