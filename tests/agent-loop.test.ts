import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentLoop, type AgentEvent } from "../src/agent/loop.ts";
import { findDanglingToolCallIds, repairDanglingToolCalls } from "../src/llm/protocol-repair.ts";
import type {
  LLMClient,
  Message,
  StreamChatOptions,
  StreamEvent,
} from "../src/llm/types.ts";
import { SessionTree } from "../src/session/tree.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";
import { ToolRegistry } from "../src/tools/types.ts";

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
      stopReason: "completed",
    });
  });

  test("Loop Guard — doom_loop：相同工具与参数重复 >=3 次立即熔断并触发无工具收尾", async () => {
    let callCount = 0;
    const loopingClient: LLMClient = {
      async *streamChat(options: StreamChatOptions): AsyncGenerator<StreamEvent> {
        callCount++;
        if (options.tools && options.tools.length === 0) {
          yield { type: "text_delta", text: "已停止重复调用" };
          yield { type: "done", finishReason: "stop" };
          return;
        }
        yield {
          type: "tool_call_delta",
          index: 0,
          id: `call_dup_${callCount}`,
          name: "glob",
          argumentsDelta: '{"pattern":"*.ts"}',
        };
        yield { type: "done", finishReason: "tool_calls" };
      },
    };

    const events: AgentEvent[] = [];
    for await (const ev of runAgentLoop({
      client: loopingClient,
      model: "mock-model",
      messages: [{ role: "user", content: "找文件" }],
      tools: createBuiltinRegistry(),
      cwd: workDir,
      maxSteps: 20,
    })) {
      events.push(ev);
    }

    const doneEvent = events.at(-1);
    expect(doneEvent?.type).toBe("done");
    if (doneEvent?.type === "done") {
      expect(doneEvent.steps).toBe(3);
      expect(doneEvent.hitMaxSteps).toBe(true);
      expect(doneEvent.stopReason).toBe("doom_loop");
      expect(doneEvent.stopDetail).toContain("glob");
    }
  });

  test("Loop Guard — error_streak：连续 5 步不同参数均报错触发连续报错熔断", async () => {
    let callCount = 0;
    const errorClient: LLMClient = {
      async *streamChat(options: StreamChatOptions): AsyncGenerator<StreamEvent> {
        callCount++;
        if (options.tools && options.tools.length === 0) {
          yield { type: "text_delta", text: "汇报连续报错" };
          yield { type: "done", finishReason: "stop" };
          return;
        }
        yield {
          type: "tool_call_delta",
          index: 0,
          id: `call_err_${callCount}`,
          name: "read",
          argumentsDelta: JSON.stringify({ path: `missing-${callCount}.txt` }),
        };
        yield { type: "done", finishReason: "tool_calls" };
      },
    };

    const events: AgentEvent[] = [];
    for await (const ev of runAgentLoop({
      client: errorClient,
      model: "mock-model",
      messages: [{ role: "user", content: "读不存在的文件" }],
      tools: createBuiltinRegistry(),
      cwd: workDir,
      maxSteps: 20,
    })) {
      events.push(ev);
    }

    const doneEvent = events.at(-1);
    expect(doneEvent?.type).toBe("done");
    if (doneEvent?.type === "done") {
      expect(doneEvent.steps).toBe(5);
      expect(doneEvent.hitMaxSteps).toBe(true);
      expect(doneEvent.stopReason).toBe("error_streak");
    }
  });

  test("Loop Guard — no_progress：连续产出重复/空结果触发空转熔断，而每步获取新信息的纯只读调研绝不误杀", async () => {
    // 1) 换不同参数一直搜空目录，输出始终是重复的"未找到匹配" -> 第 1 步记录指纹，后续连续 4 步无新信息触发 no_progress
    let emptyStep = 0;
    const emptySearchClient: LLMClient = {
      async *streamChat(options: StreamChatOptions): AsyncGenerator<StreamEvent> {
        emptyStep++;
        if (options.tools && options.tools.length === 0) {
          yield { type: "text_delta", text: "停止无效搜索" };
          yield { type: "done", finishReason: "stop" };
          return;
        }
        yield {
          type: "tool_call_delta",
          index: 0,
          id: `call_glob_${emptyStep}`,
          name: "glob",
          argumentsDelta: JSON.stringify({ pattern: `*.ext${emptyStep}` }),
        };
        yield { type: "done", finishReason: "tool_calls" };
      },
    };

    const emptyEvents: AgentEvent[] = [];
    for await (const ev of runAgentLoop({
      client: emptySearchClient,
      model: "mock-model",
      messages: [{ role: "user", content: "一直搜不存在的后缀" }],
      tools: createBuiltinRegistry(),
      cwd: workDir,
      maxSteps: 20,
      guard: { maxNoProgressSteps: 4 },
    })) {
      emptyEvents.push(ev);
    }
    const emptyDone = emptyEvents.at(-1);
    expect(emptyDone?.type).toBe("done");
    if (emptyDone?.type === "done") {
      // 连续 4 步零匹配搜索均不计入新信息进展，在第 4 步精准触发 no_progress
      expect(emptyDone.steps).toBe(4);
      expect(emptyDone.hitMaxSteps).toBe(true);
      expect(emptyDone.stopReason).toBe("no_progress");
    }

    // 2) 连续 8 步纯只读分别读 8 个不同文件（0 次 write），每步都有新内容 -> 远超 maxNoProgressSteps=3 仍顺利完成不被误杀
    for (let i = 1; i <= 8; i++) {
      await Bun.write(join(workDir, `doc-${i}.txt`), `unique content #${i}`);
    }
    let readIdx = 0;
    const novelReadClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        readIdx++;
        if (readIdx <= 8) {
          yield {
            type: "tool_call_delta",
            index: 0,
            id: `call_r_${readIdx}`,
            name: "read",
            argumentsDelta: JSON.stringify({ path: `doc-${readIdx}.txt` }),
          };
          yield { type: "done", finishReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", text: "8 个文件全部核对完毕" };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const readEvents: AgentEvent[] = [];
    for await (const ev of runAgentLoop({
      client: novelReadClient,
      model: "mock-model",
      messages: [{ role: "user", content: "核对全部 8 个文件" }],
      tools: createBuiltinRegistry(),
      cwd: workDir,
      maxSteps: 20,
      guard: { maxNoProgressSteps: 3 },
    })) {
      readEvents.push(ev);
    }
    const readDone = readEvents.at(-1);
    expect(readDone?.type).toBe("done");
    if (readDone?.type === "done") {
      expect(readDone.steps).toBe(9);
      expect(readDone.hitMaxSteps).toBe(false);
      expect(readDone.stopReason).toBe("completed");
    }
  });

  test("Loop Guard — max_steps：持续有写进展但超过单轮硬顶时仍按 max_steps 兜底", async () => {
    let writeStep = 0;
    const endlessWriter: LLMClient = {
      async *streamChat(options: StreamChatOptions): AsyncGenerator<StreamEvent> {
        writeStep++;
        if (options.tools && options.tools.length === 0) {
          yield { type: "text_delta", text: "硬顶收尾" };
          yield { type: "done", finishReason: "stop" };
          return;
        }
        yield {
          type: "tool_call_delta",
          index: 0,
          id: `call_w_${writeStep}`,
          name: "write",
          argumentsDelta: JSON.stringify({ path: `w${writeStep}.txt`, content: "x" }),
        };
        yield { type: "done", finishReason: "tool_calls" };
      },
    };

    const events: AgentEvent[] = [];
    for await (const ev of runAgentLoop({
      client: endlessWriter,
      model: "mock-model",
      messages: [{ role: "user", content: "不停写" }],
      tools: createBuiltinRegistry(),
      cwd: workDir,
      maxSteps: 4,
      guard: { maxNoProgressSteps: 6 },
    })) {
      events.push(ev);
    }

    const doneEvent = events.at(-1);
    expect(doneEvent?.type).toBe("done");
    if (doneEvent?.type === "done") {
      expect(doneEvent.steps).toBe(4);
      expect(doneEvent.hitMaxSteps).toBe(true);
      expect(doneEvent.stopReason).toBe("max_steps");
    }
  });

  test("T6 协议自愈：流式中止 / 工具执行中 abort / 子代理 stop / 会话加载均无孤立 tool_call_id", async () => {
    // 1. 流式输出中途 Ctrl-C/Esc（收到 tool_call_delta 后 signal 置为 aborted）
    const ac1 = new AbortController();
    const streamAbortClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield {
          type: "tool_call_delta",
          index: 0,
          id: "call_stream_abort_1",
          name: "read",
          argumentsDelta: JSON.stringify({ path: "a.txt" }),
        };
        ac1.abort();
        yield { type: "done", finishReason: "tool_calls" };
      },
    };
    const msgs1: Message[] = [{ role: "user", content: "read a.txt" }];
    const evs1: AgentEvent[] = [];
    for await (const ev of runAgentLoop({
      client: streamAbortClient,
      model: "mock-model",
      messages: msgs1,
      tools: createBuiltinRegistry(),
      cwd: workDir,
      signal: ac1.signal,
    })) {
      evs1.push(ev);
    }
    expect(findDanglingToolCallIds(msgs1)).toEqual([]);
    const repaired1 = msgs1.find(
      (m) => m.role === "tool" && m.toolCallId === "call_stream_abort_1",
    );
    expect(repaired1?.content).toContain("用户中止");
    expect(evs1.at(-1)?.type).toBe("done");

    // 2. 工具执行中被 abort（写波次 1 执行时中止，波次 2 未执行也必须补写）
    const ac2 = new AbortController();
    const customTools = new ToolRegistry();
    customTools.register({
      definition: {
        name: "mut_a",
        description: "write a",
        parameters: { type: "object", properties: {} },
      },
      async execute() {
        ac2.abort();
        return { output: "partial", isError: false };
      },
    });
    customTools.register({
      definition: {
        name: "mut_b",
        description: "write b",
        parameters: { type: "object", properties: {} },
      },
      async execute() {
        return { output: "should_not_run", isError: false };
      },
    });
    const toolAbortClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield {
          type: "tool_call_delta",
          index: 0,
          id: "call_mut_a",
          name: "mut_a",
          argumentsDelta: "{}",
        };
        yield {
          type: "tool_call_delta",
          index: 1,
          id: "call_mut_b",
          name: "mut_b",
          argumentsDelta: "{}",
        };
        yield { type: "done", finishReason: "tool_calls" };
      },
    };
    const msgs2: Message[] = [{ role: "user", content: "run two writes" }];
    for await (const _ev of runAgentLoop({
      client: toolAbortClient,
      model: "mock-model",
      messages: msgs2,
      tools: customTools,
      cwd: workDir,
      signal: ac2.signal,
    })) {
      // consume
    }
    expect(findDanglingToolCallIds(msgs2)).toEqual([]);
    const repairedB = msgs2.find(
      (m) => m.role === "tool" && m.toolCallId === "call_mut_b",
    );
    expect(repairedB?.content).toContain("用户中止");

    // 3. 子代理 purpose="subagent" 被 stop 中止时同样无孤立 tool_call_id
    const ac3 = new AbortController();
    const subMsgs: Message[] = [{ role: "user", content: "subagent task" }];
    const subClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield {
          type: "tool_call_delta",
          index: 0,
          id: "call_sub_1",
          name: "mut_a",
          argumentsDelta: "{}",
        };
        ac3.abort();
        yield { type: "done", finishReason: "tool_calls" };
      },
    };
    for await (const _ev of runAgentLoop({
      client: subClient,
      model: "mock-model",
      messages: subMsgs,
      tools: customTools,
      cwd: workDir,
      purpose: "subagent",
      signal: ac3.signal,
    })) {
      // consume
    }
    expect(findDanglingToolCallIds(subMsgs)).toEqual([]);

    // 4. 载入含孤立 tool_calls 的历史会话文件时自动兜底修复
    const tree = SessionTree.create(join(workDir, "sessions"), workDir);
    tree.appendMessage({ role: "user", content: "hi" });
    tree.appendMessage({
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call_orphan_old", name: "bash", arguments: "{}" }],
    });
    const loaded = SessionTree.load(tree.filePath);
    const active = loaded.getActiveMessages("SYS");
    expect(findDanglingToolCallIds(active)).toEqual([]);
    expect(
      active.some(
        (m) => m.role === "tool" && m.toolCallId === "call_orphan_old" && m.content.includes("已中止"),
      ),
    ).toBe(true);

    // 5. repairDanglingToolCalls 幂等性：再次调用返回 0
    expect(repairDanglingToolCalls(active)).toBe(0);
  });

  test("T8 同参同错指纹熔断（error_loop）：连续 2 次同工具同参数同错误类别即停，第三步不再请求模型", async () => {
    let llmCallCount = 0;
    const repeatErrorClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        llmCallCount++;
        yield {
          type: "tool_call_delta",
          index: 0,
          id: `call_same_err_${llmCallCount}`,
          name: "read",
          // 刻意打乱 JSON key 顺序验证规范化参数等价
          argumentsDelta:
            llmCallCount === 1
              ? '{"path":"nonexistent.txt","offset":1}'
              : '{"offset":1,"path":"nonexistent.txt"}',
        };
        yield { type: "done", finishReason: "tool_calls" };
      },
    };

    const msgs: Message[] = [{ role: "user", content: "读取不存在的文件" }];
    const events: AgentEvent[] = [];
    for await (const ev of runAgentLoop({
      client: repeatErrorClient,
      model: "mock-model",
      messages: msgs,
      tools: createBuiltinRegistry(),
      cwd: workDir,
      maxSteps: 10,
    })) {
      events.push(ev);
    }

    // 核心验收：第 2 步触发 error_loop，第 3 步不再请求模型
    expect(llmCallCount).toBe(2);
    const doneEvent = events.at(-1);
    expect(doneEvent?.type).toBe("done");
    if (doneEvent?.type === "done") {
      expect(doneEvent.steps).toBe(2);
      expect(doneEvent.stopReason).toBe("error_loop");
      expect(doneEvent.stopDetail).toContain("read");
    }
    const lastAssistant = [...msgs].reverse().find((m) => m.role === "assistant");
    expect(lastAssistant?.content).toContain("同参同错熔断");
    expect(lastAssistant?.content).toContain("/goal");
  });

  test("doom_loop 防误杀：中间发生成功的 write/edit 修改后，重复运行同一校验命令（如 vue-tsc/bun test）3 次不触发 doom_loop", async () => {
    let step = 0;
    const fixAndVerifyClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        step++;
        if (step === 1 || step === 3 || step === 5) {
          yield {
            type: "tool_call_delta",
            index: 0,
            id: `call_verify_${step}`,
            name: "bash",
            argumentsDelta: JSON.stringify({ command: "echo verify_ok" }),
          };
          yield { type: "done", finishReason: "tool_calls" };
          return;
        }
        if (step === 2 || step === 4) {
          yield {
            type: "tool_call_delta",
            index: 0,
            id: `call_fix_${step}`,
            name: "write",
            argumentsDelta: JSON.stringify({ path: `fix_${step}.ts`, content: `export const v = ${step};` }),
          };
          yield { type: "done", finishReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", text: "全部修复并校验通过" };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const events: AgentEvent[] = [];
    for await (const ev of runAgentLoop({
      client: fixAndVerifyClient,
      model: "mock-model",
      messages: [{ role: "user", content: "修复并验证" }],
      tools: createBuiltinRegistry(),
      cwd: workDir,
      maxSteps: 10,
    })) {
      events.push(ev);
    }

    const doneEvent = events.at(-1);
    expect(doneEvent?.type).toBe("done");
    if (doneEvent?.type === "done") {
      expect(doneEvent.stopReason).toBe("completed");
      expect(doneEvent.steps).toBe(6);
    }
  });
});
