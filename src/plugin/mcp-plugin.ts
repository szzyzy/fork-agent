import { executeToolWithRetry } from "../agent/tool-retry.ts";
import type { YamlValue } from "../config/yaml.ts";
import { StdioMcpClient } from "../mcp/client.ts";
import { StreamableHttpMcpClient } from "../mcp/http-client.ts";
import type { McpClient, McpServerConfig } from "../mcp/types.ts";
import { definePlugin, type Disposer, type ForkPlugin } from "./kernel.ts";

export interface ConnectedMcpServerInfo {
  name: string;
  transport: "stdio" | "http";
  target: string;
  tools: string[];
  resourceCount: number;
  connected: boolean;
  /** 当前会话是否已将工具挂载进上下文（ToolRegistry） */
  mounted: boolean;
  /** 配置是否为按需懒加载（lazy: true 时启动不自动挂载） */
  lazy: boolean;
  error?: string;
}

export interface McpService {
  listServers(): ConnectedMcpServerInfo[];
  mountServer(name: string): Promise<ConnectedMcpServerInfo>;
  unmountServer(name?: string): Promise<string[]>;
  resetToDefaults(): Promise<void>;
  /** 供内部插件（如 McpMemoryProvider）直接调用指定 MCP Server 工具 */
  callServerTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ output: string; isError?: boolean }>;
}

interface McpServerEntry {
  name: string;
  cfg: McpServerConfig;
  transport: "stdio" | "http";
  target: string;
  lazy: boolean;
  client?: McpClient;
  toolDisposers: Disposer[];
  info: ConnectedMcpServerInfo;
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
    const lazy = typeof val.lazy === "boolean" ? val.lazy : undefined;

