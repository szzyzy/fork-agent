/**
 * 从零手写零依赖 LSP (Language Server Protocol) stdio JSON-RPC 2.0 客户端
 *
 * 严格遵循 LSP 3.17 帧格式：
 *   Content-Length: <utf8_byte_length>\r\n
 *   \r\n
 *   <JSON-RPC 2.0 payload>
 *
 * 特性：
 * - 基于 Uint8Array 字节级缓冲精确解析 Content-Length，完美兼容拆包、粘包与多字节中文 UTF-8
 * - 完整握手（initialize -> initialized）与优雅关闭（shutdown -> exit）
 * - 文档同步缓存（textDocument/didOpen + mtime 变更自动 didChange）
 * - 礼貌响应服务端反向请求（workspace/configuration 等），防止 gopls/pyright 挂起
 * - 自动缓存服务端推送的 textDocument/publishDiagnostics
 */

import { readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  LspCallHierarchyIncomingCall,
  LspCallHierarchyItem,
  LspCallHierarchyOutgoingCall,
  LspDiagnostic,
  LspDocumentSymbol,
  LspHover,
  LspLocation,
  LspLocationLink,
  LspServerConfig,
  LspSymbolInformation,
} from "./types.ts";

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

interface OpenDocState {
  uri: string;
  version: number;
  mtimeMs: number;
  size: number;
  contentHash: number | bigint;
}

const EXT_TO_LANGUAGE_ID: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "typescriptreact",
  ".js": "javascript",
  ".jsx": "javascriptreact",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".c": "c",
  ".cpp": "cpp",
  ".h": "c",
  ".hpp": "cpp",
};

