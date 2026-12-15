import type {
  LLMClient,
  ModelInfo,
  StreamChatOptions,
  StreamEvent,
} from "./types.ts";

export type FastModelFailureKind =
  | "auth"
  | "quota"
  | "model_not_found"
  | "rate_limit"
  | "network"
  | "server"
  | "unknown";

export interface FastModelHealthSnapshot {
  status: "healthy" | "error";
  model: string;
  kind?: FastModelFailureKind;
  /** 供底栏展示的极简标签（如 "404 不存在" / "401 鉴权" / "429 限流" / "网络/超时"） */
  shortReason?: string;
  /** 最近一次完整报错信息（供 /doctor 与 /config 排查） */
  lastError?: string;
  consecutiveFailures: number;
  /** 是否属于硬故障（401/403/402/404）；软故障支持 TTL 自动过期 */
  isFatal: boolean;
  lastFailedAt: number;
}

interface FailureClassification {
  kind: FastModelFailureKind;
  shortReason: string;
  /** 硬故障首次失败即告警；软故障需连续失败 >= 2 次才告警（防瞬时抖动误报） */
  isFatal: boolean;
}

const IGNORED_ERROR_PATTERNS: RegExp[] = [
  // 用户主动中断 / 任务超时取消
  /\babort(ed|error)?\b|操作已取消|已中断/i,
  // 单次请求内容/上下文负载问题（并非小脑模型本身不可用）
  /context[_\s-]?length|maximum context|too many tokens|prompt is too long|content[_\s-]?filter|safety|moderation/i,
];

const FAILURE_RULES: Array<{
  pattern: RegExp;
  result: FailureClassification;
}> = [
  {
    pattern: /\b(401|403)\b|invalid[_\s-]?api[_\s-]?key|unauthorized|authentication|鉴权失败/i,
    result: { kind: "auth", shortReason: "401 鉴权", isFatal: true },
  },
  {
    pattern: /\b402\b|insufficient[_\s-]?(balance|quota|funds)|billing|余额不足/i,
    result: { kind: "quota", shortReason: "402 余额", isFatal: true },
  },
  {
    pattern: /model.*not found|does not exist|\b404\b|unknown model|未知模型/i,
    result: { kind: "model_not_found", shortReason: "404 不存在", isFatal: true },
  },
  {
    pattern: /\b429\b|rate[_\s-]?limit|too many requests|限流/i,
    result: { kind: "rate_limit", shortReason: "429 限流", isFatal: false },
  },
  {
    pattern: /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|fetch failed|Unable to connect|socket hang up|timed out|超时/i,
    result: { kind: "network", shortReason: "网络/超时", isFatal: false },
  },
  {
    pattern: /\b50[0234]\b|bad gateway|service unavailable|internal server error|overloaded/i,
    result: { kind: "server", shortReason: "服务端异常", isFatal: false },
  },
];

/**
 * 归一化模型名用于归属比对（剥离默认 default/ 前缀并小写化）
 */
export function normalizeModelForHealth(model: string): string {
  const trimmed = model.trim().toLowerCase();
  if (trimmed.startsWith("default/")) {
    return trimmed.slice("default/".length);
  }
  return trimmed;
}

/**
 * 分类小脑错误；返回 null 表示该错误不应计为小脑故障（防误报、错报）
 */
export function classifyFastModelError(
  err: unknown,
  signal?: AbortSignal,
): FailureClassification | null {
  if (signal?.aborted) return null;
  if (err instanceof Error && err.name === "AbortError") return null;
  const msg = err instanceof Error ? err.message : String(err);
  if (!msg.trim()) return null;

  for (const ignoreRe of IGNORED_ERROR_PATTERNS) {
    if (ignoreRe.test(msg)) return null;
  }

  for (const rule of FAILURE_RULES) {
    if (rule.pattern.test(msg)) {
      return rule.result;
    }
  }

  // 未命中的未知异常按软故障处理（需连续 2 次才告警，避免单次偶发误报）
  return { kind: "unknown", shortReason: "调用异常", isFatal: false };
}

