import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  estimateCacheSavingsUsd,
  estimateTokenCostUsd,
  type ModelPricing,
} from "../llm/pricing.ts";
import type { AgentStopReason } from "./loop.ts";
import type { PatternEvent } from "./patterns/types.ts";

export type RouteLane = "fast" | "slow";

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
      actorId?: string;
      model: string;
      pattern: string;
      lane?: RouteLane;
      readonly?: boolean;
      routerFallback?: boolean;
      degraded?: boolean;
      toolCount?: number;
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
      actorId?: string;
      tool: string;
      durationMs: number;
      isError: boolean;
      outputChars: number;
      /** 是否属于本轮重复调用（重试损耗归因） */
      isRetry?: boolean;
    }
  | {
      type: "escalation";
      ts: string;
      sessionId: string;
      level: number;
      tool: string;
      count: number;
      fingerprint: string;
    }
  | {
      type: "usage";
      ts: string;
      sessionId: string;
      promptTokens: number;
      completionTokens: number;
      cachedInputTokens?: number;
      cacheCreationInputTokens?: number;
      windowTokens: number;
    }
  | {
      type: "turn_end";
      ts: string;
      sessionId: string;
      model?: string;
      lane?: RouteLane;
      escalated?: boolean;
      degraded?: boolean;
      fallbackUsed?: boolean;
      promptTokens?: number;
      completionTokens?: number;
      cachedInputTokens?: number;
      cacheSavedUsd?: number;
      estimatedCostUsd?: number;
      steps: number;
      durationMs: number;
      ttftMs: number | null;
      /** 耗时三段拆解：LLM 推理 / 工具执行 / 失败与重复重试损耗 */
      llmDurationMs?: number;
      toolDurationMs?: number;
      retryWasteMs?: number;
      escalations?: number;
      stopReason?: AgentStopReason;
      hitMaxSteps?: boolean;
      lastWindowTokens: number;
    };

export type TraceBottleneckKind = "llm" | "tool" | "retry" | "balanced";

export interface TraceSummary {
  turns: number;
  fastTurns: number;
  slowTurns: number;
  escalatedTurns: number;
  degradedTurns: number;
  routerFallbackTurns: number;
  fallbackUsedTurns: number;
  totalSteps: number;
  totalToolCalls: number;
  toolErrors: number;
  escalationCount: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  lastPromptTokens: number;
  lastCompletionTokens: number;
  totalCachedInputTokens: number;
  cacheHitRate: number;
  cacheSavedUsd: number;
  estimatedCostUsd: number;
  avgTtftMs: number;
  p50TtftMs: number;
  p95TtftMs: number;
  maxWindowTokens: number;
  totalDurationMs: number;
  llmDurationMs: number;
  toolDurationMs: number;
  retryWasteMs: number;
  breakdown: {
    llmPct: number;
    toolPct: number;
    retryWastePct: number;
  };
  bottleneck: TraceBottleneckKind;
  slowestTool?: { name: string; durationMs: number };
}

export interface DailyTraceSummary {
  date: string;
  turns: number;
  fastTurns: number;
  slowTurns: number;
  escalatedTurns: number;
  degradedTurns: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCachedInputTokens: number;
  cacheHitRate: number;
  cacheSavedUsd: number;
  estimatedCostUsd: number;
  p50TtftMs: number;
  p95TtftMs: number;
}

export class TraceRecorder {
  public readonly filePath: string;
  private turnStartMs = 0;
  private ttftMs: number | null = null;
  private lastWindowTokens = 0;
  private turnToolDurationMs = 0;
  private turnRetryWasteMs = 0;
  private turnEscalations = 0;
  private turnModel = "";
  private turnLane?: RouteLane;
  private turnEscalated = false;
  private turnDegraded = false;
  private turnFallbackUsed = false;
  private turnPromptTokens = 0;
  private turnCompletionTokens = 0;
  private turnCachedInputTokens = 0;
  private turnCacheSavedUsd = 0;
  private turnCostUsd = 0;
  private readonly turnSeenCalls = new Set<string>();
  private readonly pricingOverrides?: Record<string, ModelPricing>;
  private readonly actorId: string;
  private dirEnsured = false;

