import { stdout as output } from "node:process";
import type { HookManager } from "../agent/hooks.ts";
import { type AgentStopReason, runAgentLoop } from "../agent/loop.ts";
import type { AgentPattern, PatternEvent } from "../agent/patterns/types.ts";
import type { RouteLane, TraceRecorder } from "../agent/trace.ts";
import { DEFAULT_USER_NAME } from "../config/preferences.ts";
import {
  estimateTokenCostUsd,
  formatUsd,
  type ModelPricing,
} from "../llm/pricing.ts";
import type {
  LLMClient,
  Message,
  ReasoningEffort,
  TokenUsage,
} from "../llm/types.ts";
import { listBackgroundJobs } from "../tools/bg-jobs.ts";
import { getActiveTasks } from "../tools/tasks.ts";
import type { ToolRegistry } from "../tools/types.ts";
import { refreshActiveBottomDock } from "./bottom-dock.ts";
import { renderToolDiffPreview } from "./diff-render.ts";
import { renderTaskListCard, SubagentLiveBoard } from "./live-widgets.ts";
import {
  type CopyBuffer,
  renderMarkdownText,
  StreamingMarkdownRenderer,
} from "./markdown.ts";
import { type AiActivityInfo, formatTokenCompact } from "./status-bar.ts";
import { getActiveTheme } from "./theme.ts";

export const T = () => getActiveTheme();

/** 动态代理到当前活跃主题色，/theme 切换后全量命令输出立即生效 */
export const ANSI = {
  get reset() {
    return getActiveTheme().colors.reset;
  },
  get dim() {
    return getActiveTheme().colors.muted;
  },
  get cyan() {
    return getActiveTheme().colors.primary;
  },
  get green() {
    return getActiveTheme().colors.success;
  },
  get yellow() {
    return getActiveTheme().colors.warning;
  },
  get magenta() {
    return getActiveTheme().colors.tool;
  },
  get red() {
    return getActiveTheme().colors.error;
  },
  get bold() {
    return getActiveTheme().colors.bold;
  },
};

/** 终端展示辅助：人性化格式化耗时（42ms / 1.8s / 1m12s） */
export function formatDurationHuman(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return `${mins}m${String(remSec).padStart(2, "0")}s`;
}

function clipSingleLine(text: string, maxLen = 88): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > maxLen ? `${single.slice(0, maxLen - 1)}…` : single;
}

function asNonEmptyStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function formatReadArgs(obj: Record<string, unknown>): string {
  const path = asNonEmptyStr(obj.path);
  if (!path) return "";
  const start = typeof obj.startLine === "number" ? obj.startLine : typeof obj.offset === "number" ? obj.offset : null;
  const end = typeof obj.endLine === "number" ? obj.endLine : null;
  const limit = typeof obj.limit === "number" ? obj.limit : null;
  if (start !== null && end !== null) return `${path}:${start}-${end}`;
  if (start !== null && limit !== null) return `${path}:${start}+${limit}`;
  if (start !== null) return `${path}:${start}`;
  return path;
}

function formatGrepArgs(obj: Record<string, unknown>): string {
  const pat = asNonEmptyStr(obj.pattern) || asNonEmptyStr(obj.query);
  const scope = asNonEmptyStr(obj.path) || asNonEmptyStr(obj.glob);
  if (!pat) return "";
  return scope ? `"${clipSingleLine(pat, 44)}" in ${scope}` : `"${clipSingleLine(pat, 60)}"`;
}

