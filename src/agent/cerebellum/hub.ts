import { randomUUID } from "node:crypto";
import {
  getFastModelHealthTracker,
  isFastModelFatallyUnhealthy,
  resolveHealthyFastModel,
  type FastModelHealthSnapshot,
} from "../../llm/health.ts";
import { createLogger } from "../../logger.ts";
import {
  createEmptyPersistedState,
  createEmptyTaskMetrics,
  MemoryCerebellumStore,
} from "./store.ts";
import type {
  CerebellumDegradePolicy,
  CerebellumExecContext,
  CerebellumHubOptions,
  CerebellumMiddleware,
  CerebellumPendingJob,
  CerebellumPersistedState,
  CerebellumPriority,
  CerebellumReport,
  CerebellumReportScope,
  CerebellumReportTaskRow,
  CerebellumResult,
  CerebellumRunOptions,
  CerebellumRunRecord,
  CerebellumStatsSnapshot,
  CerebellumStorePort,
  CerebellumTask,
  CerebellumTaskExecution,
  CerebellumTaskMetrics,
} from "./types.ts";

const log = createLogger("cerebellum:hub");

const DEFAULT_TIMEOUT_BY_PRIORITY: Record<CerebellumPriority, number> = {
  P0: 12_000,
  P1: 1_800,
  P2: 4_500,
  P3: 15_000,
};

const CONCURRENCY_BY_PRIORITY: Record<CerebellumPriority, number> = {
  P0: 4,
  P1: 2,
  P2: 2,
  P3: 1,
};

const DEFAULT_DEGRADE_BY_PRIORITY: Record<CerebellumPriority, CerebellumDegradePolicy> = {
  P0: "fallback-main",
  P1: "rule-only",
  P2: "rule-only",
  P3: "skip",
};

const DEFAULT_JOB_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_JOBS = 100;
const MAX_RECENT_RUNS = 250;

const WINDOW_MS_BY_SCOPE: Partial<Record<CerebellumReportScope, number>> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
};

const WINDOW_LABEL_BY_SCOPE: Record<CerebellumReportScope, string> = {
  session: "本会话",
  recent: "最近流水",
  "24h": "最近 24 小时",
  "7d": "最近 7 天",
  all: "历史累计",
};

function computeP95(latencies: number[]): number {
  if (latencies.length === 0) return 0;
  const sorted = [...latencies].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return Math.round(sorted[idx]!);
}

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

class SimpleSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active++;
      return () => this.release();
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
    this.active++;
    return () => this.release();
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) next();
  }
}

function createMergedAbortSignal(
  timeoutMs: number,
  external?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void; isTimedOut: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(external?.reason ?? new Error("aborted"));
  };
  if (external?.aborted) {
    onExternalAbort();
  } else if (external) {
    external.addEventListener("abort", onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`cerebellum task timeout (${timeoutMs}ms)`));
  }, timeoutMs);
  (timer as unknown as { unref?: () => void }).unref?.();

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (external) {
        external.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}

/**
 * 小脑统一协作中枢（CerebellumHub）：
 * - 声明式任务注册表（支持内置与 Mini-Cordis 插件动态挂载/卸载）
 * - 四级优先级舱壁隔离（P0/P1/P2/P3 独立并发槽）
 * - 联动 FastModelHealthTracker 的 429 背压冻结与分级降级
 * - 短时内存 LRU 缓存 + 持久化 ROI 统计 + P3 持久化待办续跑队列
 */
export class CerebellumHub {
  private readonly store: CerebellumStorePort;
  private readonly nowFn: () => number;
  private readonly backpressureWindowMs: number;
  private readonly maxCacheEntries: number;
  private getFastModelFn: () => string;
  private getMainModelFn: () => string;
  private getSessionIdFn: () => string | undefined = () => undefined;

  private readonly tasks = new Map<string, CerebellumTask<unknown, unknown>>();
  private readonly middlewares: CerebellumMiddleware[] = [];
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<CerebellumResult<unknown>>>();
  private readonly semaphores: Record<CerebellumPriority, SimpleSemaphore>;

