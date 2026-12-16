import { getPromptCacheManager } from "../llm/prompt-cache.ts";
import type {
  LLMClient,
  Message,
  ReasoningEffort,
  TokenUsage,
  ToolCall,
} from "../llm/types.ts";
import type { ToolRegistry, ToolResult } from "../tools/types.ts";
import type { HookManager } from "./hooks.ts";

/** AgentLoop 结束原因：正常完成 / 重复调用死循环 / 连续报错 / 连续无新信息进展空转 / Token 预算熔断 / 绝对步数硬顶 / 中止 */
export type AgentStopReason =
  | "completed"
  | "doom_loop"
  | "error_streak"
  | "no_progress"
  | "budget_exceeded"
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
  /** 同一错误指纹连续出现达到此次数时，自动注入「同错升维」反思指令（默认 2，0 表示关闭） */
  sameErrorEscalateThreshold?: number;
}

const DEFAULT_MAX_STEPS = 50;
const DEFAULT_DOOM_LOOP_THRESHOLD = 3;
const DEFAULT_MAX_ERROR_STREAK = 5;
const DEFAULT_MAX_NO_PROGRESS_STEPS = 6;
const DEFAULT_SAME_ERROR_ESCALATE_THRESHOLD = 2;
const DOOM_LOOP_WINDOW = 12;

/**
 * 归一化工具报错输出，提取稳定的「同类错误指纹」：
 * 去除时间戳、绝对路径前缀、行列号微调和多余空白，识别“换汤不换药”的重复根因报错。
 */
