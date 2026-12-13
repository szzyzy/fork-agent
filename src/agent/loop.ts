import type {
  LLMClient,
  Message,
  TokenUsage,
  ToolCall,
} from "../llm/types.ts";
import type { ToolRegistry, ToolResult } from "../tools/types.ts";
import type { HookManager } from "./hooks.ts";

/** AgentLoop 结束原因：正常完成 / 重复调用死循环 / 连续报错 / 连续无新信息进展空转 / 绝对步数硬顶 / 中止 */
export type AgentStopReason =
  | "completed"
  | "doom_loop"
  | "error_streak"
  | "no_progress"
  | "max_steps"
  | "aborted";

/** 防死循环/空转护栏阈值（0 表示关闭该项检测） */
export interface LoopGuardOptions {
  /** 相同 tool + arguments 在最近窗口内重复达到此次数即熔断（默认 3） */
  doomLoopThreshold?: number;
  /** 连续 N 步工具全部报错即熔断（默认 5） */
  maxErrorStreak?: number;
  /** 连续 N 步既无成功写操作、又无任何新的非空工具输出（如重复空匹配/原地兜圈）即熔断（默认 6） */
  maxNoProgressSteps?: number;
}

const DEFAULT_MAX_STEPS = 50;
const DEFAULT_DOOM_LOOP_THRESHOLD = 3;
const DEFAULT_MAX_ERROR_STREAK = 5;
const DEFAULT_MAX_NO_PROGRESS_STEPS = 6;
const DOOM_LOOP_WINDOW = 12;

/** 判定工具输出是否实质为空或零匹配（避免回显查询词的“未找到匹配”被误判为新信息） */
function isEmptyOrNoMatchOutput(trimmed: string): boolean {
  if (!trimmed) return true;
  if (/^exit_code=0\s*$/.test(trimmed)) return true;
  if (/^未找到(匹配|包含).*(文件|匹配项)。?$/.test(trimmed)) return true;
  if (
    /^(no matches|0 matches|not found)\b/i.test(trimmed) &&
    trimmed.length < 120
  ) {
    return true;
  }
  return false;
}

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
      stopReason?: AgentStopReason;
      stopDetail?: string;
    };

export interface AgentLoopOptions {
  client: LLMClient;
  model: string;
  messages: Message[];
  tools: ToolRegistry;
  cwd: string;
  /** 单轮绝对步数硬顶（默认 50，兜底防止无限推进烧 token） */
  maxSteps?: number;
  /** 防死循环/空转护栏配置（默认开启 doom_loop=3 / error_streak=5 / no_progress=6） */
  guard?: LoopGuardOptions;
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
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const doomLoopThreshold =
    options.guard?.doomLoopThreshold ?? DEFAULT_DOOM_LOOP_THRESHOLD;
  const maxErrorStreak =
    options.guard?.maxErrorStreak ?? DEFAULT_MAX_ERROR_STREAK;
  const maxNoProgressSteps =
    options.guard?.maxNoProgressSteps ?? DEFAULT_MAX_NO_PROGRESS_STEPS;
  const toolDefinitions = options.tools.definitions();
  let lastFinishReason: string | null = null;

  // 双层护栏状态：近期调用签名窗（doom_loop）、连续全报错计数（error_streak）、信息增益指纹集（no_progress）
  const recentCallSigs: string[] = [];
  const seenOutputFingerprints = new Set<string>();
  let errorStreak = 0;
  let noProgressSteps = 0;
  let earlyStop: {
    reason: Exclude<AgentStopReason, "completed" | "aborted">;
    detail: string;
    steps: number;
  } | null = null;

