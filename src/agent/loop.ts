import type {
  LLMClient,
  Message,
  TokenUsage,
  ToolCall,
} from "../llm/types.ts";
import type { ToolRegistry, ToolResult } from "../tools/types.ts";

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

export interface AgentLoopHooks {
  /** 每步请求 LLM 前触发；返回 false 可中止本轮循环 */
  beforeStep?: (ctx: {
    step: number;
    messages: Message[];
    model: string;
  }) => Promise<boolean | void> | boolean | void;
  /** 执行单个工具前触发；返回 false 可中止本轮循环 */
  beforeTool?: (ctx: {
    step: number;
    call: ToolCall;
  }) => Promise<boolean | void> | boolean | void;
  /** 单个工具执行完成后触发；返回 false 可中止本轮循环 */
  afterTool?: (ctx: {
    step: number;
    call: ToolCall;
    result: ToolResult;
    durationMs: number;
  }) => Promise<boolean | void> | boolean | void;
}

export interface AgentLoopOptions {
  client: LLMClient;
  model: string;
  messages: Message[];
  tools: ToolRegistry;
  cwd: string;
  maxSteps?: number;
  signal?: AbortSignal;
  hooks?: AgentLoopHooks;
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
    if (options.hooks?.beforeStep) {
      const proceed = await options.hooks.beforeStep({
        step,
        messages: options.messages,
        model: options.model,
      });
      if (proceed === false) {
        yield {
          type: "done",
          steps: step - 1,
          finishReason: "aborted_by_debugger",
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

    // 3. 依次执行工具，并把每个结果以 role="tool" 追加回上下文
    for (const call of toolCalls) {
      if (options.hooks?.beforeTool) {
        const proceed = await options.hooks.beforeTool({ step, call });
        if (proceed === false) {
          yield {
            type: "done",
            steps: step,
            finishReason: "aborted_by_debugger",
            hitMaxSteps: false,
          };
          return;
        }
      }

      yield { type: "tool_call_start", call };

      const startTime = performance.now();
      const result = await options.tools.execute(call.name, call.arguments, {
        cwd: options.cwd,
        signal: options.signal,
      });
      const durationMs = Math.round(performance.now() - startTime);

      options.messages.push({
        role: "tool",
        toolCallId: call.id,
        name: call.name,
        content: result.output,
      });

      yield { type: "tool_call_end", call, result, durationMs };

      if (options.hooks?.afterTool) {
        const proceed = await options.hooks.afterTool({
          step,
          call,
          result,
          durationMs,
        });
        if (proceed === false) {
          yield {
            type: "done",
            steps: step,
            finishReason: "aborted_by_debugger",
            hitMaxSteps: false,
          };
          return;
        }
      }
    }
  }

  // 触发 maxSteps 保护，防止模型陷入死循环无限调用工具
  yield {
    type: "done",
    steps: maxSteps,
    finishReason: lastFinishReason,
    hitMaxSteps: true,
  };
}
