import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentLoop, type AgentEvent } from "../src/agent/loop.ts";
import {
  isToolCallReadOnly,
  partitionToolCallWaves,
} from "../src/agent/loop-waves.ts";
import type {
  LLMClient,
  Message,
  StreamEvent,
  ToolCall,
} from "../src/llm/types.ts";
import {
  resolveEffectiveMaxSteps,
  shouldUseStagedDeliveryHint,
} from "../src/agent/routed-turn.ts";
import { WEB_UI_HTML } from "../src/rpc/web-ui.ts";
import {
  drainAsyncCompletions,
  pushAsyncCompletion,
} from "../src/tools/async-inbox.ts";
import { editTool } from "../src/tools/builtin.ts";
import { runShellCommand } from "../src/tools/shell-exec.ts";
import { ToolRegistry } from "../src/tools/types.ts";

describe("长耗时工具活性看门狗、实时进度流与只读并行调度", () => {
  test("活性看门狗：持续产出输出不中断，真正静默卡死才触发 idleTimedOut 中断", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-watchdog-"));
    try {
      // 1. 每 120ms 输出一行共 5 次（总时长 ~650ms > idleTimeoutMs=350ms）：因为持续活跃，绝不中断
      const activeRes = await runShellCommand(
        'for i in 1 2 3 4 5; do echo "step-$i"; sleep 0.12; done',
        {
          cwd: dir,
          timeoutMs: 350,
          idleTimeoutMs: 350,
          maxTimeoutMs: 5000,
        },
      );
      expect(activeRes.timedOut).toBe(false);
      expect(activeRes.idleTimedOut).toBeUndefined();
      expect(activeRes.exitCode).toBe(0);
      expect(activeRes.stdout).toContain("step-5");

      // 2. 完全静默卡死（sleep 5）：超过 idleTimeoutMs=250ms 立即判定异常中断
      const stuckRes = await runShellCommand("sleep 5", {
        cwd: dir,
        timeoutMs: 250,
        idleTimeoutMs: 250,
        maxTimeoutMs: 5000,
      });
      expect(stuckRes.timedOut).toBe(true);
      expect(stuckRes.idleTimedOut).toBe(true);
      expect(stuckRes.exitCode).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("实时进度流：runAgentLoop 在工具执行期间实时发射 tool_progress（早于 tool_call_end）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-progress-"));
    try {
      const reg = new ToolRegistry();
      reg.register({
        definition: {
          name: "slow_build",
          description: "slow build",
          parameters: { type: "object", properties: {} },
        },
        readOnly: true,
        async execute(_args, ctx) {
          ctx.onProgress?.({
            type: "tool_progress",
            toolName: "slow_build",
            elapsedMs: 120,
            idleMs: 0,
            lastLine: "> Task :app:compileDebug",
          });
          await new Promise((r) => setTimeout(r, 30));
          return { output: "BUILD SUCCESSFUL", isError: false };
        },
      });

      let step = 0;
      const client: LLMClient = {
        async *streamChat(): AsyncGenerator<StreamEvent> {
          step++;
          if (step === 1) {
            yield {
              type: "tool_call_delta",
              index: 0,
              id: "call_slow_1",
              name: "slow_build",
              argumentsDelta: "{}",
            };
            yield { type: "done", finishReason: "tool_calls" };
            return;
          }
          yield { type: "text_delta", text: "ok" };
          yield { type: "done", finishReason: "stop" };
        },
      };

      const events: AgentEvent[] = [];
      for await (const ev of runAgentLoop({
        client,
        model: "mock",
        messages: [{ role: "user", content: "build" }] as Message[],
        tools: reg,
        cwd: dir,
      })) {
        events.push(ev);
      }

      const progressIdx = events.findIndex(
        (e) =>
          e.type === "tool_progress" &&
          e.callId === "call_slow_1" &&
          e.lastLine === "> Task :app:compileDebug",
      );
      const endIdx = events.findIndex((e) => e.type === "tool_call_end");
      expect(progressIdx).toBeGreaterThan(-1);
      expect(endIdx).toBeGreaterThan(progressIdx);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("并行波次解禁：只读 MCP、复合只读 bash、bash_job(status) 与 read 合并为同一并发波次，写操作仍严格屏障隔离", () => {
    const reg = new ToolRegistry();
    reg.register({
      definition: { name: "read", description: "read", parameters: { type: "object", properties: {} } },
      readOnly: true,
      async execute() { return { output: "" }; },
    });
    reg.register({
      definition: { name: "mcp_shared-memory_memory_context", description: "mem", parameters: { type: "object", properties: {} } },
      readOnly: true,
      async execute() { return { output: "" }; },
    });
    reg.register({
      definition: { name: "bash", description: "bash", parameters: { type: "object", properties: {} } },
      async execute() { return { output: "" }; },
    });
    reg.register({
      definition: { name: "bash_job", description: "job", parameters: { type: "object", properties: {} } },
      async execute() { return { output: "" }; },
    });

    const calls: ToolCall[] = [
      { id: "1", name: "mcp_shared-memory_memory_context", arguments: "{}" },
      { id: "2", name: "bash", arguments: JSON.stringify({ command: "ls -la && git status" }) },
      { id: "3", name: "bash_job", arguments: JSON.stringify({ action: "status", jobId: "bg_1" }) },
      { id: "4", name: "read", arguments: JSON.stringify({ path: "README.md" }) },
      { id: "5", name: "bash", arguments: JSON.stringify({ command: "rm -rf tmp_dir" }) },
    ];

    expect(isToolCallReadOnly(calls[1]!, reg)).toBe(true);
    expect(isToolCallReadOnly(calls[2]!, reg)).toBe(true);
    expect(isToolCallReadOnly(calls[4]!, reg)).toBe(false);

    const waves = partitionToolCallWaves(calls, reg);
    expect(waves.length).toBe(2);
    expect(waves[0]!.readOnly).toBe(true);
    expect(waves[0]!.calls.map((c) => c.id)).toEqual(["1", "2", "3", "4"]);
    expect(waves[1]!.readOnly).toBe(false);
    expect(waves[1]!.calls.map((c) => c.id)).toEqual(["5"]);
  });

  test("重叠流水线闭环：后台任务完成自动回推 bg_task_done 与 <background_tasks_completed>，且子代理不抢占主队列", async () => {
    drainAsyncCompletions();
    const dir = mkdtempSync(join(tmpdir(), "forkagent-overlap-"));
    try {
      pushAsyncCompletion({
        id: "bg_install_1",
        kind: "bash",
        label: "bun install",
        status: "done",
        summary: "installed 42 packages",
        completedAt: new Date().toISOString(),
      });

      const noopClient: LLMClient = {
        async *streamChat(): AsyncGenerator<StreamEvent> {
          yield { type: "text_delta", text: "ack" };
          yield { type: "done", finishReason: "stop" };
        },
      };

      // 1. 子代理（purpose="subagent"）绝不抢占主会话的后台完成通知
      const subMsgs: Message[] = [{ role: "user", content: "sub task" }];
      for await (const _ev of runAgentLoop({
        client: noopClient,
        model: "mock",
        messages: subMsgs,
        tools: new ToolRegistry(),
        cwd: dir,
        purpose: "subagent",
      })) {
        // drain
      }
      expect(subMsgs.some((m) => m.content.includes("<background_tasks_completed>"))).toBe(false);

      // 2. 主会话下一轮自动收到 bg_task_done 事件与 Append-Only <background_tasks_completed>
      const mainMsgs: Message[] = [
        { role: "system", content: "SYS_LOCKED" },
        { role: "user", content: "继续开发模块 B" },
      ];
      const mainEvents: AgentEvent[] = [];
      for await (const ev of runAgentLoop({
        client: noopClient,
        model: "mock",
        messages: mainMsgs,
        tools: new ToolRegistry(),
        cwd: dir,
      })) {
        mainEvents.push(ev);
      }
      expect(mainEvents.some((e) => e.type === "bg_task_done" && e.item.id === "bg_install_1")).toBe(true);
      expect(mainMsgs[0]!.content).toBe("SYS_LOCKED");
      expect(mainMsgs.some((m) => m.content.includes("<background_tasks_completed>") && m.content.includes("bun install"))).toBe(true);
    } finally {
      drainAsyncCompletions();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Web UI 实时事件渲染、editTool 占位符提示与超大一条龙任务分阶段引导闭环", async () => {
    // 1. Web UI 包含 tool_progress / tool_retry / bg_task_done 事件渲染
    const html = WEB_UI_HTML;
    expect(html).toContain('payload.type === "tool_progress"');
    expect(html).toContain('payload.type === "tool_retry"');
    expect(html).toContain('payload.type === "bg_task_done"');

    // 2. editTool 在 oldText === newText 时明确提示网关/DLP 脱敏占位符可能已自动还原
    const dir = mkdtempSync(join(tmpdir(), "forkagent-edit-hint-"));
    try {
      const f = join(dir, "store.ts");
      await Bun.write(f, "const KEY = 'qingdan.todos.v1';\n");
      const res = await editTool.execute(
        { path: f, oldText: "const KEY = 'qingdan.todos.v1';", newText: "const KEY = 'qingdan.todos.v1';" },
        { cwd: dir },
      );
      expect(res.isError).toBe(true);
      expect(res.output).toContain("脱敏占位符");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 3. 超大一条龙需求触发分阶段引导，短需求不误触；慢车道默认 50 步自动放宽至 80 步
    expect(
      shouldUseStagedDeliveryHint("帮我开发一个 todo list 产品，支持 pwa 和 apk，从调研、实现、测试到启动一条龙完成"),
    ).toBe(true);
    expect(shouldUseStagedDeliveryHint("把 README 里的拼写错误改一下")).toBe(false);
    expect(resolveEffectiveMaxSteps(50, true)).toBe(80);
    expect(resolveEffectiveMaxSteps(100, true)).toBe(100);
    expect(resolveEffectiveMaxSteps(10, true)).toBe(10);
    expect(resolveEffectiveMaxSteps(50, false)).toBe(50);
  });
});
