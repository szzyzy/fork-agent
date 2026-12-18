/**
 * 从零手写轻量 MCP (Model Context Protocol) 客户端（stdio + JSON-RPC 2.0，零第三方 SDK）
 *
 * 完整协议生命周期：
 *   1. Bun.spawn 拉起 MCP Server 子进程（stdin/stdout 管道通信）
 *   2. 发送 JSON-RPC 2.0 请求 `initialize`（声明 protocolVersion 与 clientInfo）
 *   3. 发送单向通知 `notifications/initialized`（无 id 字段）
 *   4. 发送 `tools/list` 动态发现远端暴露的全部工具与 JSON Schema
 *   5. 运行期按需发送 `tools/call` 并解析 content[] 返回结果
 *   6. close() 优雅关闭子进程，清理所有未决请求
 */

import {
  expandEnvRecord,
  formatMcpCallResult,
  type McpCallResult,
  type McpClient,
  type McpResourceSchema,
  type McpServerConfig,
  type McpToolSchema,
} from "./types.ts";

export type { McpServerConfig, McpToolSchema } from "./types.ts";

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class StdioMcpClient implements McpClient {
  public readonly transport = "stdio" as const;
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private closed = false;
  private initialized = false;
  private supportsResources = false;
  private connecting: Promise<void> | null = null;
  private reconnecting: Promise<void> | null = null;
  private stderrTail = "";
  public serverInfo: { name?: string; version?: string } = {};

  constructor(
    public readonly serverName: string,
    private readonly config: McpServerConfig,
  ) {}

  /**
   * 启动子进程并完成 MCP initialize -> notifications/initialized 握手（带并发互斥锁）
   */
  async connect(): Promise<void> {
    if (this.isConnected()) return;
    if (this.connecting) return this.connecting;

    this.connecting = this.doConnect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async doConnect(): Promise<void> {
    if (!this.config.command) {
      throw new Error(`Stdio MCP Server "${this.serverName}" 缺少 command 配置`);
    }
    this.closed = false;
    this.initialized = false;
    this.stderrTail = "";

    const proc = Bun.spawn([this.config.command, ...(this.config.args ?? [])], {
      cwd: this.config.cwd,
      env: { ...process.env, ...expandEnvRecord(this.config.env) },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.proc = proc;

    // 后台持续读取 stdout 的换行分隔 JSON-RPC 2.0 响应流；有界排空 stderr 防止内存泄漏并保留崩溃尾日志
    void this.readStdoutLoop(proc.stdout as ReadableStream<Uint8Array>);
    if (proc.stderr && typeof proc.stderr !== "number") {
      void this.drainStderrLoop(proc.stderr as ReadableStream<Uint8Array>);
    }

    // 子进程意外退出时立即拒绝全部 pending 请求，避免挂死
    void proc.exited.then((code) => {
      if (this.proc === proc) {
        this.proc = null;
        this.initialized = false;
      }
      if (!this.closed) {
        const stderrHint = this.stderrTail.trim()
          ? ` | stderr: ${this.stderrTail.trim().slice(-300)}`
          : "";
        this.rejectAllPending(
          new Error(`MCP Server "${this.serverName}" 意外退出 (exit_code=${code})${stderrHint}`),
        );
      }
    });

    try {
      const initResult = (await this.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "ForkAgent", version: "0.5.0" },
      })) as
        | {
            serverInfo?: { name?: string; version?: string };
            capabilities?: { resources?: unknown };
          }
        | undefined;

      if (initResult?.serverInfo) {
        this.serverInfo = initResult.serverInfo;
      }
      this.supportsResources = Boolean(initResult?.capabilities?.resources);

      // 握手第二步：发送 notifications/initialized 单向通知（按 JSON-RPC 2.0 规范不带 id）
      this.notify("notifications/initialized", {});
      this.initialized = true;
    } catch (err) {
      // 握手失败或超时：立即回收子进程防止僵尸进程与假连接状态
      await this.close();
      this.closed = false;
      throw err;
    }
  }

  /**
   * 调用 tools/list 动态发现外部 MCP Server 提供的工具清单
   */
  async listTools(): Promise<McpToolSchema[]> {
    await this.ensureConnected();
    const res = (await this.request("tools/list", {})) as
      | { tools?: McpToolSchema[] }
      | undefined;
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  /** 若子进程意外崩溃退出（非主动 close），透明自动重连一次（带互斥锁防并发重连风暴） */
  private async ensureConnected(): Promise<void> {
    if (this.isConnected()) return;
    if (this.closed) {
      throw new Error(`MCP Server "${this.serverName}" 已关闭`);
    }
    if (!this.reconnecting) {
      this.reconnecting = this.connect().finally(() => {
        this.reconnecting = null;
      });
    }
    await this.reconnecting;
  }

  /**
   * 调用 tools/call 执行外部工具并拼接返回的文本内容
   */
  async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpCallResult> {
    await this.ensureConnected();
    const res = await this.request("tools/call", {
      name,
      arguments: args,
    });
    return formatMcpCallResult(res);
  }

  async listResources(): Promise<McpResourceSchema[]> {
    // 严格遵循 MCP 能力协商：服务端未在 initialize 中声明 resources 能力时直接跳过，避免挂死
    if (!this.supportsResources) return [];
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
    await this.ensureConnected();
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

  /**
   * 优雅关闭 MCP Server 子进程并清理所有未决请求
   */
  async close(): Promise<void> {
    this.closed = true;
    this.initialized = false;
    this.rejectAllPending(new Error(`MCP Server "${this.serverName}" 已关闭`));
    if (this.proc) {
      try {
        const stdin = this.proc.stdin;
        if (stdin && typeof stdin !== "number") {
          stdin.end();
        }
      } catch {
        // 忽略
      }
      const procRef = this.proc;
      this.proc = null;
      try {
        procRef.kill("SIGTERM");
      } catch {
        // 忽略
      }
      const killTimer = setTimeout(() => {
        try {
          if (procRef.exitCode === null) procRef.kill("SIGKILL");
        } catch {
          // 已退出
        }
      }, 1_500);
      killTimer.unref?.();
    }
  }

  isConnected(): boolean {
    return this.proc !== null && this.initialized && !this.closed;
  }

  private sendLine(payload: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin || typeof this.proc.stdin === "number") {
      throw new Error(`MCP Server "${this.serverName}" 未连接`);
    }
    const line = `${JSON.stringify(payload)}\n`;
    this.proc.stdin.write(line);
    this.proc.stdin.flush();
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    this.sendLine({
      jsonrpc: "2.0",
      method,
      ...(params ? { params } : {}),
    });
  }

  private request(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    const id = this.nextId++;
    const timeoutMs = this.config.timeoutMs ?? 15_000;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `MCP 请求超时 (${timeoutMs}ms): ${this.serverName}.${method}`,
          ),
        );
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });

      try {
        this.sendLine({
          jsonrpc: "2.0",
          id,
          method,
          ...(params ? { params } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * 复用与 SSE 相同的行缓冲技巧：兼容 TCP/管道任意字节拆包与多字节 UTF-8
   */
  private async readStdoutLoop(
    stream: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          this.handleIncomingLine(line);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        this.handleIncomingLine(buffer);
      }
    } catch {
      // 管道关闭时静默结束
    } finally {
      reader.releaseLock();
    }
  }

  /**
   * 有界消费 stderr，仅保留末尾 4KB 用于崩溃根因定位，防止长会话内存泄漏
   */
  private async drainStderrLoop(
    stream: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8");
    const MAX_STDERR_CHARS = 4096;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        this.stderrTail += decoder.decode(value, { stream: true });
        if (this.stderrTail.length > MAX_STDERR_CHARS) {
          this.stderrTail = this.stderrTail.slice(-MAX_STDERR_CHARS);
        }
      }
    } catch {
      // 管道关闭时静默结束
    } finally {
      reader.releaseLock();
    }
  }

  private handleIncomingLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      // 部分 MCP Server 可能向 stdout 打印非 JSON 调试日志，容错跳过
      return;
    }

    // 1. 服务端单向通知（无 id）：静默忽略
    if (msg.method && msg.id === undefined) return;

    // 2. 服务端反向请求（同时带 method 和 id，如 ping / roots/list）：
    //    必须先于 pending 响应匹配处理，防止与客户端请求 ID 碰撞并避免服务端挂起
    if (msg.method && msg.id !== undefined) {
      this.replyToServerRequest(msg.id, msg.method);
      return;
    }

    // 3. 客户端请求的响应
    if (typeof msg.id !== "number") return;
    const req = this.pending.get(msg.id);
    if (!req) return;

    this.pending.delete(msg.id);
    clearTimeout(req.timer);

    if (msg.error) {
      req.reject(
        new Error(
          `MCP 错误 (${msg.error.code}): ${msg.error.message}`,
        ),
      );
    } else {
      req.resolve(msg.result);
    }
  }

  private replyToServerRequest(id: number | string | null, method: string): void {
    const handlers: Record<string, Record<string, unknown>> = {
      ping: { jsonrpc: "2.0", id, result: {} },
      "roots/list": { jsonrpc: "2.0", id, result: { roots: [] } },
    };
    const reply = handlers[method] ?? {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
    try {
      this.sendLine(reply);
    } catch {
      // 忽略关闭竞态
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(err);
      this.pending.delete(id);
    }
  }
}
