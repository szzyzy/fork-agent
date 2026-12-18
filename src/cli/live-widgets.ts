import { stdout as defaultOutput } from "node:process";
import type { ToolProgressLane } from "../tools/types.ts";
import { getBottomDockRepaintSequence } from "./bottom-dock.ts";
import { clipByTerminalWidth } from "./prompt-input.ts";
import { getActiveTheme } from "./theme.ts";

export interface TaskListItem {
  title: string;
  status: "pending" | "in_progress" | "done" | "failed" | "skipped";
  detail?: string;
}

const LANE_SPINNER = ["◐", "◓", "◑", "◒"] as const;

function formatElapsedShort(ms?: number): string {
  if (!ms || ms <= 0) return "0.0s";
  return ms >= 60_000
    ? `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`
    : `${(ms / 1000).toFixed(1)}s`;
}

/**
 * 纯函数：渲染 Subagent 多路树形实时看板 / 交付卡行数组
 */
export function renderSubagentBoardLines(
  lanes: ToolProgressLane[],
  opts?: { maxCols?: number; frameIndex?: number; finalized?: boolean },
): string[] {
  const c = getActiveTheme().colors;
  const maxCols = Math.max(48, Math.min(opts?.maxCols ?? 96, 120));
  const spin = LANE_SPINNER[Math.abs(opts?.frameIndex ?? 0) % LANE_SPINNER.length]!;
  const doneCount = lanes.filter((l) => l.status === "done" || l.status === "failed").length;
  const okCount = lanes.filter((l) => l.status === "done").length;
  const maxElapsed = lanes.reduce((acc, l) => Math.max(acc, l.elapsedMs ?? 0), 0);

  const statusText = opts?.finalized
    ? `${okCount}/${lanes.length} 成功 · ${formatElapsedShort(maxElapsed)}`
    : `${doneCount}/${lanes.length} 完成 · ${formatElapsedShort(maxElapsed)}`;
  const headerIcon = opts?.finalized ? (okCount === lanes.length ? `${c.success}✓` : `${c.warning}⚠`) : `${c.primary}${spin}`;
  const lines: string[] = [
    `  ${headerIcon} ${c.bold}Subagent 进度${c.reset} ${c.muted}(${lanes.length} 路 · ${statusText})${c.reset}`,
  ];

  const iconMap: Record<ToolProgressLane["status"], string> = {
    pending: `${c.muted}○${c.reset}`,
    running: `${c.primary}${spin}${c.reset}`,
    done: `${c.success}✓${c.reset}`,
    failed: `${c.error}✗${c.reset}`,
  };

  for (let i = 0; i < lanes.length; i++) {
    const lane = lanes[i]!;
    const branch = i === lanes.length - 1 ? "└─" : "├─";
    const stepPart =
      typeof lane.step === "number" && lane.step > 0
        ? lane.maxSteps
          ? `S${lane.step}/${lane.maxSteps}`
          : `${lane.step}步`
        : "";
    const toolPart = lane.tool ? `· ${lane.tool}` : "";
    const timePart = lane.elapsedMs ? `· ${formatElapsedShort(lane.elapsedMs)}` : "";
    const costPart =
      typeof lane.costUsd === "number" && lane.costUsd > 0
        ? `· $${lane.costUsd.toFixed(4)}`
        : "";
    const wtPart = lane.worktreeBranch ? `[wt:${lane.worktreeBranch}]` : "";
    const meta = [stepPart, toolPart, timePart, costPart, wtPart].filter(Boolean).join(" ");
    const detail = lane.detail ? ` ${lane.detail.replace(/\s+/g, " ").trim()}` : "";
    const rawBody = `${lane.label}  ${meta}${detail}`;
    const clipped = clipByTerminalWidth(rawBody, Math.max(24, maxCols - 8));
    lines.push(`  ${c.muted}${branch}${c.reset} ${iconMap[lane.status]} ${clipped}`);
  }

  if (opts?.finalized) {
    const wtBranches = [
      ...new Set(lanes.map((l) => l.worktreeBranch).filter((b): b is string => Boolean(b))),
    ];
    if (wtBranches.length > 0) {
      const mergeHint = clipByTerminalWidth(
        `合并分支: ${wtBranches.map((b) => `git merge ${b}`).join(" && ")}`,
        Math.max(24, maxCols - 6),
      );
      lines.push(`  ${c.muted}↳ ${mergeHint}${c.reset}`);
    }
  }

  return lines;
}

/**
 * TTY 原地无闪烁刷新控制器：用于多路 Subagent 并行进度树形看板（自带 250ms 心跳防秒表冻住）
 */
export class SubagentLiveBoard {
  private renderedLineCount = 0;
  private frameIndex = 0;
  private lastLanes: ToolProgressLane[] = [];
  private laneUpdatedAt = new Map<string, number>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private finalized = false;

  constructor(private readonly stream: { isTTY?: boolean; columns?: number; write(s: string): unknown } = defaultOutput) {}

