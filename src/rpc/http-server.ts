import { timingSafeEqual } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { basename } from "node:path";
import { getProjectDataDir } from "../paths.ts";
import type { PatternEvent } from "../agent/patterns/types.ts";
import type { ImageAttachment } from "../llm/types.ts";
import type { JsonRpcRequest, RpcEngine } from "./engine.ts";
import { WEB_UI_HTML } from "./web-ui.ts";

export interface HttpRpcServerOptions {
  engine: RpcEngine;
  hostname?: string;
  port?: number;
  /** 可选 Bearer 鉴权密钥（配置后 /rpc 与 /api/* 必须携带 Authorization: Bearer <token>） */
  token?: string;
  /** 可选允许跨域访问的 Origin 白名单（默认仅放行本机同源，禁止 * 防跨站本地 RCE） */
  allowedOrigins?: string[];
}

export interface HttpRpcServerHandle {
  url: string;
  port: number;
  stop: () => void;
}

const BASE_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  Vary: "Origin",
};

function isAllowedOrigin(
  origin: string | null,
  serverPort: number,
  extraAllowed?: string[],
): boolean {
  if (!origin) return true;
  if (extraAllowed?.includes(origin)) return true;
  try {
    const parsed = new URL(origin);
    const isLocalHost =
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]";
    if (!isLocalHost) return false;
    const effectivePort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    return effectivePort === serverPort;
  } catch {
    return false;
  }
}

function buildCorsHeaders(
  origin: string | null,
  serverPort: number,
  extraAllowed?: string[],
): Record<string, string> {
  if (origin && isAllowedOrigin(origin, serverPort, extraAllowed)) {
    return {
      ...BASE_CORS_HEADERS,
      "Access-Control-Allow-Origin": origin,
    };
  }
  return { ...BASE_CORS_HEADERS };
}

function jsonResponse(
  data: unknown,
  status = 200,
  corsHeaders: Record<string, string> = BASE_CORS_HEADERS,
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders,
    },
  });
}

function safeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * 启动零依赖 HTTP/SSE + JSON-RPC 2.0 + 内嵌 Web UI 服务（`bun start -- --serve`）
 */
