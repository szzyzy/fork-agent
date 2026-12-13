/**
 * MCP (Model Context Protocol) 统一抽象类型（兼容 2024-11-05 / 2025-03-26 / 2026-07-28）
 * 同时支持本地 stdio 子进程与远程 Streamable HTTP（有状态 & 无状态）。
 */

export interface McpServerConfig {
  /** 传输方式：不填时有 url 则为 http，有 command 则为 stdio */
  transport?: "stdio" | "http";
  /** stdio 模式：启动命令与参数 */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** Streamable HTTP 模式：远端 MCP 端点 URL */
  url?: string;
  /** HTTP 请求头（支持 ${ENV_VAR} 占位符，避免密钥明文进 git） */
  headers?: Record<string, string>;
  /** 是否按 2026-07-28 无状态模式运行（跳过强制 initialize 握手与会话头） */
  stateless?: boolean;
  /** 是否按需懒加载（true 时启动不连接也不注入工具，需在会话内用 `/mcp use <name>` 按需挂载） */
  lazy?: boolean;
  timeoutMs?: number;
}

export interface McpToolSchema {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpResourceSchema {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpCallResult {
  output: string;
  isError: boolean;
}

export interface McpClient {
  readonly serverName: string;
  readonly transport: "stdio" | "http";
  serverInfo: { name?: string; version?: string };
  connect(): Promise<void>;
  listTools(): Promise<McpToolSchema[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult>;
  listResources(): Promise<McpResourceSchema[]>;
  readResource(uri: string): Promise<string>;
  close(): Promise<void>;
  isConnected(): boolean;
}

/**
 * 展开配置字符串中的 `${ENV_VAR}` 占位符，避免在 forkagent.yml 中硬编码云端密钥
 */
export function expandEnvRecord(
  record?: Record<string, string>,
): Record<string, string> {
  if (!record) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    out[k] = v.replace(/\$\{([A-Z0-9_]+)\}/gi, (_m, name: string) => {
      return process.env[name] ?? "";
    });
  }
  return out;
}

/**
 * 统一解析 MCP tools/call 返回载荷（同时兼容 content[] 文本块与 2025+ structuredContent）
 */
export function formatMcpCallResult(raw: unknown): McpCallResult {
  const res = raw as
    | {
        content?: Array<{ type?: string; text?: string; [k: string]: unknown }>;
        structuredContent?: unknown;
        isError?: boolean;
      }
    | undefined;

  const parts: string[] = [];
  if (Array.isArray(res?.content)) {
    for (const item of res.content) {
      if (item.type === "text" && typeof item.text === "string") {
        parts.push(item.text);
      } else {
        parts.push(JSON.stringify(item));
      }
    }
  }

  if (parts.length === 0 && res?.structuredContent !== undefined) {
    parts.push(JSON.stringify(res.structuredContent, null, 2));
  }

  return {
    output: parts.join("\n").trim() || "(无输出)",
    isError: Boolean(res?.isError),
  };
}
