import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentLoop, type AgentEvent } from "../src/agent/loop.ts";
import type {
  LLMClient,
  Message,
  StreamChatOptions,
  StreamEvent,
} from "../src/llm/types.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";

/**
 * Mock LLM：第 1 轮返回分片流式 tool_call（调 write 写文件），
 * 第 2 轮检查是否收到了 tool 结果并输出最终回答。
 */
class MockToolCallingLLM implements LLMClient {
  public seenMessagesPerStep: Message[][] = [];

  async *streamChat(options: StreamChatOptions): AsyncGenerator<StreamEvent> {
    this.seenMessagesPerStep.push(structuredClone(options.messages));
    const step = this.seenMessagesPerStep.length;

    if (step === 1) {
      // 模拟 OpenAI SSE 把一个 tool_call 拆成多个 chunk 到达
      yield {
        type: "tool_call_delta",
        index: 0,
        id: "call_write_1",
        name: "write",
        argumentsDelta: '{"path":"note.txt",',
      };
      yield {
        type: "tool_call_delta",
        index: 0,
        argumentsDelta: '"content":"hello from agent loop"}',
      };
      yield { type: "done", finishReason: "tool_calls" };
      return;
    }

    yield { type: "text_delta", text: "已创建 " };
    yield { type: "text_delta", text: "note.txt" };
    yield { type: "done", finishReason: "stop" };
  }
}

describe("runAgentLoop", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "forkagent-loop-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("完整 ReAct 闭环：流式拼装 tool_call -> 执行工具 -> 回传结果 -> 生成最终答复", async () => {
    const client = new MockToolCallingLLM();
    const tools = createBuiltinRegistry();
    const messages: Message[] = [
      { role: "system", content: "You are a test agent." },
      { role: "user", content: "请创建 note.txt" },
    ];

    const events: AgentEvent[] = [];
    for await (const ev of runAgentLoop({
      client,
      model: "mock-model",
      messages,
      tools,
      cwd: workDir,
    })) {
      events.push(ev);
    }

    // 1. 验证工具真的在磁盘上写出了文件
    const written = await Bun.file(join(workDir, "note.txt")).text();
    expect(written).toBe("hello from agent loop");

    // 2. 验证第 2 轮发给 LLM 的上下文里包含了 assistant(toolCalls) 和 tool 结果
    expect(client.seenMessagesPerStep).toHaveLength(2);
    const secondTurnMsgs = client.seenMessagesPerStep[1]!;
    expect(secondTurnMsgs.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
    ]);

    // 3. 验证最终 messages 与生命周期事件顺序
    expect(messages[messages.length - 1]).toEqual({
      role: "assistant",
      content: "已创建 note.txt",
    });
    const doneEvent = events.at(-1);
    expect(doneEvent).toEqual({
      type: "done",
      steps: 2,
      finishReason: "stop",
      hitMaxSteps: false,
    });
  });
});