export function extractErrorFingerprint(
  toolName: string,
  output: string,
): string {
  const normalized = output
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>")
    .replace(/(?:\/[^\s:'"]+)+\/([^\s:'"/]+)/g, "$1")
    .replace(/:\d+(?::\d+)?/g, ":<line>")
    .replace(/\bline\s+\d+\b/gi, "line <n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
  return `${toolName}::${normalized || "(empty_error)"}`;
}

interface EscalationTier {
  level: number;
  minCount: number;
  buildHint: (tool: string, count: number) => string;
}

/** 四层干预阶梯（表驱动）：同错第 2 次强制查根因，第 3+ 次强制换方案/回滚 */
const ESCALATION_LADDER: EscalationTier[] = [
  {
    level: 2,
    minCount: 3,
    buildHint: (tool, count) =>
      `[系统升维干预 L2 · 切换方案] 工具 \`${tool}\` 已连续 ${count} 次命中同类报错，局部修补已进入“失效修补”死循环。禁止继续在当前假设下微调参数或重试，请立即：1) 审视是否需要回退本次错误改动并切换实现路径；2) 若存在外部环境/权限/依赖阻塞，直接向用户清晰汇报根因与备选方案。`,
  },
  {
    level: 1,
    minCount: 2,
    buildHint: (tool, count) =>
      `[系统升维干预 L1 · 根因诊断] 工具 \`${tool}\` 已连续 ${count} 次触发同类报错（冰山原则：同错出现两次必查前置根因）。请停止表层打补丁，先读取完整上下文/关联定义/测试逻辑并核对前置假设，定位真正根因后再做一次性修复。`,
  },
];

function resolveEscalationTier(
  count: number,
  threshold: number,
): EscalationTier | null {
  if (threshold <= 0 || count < threshold) return null;
  const offset = count - threshold;
  const effectiveCount = 2 + offset;
  return (
    ESCALATION_LADDER.find((tier) => effectiveCount >= tier.minCount) ?? null
  );
}

const STOP_REASON_WRAPUP_HINTS: Record<
  Exclude<AgentStopReason, "completed" | "aborted">,
  (detail: string, maxSteps: number) => string
> = {
  doom_loop: (detail) =>
    `[系统提示] 检测到重复调用未产生新进展（${detail}），请立即停止重试，直接基于已有信息总结当前阻塞点与下一步建议。`,
  error_streak: (detail) =>
    `[系统提示] 检测到连续多步工具执行报错（${detail}），请立即停止继续尝试，直接向用户汇报已排查出的问题与解决建议。`,
  no_progress: (detail) =>
    `[系统提示] ${detail}，请立即停止无效试探，直接基于上述已获取的信息输出完整、清晰的最终总结或实施计划。`,
  budget_exceeded: (detail) =>
    `[系统提示] ${detail}，已触发单轮 Token 预算熔断。请立即停止后续工具调用，用清晰易懂的语言总结当前已完成的中间结果、尚未完成的部分与下一步建议。`,
  max_steps: (_detail, maxSteps) =>
    `[系统提示] 已达到本轮工具调用步数上限 (${maxSteps})，请立即停止调研，直接基于上述已获取的信息输出完整、清晰的最终总结或实施计划。`,
};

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
  | {
      type: "escalation";
      level: number;
      tool: string;
      count: number;
      fingerprint: string;
      message: string;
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
  /** 单轮累计 Token 预算硬顶（0 或未设置表示不限制；超限时优雅收尾输出中间结果） */
  maxTurnTokens?: number;
  /** 推理深度档位（快车道 none，慢车道 high；透传至底层协议适配器） */
  reasoningEffort?: ReasoningEffort;
  /** 可选单次响应最大输出 Token 上限 */
  maxTokens?: number;
  /** 防死循环/空转护栏配置（默认开启 doom_loop=3 / error_streak=5 / no_progress=6） */
  guard?: LoopGuardOptions;
  /** 调用归属标记（进程内 subagent 设为 "subagent" 以隔离主会话 Prompt Cache 时钟与保活） */
  purpose?: "main" | "subagent";
  /** 可选独立缓存路由键（供 subagent 绑定独立 OpenAI 粘性槽位） */
  promptCacheKey?: string;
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
  const sameErrorEscalateThreshold =
    options.guard?.sameErrorEscalateThreshold ??
    DEFAULT_SAME_ERROR_ESCALATE_THRESHOLD;
  const maxTurnTokens =
    options.maxTurnTokens && options.maxTurnTokens > 0
      ? options.maxTurnTokens
      : 0;
  const toolDefinitions = options.tools.definitions();
  let lastFinishReason: string | null = null;
  let turnTotalTokens = 0;

  // 双层护栏状态：近期调用签名窗（doom_loop）、连续全报错计数（error_streak）、信息增益指纹集（no_progress）、同类错误升维计数
  const recentCallSigs: string[] = [];
  const seenOutputFingerprints = new Set<string>();
  const sameErrorCounts = new Map<string, number>();
  let errorStreak = 0;
  let noProgressSteps = 0;
  let earlyStop: {
    reason: Exclude<AgentStopReason, "completed" | "aborted">;
    detail: string;
    steps: number;
  } | null = null;

  const collectStepEscalations = (
    stepOutcomes: Array<{ call: ToolCall; result: ToolResult }>,
  ): Array<{
    level: number;
    tool: string;
    count: number;
    fingerprint: string;
    message: string;
  }> => {
    const triggered: Array<{
      level: number;
      tool: string;
      count: number;
      fingerprint: string;
      message: string;
    }> = [];
    for (const { call, result } of stepOutcomes) {
      if (!result.isError) {
        // 工具成功执行时，清理该工具此前累计的错误指纹计数
        const prefix = `${call.name}::`;
        for (const key of sameErrorCounts.keys()) {
          if (key.startsWith(prefix)) sameErrorCounts.delete(key);
        }
        continue;
      }
      const fp = extractErrorFingerprint(call.name, result.output);
      const nextCount = (sameErrorCounts.get(fp) ?? 0) + 1;
      sameErrorCounts.set(fp, nextCount);
      const tier = resolveEscalationTier(nextCount, sameErrorEscalateThreshold);
      if (tier) {
        triggered.push({
          level: tier.level,
          tool: call.name,
          count: nextCount,
          fingerprint: fp,
          message: tier.buildHint(call.name, nextCount),
        });
      }
    }
    return triggered;
  };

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
        toolNames: options.tools.definitions().map((t) => t.name),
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
      ...(options.reasoningEffort
        ? { reasoningEffort: options.reasoningEffort }
        : {}),
      ...(options.maxTokens ? { maxTokens: options.maxTokens } : {}),
      ...(options.purpose ? { purpose: options.purpose } : {}),
      ...(options.promptCacheKey ? { promptCacheKey: options.promptCacheKey } : {}),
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
          turnTotalTokens +=
            event.usage.promptTokens + event.usage.completionTokens;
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

    // 补全未产出 tool 结果的 tool_call_id，防止 Hook 中止后历史消息残留孤立 tool_calls 导致后续 API 400
    const backfillAbortedToolCalls = (answeredIds: Set<string>, reason?: string) => {
      const note = `[已中止] ${reason || "由 Hook 中止，未执行"}`;
      for (const tc of toolCalls) {
        if (answeredIds.has(tc.id)) continue;
        options.messages.push({
          role: "tool",
          toolCallId: tc.id,
          name: tc.name,
          content: note,
        });
      }
    };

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
            backfillAbortedToolCalls(new Set(), preTool.reason);
            yield {
              type: "done",
              steps: step,
              finishReason: preTool.reason || "aborted_by_hook",
              hitMaxSteps: false,
              stopReason: "aborted",
            };
            return;
          }
          if (preTool.blocked) blockedReason = preTool.reason;
        }
        yield { type: "tool_call_start", call };
        prepared.push({ call, blockedReason });
      }

      // 3b. 并发执行所有未拦截的只读工具（主会话耗时工具执行期开启 Prompt Cache 保活）
      const cacheMgrParallel =
        options.purpose === "subagent" ? undefined : getPromptCacheManager(options.client);
      cacheMgrParallel?.setInFlightTool(true);
      let executed: Array<{ call: ToolCall; result: ToolResult; durationMs: number }>;
      try {
        executed = await Promise.all(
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
      } finally {
        cacheMgrParallel?.setInFlightTool(false);
      }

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
          backfillAbortedToolCalls(
            new Set(stepOutcomes.map((o) => o.call.id)),
            abortAfterReason,
          );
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
      if (maxTurnTokens > 0 && turnTotalTokens >= maxTurnTokens) {
      earlyStop = {
        reason: "budget_exceeded",
        detail: `本轮累计消耗 ${turnTotalTokens.toLocaleString()} tokens，已达单轮预算上限 (${maxTurnTokens.toLocaleString()})`,
        steps: step,
      };
      break;
    }

    earlyStop = evaluateStepGuard(step, stepOutcomes);
      if (earlyStop) break;
      const escalations = collectStepEscalations(stepOutcomes);
      for (const esc of escalations) {
        options.messages.push({ role: "user", content: esc.message });
        yield { type: "escalation", ...esc };
      }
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
          backfillAbortedToolCalls(
            new Set(stepOutcomes.map((o) => o.call.id)),
            preTool.reason,
          );
          yield {
            type: "done",
            steps: step,
            finishReason: preTool.reason || "aborted_by_hook",
            hitMaxSteps: false,
            stopReason: "aborted",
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
        const cacheMgrSeq =
          options.purpose === "subagent" ? undefined : getPromptCacheManager(options.client);
        cacheMgrSeq?.setInFlightTool(true);
        try {
          result = await options.tools.execute(call.name, call.arguments, {
            cwd: options.cwd,
            signal: options.signal,
          });
        } finally {
          cacheMgrSeq?.setInFlightTool(false);
        }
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
        backfillAbortedToolCalls(
          new Set(stepOutcomes.map((o) => o.call.id)),
          abortAfterReason,
        );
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

    if (maxTurnTokens > 0 && turnTotalTokens >= maxTurnTokens) {
      earlyStop = {
        reason: "budget_exceeded",
        detail: `本轮累计消耗 ${turnTotalTokens.toLocaleString()} tokens，已达单轮预算上限 (${maxTurnTokens.toLocaleString()})`,
        steps: step,
      };
      break;
    }

    earlyStop = evaluateStepGuard(step, stepOutcomes);
    if (earlyStop) break;
    const escalations = collectStepEscalations(stepOutcomes);
    for (const esc of escalations) {
      options.messages.push({ role: "user", content: esc.message });
      yield { type: "escalation", ...esc };
    }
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
    const wrapUpHint = STOP_REASON_WRAPUP_HINTS[finalStop.reason](
      finalStop.detail,
      maxSteps,
    );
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
      ...(options.maxTokens ? { maxTokens: options.maxTokens } : {}),
      signal: options.signal,
    })) {
      switch (event.type) {
        case "reasoning_delta":
        case "usage":
          yield event;
          break;
        case "text_delta":
          finalText += event.text;
          yield event;
          break;
        case "done":
          lastFinishReason = event.finishReason;
          break;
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