export interface FastModelHealthTrackerOptions {
  getFastModel: () => string;
  /** 软故障连续失败告警阈值（默认 2 次，避免单次抖动误报） */
  transientThreshold?: number;
  /** 软故障自动过期时间（默认 5 分钟，避免历史瞬时故障长期挂红灯） */
  transientTtlMs?: number;
  nowFn?: () => number;
}

/**
 * 小脑模型健康状态追踪器（严格防误报/错报）：
 * 1. 仅追踪明确归属小脑的请求（model 匹配且非 main 专用调用）；
 * 2. 忽略用户 Abort 与单次请求内容/上下文超限错误；
 * 3. 硬故障（401/402/404）首次即报；软故障（429/网络/5xx/未知）需连续失败 >=2 次才亮灯且 5 分钟自动过期；
 * 4. 任意一次成功或切换小脑模型立即自愈清零。
 */
export class FastModelHealthTracker {
  private readonly transientThreshold: number;
  private readonly transientTtlMs: number;
  private readonly nowFn: () => number;
  private readonly listeners = new Set<(snap: FastModelHealthSnapshot) => void>();

  private consecutiveFailures = 0;
  private kind?: FastModelFailureKind;
  private shortReason?: string;
  private lastError?: string;
  private isFatal = false;
  private lastFailedAt = 0;
  private lastObservedModel = "";

  private getFastModelFn: () => string;

  constructor(private readonly opts: FastModelHealthTrackerOptions) {
    this.getFastModelFn = opts.getFastModel;
    this.transientThreshold = opts.transientThreshold ?? 2;
    this.transientTtlMs = opts.transientTtlMs ?? 5 * 60 * 1000;
    this.nowFn = opts.nowFn ?? (() => Date.now());
  }

  /** 动态重绑小脑模型读取函数（供 RpcEngine / Headless 在切换会话或 agent.setFastModel 后精准追踪） */
  setFastModelGetter(fn: () => string): void {
    this.getFastModelFn = fn;
  }

  subscribe(listener: (snap: FastModelHealthSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const fn of this.listeners) {
      try {
        fn(snap);
      } catch {
        // 监听回调异常不得影响主流程
      }
    }
  }

  /** 判断某次请求是否属于小脑监测范围（避免把大脑主对话错报成小脑） */
  isTrackedRequest(options: StreamChatOptions): boolean {
    if (options.purpose === "main") return false;
    const fastModel = this.getFastModelFn().trim();
    if (!fastModel) return false;
    if (options.purpose === "fast") return true;
    return (
      normalizeModelForHealth(options.model) ===
      normalizeModelForHealth(fastModel)
    );
  }

  recordSuccess(): void {
    if (this.consecutiveFailures === 0 && !this.lastError) return;
    this.reset();
  }

  recordFailure(err: unknown, signal?: AbortSignal): void {
    const classified = classifyFastModelError(err, signal);
    if (!classified) return;

    const now = this.nowFn();
    const curModel = this.getFastModelFn().trim();
    if (
      this.lastObservedModel &&
      normalizeModelForHealth(this.lastObservedModel) !==
        normalizeModelForHealth(curModel)
    ) {
      this.consecutiveFailures = 0;
    }

    this.lastObservedModel = curModel;
    this.consecutiveFailures++;
    this.kind = classified.kind;
    this.shortReason = classified.shortReason;
    this.lastError = (err instanceof Error ? err.message : String(err)).slice(
      0,
      300,
    );
    this.isFatal = classified.isFatal;
    this.lastFailedAt = now;

    if (this.getSnapshot().status === "error") {
      this.emit();
    }
  }

  /** 切换小脑模型或重新配置后立即清零旧告警 */
  reset(): void {
    const hadState = this.consecutiveFailures > 0 || Boolean(this.lastError);
    this.consecutiveFailures = 0;
    this.kind = undefined;
    this.shortReason = undefined;
    this.lastError = undefined;
    this.isFatal = false;
    this.lastFailedAt = 0;
    this.lastObservedModel = this.getFastModelFn().trim();
    if (hadState) {
      this.emit();
    }
  }

