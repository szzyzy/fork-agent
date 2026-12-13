import { stdout as output } from "node:process";
import type { HookManager } from "../agent/hooks.ts";
import { runAgentLoop } from "../agent/loop.ts";
import type { AgentPattern } from "../agent/patterns/types.ts";
import type { TraceRecorder } from "../agent/trace.ts";
import { DEFAULT_USER_NAME } from "../config/preferences.ts";
import type { LLMClient, Message } from "../llm/types.ts";
import type { ToolRegistry } from "../tools/types.ts";
import {
  type CopyBuffer,
  renderMarkdownText,
  StreamingMarkdownRenderer,
} from "./markdown.ts";
import type { AiActivityInfo } from "./status-bar.ts";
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

/** 终端展示辅助：把工具参数压缩为可读的一行摘要 */
export function formatToolArgsPreview(rawArgs: string): string {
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
            `${c.tool}${icons.tool} [${call.name}]${c.reset} ${c.muted}${formatToolArgsPreview(call.arguments)}${c.reset}`,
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
   * 可选：每步 usage 事件后回传**最近一步**的真实窗口占用 Token（供底栏执行期间实时刷新上下文进度条）。
   * 每步的 prompt_tokens 本身已包含 system+全部历史+工具 schema，跨步累加会虚高数倍。
   */
  onUsageUpdate?: (windowTokens: number) => void;
  /** 可选：旁路结构化事件 Trace 记录器（写入 .forkagent/traces/<session>.jsonl） */
  trace?: TraceRecorder;
}): Promise<{
  steps: number;
  toolCalls: number;
  promptTokens: number;
  completionTokens: number;
  /** 本轮最近一步 API 真实回传的窗口占用（prompt+completion），无 usage 事件时为 0 */
  lastWindowTokens: number;
  durationMs: number;
  hadToolError: boolean;
}> {
  let inReasoning = false;
  let wroteTextInStep = false;
  let totalPrompt = 0;
  let totalCompletion = 0;
  let hasUsage = false;
  let lastWindowTokens = 0;
  let steps = 0;
  let toolCalls = 0;
  let hadToolError = false;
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

  const flushMarkdownIfOpen = () => {
    if (mdRenderer) {
      mdRenderer.flush();
      mdRenderer = null;
    }
  };

  try {
    emitActivity("思考中");
    const eventStream = options.pattern
      ? options.pattern.run(options)
      : runAgentLoop(options);
    for await (const event of eventStream) {
      options.trace?.recordEvent(event);
      switch (event.type) {
        case "pattern_phase": {
          stopSpinner();
          emitActivity(`[${event.pattern}] ${event.phase}`);
          if (inReasoning) {
            inReasoning = false;
            output.write(`${ANSI.reset}\n`);
          }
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
          emitActivity("深度思考中");
          markFirstByte();
          if (!inReasoning) {
            inReasoning = true;
            output.write(`${ANSI.dim}[思考] `);
          }
          output.write(event.text);
          break;

        case "text_delta":
          stopSpinner();
          emitActivity("生成回复中");
          markFirstByte();
          if (inReasoning) {
            inReasoning = false;
            output.write(`${ANSI.reset}\n\n`);
          }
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
          emitActivity(`工具 [${event.call.name}]`);
          markFirstByte();
          if (inReasoning) {
            inReasoning = false;
            output.write(`${ANSI.reset}\n`);
          }
          if (wroteTextInStep) {
            flushMarkdownIfOpen();
            wroteTextInStep = false;
          }
          output.write(
            `${ANSI.magenta}${T().icons.tool} [${event.call.name}]${ANSI.reset} ${ANSI.dim}${formatToolArgsPreview(event.call.arguments)}${ANSI.reset}\n`,
          );
          break;

        case "tool_call_end": {
          toolCalls++;
          emitActivity("整理工具结果");
          if (event.result.isError) hadToolError = true;
          const badge = event.result.isError
            ? `${ANSI.red}✗${ANSI.reset}`
            : `${ANSI.green}✓${ANSI.reset}`;
          const preview = formatToolOutputPreview(event.result.output);
          output.write(
            `  ${badge} ${ANSI.dim}(${event.durationMs}ms) ${preview}${ANSI.reset}\n`,
          );
          break;
        }

        case "usage":
          hasUsage = true;
          totalPrompt += event.usage.promptTokens;
          totalCompletion += event.usage.completionTokens;
          // 底栏实时窗口占用 = 最近一步 prompt+completion（不跨步累加，否则多步 Tool Loop 会虚高数倍）
          lastWindowTokens =
            event.usage.promptTokens + event.usage.completionTokens;
          options.onUsageUpdate?.(lastWindowTokens);
          break;

        case "done":
          stopSpinner();
          options.onActivityChange?.(null);
          steps = event.steps;
          if (inReasoning) {
            output.write(ANSI.reset);
          }
          if (wroteTextInStep) {
            flushMarkdownIfOpen();
          }
          if (event.hitMaxSteps) {
            const reasonHint =
              event.stopReason === "doom_loop"
                ? `检测到重复调用死循环（${event.stopDetail ?? "相同工具重复触发"}），本轮提前收尾。`
                : event.stopReason === "error_streak"
                  ? `检测到连续工具报错（${event.stopDetail ?? "连续报错达到阈值"}），本轮提前收尾。`
                  : event.stopReason === "no_progress"
                    ? `检测到连续无进展空转（${event.stopDetail ?? "未产生新信息或写入"}），本轮提前收尾。`
                    : `已达到单轮最大步数硬顶 (${options.maxSteps})，本轮提前结束。`;
            output.write(
              `${ANSI.yellow}[提示] ${reasonHint}${ANSI.reset}\n`,
            );
          }
          if (options.showMeta) {
            const totalSec = ((performance.now() - turnStart) / 1000).toFixed(1);
            const ttftInfo =
              ttftMs !== null ? ` | ttft=${(ttftMs / 1000).toFixed(1)}s` : "";
            const tokenInfo = hasUsage
              ? ` | tokens: in=${totalPrompt} out=${totalCompletion}`
              : "";
            output.write(
              `${ANSI.dim}[steps=${event.steps}${ttftInfo} | total=${totalSec}s${tokenInfo}]${ANSI.reset}\n`,
            );
          }
          break;
      }
    }
  } finally {
    stopSpinner();
    options.onActivityChange?.(null);
  }

  return {
    steps,
    toolCalls,
    promptTokens: totalPrompt,
    completionTokens: totalCompletion,
    lastWindowTokens,
    durationMs: Math.round(performance.now() - turnStart),
    hadToolError,
  };
}
