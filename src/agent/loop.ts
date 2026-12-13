import type {
  LLMClient,
  Message,
  TokenUsage,
  ToolCall,
} from "../llm/types.ts";
import type { ToolRegistry, ToolResult } from "../tools/types.ts";
import type { HookManager } from "./hooks.ts";

/**
 * AgentLoop 对外发射的生命周期事件（核心引擎与 UI 彻底解耦）
 * 无论是终端 REPL、Print Mode、未来 Web UI 还是 RPC 模式，都只需消费这同一套事件流。
 */
export type AgentEvent =
  | { type: "step_start"; step: number }
  | { type: "reasoning_delta"; text: string }
  | { type: "text_delta"; text: string }
  | { type: "tool_call_start"; call: ToolCall }
  | {
      type: "tool_call_end";
      call: ToolCall;
      result: ToolResult;
      durationMs: number;
    }
  | { type: "usage"; usage: TokenUsage }
  | {
      type: "done";
      steps: number;
      finishReason: string | null;
      hitMaxSteps: boolean;
    };

export interface AgentLoopOptions {
  client: LLMClient;
  model: string;
  messages: Message[];
  tools: ToolRegistry;
  cwd: string;
  maxSteps?: number;
  signal?: AbortSignal;
  /** 可插拔上下文 Hook 管道（安全护栏、脱敏、落盘截断、/debug 单步调试统一走这里） */
  hooks?: HookManager;
}

/**
 * 事件驱动的 ReAct Agent Loop 核心：
 *
 *   User Message
 *       ↓
 *   [Step N] LLM Stream ──▶ 文本直接流式输出；tool_call_delta 按 index 实时拼装
 *       ↓
 *   有 tool_calls？
 *     ├── 否：写入 assistant 消息 → 结束循环 (done)
 *     └── 是：写入 assistant(toolCalls) → 依次执行工具 → 写入 tool 结果 → 进入 Step N+1
 *
 * 注意：本函数会直接把每一步产生的 assistant / tool 消息追加到传入的 messages 数组中。
 */
