import type { YamlValue } from "../config/yaml.ts";
import { StdioMcpClient } from "../mcp/client.ts";
import { StreamableHttpMcpClient } from "../mcp/http-client.ts";
import type { McpClient, McpServerConfig } from "../mcp/types.ts";
import { definePlugin, type ForkPlugin } from "./kernel.ts";

export interface ConnectedMcpServerInfo {
  name: string;
  transport: "stdio" | "http";
  target: string;
  tools: string[];
  resourceCount: number;
  connected: boolean;
  error?: string;
}

function asStringMap(val: YamlValue | undefined): Record<string, string> | undefined {
  if (typeof val !== "object" || val === null || Array.isArray(val)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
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
    const command = typeof val.command === "string" ? val.command.trim() : undefined;
    const url = typeof val.url === "string" ? val.url.trim() : undefined;
    if (!command && !url) continue;

    const transport =
      val.transport === "http" || val.transport === "stdio"
        ? val.transport
        : url
          ? "http"
          : "stdio";
    const args = Array.isArray(val.args)
      ? val.args.filter((x): x is string => typeof x === "string")
      : [];
    const timeoutMs =
      typeof val.timeout_ms === "number" ? val.timeout_ms : undefined;
    const stateless = typeof val.stateless === "boolean" ? val.stateless : undefined;

    result[name] = {
      transport,
      command,
      args,
      env: asStringMap(val.env),
      url,
      headers: asStringMap(val.headers),
      stateless,
      timeoutMs,
    };
  }
  return result;
}

function createMcpClient(
  serverName: string,
  cfg: McpServerConfig,
  cwd: string,
): McpClient {
  const mode = cfg.transport ?? (cfg.url ? "http" : "stdio");
  if (mode === "http") {
    return new StreamableHttpMcpClient(serverName, cfg);
  }
  return new StdioMcpClient(serverName, {
    ...cfg,
    cwd: cfg.cwd ?? cwd,
  });
}

/**
 * Stage 5 标准插件：零依赖 MCP 客户端（同时支持本地 stdio + 远程 Streamable HTTP 2025/2026）
 *
 * 1. 自动识别 stdio（command）与 Streamable HTTP（url，支持有状态 Mcp-Session-Id 与无状态模式）
 * 2. 自动以 `mcp_<server>_<tool>` 注册外部工具；若服务端提供 resources，自动注册 `mcp_<server>_read_resource`
 * 3. 注册 `/mcp` 查看所有连接状态、传输方式、工具与资源数
 * 4. 卸载或退出时通过 ctx.onDispose() 回收全部子进程与 HTTP 会话
 */
export function createMcpPlugin(
  servers?: Record<string, McpServerConfig>,
): ForkPlugin {
  return definePlugin({
    name: "mcp-client",
    version: "0.5.1",
    description: "零依赖 MCP 客户端（支持本地 stdio 与远程 Streamable HTTP 2025/2026 + Resources）",
    source: "builtin",

    async setup(ctx) {
      const serverMap = parseServersFromConfig(servers, ctx.config);
      const clients: McpClient[] = [];
      const statuses: ConnectedMcpServerInfo[] = [];

      ctx.onDispose(async () => {
        for (const client of clients) {
          await client.close();
        }
        clients.length = 0;
        statuses.length = 0;
      });

      for (const [serverName, srvCfg] of Object.entries(serverMap)) {
        const client = createMcpClient(serverName, srvCfg, ctx.cwd);
        const target =
          client.transport === "http"
            ? srvCfg.url ?? ""
            : `${srvCfg.command ?? ""} ${(srvCfg.args ?? []).join(" ")}`.trim();
        clients.push(client);

        try {
          await client.connect();
          const remoteTools = await client.listTools();
          const remoteResources = await client.listResources();
          const registeredNames: string[] = [];
          const safeServer = serverName.replace(/[^a-zA-Z0-9_-]/g, "_");

          for (const rt of remoteTools) {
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

          // 若服务端暴露了 MCP Resources，自动注册一个只读资源读取工具
          if (remoteResources.length > 0) {
            const resToolName = `mcp_${safeServer}_read_resource`;
            const uriHint = remoteResources
              .slice(0, 8)
              .map((r) => `${r.uri} (${r.name})`)
              .join(", ");
            ctx.registerTool({
              definition: {
                name: resToolName,
                description: `[MCP:${serverName}] 读取外部 MCP 资源内容。可用 URI 示例: ${uriHint}`,
                parameters: {
                  type: "object",
                  properties: {
                    uri: { type: "string", description: "资源 URI" },
                  },
                  required: ["uri"],
                },
              },
              async execute(args) {
                const uri = String(args.uri ?? "").trim();
                if (!uri) return { output: "Error: 缺少 uri 参数", isError: true };
                const content = await client.readResource(uri);
                return { output: content };
              },
            });
            registeredNames.push(resToolName);
          }

          statuses.push({
            name: serverName,
            transport: client.transport,
            target,
            tools: registeredNames,
            resourceCount: remoteResources.length,
            connected: true,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          statuses.push({
            name: serverName,
            transport: client.transport,
            target,
            tools: [],
            resourceCount: 0,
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
        desc: "查看已连接的 MCP Server 状态（stdio / Streamable HTTP）与导入工具",
        execute() {
          if (statuses.length === 0) {
            console.log(
              "未配置任何 MCP Server。可在 forkagent.yml 的 mcp.servers 下添加 stdio 或 HTTP MCP 服务（详见 docs/MCP_GUIDE.md）。\n",
            );
            return;
          }
          console.log(`MCP Servers (${statuses.length}):`);
          for (const s of statuses) {
            const mark = s.connected ? "✓" : "✗";
            const resPart =
              s.resourceCount > 0 ? `, resources(${s.resourceCount})` : "";
            const extra = s.connected
              ? `tools(${s.tools.length}): ${s.tools.join(", ") || "(无)"}${resPart}`
              : `error: ${s.error}`;
            console.log(
              `  [${mark}] ${s.name} [${s.transport}] (${s.target}) — ${extra}`,
            );
          }
          console.log();
        },
      });
    },
  });
}