  private state: CerebellumPersistedState;
  private pendingJobs: CerebellumPendingJob[];
  private recentRuns: CerebellumRunRecord[];
  private backpressureUntil = 0;
  private dirtyState = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeHealth: (() => void) | null = null;
  private draining = false;

  constructor(private readonly opts: CerebellumHubOptions) {
    this.store = opts.store ?? new MemoryCerebellumStore();
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.backpressureWindowMs = opts.backpressureWindowMs ?? 5 * 60 * 1000;
    this.maxCacheEntries = opts.maxCacheEntries ?? 128;
    this.getFastModelFn = opts.getFastModel;
    this.getMainModelFn = opts.getMainModel;

    this.semaphores = {
      P0: new SimpleSemaphore(CONCURRENCY_BY_PRIORITY.P0),
      P1: new SimpleSemaphore(CONCURRENCY_BY_PRIORITY.P1),
      P2: new SimpleSemaphore(CONCURRENCY_BY_PRIORITY.P2),
      P3: new SimpleSemaphore(CONCURRENCY_BY_PRIORITY.P3),
    };

    this.state = this.store.loadState();
    if (!this.state || typeof this.state.tasks !== "object") {
      this.state = createEmptyPersistedState(this.nowFn());
    }
    this.pendingJobs = this.pruneExpiredJobs(this.store.loadPendingJobs());
    this.recentRuns = this.store.loadRecentRuns?.(MAX_RECENT_RUNS) ?? [];

    const tracker = getFastModelHealthTracker(opts.client);
    if (tracker) {
      this.unsubscribeHealth = tracker.subscribe((snap) => this.onHealthChange(snap));
    }
  }

  /** 动态重绑大小脑模型读取函数（供 REPL / RpcEngine 切换会话级模型后实时同步，防陈旧闭包） */
  setModelGetters(getters: {
    getFastModel?: () => string;
    getMainModel?: () => string;
  }): void {
    if (getters.getFastModel) this.getFastModelFn = getters.getFastModel;
    if (getters.getMainModel) this.getMainModelFn = getters.getMainModel;
  }

  /** 动态绑定当前活跃会话 ID 读取函数（供 REPL / RpcEngine / Headless 按会话归因流水） */
  setSessionIdGetter(fn: () => string | undefined): void {
    this.getSessionIdFn = fn;
  }

  private onHealthChange(snap: FastModelHealthSnapshot): void {
    const now = this.nowFn();
    if (snap.status === "healthy") {
      if (this.backpressureUntil > now) {
        this.backpressureUntil = 0;
        this.store.appendEvent?.({
          ts: now,
          kind: "backpressure_off",
          detail: "小脑健康状态恢复，自动解除 P3 背压冻结",
        });
      }
      return;
    }

    if (snap.kind === "rate_limit" || (!snap.isFatal && snap.consecutiveFailures >= 2)) {
      this.activateBackpressure(
        `${snap.shortReason ?? snap.kind ?? "soft_error"} (连续失败 ${snap.consecutiveFailures} 次)`,
      );
    }
  }

  /** 手动或由外部限流信号触发背压冻结（仅冻结 P3 后台任务，保住 P0/P1 前台通道） */
  activateBackpressure(reason: string, durationMs = this.backpressureWindowMs): void {
    const now = this.nowFn();
    const nextUntil = now + Math.max(1_000, durationMs);
    const wasActive = this.backpressureUntil > now;
    this.backpressureUntil = Math.max(this.backpressureUntil, nextUntil);
    if (!wasActive) {
      log.warn("激活小脑 P3 背压冻结", { reason, durationMs });
      this.store.appendEvent?.({
        ts: now,
        kind: "backpressure_on",
        detail: reason,
      });
    }
  }

  isBackpressureActive(): boolean {
    return this.backpressureUntil > this.nowFn();
  }

