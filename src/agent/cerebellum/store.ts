import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getProjectDataDir } from "../../paths.ts";
import { createLogger } from "../../logger.ts";
import type {
  CerebellumEventRecord,
  CerebellumPendingJob,
  CerebellumPersistedState,
  CerebellumRunRecord,
  CerebellumStorePort,
  CerebellumTaskMetrics,
} from "./types.ts";

const log = createLogger("cerebellum:store");

const STATE_FILE = "state.json";
const PENDING_JOBS_FILE = "pending-jobs.jsonl";
const RUNS_FILE = "runs.jsonl";
const EVENTS_FILE = "events.jsonl";
const MAX_EVENTS_BYTES = 512 * 1024;
const MAX_RUNS_BYTES = 1024 * 1024;

export function createEmptyTaskMetrics(): CerebellumTaskMetrics {
  return {
    ruleHits: 0,
    cacheHits: 0,
    llmCalls: 0,
    fallbackCalls: 0,
    degraded: 0,
    timeouts: 0,
    errors: 0,
    queued: 0,
    totalLatencyMs: 0,
    latencySamples: 0,
    maxLatencyMs: 0,
    estimatedSavedTokens: 0,
    lastRunAt: 0,
  };
}

export function createEmptyPersistedState(now = Date.now()): CerebellumPersistedState {
  return {
    schemaVersion: 1,
    updatedAt: now,
    tasks: {},
  };
}

function sanitizeMetrics(raw: unknown): CerebellumTaskMetrics {
  const base = createEmptyTaskMetrics();
  if (!raw || typeof raw !== "object") return base;
  const r = raw as Record<string, unknown>;
  const num = (k: keyof CerebellumTaskMetrics): number =>
    typeof r[k] === "number" && Number.isFinite(r[k] as number) && (r[k] as number) >= 0
      ? (r[k] as number)
      : 0;
  return {
    ruleHits: num("ruleHits"),
    cacheHits: num("cacheHits"),
    llmCalls: num("llmCalls"),
    fallbackCalls: num("fallbackCalls"),
    degraded: num("degraded"),
    timeouts: num("timeouts"),
    errors: num("errors"),
    queued: num("queued"),
    totalLatencyMs: num("totalLatencyMs"),
    latencySamples: num("latencySamples"),
    maxLatencyMs: num("maxLatencyMs"),
    estimatedSavedTokens: num("estimatedSavedTokens"),
    lastRunAt: num("lastRunAt"),
  };
}

export function getDefaultCerebellumDir(cwd: string): string {
  return getProjectDataDir(cwd, "cerebellum");
}

/**
 * 零依赖文件持久化实现（原子写入 state.json + 坏行自愈 pending-jobs.jsonl + 自动轮转 events.jsonl）
 */
export class FileCerebellumStore implements CerebellumStorePort {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private ensureDir(): void {
    if (!existsSync(this.dir)) {
      mkdirSync(this.dir, { recursive: true });
    }
  }