  constructor(
    private readonly sessionId: string,
    tracesDir: string,
    pricingOverrides?: Record<string, ModelPricing>,
    actorId = "main",
  ) {
    this.filePath = join(tracesDir, `${sessionId}.jsonl`);
    this.pricingOverrides = pricingOverrides;
    this.actorId = actorId.trim() || "main";
  }

  private write(record: TraceRecord): void {
    try {
      if (!this.dirEnsured) {
        mkdirSync(dirname(this.filePath), { recursive: true });
        this.dirEnsured = true;
      }
      appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, "utf-8");
    } catch {
      this.dirEnsured = false;
      // Trace 写入异常绝不影响主对话执行
    }
  }

  startTurn(meta: {
    model: string;
    pattern: string;
    lane?: RouteLane;
    readonly?: boolean;
    routerFallback?: boolean;
    degraded?: boolean;
    toolCount?: number;
    foldedReadCount?: number;
    savedTokens?: number;
  }): void {
    this.turnStartMs = performance.now();
    this.ttftMs = null;
    this.lastWindowTokens = 0;
    this.turnToolDurationMs = 0;
    this.turnRetryWasteMs = 0;
    this.turnEscalations = 0;
    this.turnModel = meta.model;
    this.turnLane = meta.lane;
    this.turnEscalated = false;
    this.turnDegraded = Boolean(meta.degraded);
    this.turnFallbackUsed = false;
    this.turnPromptTokens = 0;
    this.turnCompletionTokens = 0;
    this.turnCachedInputTokens = 0;
    this.turnCacheSavedUsd = 0;
    this.turnCostUsd = 0;
    this.turnSeenCalls.clear();
    this.write({
      type: "turn_start",
      ts: new Date().toISOString(),
      sessionId: this.sessionId,
      ...(this.actorId !== "main" ? { actorId: this.actorId } : {}),
      model: meta.model,
      pattern: meta.pattern,
      ...(meta.lane ? { lane: meta.lane } : {}),
      ...(meta.readonly !== undefined ? { readonly: meta.readonly } : {}),
      ...(meta.routerFallback ? { routerFallback: true } : {}),
      ...(meta.degraded ? { degraded: true } : {}),
      ...(typeof meta.toolCount === "number" ? { toolCount: meta.toolCount } : {}),
      ...(meta.foldedReadCount ? { foldedReadCount: meta.foldedReadCount } : {}),
      ...(meta.savedTokens ? { savedTokens: meta.savedTokens } : {}),
    });
  }

  /** 在当前轮发生升档、容灾切换或降级时补充观测标记 */
  annotateTurn(meta: {
    model?: string;
    lane?: RouteLane;
    escalated?: boolean;
    degraded?: boolean;
    fallbackUsed?: boolean;
  }): void {
    if (meta.model) this.turnModel = meta.model;
    if (meta.lane) this.turnLane = meta.lane;
    if (meta.escalated) this.turnEscalated = true;
    if (meta.degraded) this.turnDegraded = true;
    if (meta.fallbackUsed) this.turnFallbackUsed = true;
  }

  recordEvent(
    event: PatternEvent,
    options?: { deferDone?: boolean },
  ): void {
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
      case "tool_call_end": {
        const callSig = `${event.call.name}::${event.call.arguments.trim()}`;
        const isRetry = this.turnSeenCalls.has(callSig);
        this.turnSeenCalls.add(callSig);
        const isError = Boolean(event.result.isError);
        this.turnToolDurationMs += event.durationMs;
        if (isError || isRetry) {
          this.turnRetryWasteMs += event.durationMs;
        }
        this.write({
          type: "tool_call",
          ts: new Date().toISOString(),
          sessionId: this.sessionId,
          ...(this.actorId !== "main" ? { actorId: this.actorId } : {}),
          tool: event.call.name,
          durationMs: event.durationMs,
          isError,
          outputChars: event.result.output.length,
          ...(isRetry ? { isRetry: true } : {}),
        });
        break;
      }
      case "escalation":
        this.turnEscalations++;
        this.write({
          type: "escalation",
          ts: new Date().toISOString(),
          sessionId: this.sessionId,
          level: event.level,
          tool: event.tool,
          count: event.count,
          fingerprint: event.fingerprint,
        });
        break;
      case "usage": {
        const windowTokens =
          event.usage.promptTokens + event.usage.completionTokens;
        if (windowTokens > 0) this.lastWindowTokens = windowTokens;
        const cachedIn = event.usage.cachedInputTokens ?? 0;
        const cacheCreateIn = event.usage.cacheCreationInputTokens ?? 0;
        this.turnPromptTokens += event.usage.promptTokens;
        this.turnCompletionTokens += event.usage.completionTokens;
        this.turnCachedInputTokens += cachedIn;
        // 按当前生效模型实时累计费用，确保升档/容灾切换模型时前后两段分别按各自单价精确入账
        this.turnCostUsd += estimateTokenCostUsd(
          this.turnModel,
          event.usage.promptTokens,
          event.usage.completionTokens,
          this.pricingOverrides,
          {
            cachedInputTokens: cachedIn,
            cacheCreationInputTokens: cacheCreateIn,
          },
        );
        if (cachedIn > 0) {
          this.turnCacheSavedUsd += estimateCacheSavingsUsd(
            this.turnModel,
            cachedIn,
            this.pricingOverrides,
          );
        }
        this.write({
          type: "usage",
          ts: new Date().toISOString(),
          sessionId: this.sessionId,
          promptTokens: event.usage.promptTokens,
          completionTokens: event.usage.completionTokens,
          ...(cachedIn > 0 ? { cachedInputTokens: cachedIn } : {}),
          ...(cacheCreateIn > 0 ? { cacheCreationInputTokens: cacheCreateIn } : {}),
          windowTokens,
        });
        break;
      }
      case "done": {
        if (options?.deferDone) break;
        const durationMs =
          this.turnStartMs > 0 ? Math.round(now - this.turnStartMs) : 0;
        const llmDurationMs = Math.max(0, durationMs - this.turnToolDurationMs);
        const estimatedCostUsd =
          Math.round(this.turnCostUsd * 1_000_000) / 1_000_000;
        const cacheSavedUsd =
          Math.round(this.turnCacheSavedUsd * 1_000_000) / 1_000_000;
        this.write({
          type: "turn_end",
          ts: new Date().toISOString(),
          sessionId: this.sessionId,
          ...(this.turnModel ? { model: this.turnModel } : {}),
          ...(this.turnLane ? { lane: this.turnLane } : {}),
          ...(this.turnEscalated ? { escalated: true } : {}),
          ...(this.turnDegraded ? { degraded: true } : {}),
          ...(this.turnFallbackUsed ? { fallbackUsed: true } : {}),
          promptTokens: this.turnPromptTokens,
          completionTokens: this.turnCompletionTokens,
          ...(this.turnCachedInputTokens > 0
            ? { cachedInputTokens: this.turnCachedInputTokens }
            : {}),
          ...(cacheSavedUsd > 0 ? { cacheSavedUsd } : {}),
          estimatedCostUsd,
          steps: event.steps,
          durationMs,
          ttftMs: this.ttftMs,
          llmDurationMs,
          toolDurationMs: this.turnToolDurationMs,
          retryWasteMs: this.turnRetryWasteMs,
          ...(this.turnEscalations > 0
            ? { escalations: this.turnEscalations }
            : {}),
          stopReason: event.stopReason,
          hitMaxSteps: event.hitMaxSteps,
          lastWindowTokens: this.lastWindowTokens,
        });
        break;
      }
    }
  }
}