  /** 注册可插拔小脑任务，返回可逆 Disposer（便于插件卸载自动清理） */
  registerTask<TIn, TOut>(task: CerebellumTask<TIn, TOut>): () => void {
    if (this.tasks.has(task.id)) {
      log.warn("覆盖已注册的小脑任务", { taskId: task.id });
    }
    this.tasks.set(task.id, task as CerebellumTask<unknown, unknown>);
    return () => {
      if (this.tasks.get(task.id) === (task as CerebellumTask<unknown, unknown>)) {
        this.tasks.delete(task.id);
      }
    };
  }

  hasTask(taskId: string): boolean {
    return this.tasks.has(taskId);
  }

  listTasks(): Array<{ id: string; priority: CerebellumPriority; description?: string; durable?: boolean }> {
    return Array.from(this.tasks.values()).map((t) => ({
      id: t.id,
      priority: t.priority,
      description: t.description,
      durable: t.durable,
    }));
  }

  /** 注册全局拦截中间件（可逆 Disposer） */
  use(middleware: CerebellumMiddleware): () => void {
    this.middlewares.push(middleware);
    return () => {
      const idx = this.middlewares.indexOf(middleware);
      if (idx >= 0) this.middlewares.splice(idx, 1);
    };
  }

  /** 按已注册 taskId 执行小脑任务 */
  async run<TIn, TOut>(
    taskId: string,
    input: TIn,
    runOpts?: CerebellumRunOptions,
  ): Promise<CerebellumResult<TOut>> {
    const task = this.tasks.get(taskId) as CerebellumTask<TIn, TOut> | undefined;
    if (!task) {
      return {
        ok: false,
        taskId,
        source: "degraded",
        latencyMs: 0,
        error: `未注册的小脑任务: ${taskId}`,
      };
    }
    return this.executeTask(task, input, runOpts);
  }

  /**
   * 供尚未独立抽离为注册任务的既有模块一行接入中枢治理（享有舱壁、健康熔断、背压与持久化指标）
   */
  async runAdhoc<TOut>(
    spec: {
      id: string;
      priority: CerebellumPriority;
      timeoutMs?: number;
      degradePolicy?: CerebellumDegradePolicy;
      execute: (ctx: CerebellumExecContext) => Promise<CerebellumTaskExecution<TOut>>;
    },
    runOpts?: CerebellumRunOptions,
  ): Promise<CerebellumResult<TOut>> {
    const adhocTask: CerebellumTask<undefined, TOut> = {
      id: spec.id,
      priority: spec.priority,
      timeoutMs: spec.timeoutMs,
      degradePolicy: spec.degradePolicy,
      execute: (_input, ctx) => spec.execute(ctx),
    };
    return this.executeTask(adhocTask, undefined, runOpts);
  }