  getSnapshot(): FastModelHealthSnapshot {
    const model = this.getFastModelFn().trim();
    if (
      this.lastObservedModel &&
      model &&
      normalizeModelForHealth(this.lastObservedModel) !==
        normalizeModelForHealth(model)
    ) {
      return {
        status: "healthy",
        model,
        consecutiveFailures: 0,
        isFatal: false,
        lastFailedAt: 0,
      };
    }

    if (this.consecutiveFailures === 0) {
      return {
        status: "healthy",
        model,
        consecutiveFailures: 0,
        isFatal: false,
        lastFailedAt: 0,
      };
    }

    // 软故障超过 TTL 自动过期，避免历史偶发故障长期挂红灯
    if (
      !this.isFatal &&
      this.lastFailedAt > 0 &&
      this.nowFn() - this.lastFailedAt > this.transientTtlMs
    ) {
      return {
        status: "healthy",
        model,
        consecutiveFailures: 0,
        isFatal: false,
        lastFailedAt: 0,
      };
    }

    const isError =
      this.isFatal || this.consecutiveFailures >= this.transientThreshold;
    if (!isError) {
      return {
        status: "healthy",
        model,
        consecutiveFailures: this.consecutiveFailures,
        isFatal: false,
        lastFailedAt: this.lastFailedAt,
      };
    }

    return {
      status: "error",
      model,
      kind: this.kind,
      shortReason: this.shortReason,
      lastError: this.lastError,
      consecutiveFailures: this.consecutiveFailures,
      isFatal: this.isFatal,
      lastFailedAt: this.lastFailedAt,
    };
  }
}

/**
 * 协议无关的小脑健康观测装饰器（零侵入覆盖所有调用路径）
 */
export class HealthObservingLLMClient implements LLMClient {
  constructor(
    public readonly inner: LLMClient,
    public readonly tracker: FastModelHealthTracker,
  ) {}

  listModels(): Promise<ModelInfo[]> {
    return this.inner.listModels ? this.inner.listModels() : Promise.resolve([]);
  }

  async *streamChat(options: StreamChatOptions): AsyncGenerator<StreamEvent> {
    const tracked = this.tracker.isTrackedRequest(options);
    let sawEvent = false;
    try {
      for await (const ev of this.inner.streamChat(options)) {
        sawEvent = true;
        yield ev;
      }
      if (tracked && sawEvent) {
        this.tracker.recordSuccess();
      }
    } catch (err) {
      if (tracked) {
        this.tracker.recordFailure(err, options.signal);
      }
      throw err;
    }
  }
}

/** 沿装饰器链递归提取 FastModelHealthTracker（兼容 FallbackLLMClient 等任意外层包装顺序） */
export function getFastModelHealthTracker(
  client: LLMClient,
): FastModelHealthTracker | undefined {
  let cursor: unknown = client;
  const seen = new Set<unknown>();
  while (cursor && typeof cursor === "object" && !seen.has(cursor)) {
    seen.add(cursor);
    if (cursor instanceof HealthObservingLLMClient) {
      return cursor.tracker;
    }
    cursor = "inner" in cursor ? (cursor as { inner?: unknown }).inner : undefined;
  }
  return undefined;
}

/**
 * 小脑确定硬故障熔断判断（401/403 鉴权、402 余额、404 模型不存在）：
 * 供意图门禁、技能路由、压缩、命名、错误分析、双控路由与各执行范式统一复用，
 * 避免小脑已确定不可用时每轮仍白白撞墙等待超时浪费 TTFT。
 */
export function isFastModelFatallyUnhealthy(client?: LLMClient): boolean {
  if (!client) return false;
  const snap = getFastModelHealthTracker(client)?.getSnapshot();
  return Boolean(snap?.status === "error" && snap.isFatal);
}

/** 若小脑处于确定硬故障态，安全回退到 fallbackModel（通常为主大脑模型） */
export function resolveHealthyFastModel(
  client: LLMClient,
  fastModel: string | undefined,
  fallbackModel: string,
): string {
  if (!fastModel || isFastModelFatallyUnhealthy(client)) {
    return fallbackModel;
  }
  return fastModel;
}
