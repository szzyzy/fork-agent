import type {
  CerebellumReport,
  CerebellumResultSource,
} from "../agent/cerebellum/index.ts";
import type { FastModelHealthSnapshot } from "../llm/health.ts";
import { terminalWidth } from "./prompt-input.ts";
import { ANSI } from "./turn-runner.ts";

const DEFAULT_MAX_WIDTH = 74;
const INDENT = "  ";

export function resolveDashboardWidth(maxWidth = DEFAULT_MAX_WIDTH): number {
  const cols = typeof process.stdout.columns === "number" && process.stdout.columns > 0
    ? process.stdout.columns - 4
    : maxWidth;
  return Math.max(52, Math.min(maxWidth, cols));
}

export function padEndDisplay(text: string, targetWidth: number): string {
  const w = terminalWidth(text);
  if (w >= targetWidth) return text;
  return text + " ".repeat(targetWidth - w);
}

export function padStartDisplay(text: string, targetWidth: number): string {
  const w = terminalWidth(text);
  if (w >= targetWidth) return text;
  return " ".repeat(targetWidth - w) + text;
}

export function formatCompactCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatClockHHMM(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** A+ 顶部标题行：左侧主标题 + 右侧状态/模型，固定黄金版心 */
export function renderDashboardHeader(
  left: string,
  right: string,
  width = resolveDashboardWidth(),
): string {
  const leftW = terminalWidth(left);
  const rightW = terminalWidth(right);
  const gap = Math.max(2, width - leftW - rightW);
  return `${INDENT}${left}${" ".repeat(gap)}${right}`;
}

export interface DashboardKpiItem {
  value: string;
  label: string;
  color?: string;
}

/** A+ 两行 KPI：加粗亮色数字在上，dim 浅灰副标签在下 */
export function renderKpiRow(
  items: DashboardKpiItem[],
  width = resolveDashboardWidth(),
): string[] {
  if (items.length === 0) return [];
  const colW = Math.max(12, Math.floor(width / items.length));
  const valueLine = items
    .map((item, idx) => {
      const styled = `${ANSI.bold}${item.color ?? ""}${item.value}${ANSI.reset}`;
      return idx === items.length - 1 ? styled : padEndDisplay(styled, colW);
    })
    .join("");
  const labelLine = items
    .map((item, idx) => {
      const styled = `${ANSI.dim}${item.label}${ANSI.reset}`;
      return idx === items.length - 1 ? styled : padEndDisplay(styled, colW);
    })
    .join("");
  return [`${INDENT}${valueLine}`, `${INDENT}${labelLine}`];
}

export interface DashboardBarSegment {
  label: string;
  count: number;
  color: string;
}

/** A+ 无缝分段细实线彩条 + 底注 */
export function renderSegmentBar(
  segments: DashboardBarSegment[],
  width = resolveDashboardWidth(),
  rightNote?: string,
): string[] {
  const total = segments.reduce((s, item) => s + Math.max(0, item.count), 0);
  const barWidth = Math.max(24, width);

  if (total <= 0) {
    const emptyBar = `${INDENT}${ANSI.dim}${"━".repeat(barWidth)}${ANSI.reset}`;
    const note = rightNote ? `${INDENT}${ANSI.dim}${rightNote}${ANSI.reset}` : "";
    return note ? [emptyBar, note] : [emptyBar];
  }

  const nonZero = segments.filter((s) => s.count > 0);
  let remaining = barWidth;
  const barParts: string[] = [];
  nonZero.forEach((seg, idx) => {
    const segLen =
      idx === nonZero.length - 1
        ? Math.max(1, remaining)
        : Math.max(1, Math.round((seg.count / total) * barWidth));
    const clamped = Math.min(remaining, segLen);
    remaining = Math.max(0, remaining - clamped);
    if (clamped > 0) {
      barParts.push(`${seg.color}${"━".repeat(clamped)}${ANSI.reset}`);
    }
  });

  const legendLeft = nonZero
    .map((seg) => {
      const pct = Math.round((seg.count / total) * 100);
      return `${seg.color}●${ANSI.reset} ${ANSI.dim}${seg.label} ${pct}%${ANSI.reset}`;
    })
    .join("    ");

  const legendLine = rightNote
    ? renderDashboardHeader(legendLeft, `${ANSI.dim}${rightNote}${ANSI.reset}`, width)
    : `${INDENT}${legendLeft}`;

  return [`${INDENT}${barParts.join("")}`, legendLine];
}

/** A+ 无边框键值对齐行（用于 /config 等信息面板） */
export function renderCleanInfoRows(
  rows: Array<{ label: string; value: string }>,
  labelWidth = 12,
): string[] {
  return rows.map(
    (r) =>
      `${INDENT}${padEndDisplay(`${ANSI.dim}${r.label}${ANSI.reset}`, labelWidth)}  ${r.value}`,
  );
}

// ─── 小脑专用 A+ 面板渲染器 ─────────────────────────────────────────────────

const TASK_DISPLAY_NAME: Record<string, string> = {
  "preflight.bundle": "意图路由",
  "tool.distill": "输出提纯",
  "watchdog.coach": "异常监工",
  "profile.distill": "画像学习",
  "context.compact": "上下文压缩",
  "session.name": "会话命名",
  "error.diagnose": "错误诊断",
  "goal.dod": "目标验收",
  "skill.learn": "技能提炼",
  "safety.explain": "风险摘要",
  "memory.consolidate": "记忆整理",
};

const SOURCE_BADGE: Record<
  CerebellumResultSource,
  { label: string; colorKey: "cyan" | "green" | "magenta" | "yellow" | "red" }
> = {
  rule: { label: "规则", colorKey: "cyan" },
  cache: { label: "缓存", colorKey: "green" },
  "fast-model": { label: "小脑", colorKey: "magenta" },
  "fallback-main": { label: "回退", colorKey: "yellow" },
  queued: { label: "排队", colorKey: "yellow" },
  degraded: { label: "降级", colorKey: "red" },
};

export function getReadableTaskName(taskId: string): string {
  return TASK_DISPLAY_NAME[taskId] ?? taskId;
}

export interface RenderCerebellumDashboardOptions {
  fastModel: string;
  isSessionOverride?: boolean;
  health?: FastModelHealthSnapshot;
  width?: number;
}

/**
 * 将 CerebellumReport 渲染为 A+ 无边框极简杂志风面板
 */
export function renderCerebellumDashboard(
  report: CerebellumReport,
  opts: RenderCerebellumDashboardOptions,
): string {
  const width = opts.width ?? resolveDashboardWidth();
  const lines: string[] = [];

  // 1. 顶部标题行
  const titleLeft = `${ANSI.bold}小脑${ANSI.reset} ${ANSI.dim}· ${report.windowLabel}${ANSI.reset}`;
  const statusBadge =
    opts.health?.status === "error"
      ? `${ANSI.red}● 异常${ANSI.reset}`
      : report.backpressureActive
        ? `${ANSI.yellow}● 背压${ANSI.reset}`
        : `${ANSI.green}● 健康${ANSI.reset}`;
  const overrideMark = opts.isSessionOverride ? "*" : "";
  const titleRight = `${ANSI.dim}${opts.fastModel}${overrideMark}${ANSI.reset}  ${statusBadge}`;
  lines.push(renderDashboardHeader(titleLeft, titleRight, width));

  if (opts.health?.status === "error") {
    lines.push(
      `${INDENT}${ANSI.yellow}${opts.health.shortReason ?? "调用异常"} ×${opts.health.consecutiveFailures}${opts.health.lastError ? ` · ${opts.health.lastError.slice(0, 56)}` : ""}${ANSI.reset}`,
    );
  }
  lines.push("");

  const s = report.summary;

  // 空态清爽展示
  if (s.totalCalls === 0) {
    lines.push(
      `${INDENT}${ANSI.dim}${report.windowLabel}尚无小脑调用记录 · 已挂载 ${report.registeredTasks.length} 类协作任务 · 待办 ${report.pendingJobs}${ANSI.reset}`,
    );
    lines.push("");
    lines.push(
      `${INDENT}${ANSI.dim}/fast-model detail [session | recent | 24h | 7d | all]${ANSI.reset}`,
    );
    return `${lines.join("\n")}\n`;
  }

  // 2. 两行 KPI
  lines.push(
    ...renderKpiRow(
      [
        { value: formatCompactCount(s.totalCalls), label: "调用次数" },
        {
          value: `${Math.round(s.freeRate * 100)}%`,
          label: "免模型率",
          color: s.freeRate >= 0.5 ? ANSI.cyan : undefined,
        },
        { value: `${s.p95LatencyMs}ms`, label: "P95 耗时" },
        {
          value: s.savedTokens > 0 ? formatCompactCount(s.savedTokens) : "-",
          label: "估算省 Token",
          color: s.savedTokens > 0 ? ANSI.green : undefined,
        },
      ],
      width,
    ),
  );
  lines.push("");

  // 3. 无缝分段彩条
  const rightNote =
    report.pendingJobs > 0 ? `待办 ${report.pendingJobs}` : "待办 0";
  lines.push(
    ...renderSegmentBar(
      [
        { label: "规则", count: s.ruleHits, color: ANSI.cyan },
        { label: "缓存", count: s.cacheHits, color: ANSI.green },
        { label: "小脑", count: s.llmCalls, color: ANSI.magenta },
        { label: "排队/回退", count: s.queued + s.fallbackCalls, color: ANSI.yellow },
        { label: "降级", count: s.degraded, color: ANSI.red },
      ],
      width,
      rightNote,
    ),
  );
  lines.push("");

  // 4. 按视图决定下方主体：聚合时间窗展示「任务贡献」，本会话/最近展示「最近动态」
  const isAggregateView = report.scope === "24h" || report.scope === "7d" || report.scope === "all";
  if (isAggregateView && report.byTask.length > 0) {
    lines.push(`${INDENT}${ANSI.dim}任务贡献${ANSI.reset}`);
    const maxWeight = Math.max(
      1,
      ...report.byTask.map((t) => (t.savedTokens > 0 ? t.savedTokens : t.calls * 100)),
    );
    const barMax = Math.max(12, Math.min(22, width - 48));
    for (const row of report.byTask.slice(0, 8)) {
      const name = padEndDisplay(getReadableTaskName(row.taskId), 14);
      const weight = row.savedTokens > 0 ? row.savedTokens : row.calls * 100;
      const barLen = Math.max(1, Math.round((weight / maxWeight) * barMax));
      const bar = `${ANSI.cyan}${"━".repeat(barLen)}${ANSI.reset}${" ".repeat(barMax - barLen)}`;
      const tokStr = padStartDisplay(
        row.savedTokens > 0 ? `${ANSI.green}${formatCompactCount(row.savedTokens)} tok${ANSI.reset}` : `${ANSI.dim}-${ANSI.reset}`,
        10,
      );
      const callStr = padStartDisplay(`${ANSI.dim}${row.calls} 次${ANSI.reset}`, 6);
      const msStr = padStartDisplay(`${ANSI.dim}${row.avgLatencyMs}ms${ANSI.reset}`, 7);
      lines.push(`${INDENT}${name} ${bar} ${tokStr} ${callStr} ${msStr}`);
    }
  } else if (report.recentRuns.length > 0) {
    lines.push(`${INDENT}${ANSI.dim}最近动态${ANSI.reset}`);
    for (const run of report.recentRuns) {
      const clock = `${ANSI.dim}${formatClockHHMM(run.ts)}${ANSI.reset}`;
      const badge = SOURCE_BADGE[run.source];
      const tag = `${ANSI[badge.colorKey]}${badge.label}${ANSI.reset}`;
      const name = padEndDisplay(getReadableTaskName(run.taskId), 12);
      const ms = padStartDisplay(`${ANSI.dim}${run.latencyMs}ms${ANSI.reset}`, 6);
      const saved = padStartDisplay(
        run.savedTokens > 0
          ? `${ANSI.green}+${formatCompactCount(run.savedTokens)}${ANSI.reset}`
          : "",
        7,
      );
      const detail = run.error
        ? `${ANSI.red}${run.error.slice(0, 28)}${ANSI.reset}`
        : `${ANSI.dim}${(run.summary ?? "").slice(0, 28)}${ANSI.reset}`;
      lines.push(`${INDENT}${clock}  ${tag}  ${name} ${ms} ${saved}  ${detail}`);
    }
  }

  lines.push("");
  lines.push(
    `${INDENT}${ANSI.dim}/fast-model detail [session | recent | 24h | 7d | all]${ANSI.reset}`,
  );
  return `${lines.join("\n")}\n`;
}
