import { getPromptCacheManager } from "../llm/prompt-cache.ts";
import type {
  LLMClient,
  Message,
  ReasoningEffort,
  TokenUsage,
  ToolCall,
} from "../llm/types.ts";
import { getDlpService } from "../security/service.ts";
import { tryParseToolArgsObject, type ToolRegistry, type ToolResult } from "../tools/types.ts";
import type { HookManager } from "./hooks.ts";
import { isOutboundToolCall } from "./outbound-dlp.ts";
import { isReadOnlyBashCommand } from "./permission.ts";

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
const DEFAULT_MAX_PARALLEL_TOOLS = 6;
const DEFAULT_DOOM_LOOP_THRESHOLD = 3;
const DEFAULT_MAX_ERROR_STREAK = 5;
const DEFAULT_MAX_NO_PROGRESS_STEPS = 6;
const DEFAULT_SAME_ERROR_ESCALATE_THRESHOLD = 2;
const DOOM_LOOP_WINDOW = 12;

export interface ToolCallWave {
  readOnly: boolean;
  /** true 表示波次内所有调用虽含写操作但文件路径互不相交，可安全并发执行 */
  parallelSafe?: boolean;
  calls: ToolCall[];
}

const FILE_SCOPED_TOOLS = new Set(["read", "write", "edit", "batch_read"]);

function normalizeWavePath(raw: string): string {
  return raw.trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\.\//, "");
}

/**
 * 提取文件级工具的目标路径集合；返回 null 表示该工具具备全局作用域（如 bash/grep/未知自定义工具），需走屏障隔离。
 */
function extractCallFilePaths(call: ToolCall): Set<string> | null {
  if (!FILE_SCOPED_TOOLS.has(call.name)) return null;
  const parsed = tryParseToolArgsObject(call.arguments);
  if (!parsed) return null;
  const out = new Set<string>();
  const single =
    typeof parsed.path === "string"
      ? parsed.path
      : typeof parsed.file_path === "string"
        ? parsed.file_path
        : "";
  if (single.trim()) {
    out.add(normalizeWavePath(single));
  }
  if (Array.isArray(parsed.paths)) {
    for (const item of parsed.paths) {
      if (typeof item === "string" && item.trim()) out.add(normalizeWavePath(item));
    }
  }
  if (Array.isArray(parsed.files)) {
    for (const item of parsed.files) {
      if (item && typeof item === "object" && typeof (item as { path?: unknown }).path === "string") {
        const fp = (item as { path: string }).path;
        if (fp.trim()) out.add(normalizeWavePath(fp));
      }
    }
  }
  return out.size > 0 ? out : null;
}

function hasPathOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const p of a) {
    if (b.has(p)) return true;
  }
  return false;
}

/**
 * 判定单次工具调用是否具备无副作用只读语义：
 * - 工具本身显式声明 `readOnly: true`（如 read / grep / glob / lsp_*）；
 * - 或 `bash` 工具且其命令通过 `isReadOnlyBashCommand` 白名单无副作用校验（如 `git status` / `git diff` / `rg`）。
 */
export function isToolCallReadOnly(
  call: ToolCall,
  tools: ToolRegistry,
): boolean {
  const tool = tools.get(call.name);
  if (tool?.readOnly) return true;
  if (call.name === "bash") {
    const parsed = tryParseToolArgsObject(call.arguments);
    return Boolean(
      parsed &&
        typeof parsed.command === "string" &&
        isReadOnlyBashCommand(parsed.command),
    );
  }
  return false;
}

/**
 * 路径感知波次屏障调度切分（Path-Aware Wave-Barrier Partitioning）：
 * - 连续只读调用合并为同一并发波次（Read-Only Wave）；
 * - 带明确文件路径的读写调用（read/write/edit/batch_read）若与当前波次已有文件路径完全无交集，
 *   可安全合并为 `parallelSafe: true` 并发波次（如同时编辑互不相关的 a.ts 与 b.ts，或读 a.ts 同时写 b.ts）；
 * - 存在同路径冲突，或遇到全局作用域写工具（如非只读 bash / 未知写工具），严格切分独立屏障波次保因果序。
 */
export function partitionToolCallWaves(
  calls: ToolCall[],
  tools: ToolRegistry,
): ToolCallWave[] {
  const waves: Array<{
    wave: ToolCallWave;
    /** 当前波次内所有调用是否均具备明确文件路径；null 表示包含全局作用域工具 */
    scopedPaths: Set<string> | null;
    hasWrite: boolean;
  }> = [];

  for (const call of calls) {
    const ro = isToolCallReadOnly(call, tools);
    const callPaths = extractCallFilePaths(call);
    const prev = waves[waves.length - 1];

    // 1. 连续纯只读波次：无条件合并
    if (ro && prev && prev.wave.readOnly && !prev.hasWrite) {
      prev.wave.calls.push(call);
      if (prev.scopedPaths && callPaths) {
        for (const p of callPaths) prev.scopedPaths.add(p);
      } else {
        prev.scopedPaths = null;
      }
      continue;
    }

    // 2. 路径级无冲突并发：双方均有明确文件路径且完全不相交（如 read A + edit B 或 edit A + edit B）
    if (
      prev &&
      prev.scopedPaths !== null &&
      callPaths !== null &&
      !hasPathOverlap(prev.scopedPaths, callPaths)
    ) {
      prev.wave.calls.push(call);
      prev.wave.readOnly = prev.wave.readOnly && ro;
      prev.wave.parallelSafe = true;
      prev.hasWrite = prev.hasWrite || !ro;
      for (const p of callPaths) prev.scopedPaths.add(p);
      continue;
    }

    // 3. 否则开启新波次（有冲突或全局屏障）
    waves.push({
      wave: {
        readOnly: ro,
        ...(ro ? { parallelSafe: true } : {}),
        calls: [call],
      },
      scopedPaths: callPaths ? new Set(callPaths) : null,
      hasWrite: !ro,
    });
  }

  return waves.map((w) => w.wave);
}

