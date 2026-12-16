import type { LLMClient } from "../../llm/types.ts";

/**
 * 小脑任务四级优先级（舱壁隔离，防止后台任务抢占前台 RPM）：
 * - P0: 急救关键路径（紧急压缩、报错根因诊断、畸形参数自愈）
 * - P1: 前台低延迟交互（联合前哨预判：意图+路由+技能，超时即快速降级放行）
 * - P2: 运行中护航与验收（大工具输出提纯、DoD 验收、异常监工）
 * - P3: 后台可延迟/可持久化任务（会话命名、画像蒸馏、技能学习、记忆整理）
 */
export type CerebellumPriority = "P0" | "P1" | "P2" | "P3";

/**
 * 当小脑不可用（硬故障 / 超时 / 背压）时的任务级降级策略：
 * - rule-only: 仅接受 0ms 规则结果，否则返回 degraded
 * - fallback-main: 自动回退到主模型（适用于 P0/P2 关键路径）
 * - skip: 静默跳过（适用于 P3 可选后台任务；若开启 durable 则落盘待续跑）
 */
export type CerebellumDegradePolicy = "rule-only" | "fallback-main" | "skip";

export type CerebellumResultSource =
  | "rule"
  | "cache"
  | "fast-model"
  | "fallback-main"
  | "degraded"
  | "queued";

export interface CerebellumExecContext {
  client: LLMClient;
  /** 当前调度决定使用的模型（已结合健康检查与降级策略解析） */
  model: string;
  /** 原始配置的小脑模型 */
  fastModel: string;
  /** 原始配置的主模型 */
  mainModel: string;
  /** 本次调用是否已经处于主模型回退态 */
  isFallbackMain: boolean;
  /** 已绑定任务超时的中止信号 */
  signal: AbortSignal;
  /** 当前工作区根目录 */
  cwd?: string;
}

export interface CerebellumTaskExecution<TOut> {
  value: TOut;
  /** 估算为大脑节省的 Token 数（用于持久化 ROI 统计） */
  estimatedSavedTokens?: number;
  /** 供时间线展示的极简中文/技术短摘要（建议 <=48 字） */
  summary?: string;
}

/**
 * 声明式、可插拔的小脑任务契约（内置模块与第三方 Mini-Cordis 插件统一实现此接口）
 */
export interface CerebellumTask<TIn = unknown, TOut = unknown> {
  readonly id: string;
  readonly priority: CerebellumPriority;
  readonly description?: string;
  /** 单次执行超时上限（毫秒）；未填时采用优先级默认值 */
  readonly timeoutMs?: number;
  /** 内存短缓存 TTL（毫秒）；0 或未填表示不缓存 */
  readonly cacheTtlMs?: number;
  /** 小脑异常或背压时的降级策略 */
  readonly degradePolicy?: CerebellumDegradePolicy;
  /** 若为 true，P3 任务在背压冻结或显式入队时自动持久化至磁盘，待恢复后自动续跑 */
  readonly durable?: boolean;
  /** 0ms 确定性规则快路径：命中非 null/undefined 时直接返回，不触碰 LLM */
  tryRule?: (input: TIn) => TOut | null | undefined;
  /** 短缓存键构造器（与 cacheTtlMs 配合使用） */
  cacheKey?: (input: TIn) => string | undefined;
  /** 小脑（或回退主模型）实际执行逻辑 */
  execute: (
    input: TIn,
    ctx: CerebellumExecContext,
  ) => Promise<CerebellumTaskExecution<TOut>>;
}

export interface CerebellumRunOptions {
  /** 外部取消信号（与任务自身超时合并） */
  signal?: AbortSignal;
  /** 跳过缓存强制重算 */
  bypassCache?: boolean;
  /** 仅运行 0ms 规则层，不调用任何 LLM */
  rulesOnly?: boolean;
  /** 覆盖默认超时（毫秒） */
  timeoutMs?: number;
  /** 可选：显式归因会话 ID（未传时读取 hub 的 sessionIdGetter） */
  sessionId?: string;
  /** 可选：调用方补充的极简流水摘要 */
  summary?: string;
}

export interface CerebellumRunRecord {
  ts: number;
  sessionId?: string;
  taskId: string;
  priority: CerebellumPriority;
  source: CerebellumResultSource;
  latencyMs: number;
  savedTokens: number;
  model?: string;
  summary?: string;
  error?: string;
}

