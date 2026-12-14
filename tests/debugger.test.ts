import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineHook, HookManager } from "../src/agent/hooks.ts";
import { runAgentLoop } from "../src/agent/loop.ts";
import { formatMessagesSnapshot } from "../src/cli/debugger.ts";
import type {
  LLMClient,
  Message,
  StreamChatOptions,
  StreamEvent,
} from "../src/llm/types.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";

class TwoStepMockLLM implements LLMClient {
  private calls = 0;
  async *streamChat(_options: StreamChatOptions): AsyncGenerator<StreamEvent> {
    this.calls++;
    if (this.calls === 1) {
      yield {
        type: "tool_call_delta",
        index: 0,
        id: "c1",
        name: "bash",
        argumentsDelta: '{"command":"echo hi"}',
      };
      yield { type: "done", finishReason: "tool_calls" };
      return;
    }
    yield { type: "text_delta", text: "完成" };
    yield { type: "done", finishReason: "stop" };
  }
}

describe("单步上下文调试模式 (/debug)", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "forkagent-debug-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("AgentLoop hooks 按 beforeStep(1) -> beforeTool -> afterTool -> beforeStep(2) 精确顺序触发", async () => {
    const trace: string[] = [];
    const messages: Message[] = [
      { role: "system", content: "SYS" },
      { role: "user", content: "run echo" },
    ];

    const manager = new HookManager().use(
      defineHook({
        name: "trace-test",
        description: "trace",
        beforeModel({ step, messages: m }) {
          trace.push(`beforeStep:${step}:msgs=${m.length}`);
        },
        beforeTool({ step, call }) {
          trace.push(`beforeTool:${step}:${call.name}`);
        },
        afterTool({ step, call }) {
          trace.push(`afterTool:${step}:${call.name}`);
        },
      }),
    );

    for await (const _ev of runAgentLoop({
      client: new TwoStepMockLLM(),
      model: "mock",
      messages,
      tools: createBuiltinRegistry(),
      cwd: workDir,
      hooks: manager,
    })) {
      // consume
    }

    expect(trace).toEqual([
      "beforeStep:1:msgs=2",
      "beforeTool:1:bash",
      "afterTool:1:bash",
      "beforeStep:2:msgs=4",
    ]);
  });

  test("beforeTool 返回 false 时立即中止本轮且不执行工具", async () => {
    const messages: Message[] = [
      { role: "system", content: "SYS" },
      { role: "user", content: "run echo" },
    ];
    let lastReason: string | null = null;

    const abortManager = new HookManager().use(
      defineHook({
        name: "abort-test",
        description: "abort",
        beforeTool() {
          return { abort: true, reason: "aborted_by_debugger" };
        },
      }),
    );

    let toolStarted = false;
    for await (const ev of runAgentLoop({
      client: new TwoStepMockLLM(),
      model: "mock",
      messages,
      tools: createBuiltinRegistry(),
      cwd: workDir,
      hooks: abortManager,
    })) {
      if (ev.type === "tool_call_start") toolStarted = true;
      if (ev.type === "done") lastReason = ev.finishReason;
    }

    expect(toolStarted).toBe(false);
    expect(lastReason).toBe("aborted_by_debugger");
    // system + user + assistant(toolCalls) + 合成中止占位 tool 结果（防止后续轮次因孤立 tool_call_id 报 400）
    expect(messages).toHaveLength(4);
    expect(messages[3]?.role).toBe("tool");
    expect(messages[3]?.content).toContain("aborted_by_debugger");
  });

  test("formatMessagesSnapshot 高亮标出 [NEW] 新增消息与 Token 预算", () => {
    const out = formatMessagesSnapshot(
      [
        { role: "system", content: "SYS" },
        { role: "user", content: "old question" },
        { role: "assistant", content: "new answer" },
      ],
      2,
      64000,
    );
    expect(out).toContain("messages=3");
    expect(out).toContain("[NEW]");
    expect(out).toContain("new answer");
  });
});