const TOOL_ARG_FORMATTERS: Record<string, (obj: Record<string, unknown>) => string> = {
  read: formatReadArgs,
  read_file: formatReadArgs,
  batch_read: (obj) => {
    const paths = Array.isArray(obj.paths) ? obj.paths.filter((p) => typeof p === "string") : [];
    if (paths.length === 0) return "";
    const head = paths.slice(0, 2).join(", ");
    return paths.length > 2 ? `${head} (+${paths.length - 2})` : head;
  },
  write: (obj) => asNonEmptyStr(obj.path),
  edit: (obj) => asNonEmptyStr(obj.path),
  bash: (obj) => {
    const cmd = asNonEmptyStr(obj.command);
    return cmd ? `\`${clipSingleLine(cmd, 78)}\`` : "";
  },
  grep: formatGrepArgs,
  glob: (obj) => {
    const pat = asNonEmptyStr(obj.pattern);
    const scope = asNonEmptyStr(obj.path);
    return pat ? (scope ? `${pat} in ${scope}` : pat) : "";
  },
  git_info: (obj) => asNonEmptyStr(obj.action) || asNonEmptyStr(obj.command),
  web_fetch: (obj) => clipSingleLine(asNonEmptyStr(obj.url), 80),
  web_search: (obj) => {
    const q = asNonEmptyStr(obj.query);
    return q ? `"${clipSingleLine(q, 72)}"` : "";
  },
  code_outline: (obj) => asNonEmptyStr(obj.path),
  find_symbol: (obj) => asNonEmptyStr(obj.name) || asNonEmptyStr(obj.query),
  find_references: (obj) => asNonEmptyStr(obj.symbol) || asNonEmptyStr(obj.name),
  memory_search: (obj) => {
    const q = asNonEmptyStr(obj.query);
    return q ? `"${clipSingleLine(q, 68)}"` : "";
  },
  memory_save: (obj) => clipSingleLine(asNonEmptyStr(obj.content), 68),
  run_goal: (obj) =>
    asNonEmptyStr(obj.spec_file) || clipSingleLine(asNonEmptyStr(obj.goal), 68),
  run_workflow: (obj) =>
    asNonEmptyStr(obj.workflow) || asNonEmptyStr(obj.name) || asNonEmptyStr(obj.path),
  subagent_run: (obj) => {
    const agent = asNonEmptyStr(obj.agent) || asNonEmptyStr(obj.name);
    const task = clipSingleLine(asNonEmptyStr(obj.task), 54);
    return agent && task ? `${agent} · ${task}` : agent || task;
  },
};

/** 终端展示辅助：把工具参数压缩为语义化可读的一行摘要（支持按 toolName 智能提炼） */
export function formatToolArgsPreview(rawArgs: string, toolName?: string): string {
  if (toolName) {
    try {
      const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const fmt = TOOL_ARG_FORMATTERS[toolName];
        const semantic = fmt?.(parsed);
        if (semantic) return clipSingleLine(semantic, 92);
        // 未知工具的轻量通用提炼：优先取 path / query / name / url 等常见键
        const fallbackKey = ["path", "file", "command", "query", "url", "name", "action"].find(
          (k) => typeof parsed[k] === "string" && (parsed[k] as string).trim().length > 0,
        );
        if (fallbackKey) {
          return clipSingleLine(String(parsed[fallbackKey]), 92);
        }
      }
    } catch {
      // 非 JSON 参数回退原文压缩
    }
  }
  const singleLine = rawArgs.replace(/\s+/g, " ").trim();
  return singleLine.length > 100
    ? `${singleLine.slice(0, 100)}...`
    : singleLine;
}

/** 终端展示辅助：把工具输出折叠为前 2 行预览 */
export function formatToolOutputPreview(text: string): string {
  const lines = text.split(/\r?\n/);
  const preview = lines.slice(0, 2).join(" | ");
  const clipped =
    preview.length > 120 ? `${preview.slice(0, 120)}...` : preview;
  return lines.length > 2 ? `${clipped} (共 ${lines.length} 行)` : clipped;
}

/**
 * 恢复历史会话或切换分支时，在终端回放当前活跃分支的对话内容，让用户一眼接上上次进度
 */
export function printSessionReplay(
  messages: Message[],
  copyBuffer?: CopyBuffer,
  maxMessages = 20,
  userName = DEFAULT_USER_NAME,
): void {
  const history = messages.filter((m) => m.role !== "system");
  if (history.length === 0) return;

  const omitted = Math.max(0, history.length - maxMessages);
  const shown = history.slice(-maxMessages);
  const headerExtra =
    omitted > 0
      ? `（共 ${history.length} 条，省略更早 ${omitted} 条）`
      : `（共 ${history.length} 条）`;

  const { colors: c, icons } = T();
  const displayUser = userName.trim() || DEFAULT_USER_NAME;
  console.log(`${c.muted}──── 历史对话回放 ${headerExtra} ────${c.reset}`);
  for (const m of shown) {
    if (m.role === "user") {
      console.log(`${c.user}${icons.user} ${displayUser}${c.reset} ${m.content}`);
    } else if (m.role === "assistant") {
      if (m.content.trim()) {
        console.log(
          `${c.assistant}${c.bold}${icons.assistant} ForkAgent${c.reset}\n${renderMarkdownText(m.content, copyBuffer)}`,
        );
      }
      if (m.toolCalls && m.toolCalls.length > 0) {
        for (const call of m.toolCalls) {
          console.log(
            `${c.tool}${icons.tool} ${call.name}${c.reset} ${c.muted}${formatToolArgsPreview(call.arguments, call.name)}${c.reset}`,
          );
        }
      }
    } else if (m.role === "tool") {
      console.log(
        `  ${c.muted}↳ [${m.name}] ${formatToolOutputPreview(m.content)}${c.reset}`,
      );
    }
  }
  console.log(`${c.muted}──── 以上为历史内容，可继续对话 ────${c.reset}\n`);
}