function classifyBottleneck(breakdown: {
  llmPct: number;
  toolPct: number;
  retryWastePct: number;
}): TraceBottleneckKind {
  if (breakdown.retryWastePct >= 25) return "retry";
  if (breakdown.toolPct >= 50) return "tool";
  if (breakdown.llmPct >= 65) return "llm";
  return "balanced";
}

const BOTTLENECK_LABELS: Record<TraceBottleneckKind, string> = {
  llm: "LLM 推理为主",
  tool: "工具执行为主",
  retry: "失败/重试损耗偏高",
  balanced: "均衡分布",
};

/**
 * 格式化 Trace 瓶颈剖析单行报告（供 /usage 与自动化评测展示）
 */
export function formatTraceBottleneckReport(summary: TraceSummary): string {
  const { llmPct, toolPct, retryWastePct } = summary.breakdown;
  const label = BOTTLENECK_LABELS[summary.bottleneck];
  const slowest = summary.slowestTool
    ? ` | 最慢工具: ${summary.slowestTool.name}(${summary.slowestTool.durationMs}ms)`
    : "";
  const esc =
    summary.escalationCount > 0
      ? ` | 同错升维: ${summary.escalationCount}次`
      : "";
  return `${label} (LLM ${llmPct}% · 工具 ${toolPct}% · 重试损耗 ${retryWastePct}%${slowest}${esc})`;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Math.round(sorted[idx]!);
}

