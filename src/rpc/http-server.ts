import type { AgentEvent } from "../agent/loop.ts";
import type { ImageAttachment } from "../llm/types.ts";
import type { JsonRpcRequest, RpcEngine } from "./engine.ts";

export interface HttpRpcServerOptions {
  engine: RpcEngine;
  hostname?: string;
  port?: number;
  /** 可选 Bearer 鉴权密钥（配置后 /rpc 与 /api/* 必须携带 Authorization: Bearer <token>） */
  token?: string;
}

export interface HttpRpcServerHandle {
  url: string;
  port: number;
  stop: () => void;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function jsonResponse(
  data: unknown,
  status = 200,
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

/**
 * 极简零构建内嵌 Web Chat UI（Tokyo Night 暗夜风格）：
 * 打开 http://127.0.0.1:4321 即可直接在浏览器流式对话、查看工具调用与上下文预算、随时中止。
 */
const WEB_UI_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>ForkAgent Web UI</title>
<style>
  :root {
    --bg: #1a1b26; --panel: #1f2335; --border: #292e42;
    --fg: #c0caf5; --muted: #787c99; --accent: #7aa2f7;
    --green: #9ece6a; --purple: #bb9af7; --red: #f7768e; --yellow: #e0af68;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: var(--bg); color: var(--fg); height: 100vh; display: flex; flex-direction: column;
  }
  header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 10px 16px; background: var(--panel); border-bottom: 1px solid var(--border);
    font-size: 13px; gap: 12px; flex-wrap: wrap;
  }
  .brand { font-weight: 700; color: var(--accent); display: flex; align-items: center; gap: 8px; }
  .meta { color: var(--muted); display: flex; gap: 12px; align-items: center; font-family: ui-monospace, monospace; font-size: 12px; }
  .btn-sm {
    background: var(--border); color: var(--fg); border: none; border-radius: 6px;
    padding: 4px 10px; cursor: pointer; font-size: 12px;
  }
  .btn-sm:hover { background: #3b4261; }
  main { flex: 1; overflow-y: auto; padding: 18px; display: flex; flex-direction: column; gap: 14px; max-width: 920px; width: 100%; margin: 0 auto; }
  .msg { padding: 12px 14px; border-radius: 10px; line-height: 1.6; white-space: pre-wrap; word-break: break-word; font-size: 14px; }
  .msg.user { background: #24283b; border: 1px solid var(--border); align-self: flex-end; max-width: 82%; }
  .msg.assistant { background: var(--panel); border: 1px solid var(--border); align-self: stretch; }
  .thinking { color: var(--muted); font-size: 12px; border-left: 2px solid var(--border); padding-left: 8px; margin-bottom: 8px; }
  .tool-card {
    margin: 6px 0; padding: 6px 10px; border-radius: 6px; background: #16161e;
    border-left: 3px solid var(--purple); font-family: ui-monospace, monospace; font-size: 12px; color: var(--muted);
  }
  .tool-card .ok { color: var(--green); }
  .tool-card .err { color: var(--red); }
  footer {
    background: var(--panel); border-top: 1px solid var(--border); padding: 12px 16px;
  }
  .composer { max-width: 920px; margin: 0 auto; display: flex; gap: 8px; align-items: flex-end; }
  textarea {
    flex: 1; min-height: 44px; max-height: 180px; resize: vertical;
    background: var(--bg); color: var(--fg); border: 1px solid var(--border);
    border-radius: 8px; padding: 10px 12px; font-size: 14px; font-family: inherit; outline: none;
  }
  textarea:focus { border-color: var(--accent); }
  button.primary {
    background: var(--accent); color: #1a1b26; font-weight: 600; border: none;
    border-radius: 8px; padding: 10px 16px; cursor: pointer; height: 44px;
  }
  button.danger {
    background: var(--red); color: #1a1b26; font-weight: 600; border: none;
    border-radius: 8px; padding: 10px 14px; cursor: pointer; height: 44px; display: none;
  }
</style>
</head>
<body>
<header>
  <div class="brand">✦ ForkAgent Headless Web UI</div>
  <div class="meta">
    <span id="meta-model">model: -</span>
    <span id="meta-ctx">ctx: -</span>
    <span id="meta-sess">session: -</span>
    <button class="btn-sm" id="btn-new">新建会话</button>
  </div>
</header>
<main id="chat"></main>
<footer>
  <div class="composer">
    <textarea id="input" placeholder="输入消息... (Enter 发送，Shift+Enter 换行)"></textarea>
    <button class="primary" id="btn-send">发送</button>
    <button class="danger" id="btn-stop">中止</button>
  </div>
</footer>
<script>
const chat = document.getElementById("chat");
const input = document.getElementById("input");
const btnSend = document.getElementById("btn-send");
const btnStop = document.getElementById("btn-stop");
const btnNew = document.getElementById("btn-new");
let busy = false;

function getAuthHeaders() {
  const token = new URLSearchParams(location.search).get("token") || "";
  return token ? { Authorization: "Bearer " + token } : {};
}

async function refreshInfo() {
  try {
    const res = await fetch("/api/info", { headers: getAuthHeaders() });
    if (!res.ok) return;
    const info = await res.json();
    document.getElementById("meta-model").textContent = "◈ " + info.model;
    document.getElementById("meta-ctx").textContent =
      "◔ " + info.context.usedTokens + "/" + info.context.maxTokens + " (" + Math.round(info.context.ratio * 100) + "%)";
    document.getElementById("meta-sess").textContent = "session: " + info.sessionId;
  } catch {}
}

function appendUser(text) {
  const div = document.createElement("div");
  div.className = "msg user";
  div.textContent = text;
  chat.appendChild(div);
  chat.scrollTop = chat.scrollHeight;
}

function createAssistantBox() {
  const box = document.createElement("div");
  box.className = "msg assistant";
  const thinking = document.createElement("div");
  thinking.className = "thinking";
  thinking.style.display = "none";
  const tools = document.createElement("div");
  const body = document.createElement("div");
  box.append(thinking, tools, body);
  chat.appendChild(box);
  chat.scrollTop = chat.scrollHeight;
  return { box, thinking, tools, body };
}

async function sendMessage() {
  const prompt = input.value.trim();
  if (!prompt || busy) return;
  busy = true;
  input.value = "";
  btnSend.style.display = "none";
  btnStop.style.display = "inline-block";

  appendUser(prompt);
  const ui = createAssistantBox();

  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...getAuthHeaders() },
      body: JSON.stringify({ prompt }),
    });
    if (!res.ok || !res.body) {
      ui.body.textContent = "请求失败: " + res.status + " " + (await res.text());
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let eventName = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split(/\\r?\\n/);
      buf = lines.pop() || "";
      for (const line of lines) {
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          const dataStr = line.slice(5).trim();
          if (!dataStr) continue;
          const payload = JSON.parse(dataStr);
          if (eventName === "agent_event") {
            if (payload.type === "reasoning_delta") {
              ui.thinking.style.display = "block";
              ui.thinking.textContent += payload.text;
            } else if (payload.type === "text_delta") {
              ui.body.textContent += payload.text;
            } else if (payload.type === "tool_call_start") {
              const card = document.createElement("div");
              card.className = "tool-card";
              card.dataset.id = payload.call.id;
              card.textContent = "⚙ [" + payload.call.name + "] " + (payload.call.arguments || "").slice(0, 120);
              ui.tools.appendChild(card);
            } else if (payload.type === "tool_call_end") {
              const card = ui.tools.querySelector('[data-id="' + payload.call.id + '"]');
              if (card) {
                const span = document.createElement("span");
                span.className = payload.result.isError ? "err" : "ok";
                span.textContent = (payload.result.isError ? " ✗ " : " ✓ ") + "(" + payload.durationMs + "ms)";
                card.appendChild(span);
              }
            }
          } else if (eventName === "error") {
            ui.body.textContent += "\\n[错误] " + payload.message;
          }
          chat.scrollTop = chat.scrollHeight;
        }
      }
    }
  } catch (err) {
    ui.body.textContent += "\\n[连接中断] " + String(err);
  } finally {
    busy = false;
    btnSend.style.display = "inline-block";
    btnStop.style.display = "none";
    refreshInfo();
  }
}

