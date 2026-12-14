import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { AgentStopReason } from "./loop.ts";
import type { PatternEvent } from "./patterns/types.ts";

/**
 * 轻量级结构化事件 Trace 记录器（零依赖 append-only JSONL）：
 * 旁路记录每轮推理步数、TTFT、工具耗时与报错、每步真实窗口 Token、熔断原因，
 * 为性能剖析、故障复现与自动化 Eval 提供统一数据底座。
 */

export type TraceRecord =
  | {
      type: "turn_start";
      ts: string;
      sessionId: string;
      model: string;
      pattern: string;
      foldedReadCount?: number;
      savedTokens?: number;
    }
  | {
      type: "step_start";
      ts: string;
      sessionId: string;
      step: number;
    }
  | {
      type: "tool_call";
      ts: string;
      sessionId: string;
      tool: string;
      durationMs: number;
      isError: boolean;
      outputChars: number;
    }
  | {
      type: "usage";
      ts: string;
      sessionId: string;
      promptTokens: number;
      completionTokens: number;
      windowTokens: number;
    }
  | {
      type: "turn_end";
      ts: string;
      sessionId: string;
      steps: number;
      durationMs: number;
      ttftMs: number | null;
      stopReason?: AgentStopReason;
      hitMaxSteps?: boolean;
      lastWindowTokens: number;
    };

export interface TraceSummary {
  turns: number;
  totalSteps: number;
  totalToolCalls: number;
  toolErrors: number;
  avgTtftMs: number;
  maxWindowTokens: number;
  slowestTool?: { name: string; durationMs: number };
}

export class TraceRecorder {
  public readonly filePath: string;
  private turnStartMs = 0;
  private ttftMs: number | null = null;
  private lastWindowTokens = 0;

  constructor(
    private readonly sessionId: string,
    tracesDir: string,
  ) {
    this.filePath = join(tracesDir, `${sessionId}.jsonl`);
  }

  private write(record: TraceRecord): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, "utf-8");
    } catch {
      // Trace 写入异常绝不影响主对话执行
    }
  }

  startTurn(meta: {
    model: string;
    pattern: string;
    foldedReadCount?: number;
    savedTokens?: number;
  }): void {
    this.turnStartMs = performance.now();
    this.ttftMs = null;
    this.lastWindowTokens = 0;
    this.write({
      type: "turn_start",
      ts: new Date().toISOString(),
      sessionId: this.sessionId,
      model: meta.model,
      pattern: meta.pattern,
      ...(meta.foldedReadCount ? { foldedReadCount: meta.foldedReadCount } : {}),
      ...(meta.savedTokens ? { savedTokens: meta.savedTokens } : {}),
    });
  }

  recordEvent(event: PatternEvent): void {
    const now = performance.now();
    switch (event.type) {
      case "step_start":
        this.write({
          type: "step_start",
          ts: new Date().toISOString(),
          sessionId: this.sessionId,
          step: event.step,
        });
        break;
      case "reasoning_delta":
      case "text_delta":
      case "tool_call_start":
        if (this.ttftMs === null && this.turnStartMs > 0) {
          this.ttftMs = Math.round(now - this.turnStartMs);
        }
        break;
      case "tool_call_end":
        this.write({
          type: "tool_call",
          ts: new Date().toISOString(),
          sessionId: this.sessionId,
          tool: event.call.name,
          durationMs: event.durationMs,
          isError: Boolean(event.result.isError),
          outputChars: event.result.output.length,
        });
        break;
      case "usage": {
        const windowTokens =
          event.usage.promptTokens + event.usage.completionTokens;
        if (windowTokens > 0) this.lastWindowTokens = windowTokens;
        this.write({
          type: "usage",
          ts: new Date().toISOString(),
          sessionId: this.sessionId,
          promptTokens: event.usage.promptTokens,
          completionTokens: event.usage.completionTokens,
          windowTokens,
        });
        break;
      }
      case "done":
        this.write({
          type: "turn_end",
          ts: new Date().toISOString(),
          sessionId: this.sessionId,
          steps: event.steps,
          durationMs:
            this.turnStartMs > 0 ? Math.round(now - this.turnStartMs) : 0,
          ttftMs: this.ttftMs,
          stopReason: event.stopReason,
          hitMaxSteps: event.hitMaxSteps,
          lastWindowTokens: this.lastWindowTokens,
        });
        break;
    }
  }
}

/**
 * 汇总会话 Trace 统计（供性能剖析与自动化回归评测使用）
 */
export function summarizeTrace(filePath: string): TraceSummary {
  const summary: TraceSummary = {
    turns: 0,
    totalSteps: 0,
    totalToolCalls: 0,
    toolErrors: 0,
    avgTtftMs: 0,
    maxWindowTokens: 0,
  };
  if (!existsSync(filePath)) return summary;

  let ttftSum = 0;
  let ttftCount = 0;
  const lines = readFileSync(filePath, "utf-8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);

  for (const line of lines) {
    try {
      const rec = JSON.parse(line) as TraceRecord;
      switch (rec.type) {
        case "turn_start":
          summary.turns++;
          break;
        case "tool_call":
          summary.totalToolCalls++;
          if (rec.isError) summary.toolErrors++;
          if (
            !summary.slowestTool ||
            rec.durationMs > summary.slowestTool.durationMs
          ) {
            summary.slowestTool = { name: rec.tool, durationMs: rec.durationMs };
          }
          break;
        case "usage":
          if (rec.windowTokens > summary.maxWindowTokens) {
            summary.maxWindowTokens = rec.windowTokens;
          }
          break;
        case "turn_end":
          summary.totalSteps += rec.steps;
          if (typeof rec.ttftMs === "number") {
            ttftSum += rec.ttftMs;
            ttftCount++;
          }
          if (rec.lastWindowTokens > summary.maxWindowTokens) {
            summary.maxWindowTokens = rec.lastWindowTokens;
          }
          break;
      }
    } catch {
      // 忽略单行损坏记录
    }
  }

  summary.avgTtftMs = ttftCount > 0 ? Math.round(ttftSum / ttftCount) : 0;
  return summary;
}
