import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { parseYaml } from "../config/yaml.ts";

export type PlanStatus = "pending" | "running" | "done" | "rejected";

/** 未理睬/已拒绝方案默认保留 3 天 */
export const DEFAULT_PLAN_RETENTION_DAYS = 3;
/** 已执行完毕 (done) 的方案默认保留 12 小时（半天，方便复盘验收），超时自动清理 */
export const DEFAULT_DONE_PLAN_RETENTION_HOURS = 12;
const DEFAULT_CLEANUP_INTERVAL_MS = 60 * 60 * 1000; // 每小时巡检一次（兼容 12h 粒度）

export interface PlanRecord {
  filePath: string;
  fileName: string;
  status: PlanStatus;
  sessionId: string;
  createdAt: string;
  updatedAt: string;
  body: string;
  summary: string;
  remainingDays: number;
  remainingHours: number;
}

function parseFrontmatter(raw: string): {
  meta: Record<string, string>;
  body: string;
} {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { meta: {}, body: raw.trim() };
  }
  const parsed = parseYaml(match[1]!);
  const meta: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === "string") meta[k] = v;
  }
  return { meta, body: match[2]!.trim() };
}

function serializePlanFile(
  meta: {
    status: PlanStatus;
    sessionId: string;
    createdAt: string;
    updatedAt: string;
  },
  body: string,
): string {
  return [
    "---",
    `status: ${meta.status}`,
    `session_id: ${JSON.stringify(meta.sessionId)}`,
    `created_at: ${JSON.stringify(meta.createdAt)}`,
    `updated_at: ${JSON.stringify(meta.updatedAt)}`,
    "---",
    "",
    body.trim(),
    "",
  ].join("\n");
}

function extractSummary(body: string): string {
  const line = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith("---"));
  if (!line) return "(空方案)";
  return line.replace(/^#+\s*/, "").slice(0, 60);
}

/**
 * 保存一条新的 Plan 方案（按 sessionId + nodeId 唯一命名，多窗口/多方案互不覆盖）
 */
export function savePlan(
  plansDir: string,
  params: { sessionId: string; nodeId?: string | null; content: string },
): { filePath: string; fileName: string } {
  mkdirSync(plansDir, { recursive: true });
  const nodeTag = params.nodeId || Date.now().toString(36);
  const fileName = `plan-${params.sessionId}-${nodeTag}.md`;
  const filePath = join(plansDir, fileName);
  const now = new Date().toISOString();
  const text = serializePlanFile(
    {
      status: "pending",
      sessionId: params.sessionId,
      createdAt: now,
      updatedAt: now,
    },
    params.content,
  );
  writeFileSync(filePath, text, "utf-8");
  return { filePath, fileName };
}

function getTtlMsForStatus(
  status: PlanStatus,
  retentionDays: number,
  doneRetentionHours: number,
): number {
  if (status === "done") {
    return Math.max(0, doneRetentionHours) * 60 * 60 * 1000;
  }
  return Math.max(0, retentionDays) * 24 * 60 * 60 * 1000;
}

/**
 * 读取并解析单个 Plan 文件
 */
export function loadPlan(
  filePath: string,
  retentionDays: number = DEFAULT_PLAN_RETENTION_DAYS,
  nowMs: number = Date.now(),
  doneRetentionHours: number = DEFAULT_DONE_PLAN_RETENTION_HOURS,
): PlanRecord | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, "utf-8");
    const st = statSync(filePath);
    const { meta, body } = parseFrontmatter(raw);
    const rawStatus = meta.status;
    const status: PlanStatus =
      rawStatus === "running" ||
      rawStatus === "done" ||
      rawStatus === "rejected"
        ? rawStatus
        : "pending";
    const createdAt = meta.created_at || new Date(st.birthtimeMs || st.mtimeMs).toISOString();
    const updatedAt = meta.updated_at || new Date(st.mtimeMs).toISOString();
    const updatedMs = Date.parse(updatedAt) || st.mtimeMs;
    const ttlMs = getTtlMsForStatus(status, retentionDays, doneRetentionHours);
    const remainingMs = Math.max(0, updatedMs + ttlMs - nowMs);
    const remainingHours = Number((remainingMs / (60 * 60 * 1000)).toFixed(1));
    const remainingDays = Number((remainingMs / (24 * 60 * 60 * 1000)).toFixed(1));

    return {
      filePath,
      fileName: basename(filePath),
      status,
      sessionId: meta.session_id || "",
      createdAt,
      updatedAt,
      body,
      summary: extractSummary(body),
      remainingDays,
      remainingHours,
    };
  } catch {
    return null;
  }
}

