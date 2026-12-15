import { parseSSEStream } from "../llm/sse.ts";
import {
  expandEnvRecord,
  formatMcpCallResult,
  type McpCallResult,
  type McpClient,
  type McpResourceSchema,
  type McpServerConfig,
  type McpToolSchema,
} from "./types.ts";

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

/**
 * 零依赖手写远程 MCP Streamable HTTP 客户端：
 * - 同时兼容 2025-03-26 有状态协议（自动保存并回传 `Mcp-Session-Id`）与 2026-07-28 无状态协议（`stateless: true`）
 * - 同时支持服务端返回 `application/json` 直返体与 `text/event-stream` SSE 流（复用 Stage 1 手写的 parseSSEStream！）
 * - 支持 `${ENV_VAR}` 环境变量展开自定义 Header（如 Authorization: Bearer ${TOKEN}）
 */
export class StreamableHttpMcpClient implements McpClient {
  public readonly transport = "http" as const;
  public serverInfo: { name?: string; version?: string } = {};

  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly stateless: boolean;
  private readonly timeoutMs: number;
  private sessionId: string | null = null;
  private nextId = 1;
  private connected = false;
  private connecting: Promise<void> | null = null;
  private supportsResources = false;

  constructor(
    public readonly serverName: string,
    config: McpServerConfig,
  ) {
    if (!config.url) {
      throw new Error(`HTTP MCP Server "${serverName}" 缺少 url 配置`);
    }
    this.url = config.url;
    this.headers = expandEnvRecord(config.headers);
    this.stateless = Boolean(config.stateless);
    this.timeoutMs = config.timeoutMs ?? 20_000;
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    if (this.connecting) return this.connecting;

    this.connecting = this.doConnect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async doConnect(): Promise<void> {
    // 2026-07-28 无状态模式可直接跳过 initialize 握手
    if (this.stateless) {
      this.connected = true;
      return;
    }

    const initResult = (await this.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "ForkAgent", version: "0.5.0" },
    }, { allowSessionRecovery: false })) as
      | {
          serverInfo?: { name?: string; version?: string };
          capabilities?: { resources?: unknown };
        }
      | undefined;

    if (initResult?.serverInfo) {
      this.serverInfo = initResult.serverInfo;
    }
    this.supportsResources = Boolean(initResult?.capabilities?.resources);

    // 单向通知（部分无状态服务端可能返回 202/204 或忽略，容错处理）
    await this.notify("notifications/initialized", {}).catch(() => {});
    this.connected = true;
  }

  async listTools(): Promise<McpToolSchema[]> {
    const res = (await this.request("tools/list", {})) as
      | { tools?: McpToolSchema[] }
      | undefined;
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpCallResult> {
    const res = await this.request("tools/call", {
      name,
      arguments: args,
    });
    return formatMcpCallResult(res);
  }

  async listResources(): Promise<McpResourceSchema[]> {
    // 非无状态模式下按 initialize 能力协商决定是否探测 resources/list
    if (!this.stateless && !this.supportsResources) return [];
    try {
      const res = (await this.request("resources/list", {})) as
        | { resources?: McpResourceSchema[] }
        | undefined;
      return Array.isArray(res?.resources) ? res.resources : [];
    } catch {
      return [];
    }
  }

  async readResource(uri: string): Promise<string> {
    const res = (await this.request("resources/read", { uri })) as
      | { contents?: Array<{ text?: string; blob?: string; uri?: string }> }
      | undefined;
    const list = Array.isArray(res?.contents) ? res.contents : [];
    return (
      list
        .map((c) => c.text ?? (c.blob ? `[binary:${c.blob.length}b]` : ""))
        .filter(Boolean)
        .join("\n") || "(空资源)"
    );
  }

  async close(): Promise<void> {
    // 2025 有状态模式尝试发送 DELETE 通知服务端释放会话（容错忽略）
    if (this.sessionId) {
      await fetch(this.url, {
        method: "DELETE",
        headers: this.buildHeaders(),
        signal: AbortSignal.timeout(5_000),
      }).catch(() => {});
    }
    this.sessionId = null;
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected;
  }

  private buildHeaders(): Record<string, string> {
    const h: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": this.stateless ? "2026-07-28" : "2025-03-26",
      ...this.headers,
    };
    if (this.sessionId) {
      h["Mcp-Session-Id"] = this.sessionId;
    }
    return h;
  }

  private async notify(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      await fetch(this.url, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          method,
          ...(params ? { params } : {}),
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async request(
    method: string,
    params?: Record<string, unknown>,
    options?: { allowSessionRecovery?: boolean },
  ): Promise<unknown> {
    const id = this.nextId++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const hadSessionId = Boolean(this.sessionId);
    const allowRecovery = options?.allowSessionRecovery !== false;

    try {
      const response = await fetch(this.url, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          ...(params ? { params } : {}),
        }),
        signal: controller.signal,
      });

      // MCP 2025-03-26 规范：携带 Mcp-Session-Id 收到 404 代表服务端会话过期/重启，必须清空会话并重新 initialize 后重试一次
      if (
        response.status === 404 &&
        !this.stateless &&
        hadSessionId &&
        allowRecovery
      ) {
        await response.body?.cancel().catch(() => {});
        clearTimeout(timer);
        this.sessionId = null;
        this.connected = false;
        await this.connect();
        return this.request(method, params, { allowSessionRecovery: false });
      }

      const returnedSessionId = response.headers.get("mcp-session-id");
      if (returnedSessionId) {
        this.sessionId = returnedSessionId;
      }

      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        throw new Error(
          `HTTP MCP 请求失败 (${response.status} ${response.statusText}): ${errText.slice(0, 300)}`,
        );
      }

      const contentType = (response.headers.get("content-type") || "").toLowerCase();

      // 分支 A：Streamable HTTP 返回 SSE 流（复用统一 parseSSEStream，带空闲超时与 AbortSignal 保护）
      if (contentType.includes("text/event-stream") && response.body) {
        for await (const data of parseSSEStream(response.body, {
          idleTimeoutMs: this.timeoutMs,
          signal: controller.signal,
        })) {
          let msg: JsonRpcResponse;
          try {
            msg = JSON.parse(data) as JsonRpcResponse;
          } catch {
            continue;
          }
          if (msg.id === id) {
            if (msg.error) {
              throw new Error(`MCP 错误 (${msg.error.code}): ${msg.error.message}`);
            }
            return msg.result;
          }
        }
        throw new Error(`MCP SSE 流结束但未收到 id=${id} 的响应`);
      }

      // 分支 B：标准 JSON 直返
      const msg = (await response.json()) as JsonRpcResponse;
      if (msg.error) {
        throw new Error(`MCP 错误 (${msg.error.code}): ${msg.error.message}`);
      }
      return msg.result;
    } finally {
      clearTimeout(timer);
    }
  }
}