/**
 * 汇总会话 Trace 统计（含耗时三段拆解、车道占比、成本与 P50/P95 TTFT，兼容旧版 JSONL）
 */
export function summarizeTrace(
  filePath: string,
  pricingOverrides?: Record<string, ModelPricing>,
): TraceSummary {
  const summary: TraceSummary = {
    turns: 0,
    fastTurns: 0,
    slowTurns: 0,
    escalatedTurns: 0,
    degradedTurns: 0,
    routerFallbackTurns: 0,
    fallbackUsedTurns: 0,
    totalSteps: 0,
    totalToolCalls: 0,
    toolErrors: 0,
    escalationCount: 0,
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    lastPromptTokens: 0,
    lastCompletionTokens: 0,
    totalCachedInputTokens: 0,
    cacheHitRate: 0,
    cacheSavedUsd: 0,
    estimatedCostUsd: 0,
    avgTtftMs: 0,
    p50TtftMs: 0,
    p95TtftMs: 0,
    maxWindowTokens: 0,
    totalDurationMs: 0,
    llmDurationMs: 0,
    toolDurationMs: 0,
    retryWasteMs: 0,
    breakdown: { llmPct: 0, toolPct: 0, retryWastePct: 0 },
    bottleneck: "balanced",
  };
  if (!existsSync(filePath)) return summary;

  const ttftSamples: number[] = [];
  let toolDurationFallbackMs = 0;
  let retryWasteFallbackMs = 0;
  let hasTurnEndBreakdown = false;
  let hasTurnEndCost = false;
  let currentModel = "";
  const lines = readFileSync(filePath, "utf-8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);

  for (const line of lines) {
    try {
      const rec = JSON.parse(line) as TraceRecord;
      switch (rec.type) {
        case "turn_start":
          summary.turns++;
          currentModel = rec.model;
          if (rec.lane === "fast") summary.fastTurns++;
          if (rec.lane === "slow") summary.slowTurns++;
          if (rec.routerFallback) summary.routerFallbackTurns++;
          break;
        case "tool_call":
          summary.totalToolCalls++;
          toolDurationFallbackMs += rec.durationMs;
          if (rec.isError) summary.toolErrors++;
          if (rec.isError || rec.isRetry) {
            retryWasteFallbackMs += rec.durationMs;
          }
          if (
            !summary.slowestTool ||
            rec.durationMs > summary.slowestTool.durationMs
          ) {
            summary.slowestTool = { name: rec.tool, durationMs: rec.durationMs };
          }
          break;
        case "escalation":
          summary.escalationCount++;
          break;
        case "usage":
          summary.totalPromptTokens += rec.promptTokens;
          summary.totalCompletionTokens += rec.completionTokens;
          summary.lastPromptTokens = rec.promptTokens;
          summary.lastCompletionTokens = rec.completionTokens;
          if (typeof rec.cachedInputTokens === "number") {
            summary.totalCachedInputTokens += rec.cachedInputTokens;
          }
          if (rec.windowTokens > summary.maxWindowTokens) {
            summary.maxWindowTokens = rec.windowTokens;
          }
          break;
        case "turn_end":
          summary.totalSteps += rec.steps;
          summary.totalDurationMs += rec.durationMs;
          if (rec.escalated) summary.escalatedTurns++;
          if (rec.degraded) summary.degradedTurns++;
          if (rec.fallbackUsed) summary.fallbackUsedTurns++;
          if (typeof rec.cacheSavedUsd === "number") {
            summary.cacheSavedUsd += rec.cacheSavedUsd;
          }
          if (typeof rec.estimatedCostUsd === "number") {
            hasTurnEndCost = true;
            summary.estimatedCostUsd += rec.estimatedCostUsd;
          }
          if (typeof rec.toolDurationMs === "number") {
            hasTurnEndBreakdown = true;
            summary.toolDurationMs += rec.toolDurationMs;
            summary.llmDurationMs +=
              typeof rec.llmDurationMs === "number"
                ? rec.llmDurationMs
                : Math.max(0, rec.durationMs - rec.toolDurationMs);
            summary.retryWasteMs += rec.retryWasteMs ?? 0;
          }
          if (typeof rec.ttftMs === "number") {
            ttftSamples.push(rec.ttftMs);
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

  if (!hasTurnEndCost && (summary.totalPromptTokens > 0 || summary.totalCompletionTokens > 0)) {
    summary.estimatedCostUsd = estimateTokenCostUsd(
      currentModel,
      summary.totalPromptTokens,
      summary.totalCompletionTokens,
      pricingOverrides,
    );
  }
  summary.estimatedCostUsd = Math.round(summary.estimatedCostUsd * 1_000_000) / 1_000_000;
  summary.cacheSavedUsd = Math.round(summary.cacheSavedUsd * 1_000_000) / 1_000_000;
  summary.cacheHitRate =
    summary.totalPromptTokens > 0
      ? Math.min(100, Math.round((summary.totalCachedInputTokens / summary.totalPromptTokens) * 100))
      : 0;

  if (!hasTurnEndBreakdown) {
    summary.toolDurationMs = toolDurationFallbackMs;
    summary.llmDurationMs = Math.max(
      0,
      summary.totalDurationMs - toolDurationFallbackMs,
    );
    summary.retryWasteMs = retryWasteFallbackMs;
  }

  const denom = Math.max(
    1,
    summary.totalDurationMs || summary.llmDurationMs + summary.toolDurationMs,
  );
  summary.breakdown = {
    llmPct: Math.min(100, Math.round((summary.llmDurationMs / denom) * 100)),
    toolPct: Math.min(100, Math.round((summary.toolDurationMs / denom) * 100)),
    retryWastePct: Math.min(
      100,
      Math.round((summary.retryWasteMs / denom) * 100),
    ),
  };
  summary.bottleneck = classifyBottleneck(summary.breakdown);
  summary.avgTtftMs =
    ttftSamples.length > 0
      ? Math.round(ttftSamples.reduce((a, b) => a + b, 0) / ttftSamples.length)
      : 0;
  summary.p50TtftMs = percentile(ttftSamples, 50);
  summary.p95TtftMs = percentile(ttftSamples, 95);
  return summary;
}

interface DailyTraceFileBucket {
  turns: number;
  fastTurns: number;
  slowTurns: number;
  escalatedTurns: number;
  degradedTurns: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCachedInputTokens: number;
  cacheSavedUsd: number;
  estimatedCostUsd: number;
  ttftSamples: number[];
}

interface CachedTraceFileEntry {
  mtimeMs: number;
  size: number;
  pricingSig: string;
  byDate: Map<string, DailyTraceFileBucket>;
}

const MAX_TRACE_FILE_CACHE = 512;
const dailyTraceFileCache = new Map<string, CachedTraceFileEntry>();

function computePricingSignature(
  pricingOverrides?: Record<string, ModelPricing>,
): string {
  if (!pricingOverrides) return "";
  try {
    return JSON.stringify(pricingOverrides);
  } catch {
    return "custom";
  }
}

function parseTraceFileByDate(
  fullPath: string,
  pricingOverrides?: Record<string, ModelPricing>,
): Map<string, DailyTraceFileBucket> {
  const byDate = new Map<string, DailyTraceFileBucket>();
  let content = "";
  try {
    content = readFileSync(fullPath, "utf-8");
  } catch {
    return byDate;
  }

  let lastModel = "";
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    // 轻量字符串预筛：只解析 turn_start 与 turn_end，跳过占 80%+ 的 step_start/tool_call/usage 行
    if (!line.includes('"turn_start"') && !line.includes('"turn_end"')) continue;
    try {
      const rec = JSON.parse(line) as TraceRecord;
      if (rec.type === "turn_start") {
        lastModel = rec.model;
        continue;
      }
      if (rec.type !== "turn_end") continue;
      const day = rec.ts.slice(0, 10);
      if (day.length !== 10) continue;

      let bucket = byDate.get(day);
      if (!bucket) {
        bucket = {
          turns: 0,
          fastTurns: 0,
          slowTurns: 0,
          escalatedTurns: 0,
          degradedTurns: 0,
          totalPromptTokens: 0,
          totalCompletionTokens: 0,
          totalCachedInputTokens: 0,
          cacheSavedUsd: 0,
          estimatedCostUsd: 0,
          ttftSamples: [],
        };
        byDate.set(day, bucket);
      }

      bucket.turns++;
      if (rec.lane === "fast") bucket.fastTurns++;
      if (rec.lane === "slow") bucket.slowTurns++;
      if (rec.escalated) bucket.escalatedTurns++;
      if (rec.degraded) bucket.degradedTurns++;
      const inTok = rec.promptTokens ?? 0;
      const outTok = rec.completionTokens ?? 0;
      const cachedIn = rec.cachedInputTokens ?? 0;
      bucket.totalPromptTokens += inTok;
      bucket.totalCompletionTokens += outTok;
      bucket.totalCachedInputTokens += cachedIn;
      if (typeof rec.cacheSavedUsd === "number") {
        bucket.cacheSavedUsd += rec.cacheSavedUsd;
      }
      const cost =
        typeof rec.estimatedCostUsd === "number"
          ? rec.estimatedCostUsd
          : estimateTokenCostUsd(rec.model ?? lastModel, inTok, outTok, pricingOverrides, {
              cachedInputTokens: cachedIn,
            });
      bucket.estimatedCostUsd += cost;
      if (typeof rec.ttftMs === "number") {
        bucket.ttftSamples.push(rec.ttftMs);
      }
    } catch {
      // 忽略损坏行
    }
  }
  return byDate;
}

/**
 * 扫描 .forkagent/traces/*.jsonl 聚合指定日期（默认今日 YYYY-MM-DD）的用量与成本。
 * T5 预算熔断直接复用 T0 Trace 底座，不另建计量系统；
 * 通过 mtime 预过滤历史旧文件 + (mtimeMs, size) LRU 缓存，消除每轮重复全量读盘。
 */
export function summarizeDailyTraces(
  tracesDir: string,
  dateStr = new Date().toISOString().slice(0, 10),
  pricingOverrides?: Record<string, ModelPricing>,
): DailyTraceSummary {
  const result: DailyTraceSummary = {
    date: dateStr,
    turns: 0,
    fastTurns: 0,
    slowTurns: 0,
    escalatedTurns: 0,
    degradedTurns: 0,
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    totalCachedInputTokens: 0,
    cacheHitRate: 0,
    cacheSavedUsd: 0,
    estimatedCostUsd: 0,
    p50TtftMs: 0,
    p95TtftMs: 0,
  };
  if (!existsSync(tracesDir)) return result;

  const ttftSamples: number[] = [];
  let files: string[] = [];
  try {
    files = readdirSync(tracesDir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return result;
  }

  const parsedDayStart = Date.parse(`${dateStr}T00:00:00.000Z`);
  // 若目标日期为有效 ISO 日期，则 mtimeMs 严格早于该日 UTC 零点前 1 秒的文件绝不可能含当日记录，0 读盘跳过
  const minRelevantMtimeMs = Number.isFinite(parsedDayStart)
    ? parsedDayStart - 1_000
    : -Infinity;
  const pricingSig = computePricingSignature(pricingOverrides);

  for (const file of files) {
    const fullPath = join(tracesDir, file);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(fullPath);
    } catch {
      continue;
    }
    if (!st.isFile() || st.mtimeMs < minRelevantMtimeMs) continue;

    let cached = dailyTraceFileCache.get(fullPath);
    if (
      cached &&
      cached.mtimeMs === st.mtimeMs &&
      cached.size === st.size &&
      cached.pricingSig === pricingSig
    ) {
      dailyTraceFileCache.delete(fullPath);
      dailyTraceFileCache.set(fullPath, cached);
    } else {
      const byDate = parseTraceFileByDate(fullPath, pricingOverrides);
      cached = {
        mtimeMs: st.mtimeMs,
        size: st.size,
        pricingSig,
        byDate,
      };
      if (dailyTraceFileCache.size >= MAX_TRACE_FILE_CACHE) {
        const oldestKey = dailyTraceFileCache.keys().next().value;
        if (oldestKey !== undefined) dailyTraceFileCache.delete(oldestKey);
      }
      dailyTraceFileCache.set(fullPath, cached);
    }

    const bucket = cached.byDate.get(dateStr);
    if (!bucket) continue;
    result.turns += bucket.turns;
    result.fastTurns += bucket.fastTurns;
    result.slowTurns += bucket.slowTurns;
    result.escalatedTurns += bucket.escalatedTurns;
    result.degradedTurns += bucket.degradedTurns;
    result.totalPromptTokens += bucket.totalPromptTokens;
    result.totalCompletionTokens += bucket.totalCompletionTokens;
    result.totalCachedInputTokens += bucket.totalCachedInputTokens;
    result.cacheSavedUsd += bucket.cacheSavedUsd;
    result.estimatedCostUsd += bucket.estimatedCostUsd;
    for (const s of bucket.ttftSamples) ttftSamples.push(s);
  }

  result.estimatedCostUsd =
    Math.round(result.estimatedCostUsd * 1_000_000) / 1_000_000;
  result.cacheSavedUsd =
    Math.round(result.cacheSavedUsd * 1_000_000) / 1_000_000;
  result.cacheHitRate =
    result.totalPromptTokens > 0
      ? Math.min(100, Math.round((result.totalCachedInputTokens / result.totalPromptTokens) * 100))
      : 0;
  result.p50TtftMs = percentile(ttftSamples, 50);
  result.p95TtftMs = percentile(ttftSamples, 95);
  return result;
}