/**
 * 更新 Plan 状态（如 pending -> running / rejected），并刷新 updated_at
 */
export function updatePlanStatus(
  filePath: string,
  status: PlanStatus,
): boolean {
  const existing = loadPlan(filePath);
  if (!existing) return false;
  try {
    const text = serializePlanFile(
      {
        status,
        sessionId: existing.sessionId,
        createdAt: existing.createdAt,
        updatedAt: new Date().toISOString(),
      },
      existing.body,
    );
    writeFileSync(filePath, text, "utf-8");
    return true;
  } catch {
    return false;
  }
}

/**
 * 执行完毕后立即删除 Plan 文件（零残留）
 */
export function deletePlan(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 列出所有未清理的 Plan 方案（按更新时间倒序）
 */
export function listPlans(
  plansDir: string,
  retentionDays: number = DEFAULT_PLAN_RETENTION_DAYS,
  nowMs: number = Date.now(),
): PlanRecord[] {
  if (!existsSync(plansDir)) return [];
  const records: PlanRecord[] = [];
  for (const name of readdirSync(plansDir)) {
    if (!name.endsWith(".md")) continue;
    const rec = loadPlan(join(plansDir, name), retentionDays, nowMs);
    if (rec) records.push(rec);
  }
  return records.sort(
    (a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0),
  );
}

/**
 * 自动清理过期 Plan 文件：
 * - status === "done"：保留 12 小时（半天）后自动清理
 * - status === "pending" / "rejected" / "running"：保留 retentionDays 天（默认 3 天）后自动清理
 */
export function pruneExpiredPlans(
  plansDir: string,
  retentionDays: number = DEFAULT_PLAN_RETENTION_DAYS,
  nowMs: number = Date.now(),
  doneRetentionHours: number = DEFAULT_DONE_PLAN_RETENTION_HOURS,
): number {
  if (!existsSync(plansDir)) return 0;
  let removed = 0;

  for (const name of readdirSync(plansDir)) {
    if (!name.endsWith(".md")) continue;
    const filePath = join(plansDir, name);
    try {
      const rec = loadPlan(filePath, retentionDays, nowMs, doneRetentionHours);
      const st = statSync(filePath);
      const status: PlanStatus = rec?.status ?? "pending";
      const refMs = rec ? Date.parse(rec.updatedAt) || st.mtimeMs : st.mtimeMs;
      const ttlMs = getTtlMsForStatus(status, retentionDays, doneRetentionHours);
      if (nowMs - refMs >= ttlMs) {
        unlinkSync(filePath);
        removed++;
      }
    } catch {
      // 忽略单文件异常
    }
  }
  return removed;
}

/**
 * 手动一键清空全部 Plan 文件
 */
export function cleanAllPlans(plansDir: string): number {
  if (!existsSync(plansDir)) return 0;
  let removed = 0;
  for (const name of readdirSync(plansDir)) {
    if (!name.endsWith(".md")) continue;
    try {
      unlinkSync(join(plansDir, name));
      removed++;
    } catch {
      // 忽略
    }
  }
  return removed;
}

/**
 * 启动后台定时清理器（默认每 6 小时执行一次，调用 unref() 绝不阻塞进程正常退出）
 */
export function startPlanCleanupTimer(
  plansDir: string,
  retentionDays: number = DEFAULT_PLAN_RETENTION_DAYS,
  intervalMs: number = DEFAULT_CLEANUP_INTERVAL_MS,
): { stop: () => void } {
  const timer = setInterval(() => {
    pruneExpiredPlans(plansDir, retentionDays);
  }, intervalMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  return {
    stop: () => clearInterval(timer),
  };
}