btnSend.onclick = sendMessage;
btnStop.onclick = async () => {
  await fetch("/api/abort", { method: "POST", headers: getAuthHeaders() });
};
btnNew.onclick = async () => {
  await fetch("/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...getAuthHeaders() },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session.create" }),
  });
  chat.innerHTML = "";
  refreshInfo();
};
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
});
refreshInfo();
</script>
</body>
</html>`;

/**
 * 启动零依赖 HTTP/SSE + JSON-RPC 2.0 + 内嵌 Web UI 服务（`bun start -- --serve`）
 */
export function startHttpRpcServer(
  options: HttpRpcServerOptions,
): HttpRpcServerHandle {
  const hostname = options.hostname ?? "127.0.0.1";
  const port = options.port ?? 4321;
  const requiredToken = options.token?.trim() || undefined;

  const checkAuth = (req: Request): Response | null => {
    if (!requiredToken) return null;
    const auth = req.headers.get("authorization") ?? "";
    if (auth !== `Bearer ${requiredToken}`) {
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

      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      if (req.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true, name: "ForkAgent", ts: Date.now() });
      }

      if (req.method === "GET" && url.pathname === "/") {
        return new Response(WEB_UI_HTML, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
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
        return jsonResponse(options.engine.abort());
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

      // SSE 流式对话端点：实时推送 agent_event 与最终 result
      if (req.method === "POST" && url.pathname === "/api/chat") {
        let body: {
          prompt?: string;
          images?: ImageAttachment[];
          sessionId?: string;
          model?: string;
          maxSteps?: number;
        };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body" }, 400);
        }

        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const sendEvent = (eventName: string, data: unknown) => {
              const chunk = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
              controller.enqueue(encoder.encode(chunk));
            };
            try {
              const result = await options.engine.runPrompt(
                {
                  prompt: body.prompt ?? "",
                  images: body.images,
                  sessionId: body.sessionId,
                  model: body.model,
                  maxSteps: body.maxSteps,
                },
                (ev: AgentEvent) => sendEvent("agent_event", ev),
              );
              sendEvent("result", result);
            } catch (err) {
              sendEvent("error", {
                message: err instanceof Error ? err.message : String(err),
              });
            } finally {
              controller.close();
            }
          },
          cancel() {
            options.engine.abort();
          },
        });

        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
            ...CORS_HEADERS,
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