const HEADER_DELIMITER = new Uint8Array([13, 10, 13, 10]); // \r\n\r\n

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array): number {
  const limit = haystack.length - needle.length;
  for (let i = 0; i <= limit; i++) {
    let matched = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export function normalizeLocations(
  raw: unknown,
): LspLocation[] {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out: LspLocation[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Partial<LspLocation & LspLocationLink>;
    if (typeof obj.uri === "string" && obj.range) {
      out.push({ uri: obj.uri, range: obj.range });
      continue;
    }
    if (typeof obj.targetUri === "string" && (obj.targetSelectionRange || obj.targetRange)) {
      out.push({
        uri: obj.targetUri,
        range: obj.targetSelectionRange ?? obj.targetRange!,
      });
    }
  }
  return out;
}

export function uriToFsPath(uri: string): string {
  if (!uri.startsWith("file://")) return uri;
  try {
    return fileURLToPath(uri);
  } catch {
    return uri;
  }
}

export function fsPathToUri(absPath: string): string {
  return pathToFileURL(resolve(absPath)).href;
}

export class StdioLspClient {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly openDocs = new Map<string, OpenDocState>();
  private readonly diagnosticsByUri = new Map<string, LspDiagnostic[]>();
  private readonly diagnosticWaiters = new Map<string, Array<() => void>>();
  private closed = false;
  private initialized = false;
  private connecting: Promise<void> | null = null;
  private serverCapabilities: Record<string, unknown> = {};
  private stderrTail = "";

  constructor(
    public readonly config: LspServerConfig,
    private readonly rootCwd: string,
  ) {}

  isRunning(): boolean {
    return this.proc !== null && this.initialized && !this.closed;
  }

  getOpenDocumentCount(): number {
    return this.openDocs.size;
  }

  /**
   * 懒启动子进程并完成 LSP initialize -> initialized 握手（带并发互斥锁）
   */
  async connect(): Promise<void> {
    if (this.isRunning()) return;
    if (this.connecting) return this.connecting;

    this.connecting = this.doConnect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async doConnect(): Promise<void> {
    this.closed = false;
    this.initialized = false;
    this.openDocs.clear();

    const proc = Bun.spawn([this.config.command, ...(this.config.args ?? [])], {
      cwd: this.rootCwd,
      env: { ...process.env, ...(this.config.env ?? {}) },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.proc = proc;

    this.stderrTail = "";
    void this.readStdoutLoop(proc.stdout as ReadableStream<Uint8Array>);
    if (proc.stderr && typeof proc.stderr !== "number") {
      void this.drainStderrLoop(proc.stderr as ReadableStream<Uint8Array>);
    }

    void proc.exited.then((code) => {
      if (this.proc === proc) {
        this.proc = null;
        this.initialized = false;
        this.openDocs.clear();
      }
      if (!this.closed) {
        const stderrHint = this.stderrTail.trim()
          ? ` | stderr: ${this.stderrTail.trim().slice(-300)}`
          : "";
        this.rejectAllPending(
          new Error(`LSP [${this.config.language}] 意外退出 (exit_code=${code})${stderrHint}`),
        );
      }
    });

    try {
      const rootUri = fsPathToUri(this.rootCwd);
      const initResult = (await this.request("initialize", {
        processId: process.pid,
        rootPath: resolve(this.rootCwd),
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: "workspace" }],
        clientInfo: { name: "ForkAgent", version: "0.2.0" },
        capabilities: {
          textDocument: {
            synchronization: { didSave: true },
            definition: { linkSupport: true },
            references: {},
            hover: { contentFormat: ["markdown", "plaintext"] },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            callHierarchy: {},
            publishDiagnostics: {},
          },
          workspace: {
            symbol: {},
            workspaceFolders: true,
          },
        },
      })) as { capabilities?: Record<string, unknown> } | undefined;

      this.serverCapabilities = initResult?.capabilities ?? {};
      this.notify("initialized", {});
      this.initialized = true;
    } catch (err) {
      await this.close();
      this.closed = false;
      throw err;
    }
  }

  /**
   * 确保目标文件已在 LSP 服务端打开且与磁盘版本同步
   * forceSync=true 时即便 mtime/size 相同也会校验内容哈希，避免同毫秒等长改码漏发 didChange
   */
  async ensureDocumentOpen(absPath: string, options?: { forceSync?: boolean }): Promise<string> {
    await this.connect();
    const normalized = resolve(absPath);
    const st = statSync(normalized);
    const uri = fsPathToUri(normalized);
    const prev = this.openDocs.get(uri);

    if (prev && !options?.forceSync && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
      return uri;
    }

    const text = readFileSync(normalized, "utf-8");
    const contentHash = Bun.hash(text);
    if (prev && prev.contentHash === contentHash) {
      prev.mtimeMs = st.mtimeMs;
      prev.size = st.size;
      return uri;
    }

    const ext = extname(normalized).toLowerCase();
    const languageId = EXT_TO_LANGUAGE_ID[ext] ?? this.config.languageId ?? this.config.language;

    if (!prev) {
      this.notify("textDocument/didOpen", {
        textDocument: {
          uri,
          languageId,
          version: 1,
          text,
        },
      });
      this.openDocs.set(uri, {
        uri,
        version: 1,
        mtimeMs: st.mtimeMs,
        size: st.size,
        contentHash,
      });
      return uri;
    }

    const nextVersion = prev.version + 1;
    this.diagnosticsByUri.delete(uri);
    this.notify("textDocument/didChange", {
      textDocument: { uri, version: nextVersion },
      contentChanges: [{ text }],
    });
    // 落盘后补发 didSave，确保 gopls / rust-analyzer / jdtls 等以保存事件驱动诊断的 LSP 及时刷新
    this.notify("textDocument/didSave", {
      textDocument: { uri },
      text,
    });
    this.openDocs.set(uri, {
      uri,
      version: nextVersion,
      mtimeMs: st.mtimeMs,
      size: st.size,
      contentHash,
    });
    return uri;
  }

  async definition(absPath: string, line0: number, character0: number): Promise<LspLocation[]> {
    const uri = await this.ensureDocumentOpen(absPath);
    const res = await this.request("textDocument/definition", {
      textDocument: { uri },
      position: { line: line0, character: character0 },
    });
    return normalizeLocations(res);
  }

  async references(
    absPath: string,
    line0: number,
    character0: number,
    includeDeclaration = true,
  ): Promise<LspLocation[]> {
    const uri = await this.ensureDocumentOpen(absPath);
    const res = await this.request("textDocument/references", {
      textDocument: { uri },
      position: { line: line0, character: character0 },
      context: { includeDeclaration },
    });
    return normalizeLocations(res);
  }

  async hover(absPath: string, line0: number, character0: number): Promise<LspHover | null> {
    const uri = await this.ensureDocumentOpen(absPath);
    const res = await this.request("textDocument/hover", {
      textDocument: { uri },
      position: { line: line0, character: character0 },
    });
    if (!res || typeof res !== "object") return null;
    return res as LspHover;
  }

  async documentSymbols(
    absPath: string,
  ): Promise<Array<LspDocumentSymbol | LspSymbolInformation>> {
    const uri = await this.ensureDocumentOpen(absPath);
    const res = await this.request("textDocument/documentSymbol", {
      textDocument: { uri },
    });
    return Array.isArray(res) ? (res as Array<LspDocumentSymbol | LspSymbolInformation>) : [];
  }

  async workspaceSymbols(query: string): Promise<LspSymbolInformation[]> {
    await this.connect();
    const res = await this.request("workspace/symbol", { query });
    return Array.isArray(res) ? (res as LspSymbolInformation[]) : [];
  }

  async callHierarchy(
    absPath: string,
    line0: number,
    character0: number,
    direction: "incoming" | "outgoing" = "incoming",
  ): Promise<{
    item: LspCallHierarchyItem;
    incoming?: LspCallHierarchyIncomingCall[];
    outgoing?: LspCallHierarchyOutgoingCall[];
  } | null> {
    const uri = await this.ensureDocumentOpen(absPath);
    const prepared = await this.request("textDocument/prepareCallHierarchy", {
      textDocument: { uri },
      position: { line: line0, character: character0 },
    });
    const items = Array.isArray(prepared) ? (prepared as LspCallHierarchyItem[]) : [];
    const target = items[0];
    if (!target) return null;

    if (direction === "outgoing") {
      const outgoing = await this.request("callHierarchy/outgoingCalls", { item: target });
      return {
        item: target,
        outgoing: Array.isArray(outgoing) ? (outgoing as LspCallHierarchyOutgoingCall[]) : [],
      };
    }

    const incoming = await this.request("callHierarchy/incomingCalls", { item: target });
    return {
      item: target,
      incoming: Array.isArray(incoming) ? (incoming as LspCallHierarchyIncomingCall[]) : [],
    };
  }

  async diagnostics(
    absPath: string,
    waitMs = 350,
    options?: { forceSync?: boolean },
  ): Promise<LspDiagnostic[]> {
    const uri = await this.ensureDocumentOpen(absPath, { forceSync: options?.forceSync });
    // 若服务端支持 LSP 3.17 pull diagnostics，优先主动拉取
    if (this.serverCapabilities.diagnosticProvider) {
      try {
        const res = (await this.request("textDocument/diagnostic", {
          textDocument: { uri },
        })) as { items?: LspDiagnostic[] } | undefined;
        if (Array.isArray(res?.items)) {
          this.diagnosticsByUri.set(uri, res.items);
          return res.items;
        }
      } catch {
        // 回退读取 publishDiagnostics 推送缓存
      }
    }
    if (!this.diagnosticsByUri.has(uri) && waitMs > 0) {
      await new Promise<void>((resolveWait) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolveWait();
        };
        const timer = setTimeout(() => {
          const list = this.diagnosticWaiters.get(uri);
          if (list) {
            const idx = list.indexOf(finish);
            if (idx >= 0) list.splice(idx, 1);
            if (list.length === 0) this.diagnosticWaiters.delete(uri);
          }
          finish();
        }, waitMs);
        const list = this.diagnosticWaiters.get(uri) ?? [];
        list.push(finish);
        this.diagnosticWaiters.set(uri, list);
      });
    }
    return this.diagnosticsByUri.get(uri) ?? [];
  }

  async close(): Promise<void> {
    this.closed = true;
    this.initialized = false;

    if (this.proc) {
      try {
        await Promise.race([
          this.request("shutdown", null),
          new Promise((r) => setTimeout(r, 800)),
        ]);
        this.notify("exit");
      } catch {
        // 忽略关闭握手超时
      }
    }

    this.rejectAllPending(new Error(`LSP [${this.config.language}] 已关闭`));
    this.openDocs.clear();
    this.diagnosticsByUri.clear();
    for (const waiters of this.diagnosticWaiters.values()) {
      for (const fn of waiters) fn();
    }
    this.diagnosticWaiters.clear();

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

  private sendFrame(payload: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin || typeof this.proc.stdin === "number") {
      throw new Error(`LSP [${this.config.language}] 未连接`);
    }
    const body = JSON.stringify(payload);
    const byteLen = Buffer.byteLength(body, "utf-8");
    const frame = `Content-Length: ${byteLen}\r\n\r\n${body}`;
    this.proc.stdin.write(frame);
    this.proc.stdin.flush();
  }

  private notify(method: string, params?: unknown): void {
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    this.sendFrame(payload);
  }

  private request(method: string, params?: unknown): Promise<unknown> {
    const id = this.nextId++;
    const timeoutMs = this.config.timeoutMs ?? 12_000;

    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`LSP 请求超时 (${timeoutMs}ms): ${this.config.language}.${method}`));
      }, timeoutMs);

      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });

      try {
        const payload: Record<string, unknown> = { jsonrpc: "2.0", id, method };
        if (params !== undefined) payload.params = params;
        this.sendFrame(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectReq(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * 字节级 Content-Length 帧解析循环（避免 UTF-8 多字节字符导致切片错位）
   */
  private async readStdoutLoop(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer: Uint8Array = new Uint8Array(0);

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;

        buffer = concatBytes(buffer, value);

        while (true) {
          const headerEnd = indexOfBytes(buffer, HEADER_DELIMITER);
          if (headerEnd < 0) break;

          const headerText = decoder.decode(buffer.subarray(0, headerEnd));
          const lenMatch = headerText.match(/Content-Length:\s*(\d+)/i);
          if (!lenMatch) {
            buffer = buffer.subarray(headerEnd + 4);
            continue;
          }

          const contentLength = Number(lenMatch[1]);
          if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > 64 * 1024 * 1024) {
            buffer = buffer.subarray(headerEnd + 4);
            continue;
          }
          const frameEnd = headerEnd + 4 + contentLength;
          if (buffer.length < frameEnd) break;

          const bodyBytes = buffer.subarray(headerEnd + 4, frameEnd);
          const bodyText = decoder.decode(bodyBytes);
          // 释放已消费的大帧底层 ArrayBuffer，避免长期驻留内存
          buffer = frameEnd >= buffer.length ? new Uint8Array(0) : buffer.slice(frameEnd);
          this.handleIncomingMessage(bodyText);
        }
      }
    } catch {
      // 管道关闭时静默结束
    } finally {
      reader.releaseLock();
    }
  }

  /**
   * 有界消费 stderr，仅保留末尾 4KB 用于崩溃根因提示，防止长会话内存泄漏
   */
  private async drainStderrLoop(stream: ReadableStream<Uint8Array>): Promise<void> {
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

  private handleIncomingMessage(rawJson: string): void {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(rawJson) as JsonRpcMessage;
    } catch {
      return;
    }

    // 1. 服务端主动通知（无 id）
    if (msg.method && msg.id === undefined) {
      if (msg.method === "textDocument/publishDiagnostics" && msg.params && typeof msg.params === "object") {
        const p = msg.params as { uri?: string; diagnostics?: LspDiagnostic[] };
        if (typeof p.uri === "string" && Array.isArray(p.diagnostics)) {
          this.diagnosticsByUri.set(p.uri, p.diagnostics);
          const waiters = this.diagnosticWaiters.get(p.uri);
          if (waiters) {
            this.diagnosticWaiters.delete(p.uri);
            for (const fn of waiters) fn();
          }
        }
      }
      return;
    }

    // 2. 服务端反向请求（同时带 id 和 method）：礼貌回包防止挂起
    if (msg.method && msg.id !== undefined) {
      const replyResult = this.buildServerRequestResult(msg.method, msg.params);
      try {
        this.sendFrame({ jsonrpc: "2.0", id: msg.id, result: replyResult });
      } catch {
        // 忽略关闭竞态
      }
      return;
    }

    // 3. 对客户端请求的响应
    if (typeof msg.id !== "number") return;
    const req = this.pending.get(msg.id);
    if (!req) return;

    this.pending.delete(msg.id);
    clearTimeout(req.timer);

    if (msg.error) {
      req.reject(new Error(`LSP 错误 (${msg.error.code}): ${msg.error.message}`));
      return;
    }
    req.resolve(msg.result);
  }

  private buildServerRequestResult(method: string, params: unknown): unknown {
    if (method === "workspace/configuration") {
      const items = (params as { items?: unknown[] } | undefined)?.items;
      return Array.isArray(items) ? items.map(() => ({})) : [];
    }
    return null;
  }

  private rejectAllPending(err: Error): void {
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(err);
      this.pending.delete(id);
    }
  }
}