export async function* runAgentLoop(
  options: AgentLoopOptions,
): AsyncGenerator<AgentEvent> {
  const maxSteps = options.maxSteps ?? 15;
  const toolDefinitions = options.tools.definitions();
  let lastFinishReason: string | null = null;

  for (let step = 1; step <= maxSteps; step++) {
    if (options.hooks) {
      const preModel = await options.hooks.runBeforeModel({
        step,
        model: options.model,
        messages: options.messages,
        cwd: options.cwd,
      });
      if (preModel.aborted) {
        yield {
          type: "done",
          steps: step - 1,
          finishReason: preModel.reason || "aborted_by_hook",
          hitMaxSteps: false,
        };
        return;
      }
    }

    yield { type: "step_start", step };

    let assistantText = "";
    // OpenAI SSE 里 tool_calls 的 id / name / arguments 是按 index 分片到达的，需要用 Map 拼装
    const pendingToolCalls = new Map<number, ToolCall>();

    for await (const event of options.client.streamChat({
      model: options.model,
      messages: options.messages,
      tools: toolDefinitions,
      signal: options.signal,
    })) {
      switch (event.type) {
        case "reasoning_delta":
          yield event;
          break;

        case "text_delta":
          assistantText += event.text;
          yield event;
          break;

        case "tool_call_delta": {
          let entry = pendingToolCalls.get(event.index);
          if (!entry) {
            entry = {
              id: event.id ?? `call_${step}_${event.index}`,
              name: "",
              arguments: "",
            };
            pendingToolCalls.set(event.index, entry);
          }
          if (event.id) entry.id = event.id;
          if (event.name) entry.name += event.name;
          if (event.argumentsDelta) entry.arguments += event.argumentsDelta;
          break;
        }

        case "usage":
          yield event;
          break;

        case "done":
          lastFinishReason = event.finishReason;
          break;
      }
    }

    // 按 index 排序还原完整 toolCalls 列表
    const toolCalls = [...pendingToolCalls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, call]) => call);

    // 1. 记录本轮 assistant 消息（同时保存正文与工具调用意图）
    options.messages.push({
      role: "assistant",
      content: assistantText,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    });

    // 2. 没有工具调用 -> 模型已完成本轮任务，退出循环
    if (toolCalls.length === 0) {
      yield {
        type: "done",
        steps: step,
        finishReason: lastFinishReason,
        hitMaxSteps: false,
      };
      return;
    }

    // 3. 执行工具：若本步全部为只读工具且数量 >=2，自动并发执行（显著提速）；否则串行执行保证写安全
    const allReadOnly =
      toolCalls.length > 1 &&
      toolCalls.every((c) => Boolean(options.tools.get(c.name)?.readOnly));

    if (allReadOnly) {
      // 3a. 先依次过 beforeTool Hook（保证安全护栏与 /debug 断点顺序一致）
      const prepared: Array<{ call: ToolCall; blockedReason?: string }> = [];
      for (const call of toolCalls) {
        let blockedReason: string | undefined;
        if (options.hooks) {
          const preTool = await options.hooks.runBeforeTool({
            step,
            call,
            cwd: options.cwd,
          });
          if (preTool.aborted) {
            yield {
              type: "done",
              steps: step,
              finishReason: preTool.reason || "aborted_by_hook",
              hitMaxSteps: false,
            };
            return;
          }
          if (preTool.blocked) blockedReason = preTool.reason;
        }
        yield { type: "tool_call_start", call };
        prepared.push({ call, blockedReason });
      }

      // 3b. 并发执行所有未拦截的只读工具
      const executed = await Promise.all(
        prepared.map(async ({ call, blockedReason }) => {
          const startTime = performance.now();
          const result: ToolResult = blockedReason
            ? { output: blockedReason, isError: true }
            : await options.tools.execute(call.name, call.arguments, {
                cwd: options.cwd,
                signal: options.signal,
              });
          return {
            call,
            result,
            durationMs: Math.round(performance.now() - startTime),
          };
        }),
      );

      // 3c. 按原始调用顺序跑 afterTool Hook 并写入消息与发射事件
      for (const item of executed) {
        let result = item.result;
        let abortedAfterTool = false;
        let abortAfterReason: string | undefined;
        if (options.hooks) {
          const postTool = await options.hooks.runAfterTool({
            step,
            call: item.call,
            result,
            durationMs: item.durationMs,
            cwd: options.cwd,
          });
          result = postTool.result;
          abortedAfterTool = postTool.aborted;
          abortAfterReason = postTool.reason;
        }

        options.messages.push({
          role: "tool",
          toolCallId: item.call.id,
          name: item.call.name,
          content: result.output,
        });

        yield {
          type: "tool_call_end",
          call: item.call,
          result,
          durationMs: item.durationMs,
        };

        if (abortedAfterTool) {
          yield {
            type: "done",
            steps: step,
            finishReason: abortAfterReason || "aborted_by_hook",
            hitMaxSteps: false,
          };
          return;
        }
      }
      continue;
    }

    for (const call of toolCalls) {
      let blockedReason: string | undefined;
      if (options.hooks) {
        const preTool = await options.hooks.runBeforeTool({
          step,
          call,
          cwd: options.cwd,
        });
        if (preTool.aborted) {
          yield {
            type: "done",
            steps: step,
            finishReason: preTool.reason || "aborted_by_hook",
            hitMaxSteps: false,
          };
          return;
        }
        if (preTool.blocked) {
          blockedReason = preTool.reason;
        }
      }

      yield { type: "tool_call_start", call };

      const startTime = performance.now();
      let result: ToolResult;
      if (blockedReason) {
        result = { output: blockedReason, isError: true };
      } else {
        result = await options.tools.execute(call.name, call.arguments, {
          cwd: options.cwd,
          signal: options.signal,
        });
      }
      const durationMs = Math.round(performance.now() - startTime);

      let abortedAfterTool = false;
      let abortAfterReason: string | undefined;
      if (options.hooks) {
        const postTool = await options.hooks.runAfterTool({
          step,
          call,
          result,
          durationMs,
          cwd: options.cwd,
        });
        result = postTool.result;
        abortedAfterTool = postTool.aborted;
        abortAfterReason = postTool.reason;
      }

      options.messages.push({
        role: "tool",
        toolCallId: call.id,
        name: call.name,
        content: result.output,
      });

      yield { type: "tool_call_end", call, result, durationMs };

      if (abortedAfterTool) {
        yield {
          type: "done",
          steps: step,
          finishReason: abortAfterReason || "aborted_by_hook",
          hitMaxSteps: false,
        };
        return;
      }
    }
  }

  // 触发 maxSteps 保护：不再直接空手退出，追加 1 次无工具收尾收敛，强制模型基于已有信息输出完整结论/计划
  if (!options.signal?.aborted) {
    yield { type: "step_start", step: maxSteps + 1 };
    let finalText = "";
    const wrapUpMessages: Message[] = [
      ...options.messages,
      {
        role: "user",
        content:
          "[系统提示] 已达到本轮工具调用步数上限，请立即停止调研，直接基于上述已获取的信息输出完整、清晰的最终总结或实施计划。",
      },
    ];
    for await (const event of options.client.streamChat({
      model: options.model,
      messages: wrapUpMessages,
      tools: [],
      signal: options.signal,
    })) {
      if (event.type === "reasoning_delta") {
        yield event;
      } else if (event.type === "text_delta") {
        finalText += event.text;
        yield event;
      } else if (event.type === "usage") {
        yield event;
      } else if (event.type === "done") {
        lastFinishReason = event.finishReason;
      }
    }
    if (finalText.trim()) {
      options.messages.push({ role: "assistant", content: finalText });
    }
  }

  yield {
    type: "done",
    steps: maxSteps,
    finishReason: lastFinishReason,
    hitMaxSteps: true,
  };
}
