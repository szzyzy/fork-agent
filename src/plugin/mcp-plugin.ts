import type { YamlValue } from "../config/yaml.ts";
import { StdioMcpClient, type McpServerConfig } from "../mcp/client.ts";
import { definePlugin, type ForkPlugin } from "./kernel.ts";

export interface ConnectedMcpServerInfo {
  name: string;
  command: string;
  tools: string[];
  connected: boolean;
  error?: string;
}

function parseServersFromConfig(
  rawServers: Record<string, McpServerConfig> | undefined,
  pluginConfig: Record<string, YamlValue>,
): Record<string, McpServerConfig> {
  if (rawServers && Object.keys(rawServers).length > 0) {
    return rawServers;
  }
  const serversNode = pluginConfig.servers;
  if (
    typeof serversNode !== "object" ||
    serversNode === null ||
    Array.isArray(serversNode)
  ) {
    return {};
  }

  const result: Record<string, McpServerConfig> = {};
  for (const [name, val] of Object.entries(serversNode)) {
    if (typeof val !== "object" || val === null || Array.isArray(val)) continue;
    const command = typeof val.command === "string" ? val.command.trim() : "";
    if (!command) continue;
    const args = Array.isArray(val.args)
      ? val.args.filter((x): x is string => typeof x === "string")
      : [];
    const timeoutMs =
      typeof val.timeout_ms === "number" ? val.timeout_ms : undefined;
    result[name] = { command, args, timeoutMs };
  }
  return result;
}

/**
 * Stage 5 标准插件：零依赖手写 stdio MCP 客户端（mcp-client）
 *
 * 1. 读取 forkagent.yml 中 mcp.servers 配置，自动拉起并握手每个 stdio MCP Server
 * 2. 将外部工具以 `mcp_<server>_<tool>` 命名空间动态注册进 ToolRegistry（自动享受 Hook 保护）
 * 3. 注册 `/mcp` 命令查看连接状态与导入工具
 * 4. 通过 ctx.onDispose() 在卸载或退出时自动关闭所有 MCP 子进程，零僵尸进程！
 */
export function createMcpPlugin(
  servers?: Record<string, McpServerConfig>,
): ForkPlugin {
  return definePlugin({
    name: "mcp-client",
    version: "0.5.0",
    description: "零依赖 stdio JSON-RPC 2.0 MCP 客户端（自动发现外部工具 + /mcp 命令）",
    source: "builtin",

    async setup(ctx) {
      const serverMap = parseServersFromConfig(servers, ctx.config);
      const clients: StdioMcpClient[] = [];
      const statuses: ConnectedMcpServerInfo[] = [];

      // 登记可逆清理：无论卸载还是退出，关闭全部已启动的子进程
      ctx.onDispose(async () => {
        for (const client of clients) {
          await client.close();
        }
        clients.length = 0;
        statuses.length = 0;
      });

      for (const [serverName, srvCfg] of Object.entries(serverMap)) {
        const client = new StdioMcpClient(serverName, {
          ...srvCfg,
          cwd: srvCfg.cwd ?? ctx.cwd,
        });
        clients.push(client);

        try {
          await client.connect();
          const remoteTools = await client.listTools();
          const registeredNames: string[] = [];

          for (const rt of remoteTools) {
            const safeServer = serverName.replace(/[^a-zA-Z0-9_-]/g, "_");
            const safeTool = rt.name.replace(/[^a-zA-Z0-9_-]/g, "_");
            const localName = `mcp_${safeServer}_${safeTool}`;

            ctx.registerTool({
              definition: {
                name: localName,
                description: `[MCP:${serverName}] ${rt.description || rt.name}`,
                parameters: rt.inputSchema ?? {
                  type: "object",
                  properties: {},
                },
              },
              async execute(args) {
                const res = await client.callTool(rt.name, args);
                return { output: res.output, isError: res.isError };
              },
            });
            registeredNames.push(localName);
          }

          statuses.push({
            name: serverName,
            command: `${srvCfg.command} ${(srvCfg.args ?? []).join(" ")}`.trim(),
            tools: registeredNames,
            connected: true,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          statuses.push({
            name: serverName,
            command: srvCfg.command,
            tools: [],
            connected: false,
            error: msg,
          });
          await client.close();
        }
      }

      ctx.provide("mcp", {
        listServers: () => [...statuses],
      });

      ctx.registerCommand({
        name: "/mcp",
        usage: "/mcp",
        desc: "查看已连接的 MCP Server 状态与动态导入的外部工具",
        execute() {
          if (statuses.length === 0) {
            console.log(
              "未配置任何 MCP Server。可在 forkagent.yml 的 mcp.servers 下添加 stdio MCP 服务。\n",
            );
            return;
          }
          console.log(`MCP Servers (${statuses.length}):`);
          for (const s of statuses) {
            const mark = s.connected ? "✓" : "✗";
            const extra = s.connected
              ? `tools(${s.tools.length}): ${s.tools.join(", ") || "(无)"}`
              : `error: ${s.error}`;
            console.log(`  [${mark}] ${s.name} (${s.command}) — ${extra}`);
          }
          console.log();
        },
      });
    },
  });
}