  update(lanes: ToolProgressLane[]): void {
    if (lanes.length === 0 || this.finalized) return;
    const now = Date.now();
    this.lastLanes = lanes.map((l) => ({ ...l }));
    for (const l of this.lastLanes) {
      this.laneUpdatedAt.set(l.id, now);
    }
    this.frameIndex++;
    if (!this.stream.isTTY) return;
    this.paint(false);
    this.ensureHeartbeat();
  }

  finalize(finalLanes?: ToolProgressLane[]): boolean {
    if (this.finalized) return false;
    this.stopHeartbeat();
    const lanes = finalLanes && finalLanes.length > 0 ? finalLanes : this.lastLanes;
    if (lanes.length === 0) return false;
    this.finalized = true;
    this.lastLanes = lanes;
    if (this.stream.isTTY) {
      this.paint(true);
    } else {
      const lines = renderSubagentBoardLines(lanes, { maxCols: 96, finalized: true });
      this.stream.write(`${lines.join("\n")}\n`);
    }
    this.renderedLineCount = 0;
    return true;
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer || !this.stream.isTTY) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.finalized || this.lastLanes.length === 0) {
        this.stopHeartbeat();
        return;
      }
      if (!this.lastLanes.some((l) => l.status === "running")) return;
      this.frameIndex++;
      this.paint(false);
    }, 250);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private paint(finalized: boolean): void {
    const now = Date.now();
    const liveLanes = finalized
      ? this.lastLanes
      : this.lastLanes.map((l) => {
          if (l.status !== "running") return l;
          const delta = Math.max(0, now - (this.laneUpdatedAt.get(l.id) ?? now));
          return { ...l, elapsedMs: (l.elapsedMs ?? 0) + delta };
        });
    const lines = renderSubagentBoardLines(liveLanes, {
      maxCols: (this.stream.columns || 100) - 2,
      frameIndex: this.frameIndex,
      finalized,
    });
    let buf = "";
    if (this.renderedLineCount > 0) {
      buf += `\x1b[${this.renderedLineCount}A`;
    }
    buf += `\r\x1b[J${lines.join("\n")}\n`;
    buf += getBottomDockRepaintSequence();
    this.stream.write(buf);
    this.renderedLineCount = lines.length;
  }
}

/**
 * 纯函数：渲染 74 列黄金版心紧凑 Task List 进度卡
 */
export function renderTaskListCard(
  tasks: TaskListItem[],
  opts?: { maxCols?: number },
): string {
  if (tasks.length === 0) return "";
  const c = getActiveTheme().colors;
  const maxCols = Math.max(48, Math.min(opts?.maxCols ?? 74, 96));
  const doneCount = tasks.filter((t) => t.status === "done" || t.status === "skipped").length;
  const pct = Math.round((doneCount / tasks.length) * 100);
  const barWidth = 10;
  const filled = Math.round((doneCount / tasks.length) * barWidth);
  const bar = `${c.success}${"━".repeat(filled)}${c.muted}${"─".repeat(barWidth - filled)}${c.reset}`;

  const statusIcon: Record<TaskListItem["status"], string> = {
    done: `${c.success}✓${c.reset}`,
    in_progress: `${c.primary}◐${c.reset}`,
    pending: `${c.muted}○${c.reset}`,
    failed: `${c.error}✗${c.reset}`,
    skipped: `${c.muted}⊘${c.reset}`,
  };

  const lines: string[] = [
    `${c.primary}╭─ 📋 任务进度${c.reset}  ${bar} ${c.bold}${doneCount}/${tasks.length}${c.reset} ${c.muted}(${pct}%)${c.reset}`,
  ];
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i]!;
    const edge = i === tasks.length - 1 ? "╰─" : "│ ";
    const detail = t.detail ? ` · ${t.detail}` : "";
    const text = clipByTerminalWidth(`${i + 1}. ${t.title}${detail}`, maxCols - 10);
    const titleColor = t.status === "in_progress" ? `${c.bold}${c.primary}` : t.status === "done" ? c.muted : "";
    lines.push(`${c.primary}${edge}${c.reset} ${statusIcon[t.status]} ${titleColor}${text}${c.reset}`);
  }
  return lines.join("\n");
}

/**
 * 纯函数：生成底栏 StatusBar 紧凑任务进度胶囊（如 `[3/5] ◐ 修复协议合并`）
 */
export function formatTaskDockBadge(tasks: TaskListItem[]): string | undefined {
  if (tasks.length === 0) return undefined;
  const doneCount = tasks.filter((t) => t.status === "done" || t.status === "skipped").length;
  const active = tasks.find((t) => t.status === "in_progress");
  if (!active) {
    return doneCount === tasks.length ? `✓ ${doneCount}/${tasks.length}` : `[${doneCount}/${tasks.length}]`;
  }
  return `[${doneCount}/${tasks.length}] ◐ ${clipByTerminalWidth(active.title, 22)}`;
}