export type CerebellumReportScope = "session" | "recent" | "24h" | "7d" | "all";

export interface CerebellumReportTaskRow {
  taskId: string;
  priority: CerebellumPriority;
  calls: number;
  ruleHits: number;
  cacheHits: number;
  llmCalls: number;
  fallbackCalls: number;
  degraded: number;
  queued: number;
  avgLatencyMs: number;
  savedTokens: number;
}

export interface CerebellumReport {
  scope: CerebellumReportScope;
  sessionId?: string;
  windowLabel: string;
  backpressureActive: boolean;
  backpressureUntil: number;
  pendingJobs: number;
  registeredTasks: string[];
  summary: {
    totalCalls: number;
    ruleHits: number;
    cacheHits: number;
    llmCalls: number;
    fallbackCalls: number;
    degraded: number;
    queued: number;
    ruleHitRate: number;
    cacheHitRate: number;
    freeRate: number;
    avgLatencyMs: number;
    p95LatencyMs: number;
    savedTokens: number;
  };
  byTask: CerebellumReportTaskRow[];
  recentRuns: CerebellumRunRecord[];
}

export interface CerebellumResult<TOut> {
  ok: boolean;
  taskId: string;
  source: CerebellumResultSource;
  latencyMs: number;
  value?: TOut;
  estimatedSavedTokens?: number;
  error?: string;
}

export interface CerebellumTaskMetrics {
  ruleHits: number;
  cacheHits: number;
  llmCalls: number;
  fallbackCalls: number;
  degraded: number;
  timeouts: number;
  errors: number;
  queued: number;
  totalLatencyMs: number;
  latencySamples: number;
  maxLatencyMs: number;
  estimatedSavedTokens: number;
  lastRunAt: number;
}

export interface CerebellumPersistedState {
  schemaVersion: 1;
  updatedAt: number;
  tasks: Record<string, CerebellumTaskMetrics>;
}

export interface CerebellumPendingJob {
  id: string;
  taskId: string;
  dedupeKey?: string;
  payload: unknown;
  createdAt: number;
  expiresAt: number;
  attempts: number;
  maxAttempts: number;
  lastError?: string;
}

export interface CerebellumEventRecord {
  ts: number;
  kind: "backpressure_on" | "backpressure_off" | "degraded" | "job_drained" | "job_failed";
  taskId?: string;
  detail: string;
}

export interface CerebellumStatsSnapshot {
  backpressureActive: boolean;
  backpressureUntil: number;
  registeredTasks: string[];
  pendingJobs: number;
  totalCalls: number;
  ruleHitRate: number;
  cacheHitRate: number;
  totalSavedTokens: number;
  tasks: Record<string, CerebellumTaskMetrics>;
}

/**
 * 持久化存储抽象端口（默认使用 FileCerebellumStore，可由插件/服务端替换为 SQLite/Redis/内存实现）
 */
export interface CerebellumStorePort {
  loadState(): CerebellumPersistedState;
  saveState(state: CerebellumPersistedState): void;
  loadPendingJobs(): CerebellumPendingJob[];
  savePendingJobs(jobs: CerebellumPendingJob[]): void;
  appendRun?(record: CerebellumRunRecord): void;
  loadRecentRuns?(limit?: number): CerebellumRunRecord[];
  appendEvent?(event: CerebellumEventRecord): void;
}

export interface CerebellumMiddlewareContext {
  taskId: string;
  priority: CerebellumPriority;
  input: unknown;
}

export interface CerebellumMiddleware {
  readonly name: string;
  beforeRun?: (ctx: CerebellumMiddlewareContext) => void | Promise<void>;
  afterRun?: (
    ctx: CerebellumMiddlewareContext,
    result: CerebellumResult<unknown>,
  ) => void | Promise<void>;
}

export interface CerebellumHubOptions {
  client: LLMClient;
  getFastModel: () => string;
  getMainModel: () => string;
  cwd?: string;
  store?: CerebellumStorePort;
  /** 429/软故障触发 P3 背压冻结的默认持续时间（默认 5 分钟） */
  backpressureWindowMs?: number;
  /** 内存短缓存最大条目数（默认 128） */
  maxCacheEntries?: number;
  /** 自定义时钟（方便单测） */
  nowFn?: () => number;
}