async function runWithBoundedConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length <= 1 || concurrency <= 1) {
    const serial: R[] = [];
    for (const item of items) {
      serial.push(await worker(item));
    }
    return serial;
  }
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const laneCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: laneCount }, async () => {
      while (nextIdx < items.length) {
        const cur = nextIdx++;
        results[cur] = await worker(items[cur]!);
      }
    }),
  );
  return results;
}

function canonicalizeJson(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalizeJson);
  if (val && typeof val === "object") {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(val as Record<string, unknown>).sort()) {
      sorted[k] = canonicalizeJson((val as Record<string, unknown>)[k]);
    }
    return sorted;
  }
  return val;
}

/**
 * 归一化工具参数 JSON（递归按 key 排序），防止仅因字段顺序或空白差异逃逸 doom_loop 死循环检测。
 */
export function canonicalizeToolArguments(rawArgs: string): string {
  const parsed = tryParseToolArgsObject(rawArgs);
  if (!parsed) return rawArgs.trim();
  try {
    return JSON.stringify(canonicalizeJson(parsed));
  } catch {
    return rawArgs.trim();
  }
}

/**
 * 提取抗动态耗时/时间戳干扰的输出指纹（用于 no_progress 信息增益检测）：
 * 剥离 ANSI 码、时间戳、毫秒/秒耗时与 UUID，避免 `bun test` 反复报同一错但耗时微变逃逸空转检测。
 */
export function extractOutputProgressFingerprint(
  toolName: string,
  trimmedOut: string,
): string {
  const normalized = trimmedOut
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/g, "<dur>")
    .replace(/\s+/g, " ")
    .trim();
  const head = normalized.slice(0, 256);
  const tail = normalized.length > 256 ? normalized.slice(-256) : "";
  return `${toolName}::${head}::${tail}::${normalized.length}`;
}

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
  /** 单波次只读工具最大并发度（默认 6，防止单步扇出过多句柄/子进程风暴） */
  maxParallelTools?: number;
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
  const maxParallelTools = Math.max(
    1,
    options.maxParallelTools ?? DEFAULT_MAX_PARALLEL_TOOLS,
  );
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
    // 1. 重复调用检测（doom_loop）：规范化后的 tool + args 在近窗内出现 >= 阈值（覆盖 A-A-A、A-B-A-B 与 JSON 键乱序变体）
    if (doomLoopThreshold > 0) {
      for (const { call } of stepOutcomes) {
        const sig = `${call.name}::${canonicalizeToolArguments(call.arguments)}`;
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
        const outFp = extractOutputProgressFingerprint(call.name, trimmedOut);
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

    // 3. 波次屏障工具执行：连续只读波次有界并发提速，写操作独占屏障严格保序
    const waves = partitionToolCallWaves(toolCalls, options.tools);
    const stepOutcomes: Array<{ call: ToolCall; result: ToolResult }> = [];
    const cacheMgr =
      options.purpose === "subagent"
        ? undefined
        : getPromptCacheManager(options.client);

    for (const wave of waves) {
      // 3a. 当前波次依次经过 beforeTool Hook（保持安全护栏与 /debug 单步断点确定性顺序）
      const prepared: Array<{ call: ToolCall; blockedReason?: string }> = [];
      for (const call of wave.calls) {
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
          if (preTool.blocked) blockedReason = preTool.reason;
        }
        yield { type: "tool_call_start", call };
        prepared.push({ call, blockedReason });
      }

      // 3b. 执行当前波次（只读或路径无冲突波次按 maxParallelTools 有界并发；冲突/全局写屏障单元素串行）
      const waveConcurrency = wave.readOnly || wave.parallelSafe ? maxParallelTools : 1;
      cacheMgr?.setInFlightTool(true);
      let executed: Array<{
        call: ToolCall;
        result: ToolResult;
        durationMs: number;
      }>;
      try {
        executed = await runWithBoundedConcurrency(
          prepared,
          waveConcurrency,
          async ({ call, blockedReason }) => {
            const startTime = performance.now();
            const execArgs =
              !blockedReason && !isOutboundToolCall(call)
                ? getDlpService().detokenizeForLocalTool(call.arguments, call.name)
                : call.arguments;
            const result: ToolResult = blockedReason
              ? { output: blockedReason, isError: true }
              : await options.tools.execute(call.name, execArgs, {
                  cwd: options.cwd,
                  signal: options.signal,
                });
            return {
              call,
              result,
              durationMs: Math.round(performance.now() - startTime),
            };
          },
        );
      } finally {
        cacheMgr?.setInFlightTool(false);
      }

      // 3c. 按原始调用顺序运行 afterTool Hook、追加消息并发射 tool_call_end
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
      purpose: options.purpose === "subagent" ? "subagent" : "wrapup",
      cacheTtl: "off",
      ...(options.promptCacheKey ? { promptCacheKey: options.promptCacheKey } : {}),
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