  loadState(): CerebellumPersistedState {
    const filePath = join(this.dir, STATE_FILE);
    if (!existsSync(filePath)) return createEmptyPersistedState();
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object") return createEmptyPersistedState();
      const rawTasks = parsed.tasks && typeof parsed.tasks === "object"
        ? (parsed.tasks as Record<string, unknown>)
        : {};
      const tasks: Record<string, CerebellumTaskMetrics> = {};
      for (const [k, v] of Object.entries(rawTasks)) {
        tasks[k] = sanitizeMetrics(v);
      }
      return {
        schemaVersion: 1,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
        tasks,
      };
    } catch (err) {
      log.warn("读取小脑持久化状态失败，已回退为空状态", {
        filePath,
        error: err instanceof Error ? err.message : String(err),
      });
      return createEmptyPersistedState();
    }
  }

  saveState(state: CerebellumPersistedState): void {
    try {
      this.ensureDir();
      const filePath = join(this.dir, STATE_FILE);
      const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
      writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf-8");
      renameSync(tmpPath, filePath);
    } catch (err) {
      log.warn("写入小脑持久化状态失败", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  loadPendingJobs(): CerebellumPendingJob[] {
    const filePath = join(this.dir, PENDING_JOBS_FILE);
    if (!existsSync(filePath)) return [];
    try {
      const lines = readFileSync(filePath, "utf-8").split("\n");
      const jobs: CerebellumPendingJob[] = [];
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed) as Partial<CerebellumPendingJob>;
          if (
            typeof obj.id === "string" &&
            typeof obj.taskId === "string" &&
            typeof obj.expiresAt === "number"
          ) {
            jobs.push({
              id: obj.id,
              taskId: obj.taskId,
              dedupeKey: typeof obj.dedupeKey === "string" ? obj.dedupeKey : undefined,
              payload: obj.payload,
              createdAt: typeof obj.createdAt === "number" ? obj.createdAt : Date.now(),
              expiresAt: obj.expiresAt,
              attempts: typeof obj.attempts === "number" ? obj.attempts : 0,
              maxAttempts: typeof obj.maxAttempts === "number" ? obj.maxAttempts : 3,
              lastError: typeof obj.lastError === "string" ? obj.lastError : undefined,
            });
          }
        } catch {
          // 跳过崩溃残缺行，保证队列自愈
        }
      }
      return jobs;
    } catch (err) {
      log.warn("读取小脑待办队列失败", {
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  savePendingJobs(jobs: CerebellumPendingJob[]): void {
    try {
      this.ensureDir();
      const filePath = join(this.dir, PENDING_JOBS_FILE);
      const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
      const content = jobs.map((j) => JSON.stringify(j)).join("\n") + (jobs.length > 0 ? "\n" : "");
      writeFileSync(tmpPath, content, "utf-8");
      renameSync(tmpPath, filePath);
    } catch (err) {
      log.warn("写入小脑待办队列失败", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  appendRun(record: CerebellumRunRecord): void {
    try {
      this.ensureDir();
      const filePath = join(this.dir, RUNS_FILE);
      if (existsSync(filePath) && statSync(filePath).size >= MAX_RUNS_BYTES) {
        renameSync(filePath, `${filePath}.1`);
      }
      appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf-8");
    } catch {
      // 流水落盘非关键路径，静默容错
    }
  }

  loadRecentRuns(limit = 300): CerebellumRunRecord[] {
    const parseFile = (p: string): CerebellumRunRecord[] => {
      if (!existsSync(p)) return [];
      const out: CerebellumRunRecord[] = [];
      try {
        for (const line of readFileSync(p, "utf-8").split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const obj = JSON.parse(trimmed) as Partial<CerebellumRunRecord>;
            if (
              typeof obj.ts === "number" &&
              typeof obj.taskId === "string" &&
              typeof obj.source === "string"
            ) {
              out.push({
                ts: obj.ts,
                sessionId: typeof obj.sessionId === "string" ? obj.sessionId : undefined,
                taskId: obj.taskId,
                priority: obj.priority ?? "P2",
                source: obj.source,
                latencyMs: typeof obj.latencyMs === "number" ? obj.latencyMs : 0,
                savedTokens: typeof obj.savedTokens === "number" ? obj.savedTokens : 0,
                model: typeof obj.model === "string" ? obj.model : undefined,
                summary: typeof obj.summary === "string" ? obj.summary : undefined,
                error: typeof obj.error === "string" ? obj.error : undefined,
              });
            }
          } catch {
            // 跳过崩溃残缺行
          }
        }
      } catch {
        // 忽略读取异常
      }
      return out;
    };

    const current = parseFile(join(this.dir, RUNS_FILE));
    if (current.length >= limit) {
      return current.slice(-limit);
    }
    const prev = parseFile(join(this.dir, `${RUNS_FILE}.1`));
    const merged = [...prev, ...current];
    return merged.slice(-limit);
  }

  appendEvent(event: CerebellumEventRecord): void {
    try {
      this.ensureDir();
      const filePath = join(this.dir, EVENTS_FILE);
      if (existsSync(filePath) && statSync(filePath).size >= MAX_EVENTS_BYTES) {
        renameSync(filePath, `${filePath}.1`);
      }
      appendFileSync(filePath, `${JSON.stringify(event)}\n`, "utf-8");
    } catch {
      // 事件日志非关键路径，静默容错
    }
  }
}

/**
 * 内存持久化端口（用于单测或无盘沙箱环境）
 */
export class MemoryCerebellumStore implements CerebellumStorePort {
  private state: CerebellumPersistedState = createEmptyPersistedState();
  private jobs: CerebellumPendingJob[] = [];
  private runs: CerebellumRunRecord[] = [];
  public readonly events: CerebellumEventRecord[] = [];

  loadState(): CerebellumPersistedState {
    return JSON.parse(JSON.stringify(this.state)) as CerebellumPersistedState;
  }

  saveState(state: CerebellumPersistedState): void {
    this.state = JSON.parse(JSON.stringify(state)) as CerebellumPersistedState;
  }

  loadPendingJobs(): CerebellumPendingJob[] {
    return JSON.parse(JSON.stringify(this.jobs)) as CerebellumPendingJob[];
  }

  savePendingJobs(jobs: CerebellumPendingJob[]): void {
    this.jobs = JSON.parse(JSON.stringify(jobs)) as CerebellumPendingJob[];
  }

  appendRun(record: CerebellumRunRecord): void {
    this.runs.push(record);
    if (this.runs.length > 500) {
      this.runs = this.runs.slice(-500);
    }
  }

  loadRecentRuns(limit = 300): CerebellumRunRecord[] {
    return this.runs.slice(-limit);
  }

  appendEvent(event: CerebellumEventRecord): void {
    this.events.push(event);
  }
}