    result[name] = {
      transport,
      command,
      args,
      env: asStringMap(val.env),
      url,
      headers: asStringMap(val.headers),
      stateless,
      lazy,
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

function describeTarget(cfg: McpServerConfig, transport: "stdio" | "http"): string {
  return transport === "http"
    ? cfg.url ?? ""
    : `${cfg.command ?? ""} ${(cfg.args ?? []).join(" ")}`.trim();
}

/**
 * Stage 5 标准插件：零依赖 MCP 客户端（同时支持本地 stdio + 远程 Streamable HTTP 2025/2026）
 *
 * 1. 自动识别 stdio（command）与 Streamable HTTP（url，支持有状态 Mcp-Session-Id 与无状态模式）
 * 2. 支持 `lazy: true` 按需懒加载与会话级动态挂载/卸载（`/mcp use <server>` / `/mcp off [server]`）
 * 3. 自动以 `mcp_<server>_<tool>` 注册外部工具；若服务端提供 resources，自动注册 `mcp_<server>_read_resource`
 * 4. 卸载或退出时通过 ctx.onDispose() 回收全部子进程与 HTTP 会话
 */
export function createMcpPlugin(
  servers?: Record<string, McpServerConfig>,
): ForkPlugin {
  return definePlugin({
    name: "mcp-client",
    version: "0.6.0",
    description:
      "零依赖 MCP 客户端（支持本地 stdio / Streamable HTTP + Resources + 会话级按需挂载）",
    source: "builtin",

    async setup(ctx) {
      const serverMap = parseServersFromConfig(servers, ctx.config);
      const entries = new Map<string, McpServerEntry>();

      for (const [serverName, srvCfg] of Object.entries(serverMap)) {
        const transport: "stdio" | "http" =
          srvCfg.transport ?? (srvCfg.url ? "http" : "stdio");
        const target = describeTarget(srvCfg, transport);
        const lazy = Boolean(srvCfg.lazy);
        entries.set(serverName, {
          name: serverName,
          cfg: srvCfg,
          transport,
          target,
          lazy,
          toolDisposers: [],
          info: {
            name: serverName,
            transport,
            target,
            tools: [],
            resourceCount: 0,
            connected: false,
            mounted: false,
            lazy,
          },
        });
      }

      const disposeEntryTools = async (entry: McpServerEntry): Promise<void> => {
        for (let i = entry.toolDisposers.length - 1; i >= 0; i--) {
          try {
            await entry.toolDisposers[i]!();
          } catch {
            // 忽略单工具注销异常，确保其余工具与进程继续回收
          }
        }
        entry.toolDisposers = [];
      };

      const closeEntryClient = async (entry: McpServerEntry): Promise<void> => {
        if (entry.client) {
          try {
            await entry.client.close();
          } catch {
            // 忽略底层关闭异常
          }
          entry.client = undefined;
        }
      };

      const mountServer = async (
        serverName: string,
      ): Promise<ConnectedMcpServerInfo> => {
        const entry = entries.get(serverName);
        if (!entry) {
          const available = [...entries.keys()].join(", ") || "(无)";
          throw new Error(
            `未找到 MCP Server "${serverName}"。可用列表: ${available}`,
          );
        }
        if (entry.info.mounted && entry.info.connected && entry.client) {
          return { ...entry.info, tools: [...entry.info.tools] };
        }

        // 先确保旧状态干净
        await disposeEntryTools(entry);
        await closeEntryClient(entry);

        const client = createMcpClient(serverName, entry.cfg, ctx.cwd);
        entry.client = client;

        try {
          await client.connect();
          const remoteTools = await client.listTools();
          const remoteResources = await client.listResources();
          const registeredNames: string[] = [];
          const safeServer = serverName.replace(/[^a-zA-Z0-9_-]/g, "_");

const READ_ONLY_MCP_TOOL_RE =
  /^(?:get|list|search|read|find|query|describe|inspect|fetch|show|check|count|stats|memory_context|memory_search|memory_recall|memory_stats)(?:_|-|$)/i;

          for (const rt of remoteTools) {
            const safeTool = rt.name.replace(/[^a-zA-Z0-9_-]/g, "_");
            const localName = `mcp_${safeServer}_${safeTool}`;

            const disposer = ctx.registerTool({
              readOnly: READ_ONLY_MCP_TOOL_RE.test(rt.name),
              definition: {
                name: localName,
                description: `[MCP:${serverName}] ${rt.description || rt.name}`,
                parameters: rt.inputSchema ?? {
                  type: "object",
                  properties: {},
                },
              },
              async execute(args, toolCtx) {
                return executeToolWithRetry({
                  toolName: localName,
                  signal: toolCtx.signal,
                  onRetry: (ev) => toolCtx.onToolRetry?.(ev),
                  run: async () => {
                    const res = await client.callTool(rt.name, args);
                    return { output: res.output, isError: res.isError };
                  },
                  onReconnect: async () => {
                    await client.listTools();
                  },
                });
              },
            });
            entry.toolDisposers.push(disposer);
            registeredNames.push(localName);
          }

          // 若服务端暴露了 MCP Resources，自动注册一个只读资源读取工具
          if (remoteResources.length > 0) {
            const resToolName = `mcp_${safeServer}_read_resource`;
            const uriHint = remoteResources
              .slice(0, 8)
              .map((r) => `${r.uri} (${r.name})`)
              .join(", ");
            const disposer = ctx.registerTool({
              readOnly: true,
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
            entry.toolDisposers.push(disposer);
            registeredNames.push(resToolName);
          }

          entry.info = {
            name: serverName,
            transport: client.transport,
            target: entry.target,
            tools: registeredNames,
            resourceCount: remoteResources.length,
            connected: true,
            mounted: true,
            lazy: entry.lazy,
          };
          return { ...entry.info, tools: [...entry.info.tools] };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await disposeEntryTools(entry);
          await closeEntryClient(entry);
          entry.info = {
            name: serverName,
            transport: entry.transport,
            target: entry.target,
            tools: [],
            resourceCount: 0,
            connected: false,
            mounted: false,
            lazy: entry.lazy,
            error: msg,
          };
          throw new Error(`挂载 MCP [${serverName}] 失败: ${msg}`);
        }
      };

      const unmountServer = async (serverName?: string): Promise<string[]> => {
        const removed: string[] = [];
        if (serverName) {
          const entry = entries.get(serverName);
          if (!entry) {
            const available = [...entries.keys()].join(", ") || "(无)";
            throw new Error(
              `未找到 MCP Server "${serverName}"。可用列表: ${available}`,
            );
          }
          if (!entry.info.mounted && !entry.client) {
            return [];
          }
          await disposeEntryTools(entry);
          await closeEntryClient(entry);
          entry.info = {
            ...entry.info,
            tools: [],
            resourceCount: 0,
            connected: false,
            mounted: false,
            error: undefined,
          };
          removed.push(serverName);
          return removed;
        }

        for (const entry of entries.values()) {
          if (entry.info.mounted || entry.client) {
            await disposeEntryTools(entry);
            await closeEntryClient(entry);
            entry.info = {
              ...entry.info,
              tools: [],
              resourceCount: 0,
              connected: false,
              mounted: false,
              error: undefined,
            };
            removed.push(entry.name);
          }
        }
        return removed;
      };

      const resetToDefaults = async (): Promise<void> => {
        for (const entry of entries.values()) {
          if (entry.lazy && (entry.info.mounted || entry.client)) {
            await unmountServer(entry.name);
          } else if (!entry.lazy && !entry.info.mounted) {
            try {
              await mountServer(entry.name);
            } catch {
              // 错误已记录在 entry.info.error
            }
          }
        }
      };

      const listServers = (): ConnectedMcpServerInfo[] =>
        [...entries.values()].map((e) => ({
          ...e.info,
          tools: [...e.info.tools],
        }));

      ctx.onDispose(async () => {
        for (const entry of entries.values()) {
          await disposeEntryTools(entry);
          await closeEntryClient(entry);
        }
        entries.clear();
      });

      // 启动时仅自动连接非 lazy 的 MCP Server；lazy: true 的保持待命，等待会话按需 /mcp use 挂载
      for (const entry of entries.values()) {
        if (entry.lazy) continue;
        try {
          await mountServer(entry.name);
        } catch {
          // 错误已记录到 entry.info.error，不阻塞主启动流程
        }
      }

      const callServerTool = async (
        serverName: string,
        toolName: string,
        args: Record<string, unknown>,
      ): Promise<{ output: string; isError?: boolean }> => {
        const entry = entries.get(serverName);
        if (!entry) {
          return {
            output: `未配置 MCP Server "${serverName}"`,
            isError: true,
          };
        }
        if (!entry.client) {
          await mountServer(serverName);
        }
        if (!entry.client) {
          return {
            output: `MCP Server "${serverName}" 连接失败: ${entry.info.error ?? "未知错误"}`,
            isError: true,
          };
        }
        return entry.client.callTool(toolName, args);
      };

      const service: McpService = {
        listServers,
        mountServer,
        unmountServer,
        resetToDefaults,
        callServerTool,
      };
      ctx.provide("mcp", service);

      const printMcpStatus = () => {
        const list = listServers();
        if (list.length === 0) {
          console.log(
            "未配置任何 MCP Server。可在 forkagent.yml 的 mcp.servers 下添加 stdio 或 HTTP MCP 服务（详见 docs/MCP_GUIDE.md）。\n",
          );
          return;
        }
        const mounted = list.filter((s) => s.mounted);
        const unmounted = list.filter((s) => !s.mounted);

        console.log(
          `MCP Servers (已挂载 ${mounted.length} / 已配置 ${list.length}):`,
        );
        for (const s of mounted) {
          const resPart =
            s.resourceCount > 0 ? `, resources(${s.resourceCount})` : "";
          const lazyTag = s.lazy ? " · lazy" : "";
          console.log(
            `  [ON ] ${s.name} [${s.transport}${lazyTag}] (${s.target}) — tools(${s.tools.length}): ${s.tools.join(", ") || "(无)"}${resPart}`,
          );
        }
        for (const s of unmounted) {
          const lazyTag = s.lazy ? " · lazy" : "";
          const detail = s.error
            ? `error: ${s.error}`
            : "未挂载到当前上下文（输入 /mcp use " + s.name + " 按需挂载）";
          console.log(
            `  [OFF] ${s.name} [${s.transport}${lazyTag}] (${s.target}) — ${detail}`,
          );
        }
        console.log(
          "  提示: /mcp use <名称> 按需挂载到当前会话 | /mcp off [名称] 卸载释放工具上下文\n",
        );
      };

      ctx.registerCommand({
        name: "/mcp",
        usage: "/mcp [use <server>|off [server]]",
        desc: "查看或按会话动态挂载/卸载 MCP Server（支持 lazy 按需加载）",
        takesArgs: true,
        subcommands: [
          {
            name: "use",
            aliases: ["on", "mount"],
            usage: "use <server>",
            desc: "按需连接并将指定 MCP Server 的工具挂载进当前会话上下文",
            takesArgs: true,
            args: [
              {
                name: "server",
                desc: "要挂载的 MCP Server 名称",
                required: true,
                complete: () =>
                  listServers().map((s) => ({
                    value: s.name,
                    label: s.name,
                    desc: s.mounted
                      ? `[已挂载 · ${s.tools.length}工具] ${s.target}`
                      : `[未挂载${s.lazy ? "·lazy" : ""}] ${s.target}`,
                    submitOnEnter: true,
                  })),
              },
            ],
          },
          {
            name: "off",
            aliases: ["unmount", "clear"],
            usage: "off [server]",
            desc: "从当前会话卸载指定或全部 MCP Server，释放 Tool Schema 上下文",
            takesArgs: true,
            args: [
              {
                name: "server",
                desc: "可选：要卸载的 MCP Server 名称（省略则卸载全部已挂载）",
                complete: () =>
                  listServers()
                    .filter((s) => s.mounted)
                    .map((s) => ({
                      value: s.name,
                      label: s.name,
                      desc: `[已挂载 · ${s.tools.length}工具] 卸载并断开`,
                      submitOnEnter: true,
                    })),
              },
            ],
          },
        ],
        async execute(rawArgs) {
          const tokens = rawArgs.trim() ? rawArgs.trim().split(/\s+/) : [];
          if (tokens.length === 0) {
            printMcpStatus();
            return;
          }

          const sub = tokens[0]!.toLowerCase();
          const target = tokens[1]?.trim();

          if (sub === "use" || sub === "on" || sub === "mount") {
            if (!target) {
              console.log("用法: /mcp use <server>（输入 /mcp 查看可用列表）\n");
              return;
            }
            try {
              const info = await mountServer(target);
              const resPart =
                info.resourceCount > 0 ? `，${info.resourceCount} 个资源` : "";
              console.log(
                `✓ 已挂载 MCP [${info.name}] 到当前会话（导入 ${info.tools.length} 个工具${resPart}；输入 /mcp off ${info.name} 可卸载）\n`,
              );
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              console.error(`[MCP 错误] ${msg}\n`);
            }
            return;
          }

          if (sub === "off" || sub === "unmount" || sub === "clear") {
            try {
              const removed = await unmountServer(target);
              if (removed.length === 0) {
                console.log(
                  target
                    ? `MCP [${target}] 当前未挂载。\n`
                    : "当前没有已挂载的 MCP Server。\n",
                );
              } else {
                console.log(
                  `✓ 已从当前会话卸载 MCP: ${removed.join(", ")}（工具已从上下文移除，随时可用 /mcp use <名称> 重新挂载）\n`,
                );
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              console.error(`[MCP 错误] ${msg}\n`);
            }
            return;
          }

          // 兼容直接输入 `/mcp <server>` 作为 `/mcp use <server>` 快捷方式
          if (entries.has(tokens[0]!)) {
            try {
              const info = await mountServer(tokens[0]!);
              console.log(
                `✓ 已挂载 MCP [${info.name}] 到当前会话（导入 ${info.tools.length} 个工具）\n`,
              );
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              console.error(`[MCP 错误] ${msg}\n`);
            }
            return;
          }

          console.log(
            `未知子命令 "${tokens[0]}"。用法: /mcp | /mcp use <server> | /mcp off [server]\n`,
          );
        },
      });
    },
  });
}