  private async executeTask<TIn, TOut>(
    task: CerebellumTask<TIn, TOut>,
    input: TIn,
    runOpts?: CerebellumRunOptions,
  ): Promise<CerebellumResult<TOut>> {
    const startedAt = this.nowFn();
    const metrics = this.ensureMetrics(task.id);
    const mwCtx = { taskId: task.id, priority: task.priority, input };

    for (const mw of this.middlewares) {
      await mw.beforeRun?.(mwCtx);
    }

    const resolvedSessionId = runOpts?.sessionId ?? this.getSessionIdFn();
    let runSummary = runOpts?.summary;
    let runModel: string | undefined;

    const finalize = async (res: CerebellumResult<TOut>): Promise<CerebellumResult<TOut>> => {
      const now = this.nowFn();
      metrics.lastRunAt = now;
      metrics.totalLatencyMs += res.latencyMs;
      metrics.latencySamples += 1;
      if (res.latencyMs > metrics.maxLatencyMs) {
        metrics.maxLatencyMs = res.latencyMs;
      }
      if (res.estimatedSavedTokens && res.estimatedSavedTokens > 0) {
        metrics.estimatedSavedTokens += res.estimatedSavedTokens;
      }
      const record: CerebellumRunRecord = {
        ts: now,
        sessionId: resolvedSessionId,
        taskId: task.id,
        priority: task.priority,
        source: res.source,
        latencyMs: Math.max(0, Math.round(res.latencyMs)),
        savedTokens: res.estimatedSavedTokens ?? 0,
        ...(runModel ? { model: runModel } : {}),
        ...(runSummary ? { summary: runSummary.slice(0, 80) } : {}),
        ...(res.error ? { error: res.error.slice(0, 120) } : {}),
      };
      this.recentRuns.push(record);
      if (this.recentRuns.length > MAX_RECENT_RUNS) {
        this.recentRuns.shift();
      }
      this.store.appendRun?.(record);

      this.scheduleFlush();
      for (const mw of this.middlewares) {
        await mw.afterRun?.(mwCtx, res as CerebellumResult<unknown>);
      }
      return res;
    };

    // 1. 0ms 规则快路径（绝不碰网络）
    if (task.tryRule) {
      try {
        const ruleVal = task.tryRule(input);
        if (ruleVal !== null && ruleVal !== undefined) {
          metrics.ruleHits += 1;
          return finalize({
            ok: true,
            taskId: task.id,
            source: "rule",
            latencyMs: this.nowFn() - startedAt,
            value: ruleVal,
          });
        }
      } catch (err) {
        log.warn("小脑规则快路径异常，继续走后续流程", {
          taskId: task.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (runOpts?.rulesOnly) {
      metrics.degraded += 1;
      return finalize({
        ok: false,
        taskId: task.id,
        source: "degraded",
        latencyMs: this.nowFn() - startedAt,
        error: "rules_only_miss",
      });
    }

    // 2. 内存 TTL 短缓存
    const cacheKey =
      !runOpts?.bypassCache && task.cacheTtlMs && task.cacheTtlMs > 0 && task.cacheKey
        ? `${task.id}::${task.cacheKey(input) ?? ""}`
        : undefined;
    if (cacheKey && !cacheKey.endsWith("::")) {
      const hit = this.getCache<TOut>(cacheKey);
      if (hit !== undefined) {
        metrics.cacheHits += 1;
        return finalize({
          ok: true,
          taskId: task.id,
          source: "cache",
          latencyMs: this.nowFn() - startedAt,
          value: hit,
        });
      }
      // Singleflight：同 cacheKey 并发飞行中请求直接合并，防高并发惊群与 429
      const shared = this.inFlight.get(cacheKey) as
        | Promise<CerebellumResult<TOut>>
        | undefined;
      if (shared) {
        const res = await shared;
        if (res.ok) metrics.cacheHits += 1;
        return finalize({
          ...res,
          source: res.ok ? "cache" : res.source,
          latencyMs: this.nowFn() - startedAt,
        });
      }
    }

    const degradePolicy = task.degradePolicy ?? DEFAULT_DEGRADE_BY_PRIORITY[task.priority];

    // 3. P3 背压冻结门禁（429/高负载时保护前台 P0/P1）
    if (task.priority === "P3" && this.isBackpressureActive()) {
      if (task.durable) {
        this.enqueueBackground(task.id, input, cacheKey);
        metrics.queued += 1;
        return finalize({
          ok: true,
          taskId: task.id,
          source: "queued",
          latencyMs: this.nowFn() - startedAt,
        });
      }
      metrics.degraded += 1;
      return finalize({
        ok: false,
        taskId: task.id,
        source: "degraded",
        latencyMs: this.nowFn() - startedAt,
        error: "backpressure_frozen",
      });
    }

    // 4. 健康熔断与模型解析
    const fastModel = this.getFastModelFn().trim();
    const mainModel = this.getMainModelFn().trim();
    const fatallyUnhealthy = !fastModel || isFastModelFatallyUnhealthy(this.opts.client);

    if (fatallyUnhealthy && degradePolicy !== "fallback-main") {
      if (task.priority === "P3" && task.durable) {
        this.enqueueBackground(task.id, input, cacheKey);
        metrics.queued += 1;
        return finalize({
          ok: true,
          taskId: task.id,
          source: "queued",
          latencyMs: this.nowFn() - startedAt,
        });
      }
      metrics.degraded += 1;
      return finalize({
        ok: false,
        taskId: task.id,
        source: "degraded",
        latencyMs: this.nowFn() - startedAt,
        error: "fast_model_unhealthy",
      });
    }

    const resolvedModel = fatallyUnhealthy
      ? resolveHealthyFastModel(this.opts.client, fastModel || mainModel, mainModel)
      : fastModel;
    const isFallbackMain = fatallyUnhealthy && resolvedModel === mainModel && resolvedModel !== fastModel;

    // 5. 舱壁并发控制 + 超时执行（带 Singleflight 飞行中登记）
    const runWork = async (): Promise<CerebellumResult<TOut>> => {
      const release = await this.semaphores[task.priority].acquire();
      const timeoutMs =
        runOpts?.timeoutMs ?? task.timeoutMs ?? DEFAULT_TIMEOUT_BY_PRIORITY[task.priority];
      const merged = createMergedAbortSignal(timeoutMs, runOpts?.signal);

      try {
        const execCtx: CerebellumExecContext = {
          client: this.opts.client,
          model: resolvedModel,
          fastModel,
          mainModel,
          isFallbackMain,
          signal: merged.signal,
          cwd: this.opts.cwd,
        };
        const out = await task.execute(input, execCtx);
        runModel = resolvedModel;
        if (out.summary) runSummary = out.summary;
        if (isFallbackMain) {
          metrics.fallbackCalls += 1;
        } else {
          metrics.llmCalls += 1;
        }
        if (cacheKey && task.cacheTtlMs && task.cacheTtlMs > 0) {
          this.setCache(cacheKey, out.value, task.cacheTtlMs);
        }
        return {
          ok: true,
          taskId: task.id,
          source: isFallbackMain ? "fallback-main" : "fast-model",
          latencyMs: this.nowFn() - startedAt,
          value: out.value,
          estimatedSavedTokens: out.estimatedSavedTokens,
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (merged.isTimedOut()) {
          metrics.timeouts += 1;
        } else {
          metrics.errors += 1;
        }
        if (/\b429\b|rate[_\s-]?limit|too many requests|限流/i.test(errMsg)) {
          this.activateBackpressure(`task ${task.id} hit 429`);
        }
        metrics.degraded += 1;
        this.store.appendEvent?.({
          ts: this.nowFn(),
          kind: "degraded",
          taskId: task.id,
          detail: errMsg.slice(0, 200),
        });
        return {
          ok: false,
          taskId: task.id,
          source: "degraded",
          latencyMs: this.nowFn() - startedAt,
          error: errMsg,
        };
      } finally {
        merged.cleanup();
        release();
      }
    };

    const validKey = cacheKey && !cacheKey.endsWith("::") ? cacheKey : undefined;
    const workPromise = runWork();
    if (validKey) {
      this.inFlight.set(validKey, workPromise as Promise<CerebellumResult<unknown>>);
    }
    try {
      const res = await workPromise;
      return finalize(res);
    } finally {
      if (validKey && this.inFlight.get(validKey) === workPromise) {
        this.inFlight.delete(validKey);
      }
    }
  }

  /** 将 P3 可持久化后台任务入队落盘（支持 dedupeKey 去重覆盖，防退出或 429 丢单） */
  enqueueBackground(
    taskId: string,
    payload: unknown,
    dedupeKey?: string,
    ttlMs = DEFAULT_JOB_TTL_MS,
  ): CerebellumPendingJob {
    const now = this.nowFn();
    this.pendingJobs = this.pruneExpiredJobs(this.pendingJobs);

    if (dedupeKey) {
      const idx = this.pendingJobs.findIndex(
        (j) => j.taskId === taskId && j.dedupeKey === dedupeKey,
      );
      if (idx >= 0) {
        this.pendingJobs.splice(idx, 1);
      }
    }

    const job: CerebellumPendingJob = {
      id: randomUUID(),
      taskId,
      dedupeKey,
      payload,
      createdAt: now,
      expiresAt: now + Math.max(10_000, ttlMs),
      attempts: 0,
      maxAttempts: 3,
    };

    this.pendingJobs.push(job);
    if (this.pendingJobs.length > MAX_PENDING_JOBS) {
      this.pendingJobs = this.pendingJobs.slice(-MAX_PENDING_JOBS);
    }
    this.store.savePendingJobs(this.pendingJobs);
    return job;
  }

  /**
   * 消费持久化 P3 待办队列（在启动后空闲期或背压解除后调用）：
   * - 若处于背压或小脑硬故障则立刻停止，留待下次续跑；
   * - 未注册的任务保留在队列中，等待对应插件挂载后再消费。
   */
  async drainPendingJobs(maxCount = 5): Promise<{ processed: number; succeeded: number; remaining: number }> {
    if (this.draining || this.isBackpressureActive() || isFastModelFatallyUnhealthy(this.opts.client)) {
      return { processed: 0, succeeded: 0, remaining: this.pendingJobs.length };
    }
    this.draining = true;
    let processed = 0;
    let succeeded = 0;

    try {
      const batch = this.pruneExpiredJobs(this.pendingJobs);
      this.pendingJobs = [];
      const nextQueue: CerebellumPendingJob[] = [];

      for (const job of batch) {
        if (processed >= maxCount || this.isBackpressureActive() || !this.tasks.has(job.taskId)) {
          nextQueue.push(job);
          continue;
        }
        processed += 1;
        const res = await this.run(job.taskId, job.payload, { bypassCache: true });
        if (res.source === "queued") continue;
        if (res.ok) {
          succeeded += 1;
          this.store.appendEvent?.({
            ts: this.nowFn(),
            kind: "job_drained",
            taskId: job.taskId,
            detail: `job ${job.id} completed via ${res.source}`,
          });
          continue;
        }
        job.attempts += 1;
        job.lastError = res.error ?? res.source;
        if (job.attempts < job.maxAttempts) {
          nextQueue.push(job);
        } else {
          this.store.appendEvent?.({
            ts: this.nowFn(),
            kind: "job_failed",
            taskId: job.taskId,
            detail: `job ${job.id} dropped after ${job.attempts} attempts: ${job.lastError}`,
          });
        }
      }

      this.pendingJobs = [...nextQueue, ...this.pendingJobs];
      this.store.savePendingJobs(this.pendingJobs);
      return { processed, succeeded, remaining: this.pendingJobs.length };
    } finally {
      this.draining = false;
    }
  }

  getSnapshot(): CerebellumStatsSnapshot {
    let totalRuleHits = 0;
    let totalCacheHits = 0;
    let totalCalls = 0;
    let totalSavedTokens = 0;

    for (const m of Object.values(this.state.tasks)) {
      totalRuleHits += m.ruleHits;
      totalCacheHits += m.cacheHits;
      totalCalls += m.ruleHits + m.cacheHits + m.llmCalls + m.fallbackCalls + m.degraded;
      totalSavedTokens += m.estimatedSavedTokens;
    }

    return {
      backpressureActive: this.isBackpressureActive(),
      backpressureUntil: this.backpressureUntil,
      registeredTasks: Array.from(this.tasks.keys()).sort(),
      pendingJobs: this.pendingJobs.length,
      totalCalls,
      ruleHitRate: totalCalls > 0 ? Math.round((totalRuleHits / totalCalls) * 1000) / 1000 : 0,
      cacheHitRate: totalCalls > 0 ? Math.round((totalCacheHits / totalCalls) * 1000) / 1000 : 0,
      totalSavedTokens,
      tasks: JSON.parse(JSON.stringify(this.state.tasks)) as Record<string, CerebellumTaskMetrics>,
    };
  }

  /**
   * 统一多维运行报告查询（供 CLI /fast-model detail、/cerebellum、RPC cerebellum.report、Web UI 共用）
   */
  queryReport(options?: {
    scope?: CerebellumReportScope;
    sessionId?: string;
    limit?: number;
  }): CerebellumReport {
    const scope: CerebellumReportScope = options?.scope ?? "session";
    const limit = Math.max(1, Math.min(50, options?.limit ?? (scope === "recent" ? 15 : 8)));
    const targetSessionId = options?.sessionId ?? this.getSessionIdFn();
    const now = this.nowFn();

    if (scope === "all") {
      const snap = this.getSnapshot();
      const byTask: CerebellumReportTaskRow[] = Object.entries(snap.tasks)
        .map(([taskId, m]) => {
          const calls = m.ruleHits + m.cacheHits + m.llmCalls + m.fallbackCalls + m.degraded;
          return {
            taskId,
            priority: this.tasks.get(taskId)?.priority ?? "P2",
            calls,
            ruleHits: m.ruleHits,
            cacheHits: m.cacheHits,
            llmCalls: m.llmCalls,
            fallbackCalls: m.fallbackCalls,
            degraded: m.degraded,
            queued: m.queued,
            avgLatencyMs: m.latencySamples > 0 ? Math.round(m.totalLatencyMs / m.latencySamples) : 0,
            savedTokens: m.estimatedSavedTokens,
          };
        })
        .sort((a, b) => b.savedTokens - a.savedTokens || b.calls - a.calls);

      const totals = byTask.reduce(
        (acc, r) => {
          acc.ruleHits += r.ruleHits;
          acc.cacheHits += r.cacheHits;
          acc.llmCalls += r.llmCalls;
          acc.fallbackCalls += r.fallbackCalls;
          acc.degraded += r.degraded;
          acc.queued += r.queued;
          return acc;
        },
        { ruleHits: 0, cacheHits: 0, llmCalls: 0, fallbackCalls: 0, degraded: 0, queued: 0 },
      );
      const recentLatencies = this.recentRuns.map((r) => r.latencyMs);
      const avgLatencyMs =
        recentLatencies.length > 0
          ? Math.round(recentLatencies.reduce((a, b) => a + b, 0) / recentLatencies.length)
          : 0;
      const total = snap.totalCalls;

      return {
        scope,
        sessionId: targetSessionId,
        windowLabel: WINDOW_LABEL_BY_SCOPE.all,
        backpressureActive: snap.backpressureActive,
        backpressureUntil: snap.backpressureUntil,
        pendingJobs: snap.pendingJobs,
        registeredTasks: snap.registeredTasks,
        summary: {
          totalCalls: total,
          ...totals,
          ruleHitRate: snap.ruleHitRate,
          cacheHitRate: snap.cacheHitRate,
          freeRate: total > 0 ? Math.round(((totals.ruleHits + totals.cacheHits) / total) * 1000) / 1000 : 0,
          avgLatencyMs,
          p95LatencyMs: computeP95(recentLatencies),
          savedTokens: snap.totalSavedTokens,
        },
        byTask,
        recentRuns: [...this.recentRuns].reverse().slice(0, limit),
      };
    }

    const windowMs = WINDOW_MS_BY_SCOPE[scope];
    const filtered = this.recentRuns.filter((r) => {
      if (scope === "session") {
        return Boolean(targetSessionId) && r.sessionId === targetSessionId;
      }
      if (windowMs !== undefined) {
        return now - r.ts <= windowMs;
      }
      return true;
    });

    const taskMap = new Map<string, CerebellumReportTaskRow & { latencySum: number }>();
    const latencies: number[] = [];
    let ruleHits = 0;
    let cacheHits = 0;
    let llmCalls = 0;
    let fallbackCalls = 0;
    let degraded = 0;
    let queued = 0;
    let savedTokens = 0;

    for (const r of filtered) {
      latencies.push(r.latencyMs);
      savedTokens += r.savedTokens;

      let row = taskMap.get(r.taskId);
      if (!row) {
        row = {
          taskId: r.taskId,
          priority: r.priority,
          calls: 0,
          ruleHits: 0,
          cacheHits: 0,
          llmCalls: 0,
          fallbackCalls: 0,
          degraded: 0,
          queued: 0,
          avgLatencyMs: 0,
          savedTokens: 0,
          latencySum: 0,
        };
        taskMap.set(r.taskId, row);
      }
      row.calls += 1;
      row.latencySum += r.latencyMs;
      row.savedTokens += r.savedTokens;

      const counterBySource: Record<CerebellumRunRecord["source"], () => void> = {
        rule: () => {
          ruleHits += 1;
          row!.ruleHits += 1;
        },
        cache: () => {
          cacheHits += 1;
          row!.cacheHits += 1;
        },
        "fast-model": () => {
          llmCalls += 1;
          row!.llmCalls += 1;
        },
        "fallback-main": () => {
          fallbackCalls += 1;
          row!.fallbackCalls += 1;
        },
        degraded: () => {
          degraded += 1;
          row!.degraded += 1;
        },
        queued: () => {
          queued += 1;
          row!.queued += 1;
        },
      };
      counterBySource[r.source]();
    }

    const byTask: CerebellumReportTaskRow[] = Array.from(taskMap.values())
      .map(({ latencySum, ...rest }) => ({
        ...rest,
        avgLatencyMs: rest.calls > 0 ? Math.round(latencySum / rest.calls) : 0,
      }))
      .sort((a, b) => b.savedTokens - a.savedTokens || b.calls - a.calls);

    const total = filtered.length;
    const avgLatencyMs =
      total > 0 ? Math.round(latencies.reduce((a, b) => a + b, 0) / total) : 0;

    return {
      scope,
      sessionId: targetSessionId,
      windowLabel: WINDOW_LABEL_BY_SCOPE[scope],
      backpressureActive: this.isBackpressureActive(),
      backpressureUntil: this.backpressureUntil,
      pendingJobs: this.pendingJobs.length,
      registeredTasks: Array.from(this.tasks.keys()).sort(),
      summary: {
        totalCalls: total,
        ruleHits,
        cacheHits,
        llmCalls,
        fallbackCalls,
        degraded,
        queued,
        ruleHitRate: total > 0 ? Math.round((ruleHits / total) * 1000) / 1000 : 0,
        cacheHitRate: total > 0 ? Math.round((cacheHits / total) * 1000) / 1000 : 0,
        freeRate: total > 0 ? Math.round(((ruleHits + cacheHits) / total) * 1000) / 1000 : 0,
        avgLatencyMs,
        p95LatencyMs: computeP95(latencies),
        savedTokens,
      },
      byTask,
      recentRuns: [...filtered].reverse().slice(0, limit),
    };
  }

  /** 立即将内存统计与队列落盘（进程退出/重启前调用） */
  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.dirtyState) {
      this.state.updatedAt = this.nowFn();
      this.store.saveState(this.state);
      this.dirtyState = false;
    }
  }

  dispose(): void {
    this.flush();
    if (this.unsubscribeHealth) {
      this.unsubscribeHealth();
      this.unsubscribeHealth = null;
    }
  }

  private ensureMetrics(taskId: string): CerebellumTaskMetrics {
    let m = this.state.tasks[taskId];
    if (!m) {
      m = createEmptyTaskMetrics();
      this.state.tasks[taskId] = m;
    }
    return m;
  }

  private scheduleFlush(): void {
    this.dirtyState = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, 1_500);
    (this.flushTimer as unknown as { unref?: () => void }).unref?.();
  }

  private getCache<T>(key: string): T | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.nowFn()) {
      this.cache.delete(key);
      return undefined;
    }
    // 轻量 LRU 刷新
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.value as T;
  }

  private setCache(key: string, value: unknown, ttlMs: number): void {
    if (this.cache.size >= this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, { value, expiresAt: this.nowFn() + ttlMs });
  }

  private pruneExpiredJobs(jobs: CerebellumPendingJob[]): CerebellumPendingJob[] {
    const now = this.nowFn();
    return jobs.filter((j) => j.expiresAt > now && j.attempts < j.maxAttempts);
  }
}