/**
 * 订阅 AgentLoop 事件流并渲染到终端（同时服务于 REPL 和 -p 单次执行模式）
 */
export async function runAgentTurn(options: {
  client: LLMClient;
  model: string;
  messages: Message[];
  tools: ToolRegistry;
  cwd: string;
  maxSteps: number;
  /** 单轮累计 Token 预算硬顶（0 表示不限） */
  maxTurnTokens?: number;
  /** 推理深度档位（快车道 none，慢车道 high） */
  reasoningEffort?: ReasoningEffort;
  /** 当前轮路由车道标记（仅用于元数据展示） */
  lane?: RouteLane;
  /** 自定义模型单价表（用于元数据费用估算） */
  pricingOverrides?: Record<string, ModelPricing>;
  copyBuffer?: CopyBuffer;
  hooks?: HookManager;
  signal?: AbortSignal;
  showMeta?: boolean;
  /** 可选执行范式：未传入时默认使用 ReAct (runAgentLoop) */
  pattern?: AgentPattern;
  fastModel?: string;
  patternArgs?: string;
  /** 可选：将 AI 实时过程状态同步到底部融合状态栏（传入时自动接管原行内 Spinner） */
  onActivityChange?: (activity: AiActivityInfo | null) => void;
  /**
   * 可选：每步 usage 事件后回传**最近一步**的真实窗口占用 Token 与单步输入/输出 Token（供底栏实时刷新上下文与 Token 统计）。
   * 每步的 prompt_tokens 本身已包含 system+全部历史+工具 schema，跨步累加会虚高数倍。
   */
  onUsageUpdate?: (windowTokens: number, usage?: TokenUsage) => void;
  /** 可选：外部已封装好的事件流（如 executeRoutedTurnStream，传入时由上游负责 trace 记账） */
  eventStream?: AsyncGenerator<PatternEvent>;
  /** 可选：旁路结构化事件 Trace 记录器（写入 .forkagent/traces/<session>.jsonl） */
  trace?: TraceRecorder;
}): Promise<{
  steps: number;
  toolCalls: number;
  promptTokens: number;
  completionTokens: number;
  cachedInputTokens: number;
  /** 本轮最近一步 API 真实回传的输入 Token */
  lastPromptTokens: number;
  /** 本轮最近一步 API 真实回传的输出 Token */
  lastCompletionTokens: number;
  /** 本轮最近一步 API 真实回传的窗口占用（prompt+completion），无 usage 事件时为 0 */
  lastWindowTokens: number;
  durationMs: number;
  hadToolError: boolean;
  /** 本轮最后一段模型文本（供快车道升档判定） */
  assistantText: string;
  /** 本轮估算费用（USD） */
  estimatedCostUsd: number;
  finishReason?: string | null;
  stopReason?: AgentStopReason;
}> {
  let inReasoning = false;
  let reasoningStartMs = 0;
  let wroteTextInStep = false;
  let totalPrompt = 0;
  let totalCompletion = 0;
  let totalCachedInput = 0;
  let totalCacheCreationInput = 0;
  let hasUsage = false;
  let lastPromptTokens = 0;
  let lastCompletionTokens = 0;
  let lastWindowTokens = 0;
  let steps = 0;
  const pendingToolDiffs = new Map<string, string>();
  const activeSubagentBoards = new Map<string, SubagentLiveBoard>();
  let toolCalls = 0;
  let hadToolError = false;
  let assistantText = "";
  let finishReason: string | null = null;
  let stopReason: AgentStopReason | undefined;
  let mdRenderer: StreamingMarkdownRenderer | null = null;

  const turnStart = performance.now();
  let ttftMs: number | null = null;
  const markFirstByte = () => {
    if (ttftMs === null) {
      ttftMs = Math.round(performance.now() - turnStart);
    }
  };

  const useExternalActivity = Boolean(options.onActivityChange);
  let lastActivityLabel = "";
  const emitActivity = (label: string) => {
    if (!options.onActivityChange || label === lastActivityLabel) return;
    lastActivityLabel = label;
    options.onActivityChange({ label, startedAt: turnStart });
  };

  // 非固定底栏模式（如 -p 单次执行或极矮终端）下回退为轻盈的行内实时等待动画
  const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let spinnerTimer: ReturnType<typeof setInterval> | null = null;
  let spinnerActive = false;
  let spinnerFrame = 0;
  let spinnerStart = 0;

  const startSpinner = (label = "思考中...") => {
    if (useExternalActivity || !output.isTTY || spinnerTimer) return;
    spinnerStart = performance.now();
    spinnerFrame = 0;
    spinnerActive = true;
    const renderFrame = () => {
      const elapsed = ((performance.now() - spinnerStart) / 1000).toFixed(1);
      const frame = SPINNER_FRAMES[spinnerFrame++ % SPINNER_FRAMES.length]!;
      const c = T().colors;
      output.write(`\r\x1b[2K${c.muted}${frame} ${label} ${elapsed}s${c.reset}`);
    };
    renderFrame();
    spinnerTimer = setInterval(renderFrame, 80);
  };

  const stopSpinner = () => {
    if (spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = null;
    }
    if (spinnerActive) {
      spinnerActive = false;
      output.write("\r\x1b[2K");
    }
  };

  // 实时追踪当前正在并行执行的所有工具及各自耗时、最新输出行
  const inFlightTools = new Map<
    string,
    { name: string; startedAt: number; lastLine?: string }
  >();
  let toolTicker: ReturnType<typeof setInterval> | null = null;

  const formatInFlightLabel = (): string => {
    const now = performance.now();
    const entries = [...inFlightTools.values()];
    if (entries.length === 0) return "";
    if (entries.length === 1) {
      const e = entries[0]!;
      const sec = ((now - e.startedAt) / 1000).toFixed(1);
      const tail = e.lastLine ? ` · ${e.lastLine.slice(0, 48)}` : "";
      return `工具 ${e.name} (${sec}s${tail})`;
    }
    const items = entries
      .slice(0, 4)
      .map((e) => `${e.name} ${((now - e.startedAt) / 1000).toFixed(1)}s`)
      .join(" | ");
    const more = entries.length > 4 ? ` +${entries.length - 4}` : "";
    return `并行 ${entries.length} 项: ${items}${more}`;
  };

  const refreshInFlightDisplay = () => {
    const label = formatInFlightLabel();
    if (!label) return;
    emitActivity(label);
    // 有活跃多行 Subagent 看板时跳过行内 spinner，避免破坏 \x1b[NA 游标定位导致叠影刷屏
    if (!useExternalActivity && output.isTTY && activeSubagentBoards.size === 0) {
      const frame = SPINNER_FRAMES[spinnerFrame++ % SPINNER_FRAMES.length]!;
      const c = T().colors;
      spinnerActive = true;
      output.write(`\r\x1b[2K${c.muted}${frame} ${label}${c.reset}`);
    }
  };

  const stopToolTicker = () => {
    if (toolTicker) {
      clearInterval(toolTicker);
      toolTicker = null;
    }
    stopSpinner();
  };

  const startToolTickerIfNeeded = () => {
    refreshInFlightDisplay();
    if (!toolTicker && inFlightTools.size > 0) {
      toolTicker = setInterval(refreshInFlightDisplay, 500);
    }
  };

  const flushMarkdownIfOpen = () => {
    if (mdRenderer) {
      mdRenderer.flush();
      mdRenderer = null;
    }
  };

  let reasoningChars = 0;
  let lastStreamActivityMs = 0;
  const formatStreamSize = (chars: number): string =>
    chars >= 1024 ? `${(chars / 1024).toFixed(1)}KB` : `${chars}B`;

  const closeReasoningBlock = (extraNewline = false) => {
    if (!inReasoning) return;
    inReasoning = false;
    const elapsed = formatDurationHuman(Math.max(0, performance.now() - reasoningStartMs));
    const sizeStr = reasoningChars > 0 ? ` · ${formatStreamSize(reasoningChars)}` : "";
    reasoningChars = 0;
    output.write(`${ANSI.reset}\n${ANSI.dim}┆ 思考完成 · ${elapsed}${sizeStr}${ANSI.reset}${extraNewline ? "\n\n" : "\n"}`);
  };

  try {
    emitActivity("思考中");
    const externalStream = Boolean(options.eventStream);
    const eventStream =
      options.eventStream ??
      (options.pattern ? options.pattern.run(options) : runAgentLoop(options));
    for await (const event of eventStream) {
      if (!externalStream) {
        options.trace?.recordEvent(event);
      }
      switch (event.type) {
        case "pattern_phase": {
          stopSpinner();
          emitActivity(`[${event.pattern}] ${event.phase}`);
          closeReasoningBlock(false);
          if (wroteTextInStep) {
            flushMarkdownIfOpen();
            wroteTextInStep = false;
          }
          const c = T().colors;
          const detailStr = event.detail ? ` ${c.muted}${event.detail}${c.reset}` : "";
          output.write(
            `${c.primary}▸ [${event.pattern}] ${event.phase}${c.reset}${detailStr}\n`,
          );
          break;
        }

        case "step_start":
          flushMarkdownIfOpen();
          wroteTextInStep = false;
          emitActivity(event.step === 1 ? "思考中" : `第 ${event.step} 步推理`);
          startSpinner(event.step === 1 ? "思考中..." : `第 ${event.step} 步推理中...`);
          break;

        case "reasoning_delta":
          stopSpinner();
          markFirstByte();
          if (!inReasoning) {
            inReasoning = true;
            reasoningStartMs = performance.now();
            reasoningChars = 0;
            output.write(`${ANSI.dim}┆ 思考\n┆ `);
          }
          reasoningChars += event.text.length;
          if (performance.now() - lastStreamActivityMs >= 250) {
            lastStreamActivityMs = performance.now();
            const rSec = Math.max(0, Math.floor((lastStreamActivityMs - reasoningStartMs) / 1000));
            emitActivity(`深度思考中 ${rSec}s · ${formatStreamSize(reasoningChars)}`);
          }
          output.write(event.text.replace(/\n/g, `\n${ANSI.dim}┆ `));
          break;

        case "text_delta":
          stopSpinner();
          emitActivity("生成回复中");
          markFirstByte();
          assistantText += event.text;
          closeReasoningBlock(true);
          if (!wroteTextInStep) {
            wroteTextInStep = true;
            const { colors: c, icons } = T();
            output.write(`${c.assistant}${c.bold}${icons.assistant} ForkAgent${c.reset}\n`);
            mdRenderer = new StreamingMarkdownRenderer(
              (chunk) => output.write(chunk),
              options.copyBuffer,
            );
          }
          mdRenderer!.push(event.text);
          break;

        case "tool_call_start":
          stopSpinner();
          markFirstByte();
          closeReasoningBlock(false);
          if (wroteTextInStep) {
            flushMarkdownIfOpen();
            wroteTextInStep = false;
          }
          if (event.call.name !== "update_tasks") {
            output.write(
              `${ANSI.magenta}${T().icons.tool} ${ANSI.bold}${event.call.name}${ANSI.reset} ${ANSI.dim}${formatToolArgsPreview(event.call.arguments, event.call.name)}${ANSI.reset}\n`,
            );
          }
          inFlightTools.set(event.call.id, {
            name: event.call.name,
            startedAt: performance.now(),
          });
          startToolTickerIfNeeded();
          const preDiff = renderToolDiffPreview(
            event.call.name,
            event.call.arguments,
            { cwd: options.cwd, maxLines: 24 },
          );
          if (preDiff) pendingToolDiffs.set(event.call.id, preDiff);
          break;

        case "tool_progress": {
          if (event.lanes && event.lanes.length > 0) {
            stopSpinner();
            let board = activeSubagentBoards.get(event.callId);
            if (!board) {
              board = new SubagentLiveBoard(output);
              activeSubagentBoards.set(event.callId, board);
            }
            board.update(event.lanes);
          }
          const entry = inFlightTools.get(event.callId);
          if (entry) {
            if (event.lastLine) entry.lastLine = event.lastLine;
            refreshInFlightDisplay();
          } else if (event.name && event.lastLine) {
            emitActivity(`${event.name} ${event.lastLine}`);
          }
          break;
        }

        case "tool_call_end": {
          stopSpinner();
          const board = activeSubagentBoards.get(event.call.id);
          if (board) {
            board.finalize();
            activeSubagentBoards.delete(event.call.id);
          }
          inFlightTools.delete(event.call.id);
          toolCalls++;
          if (inFlightTools.size === 0) {
            stopToolTicker();
            emitActivity("整理工具结果");
          } else {
            refreshInFlightDisplay();
          }
          if (event.result.isError) hadToolError = true;
          const durStr = formatDurationHuman(event.durationMs);
          const isRejected =
            event.result.isError &&
            /^\[(?:权限规则拒绝|Plan 只读模式|用户已拒绝|用户选择跳过|用户已结束|Ask 审批模式|安全护栏|高危命令拦截)\]/.test(
              event.result.output.trim(),
            );
          if (event.call.name === "update_tasks" && !event.result.isError) {
            const card = renderTaskListCard(getActiveTasks(), {
              maxCols: Math.min(74, (output.columns || 80) - 2),
            });
            if (card) output.write(`${card}\n`);
            refreshActiveBottomDock();
            break;
          }
          if (isRejected) {
            output.write(
              `  ${ANSI.red}╰ ⛔ 拦截${ANSI.reset} ${ANSI.dim}${durStr}${ANSI.reset} ${ANSI.red}${event.result.output.trim()}${ANSI.reset}\n`,
            );
          } else {
            const badge = event.result.isError
              ? `${ANSI.red}╰ ✗${ANSI.reset}`
              : `${ANSI.green}╰ ✓${ANSI.reset}`;
            const preview = formatToolOutputPreview(event.result.output);
            output.write(
              `  ${badge} ${ANSI.dim}${durStr} · ${preview}${ANSI.reset}\n`,
            );
          }
          const diffBlock = pendingToolDiffs.get(event.call.id);
          pendingToolDiffs.delete(event.call.id);
          if (diffBlock && !event.result.isError) {
            output.write(`${diffBlock}\n`);
          }
          break;
        }

        case "escalation": {
          stopSpinner();
          emitActivity(`升维反思 L${event.level}`);
          output.write(
            `${ANSI.yellow}⚡ [同错升维 L${event.level}] 工具 ${event.tool} 连续 ${event.count} 次同类报错，已注入根因诊断/换路指令${ANSI.reset}\n`,
          );
          break;
        }

        case "tool_retry": {
          stopSpinner();
          emitActivity(`重试 ${event.toolName} (${event.attempt}/${event.maxRetries})`);
          const reconnTag = event.reconnected ? " · 已重连" : "";
          output.write(
            `${ANSI.yellow}↻ [工具重试] ${event.toolName} (${event.errorClass}${reconnTag}) 第 ${event.attempt}/${event.maxRetries} 次，退避 ${event.delayMs}ms${ANSI.reset}\n`,
          );
          break;
        }

        case "bg_task_done": {
          stopSpinner();
          const ok = event.item.status === "done";
          const color = ok ? ANSI.green : ANSI.yellow;
          const icon = ok ? "✓" : "✗";
          output.write(
            `${color}🔔 [后台完成 ${icon}] ${event.item.kind}:${event.item.id} — ${event.item.label}${ANSI.reset}\n`,
          );
          break;
        }

        case "usage":
          hasUsage = true;
          totalPrompt += event.usage.promptTokens;
          totalCompletion += event.usage.completionTokens;
          totalCachedInput += event.usage.cachedInputTokens ?? 0;
          totalCacheCreationInput += event.usage.cacheCreationInputTokens ?? 0;
          lastPromptTokens = event.usage.promptTokens;
          lastCompletionTokens = event.usage.completionTokens;
          // 底栏实时窗口占用 = 最近一步 prompt+completion（不跨步累加，否则多步 Tool Loop 会虚高数倍）
          lastWindowTokens =
            event.usage.promptTokens + event.usage.completionTokens;
          options.onUsageUpdate?.(lastWindowTokens, event.usage);
          break;

        case "done":
          stopSpinner();
          options.onActivityChange?.(null);
          finishReason = event.finishReason;
          stopReason = event.stopReason;
          steps = event.steps;
          if (inReasoning) {
            closeReasoningBlock(false);
          }
          if (wroteTextInStep) {
            flushMarkdownIfOpen();
          }
          if (event.hitMaxSteps) {
            const stopHintTable: Record<
              Exclude<AgentStopReason, "completed" | "aborted">,
              string
            > = {
              doom_loop: `检测到重复调用死循环（${event.stopDetail ?? "相同工具重复触发"}），本轮提前收尾。`,
              error_loop: `检测到同参同错循环（${event.stopDetail ?? "连续同参报错"}），已降级停止；可换策略、输入 /goal 持续验证或人工确认后继续。`,
              error_streak: `检测到连续工具报错（${event.stopDetail ?? "连续报错达到阈值"}），本轮提前收尾。`,
              no_progress: `检测到连续无进展空转（${event.stopDetail ?? "未产生新信息或写入"}），本轮提前收尾。`,
              budget_exceeded: `${event.stopDetail ?? "已达单轮 Token 预算上限"}，已输出阶段性结果并收尾。`,
              max_steps: (() => {
                const base = `${event.stopDetail ?? `已达到单轮最大步数硬顶 (${options.maxSteps})`}，本轮提前结束；可直接回复「继续」续跑收尾，或用 /goal 开启多轮自动验收。`;
                const runningJobs = listBackgroundJobs()
                  .filter((j) => j.status === "running")
                  .map((j) => j.id);
                return runningJobs.length > 0
                  ? `${base}（后台任务仍在运行: ${runningJobs.join(", ")}，下轮将自动汇总）`
                  : base;
              })(),
            };
            const stopKey =
              event.stopReason && event.stopReason in stopHintTable
                ? (event.stopReason as keyof typeof stopHintTable)
                : "max_steps";
            output.write(
              `${ANSI.yellow}▲ ${stopHintTable[stopKey]}${ANSI.reset}\n`,
            );
          }
          if (options.showMeta) {
            const totalHuman = formatDurationHuman(performance.now() - turnStart);
            const parts: string[] = [];
            if (options.lane) {
              parts.push(options.lane === "fast" ? "⚡快车道" : "慢车道");
            }
            parts.push(`${event.steps} 步`);
            if (ttftMs !== null) {
              parts.push(`首字 ${formatDurationHuman(ttftMs)}`);
            }
            parts.push(`共 ${totalHuman}`);
            if (hasUsage) {
              const costUsd = estimateTokenCostUsd(
                options.model,
                totalPrompt,
                totalCompletion,
                options.pricingOverrides,
                {
                  cachedInputTokens: totalCachedInput,
                  cacheCreationInputTokens: totalCacheCreationInput,
                },
              );
              const cachePct =
                totalPrompt > 0 && totalCachedInput > 0
                  ? ` · 缓存 ${Math.round((totalCachedInput / totalPrompt) * 100)}%`
                  : "";
              parts.push(
                `${formatTokenCompact(totalPrompt)}→${formatTokenCompact(totalCompletion)} tok${cachePct}`,
              );
              if (costUsd > 0) {
                parts.push(formatUsd(costUsd));
              }
            }
            output.write(
              `${ANSI.dim}─ ${parts.join(" · ")}${ANSI.reset}\n`,
            );
          }
          break;
      }
    }
  } finally {
    stopToolTicker();
    options.onActivityChange?.(null);
  }

  const estimatedCostUsd = estimateTokenCostUsd(
    options.model,
    totalPrompt,
    totalCompletion,
    options.pricingOverrides,
    {
      cachedInputTokens: totalCachedInput,
      cacheCreationInputTokens: totalCacheCreationInput,
    },
  );

  return {
    steps,
    toolCalls,
    promptTokens: totalPrompt,
    completionTokens: totalCompletion,
    cachedInputTokens: totalCachedInput,
    lastPromptTokens,
    lastCompletionTokens,
    lastWindowTokens,
    durationMs: Math.round(performance.now() - turnStart),
    hadToolError,
    assistantText,
    estimatedCostUsd,
    finishReason,
    stopReason,
  };
}