  const evaluateStepGuard = (
    step: number,
    stepOutcomes: Array<{ call: ToolCall; result: ToolResult }>,
  ): typeof earlyStop => {
    // 1. 重复调用检测（doom_loop）：完全相同的 tool + args 在近窗内出现 >= 阈值（覆盖 A-A-A 与 A-B-A-B 交替死循环）
    if (doomLoopThreshold > 0) {
      for (const { call } of stepOutcomes) {
        const sig = `${call.name}::${call.arguments.trim()}`;
        recentCallSigs.push(sig);
        if (recentCallSigs.length > DOOM_LOOP_WINDOW) {
          recentCallSigs.shift();
        }
        let dupCount = 0;
        for (const s of recentCallSigs) {
          if (s === sig) dupCount++;
        }
        if (dupCount >= doomLoopThreshold) {
          return {
            reason: "doom_loop",
            detail: `重复调用 ${call.name} 达 ${dupCount} 次`,
            steps: step,
          };
        }
      }
    }

    // 2. 连续报错检测（error_streak）：本步所有工具调用均报错则累加，否则清零
    const allErrored =
      stepOutcomes.length > 0 && stepOutcomes.every((o) => o.result.isError);
    if (allErrored) {
      errorStreak++;
      if (maxErrorStreak > 0 && errorStreak >= maxErrorStreak) {
        return {
          reason: "error_streak",
          detail: `连续 ${errorStreak} 步工具执行报错`,
          steps: step,
        };
      }
    } else {
      errorStreak = 0;
    }

    // 3. 信息增益 / 无进展空转检测（no_progress）：
    // 只要本步存在成功写操作，或产生任意「新的非空工具输出」，即视为有实质进展并清零；
    // 仅当连续多步反复产出空结果或历史重复输出时才判定为空转（绝不误杀正常只读调研/验证）
    let hasProgress = false;
    for (const { call, result } of stepOutcomes) {
      if (result.isError) continue;
      const tool = options.tools.get(call.name);
      const isMutating =
        call.name === "write" ||
        call.name === "edit" ||
        Boolean(tool && !tool.readOnly && call.name !== "bash");
      if (isMutating) {
        hasProgress = true;
        continue;
      }
      const trimmedOut = result.output.trim();
      if (!isEmptyOrNoMatchOutput(trimmedOut)) {
        const outFp = `${call.name}::${trimmedOut.slice(0, 512)}::${trimmedOut.length}`;
        if (!seenOutputFingerprints.has(outFp)) {
          seenOutputFingerprints.add(outFp);
          hasProgress = true;
        }
      }
    }

    if (hasProgress) {
      noProgressSteps = 0;
    } else {
      noProgressSteps++;
      if (
        maxNoProgressSteps > 0 &&
        noProgressSteps >= maxNoProgressSteps &&
        step < maxSteps
      ) {
        return {
          reason: "no_progress",
          detail: `连续 ${noProgressSteps} 步未产生新信息或写入进展`,
          steps: step,
        };
      }
    }

    return null;
  };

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
          stopReason: "aborted",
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
        stopReason: "completed",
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
      const stepOutcomes: Array<{ call: ToolCall; result: ToolResult }> = [];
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

        stepOutcomes.push({ call: item.call, result });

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
            stopReason: "aborted",
          };
          return;
        }
      }
      earlyStop = evaluateStepGuard(step, stepOutcomes);
      if (earlyStop) break;
      continue;
    }

    const stepOutcomes: Array<{ call: ToolCall; result: ToolResult }> = [];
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

      stepOutcomes.push({ call, result });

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
          stopReason: "aborted",
        };
        return;
      }
    }

    earlyStop = evaluateStepGuard(step, stepOutcomes);
    if (earlyStop) break;
  }

  const finalStop = earlyStop ?? {
    reason: "max_steps" as const,
    detail: `已达到单轮最大步数硬顶 (${maxSteps})`,
    steps: maxSteps,
  };

  // 触发护栏熔断或步数硬顶保护：追加 1 次无工具收尾收敛，强制模型基于已有信息输出完整结论/计划
  if (!options.signal?.aborted) {
    yield { type: "step_start", step: finalStop.steps + 1 };
    let finalText = "";
    const wrapUpHint =
      finalStop.reason === "doom_loop"
        ? `[系统提示] 检测到重复调用未产生新进展（${finalStop.detail}），请立即停止重试，直接基于已有信息总结当前阻塞点与下一步建议。`
        : finalStop.reason === "error_streak"
          ? `[系统提示] 检测到连续多步工具执行报错（${finalStop.detail}），请立即停止继续尝试，直接向用户汇报已排查出的问题与解决建议。`
          : finalStop.reason === "no_progress"
            ? `[系统提示] ${finalStop.detail}，请立即停止无效试探，直接基于上述已获取的信息输出完整、清晰的最终总结或实施计划。`
            : `[系统提示] 已达到本轮工具调用步数上限 (${maxSteps})，请立即停止调研，直接基于上述已获取的信息输出完整、清晰的最终总结或实施计划。`;
    const wrapUpMessages: Message[] = [
      ...options.messages,
      {
        role: "user",
        content: wrapUpHint,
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
    steps: finalStop.steps,
    finishReason: lastFinishReason,
    hitMaxSteps: true,
    stopReason: finalStop.reason,
    stopDetail: finalStop.detail,
  };
}
