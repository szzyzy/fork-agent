import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookManager } from "../src/agent/hooks.ts";
import { loadConfig } from "../src/config.ts";
import type { ChatRequest, LLMClient, StreamEvent } from "../src/llm/types.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { RpcEngine } from "../src/rpc/engine.ts";
import { startHttpRpcServer } from "../src/rpc/http-server.ts";
import type { RpcNotificationEvent } from "../src/rpc/interaction-broker.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";
import { clearActiveTasks } from "../src/tools/tasks.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearActiveTasks();
  delete process.env.FORKAGENT_ALLOWED_ORIGINS;
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function createScriptedClient(
  steps: Array<(req: ChatRequest) => StreamEvent[]>,
): LLMClient {
  let idx = 0;
  return {
    async *streamChat(req: ChatRequest) {
      if (!req.tools || req.tools.length === 0) {
        yield { type: "text_delta", text: "{}" };
        yield { type: "done", finishReason: "stop" };
        return;
      }
      const fn = steps[idx++];
      if (!fn) {
        yield { type: "text_delta", text: "done" };
        yield { type: "done", finishReason: "stop" };
        return;
      }
      for (const ev of fn(req)) {
        yield ev;
      }
    },
  };
}

function createTestEngine(cwd: string, client: LLMClient) {
  const config = loadConfig({ cwd });
  config.routing = { ...config.routing, mode: "slow", readonlyToolTrim: false };
  const tools = createBuiltinRegistry();
  const hooks = new HookManager();
  const plugins = new PluginKernel({ tools, hooks, cwd });
  return new RpcEngine({
    client,
    config,
    tools,
    hooks,
    plugins,
    sessionsDir: join(cwd, ".test-sessions"),
  });
}

describe("ForkAgent Lead 控制面托管协议（双向 HITL / Tasks / Fleet Telemetry）", () => {
  test("双向 ask 写审批与 ask_user 远程问答全链路闭环", async () => {
    const cwd = makeTmp("fa-lead-hitl-");
    let capturedAskToolResult = "";

    const client = createScriptedClient([
      // Step 1: 触发 write（在 ask 模式下需远程审批）
      () => [
        {
          type: "tool_call_delta",
          index: 0,
          id: "c_write",
          name: "write",
          argumentsDelta: JSON.stringify({ path: "hello.txt", content: "from-lead" }),
        },
        { type: "done", finishReason: "tool_calls" },
      ],
      // Step 2: 触发 ask_user（远程选择卡片）
      () => [
        {
          type: "tool_call_delta",
          index: 0,
          id: "c_ask",
          name: "ask_user",
          argumentsDelta: JSON.stringify({
            question: "选择发布渠道",
            options: [{ label: "Gitee", description: "国内镜像" }, { label: "GitHub" }],
            multiSelect: true,
            step: 1,
            totalSteps: 2,
          }),
        },
        { type: "done", finishReason: "tool_calls" },
      ],
      // Step 3: 确认拿到 ask_user 返回值并结束
      (req) => {
        const lastTool = [...req.messages].reverse().find((m) => m.role === "tool");
        capturedAskToolResult = lastTool?.content ?? "";
        return [
          { type: "text_delta", text: "全部完成" },
          { type: "done", finishReason: "stop" },
        ];
      },
    ]);

    const engine = createTestEngine(cwd, client);
    const notifications: RpcNotificationEvent[] = [];
    engine.onNotification((ev) => {
      notifications.push(ev);
      if (ev.method === "interaction.requested") {
        const item = ev.params.interaction as { id: string; kind: string };
        queueMicrotask(() => {
          if (item.kind === "approval") {
            void engine.dispatch({
              jsonrpc: "2.0",
              id: "r1",
              method: "interaction.respond",
              params: { id: item.id, decision: "allow_once" },
            });
          } else if (item.kind === "ask_user") {
            void engine.dispatch({
              jsonrpc: "2.0",
              id: "r2",
              method: "interaction.respond",
              params: { id: item.id, answer: "A. Gitee；B. GitHub" },
            });
          }
        });
      }
    });

    await engine.dispatch({
      jsonrpc: "2.0",
      id: 1,
      method: "interaction.setInteractive",
      params: { enabled: true },
    });
    await engine.dispatch({
      jsonrpc: "2.0",
      id: 2,
      method: "agent.setPermissionMode",
      params: { mode: "ask" },
    });

    const promptRes = await engine.runPrompt({ prompt: "写文件并询问发布渠道" });
    expect(promptRes.text).toBe("全部完成");
    expect(existsSync(join(cwd, "hello.txt"))).toBe(true);
    expect(readFileSync(join(cwd, "hello.txt"), "utf-8")).toBe("from-lead");
    expect(capturedAskToolResult).toContain("A. Gitee；B. GitHub");
    expect(notifications.filter((n) => n.method === "interaction.requested").length).toBe(2);
    expect(notifications.filter((n) => n.method === "interaction.resolved").length).toBe(2);
  });

  test("tasks.updated 实时通知、subagent.list / bg.list 与 HTTP 控制面跨域白名单", async () => {
    const cwd = makeTmp("fa-lead-http-");
    const client = createScriptedClient([
      () => [
        {
          type: "tool_call_delta",
          index: 0,
          id: "c_tasks",
          name: "update_tasks",
          argumentsDelta: JSON.stringify({
            tasks: [
              { title: "初始化 Lead 协议", status: "done" },
              { title: "验证实时推送", status: "in_progress" },
            ],
          }),
        },
        { type: "done", finishReason: "tool_calls" },
      ],
      () => [
        { type: "text_delta", text: "ok" },
        { type: "done", finishReason: "stop" },
      ],
    ]);

    const engine = createTestEngine(cwd, client);
    const taskUpdates: unknown[] = [];
    engine.onNotification((ev) => {
      if (ev.method === "tasks.updated") taskUpdates.push(ev.params);
    });

    await engine.runPrompt({ prompt: "更新任务清单" });
    expect(taskUpdates.length).toBeGreaterThanOrEqual(1);

    const tasksRes = await engine.dispatch({ jsonrpc: "2.0", id: 1, method: "tasks.list" });
    expect("result" in tasksRes && (tasksRes.result as { tasks: unknown[] }).tasks.length).toBe(2);

    const subRes = await engine.dispatch({ jsonrpc: "2.0", id: 2, method: "subagent.list" });
    expect("result" in subRes && Array.isArray((subRes.result as { worktrees: unknown[] }).worktrees)).toBe(true);

    const bgRes = await engine.dispatch({ jsonrpc: "2.0", id: 3, method: "bg.list" });
    expect("result" in bgRes && Array.isArray((bgRes.result as { jobs: unknown[] }).jobs)).toBe(true);

    const info = engine.getInfo();
    expect(info.activeTasks.length).toBe(2);
    expect(typeof info.pendingInteractionsCount).toBe("number");

    process.env.FORKAGENT_ALLOWED_ORIGINS = "http://localhost:5173";
    const srv = startHttpRpcServer({ engine, port: 0 });
    try {
      const res = await fetch(`${srv.url}/api/interactions`, {
        headers: { Origin: "http://localhost:5173" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
      const json = (await res.json()) as { pending: unknown[] };
      expect(Array.isArray(json.pending)).toBe(true);
    } finally {
      srv.stop();
    }
  });
});