export function startHttpRpcServer(
  options: HttpRpcServerOptions,
): HttpRpcServerHandle {
  const hostname = options.hostname ?? "127.0.0.1";
  const port = options.port ?? 4321;
  const requiredToken = options.token?.trim() || undefined;
  const expectedBearer = requiredToken ? `Bearer ${requiredToken}` : undefined;
  const envOrigins = (process.env.FORKAGENT_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const allowedOrigins = [
    ...(options.allowedOrigins ?? []),
    ...envOrigins,
  ];

  const checkAuth = (req: Request): Response | null => {
    if (!expectedBearer) return null;
    const auth = req.headers.get("authorization") ?? "";
    if (!safeTokenEqual(auth, expectedBearer)) {
      return jsonResponse({ error: "Unauthorized: invalid Bearer token" }, 401);
    }
    return null;
  };

  const server = Bun.serve({
    hostname,
    port,
    idleTimeout: 255,
    async fetch(req) {
      const url = new URL(req.url);
      const origin = req.headers.get("origin");
      const actualPort = server.port ?? port;
      const corsHeaders = buildCorsHeaders(origin, actualPort, allowedOrigins);
      const originAllowed = isAllowedOrigin(origin, actualPort, allowedOrigins);

      if (req.method === "OPTIONS") {
        if (!originAllowed) {
          return new Response(null, { status: 403, headers: BASE_CORS_HEADERS });
        }
        return new Response(null, { status: 204, headers: corsHeaders });
      }

      if (origin && !originAllowed && (url.pathname === "/rpc" || url.pathname.startsWith("/api/"))) {
        return jsonResponse({ error: "Forbidden: cross-origin request rejected" }, 403, BASE_CORS_HEADERS);
      }

      if (req.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true, name: "ForkAgent", ts: Date.now() }, 200, corsHeaders);
      }

      if (req.method === "GET" && url.pathname === "/") {
        return new Response(WEB_UI_HTML, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      // 安全提供 .forkagent/attachments/ 下的持久化图片附件（刷新网页/切换历史会话直接显示）
      if (
        req.method === "GET" &&
        url.pathname.startsWith("/api/attachments/")
      ) {
        if (requiredToken && expectedBearer) {
          const queryToken = url.searchParams.get("token") ?? "";
          const headerAuth = req.headers.get("authorization") ?? "";
          if (
            !safeTokenEqual(queryToken, requiredToken) &&
            !safeTokenEqual(headerAuth, expectedBearer)
          ) {
            return jsonResponse({ error: "Unauthorized: invalid token" }, 401);
          }
        }
        let rawName: string;
        try {
          rawName = decodeURIComponent(
            url.pathname.slice("/api/attachments/".length),
          );
        } catch {
          return jsonResponse({ error: "Invalid attachment path" }, 400);
        }
        const safeName = basename(rawName);
        if (!safeName || safeName === "." || safeName === "..") {
          return jsonResponse({ error: "Attachment not found" }, 404);
        }
        const cwd = options.engine.getInfo().cwd;
        const filePath = getProjectDataDir(cwd, "attachments", safeName);
        if (!existsSync(filePath) || !statSync(filePath).isFile()) {
          return jsonResponse({ error: "Attachment not found" }, 404);
        }
        return new Response(Bun.file(filePath), {
          headers: {
            ...corsHeaders,
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox",
          },
        });
      }

      // 其余 /rpc 与 /api/* 接口走可选 Bearer Token 鉴权
      const authErr = checkAuth(req);
      if (authErr) return authErr;

      if (req.method === "GET" && url.pathname === "/api/info") {
        return jsonResponse(options.engine.getInfo());
      }

      if (req.method === "GET" && url.pathname === "/api/sessions") {
        const res = await options.engine.dispatch({
          jsonrpc: "2.0",
          id: 1,
          method: "session.list",
        });
        return jsonResponse("result" in res ? res.result : res);
      }

      if (req.method === "POST" && url.pathname === "/api/abort") {
        return jsonResponse(options.engine.abort(), 200, corsHeaders);
      }

      if (req.method === "GET" && url.pathname === "/api/interactions") {
        return jsonResponse(
          { pending: options.engine.listPendingInteractions() },
          200,
          corsHeaders,
        );
      }

      if (req.method === "POST" && url.pathname === "/api/interactions/respond") {
        let body: Record<string, unknown>;
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          return jsonResponse({ error: "Invalid JSON body" }, 400, corsHeaders);
        }
        const id = typeof body.id === "string" ? body.id.trim() : "";
        if (!id) return jsonResponse({ error: "Missing id" }, 400, corsHeaders);
        const res = options.engine.respondInteraction(id, body);
        return jsonResponse(res, res.ok ? 200 : 404, corsHeaders);
      }

      // 控制面事件订阅 SSE（实时推送 interaction.requested / interaction.resolved / tasks.updated）
      if (req.method === "GET" && url.pathname === "/api/events") {
        const encoder = new TextEncoder();
        let unsub: (() => void) | null = null;
        let pingTimer: ReturnType<typeof setInterval> | null = null;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const push = (eventName: string, data: unknown) => {
              try {
                controller.enqueue(
                  encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`),
                );
              } catch {
                // 连接已关闭
              }
            };
            push("ready", options.engine.getInfo());
            unsub = options.engine.onNotification((ev) => push(ev.method, ev.params));
            pingTimer = setInterval(() => {
              try {
                controller.enqueue(encoder.encode(": ping\n\n"));
              } catch {
                // 忽略
              }
            }, 30_000);
            pingTimer.unref?.();
          },
          cancel() {
            if (pingTimer) clearInterval(pingTimer);
            unsub?.();
          },
        });
        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
            ...corsHeaders,
          },
        });
      }

      // 标准 JSON-RPC 2.0 HTTP 端点
      if (req.method === "POST" && url.pathname === "/rpc") {
        let body: JsonRpcRequest;
        try {
          body = (await req.json()) as JsonRpcRequest;
        } catch {
          return jsonResponse(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "Parse error: invalid JSON" },
            },
            400,
          );
        }
        const rpcRes = await options.engine.dispatch(body);
        return jsonResponse(rpcRes);
      }

      // SSE 流式对话端点：实时推送 agent_event 与最终 result（完整支持多模态 images）
      if (req.method === "POST" && url.pathname === "/api/chat") {
        let body: {
          prompt?: string;
          images?: ImageAttachment[];
          sessionId?: string;
          model?: string;
          maxSteps?: number;
          pattern?: string;
          reasoningEffort?: "auto" | "none" | "low" | "medium" | "high";
        };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body" }, 400, corsHeaders);
        }

        const encoder = new TextEncoder();
        let streamClosed = false;
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const sendEvent = (eventName: string, data: unknown) => {
              if (streamClosed) return;
              const chunk = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
              try {
                controller.enqueue(encoder.encode(chunk));
              } catch {
                streamClosed = true;
              }
            };
            try {
              const result = await options.engine.runPrompt(
                {
                  prompt: body.prompt ?? "",
                  images: body.images,
                  sessionId: body.sessionId,
                  model: body.model,
                  maxSteps: body.maxSteps,
                  pattern: body.pattern,
                  reasoningEffort: body.reasoningEffort,
                },
                (ev: PatternEvent) => sendEvent("agent_event", ev),
              );
              sendEvent("result", result);
            } catch (err) {
              const diagnosis = await options.engine.diagnoseError(err, "rpc");
              sendEvent("error", {
                message: err instanceof Error ? err.message : String(err),
                diagnosis,
              });
            } finally {
              if (!streamClosed) {
                streamClosed = true;
                try {
                  controller.close();
                } catch {
                  // 客户端已提前断开连接，忽略重复关闭
                }
              }
            }
          },
          cancel() {
            streamClosed = true;
            options.engine.abort();
          },
        });

        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
            ...corsHeaders,
          },
        });
      }

      return jsonResponse({ error: "Not Found" }, 404);
    },
  });

  return {
    url: `http://${hostname}:${server.port}`,
    port: server.port!,
    stop: () => server.stop(true),
  };
}
