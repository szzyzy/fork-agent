import { formatUsd, type ModelPricing } from "../llm/pricing.ts";
import type { BudgetOverride } from "./model-router.ts";
import { summarizeDailyTraces } from "./trace.ts";

export interface BudgetConfig {
  /** 每日总费用预算上限（USD，0 表示不限制） */
  dailyUsd: number;
  /** 告警并自动降级慢车道为轻量模型的占比阈值（默认 0.8，即 80%） */
  warnRatio: number;
  /** 单轮累计 Token 预算硬顶（0 表示不限制） */
  maxTokensPerTurn: number;
  /** 熔断/降级状态防抖冷却时间（毫秒，默认 5 分钟），防止阈值边界反复抖动 */
  cooldownMs: number;
}

export const DEFAULT_BUDGET_CONFIG: BudgetConfig = {
  dailyUsd: 0,
  warnRatio: 0.8,
  maxTokensPerTurn: 0,
  cooldownMs: 5 * 60 * 1000,
};

export interface BudgetSnapshot {
  status: "normal" | "degraded" | "exhausted";
  date: string;
  spentUsd: number;
  dailyLimitUsd: number;
  usageRatio: number;
  lockedUntilMs: number;
  reason?: string;
}

/**
 * 预算熔断守卫（T5）：
 * - 计数直接来源 T0 的 `.forkagent/traces/*.jsonl`，不另建计量系统；
 * - 达到 80%（warnRatio）触发 degraded（慢车道改走轻量模型并标 degraded=1）；
 * - 达到 100% 触发 exhausted（仅放行 simple 快车道，拦截 complex）；
 * - 触发 degraded / exhausted 后至少锁定 cooldownMs（默认 5 分钟）再重新探测恢复，防止边界抖动。
 */
export class BudgetGuard {
  private lockedStatus: "degraded" | "exhausted" | null = null;
  private lockedUntilMs = 0;
  private lockedDate = "";

  constructor(
    private readonly tracesDir: string,
    private config: BudgetConfig,
    private readonly pricingOverrides?: Record<string, ModelPricing>,
    private readonly nowFn: () => number = () => Date.now(),
  ) {}

  updateConfig(config: BudgetConfig): void {
    this.config = config;
  }

  /** 读取当前预算快照（含防抖锁状态） */
  evaluate(dateStr?: string): BudgetSnapshot {
    const now = this.nowFn();
    const today = dateStr ?? new Date(now).toISOString().slice(0, 10);
    const limit = this.config.dailyUsd;

    if (!limit || limit <= 0) {
      return {
        status: "normal",
        date: today,
        spentUsd: 0,
        dailyLimitUsd: 0,
        usageRatio: 0,
        lockedUntilMs: 0,
      };
    }

    const daily = summarizeDailyTraces(
      this.tracesDir,
      today,
      this.pricingOverrides,
    );
    const spentUsd = daily.estimatedCostUsd;
    const usageRatio = spentUsd / limit;

    let rawStatus: "normal" | "degraded" | "exhausted" = "normal";
    if (usageRatio >= 1) {
      rawStatus = "exhausted";
    } else if (usageRatio >= this.config.warnRatio) {
      rawStatus = "degraded";
    }

    // 跨天自动解锁
    if (this.lockedDate && this.lockedDate !== today) {
      this.lockedStatus = null;
      this.lockedUntilMs = 0;
    }

    // 触发或升级熔断状态时刷新 5 分钟防抖锁（表驱动，无 if/else 链）
    const lockHandlers: Record<"normal" | "degraded" | "exhausted", () => void> = {
      exhausted: () => {
        this.lockedStatus = "exhausted";
        this.lockedUntilMs = now + this.config.cooldownMs;
        this.lockedDate = today;
      },
      degraded: () => {
        if (this.lockedStatus !== "exhausted" || now >= this.lockedUntilMs) {
          this.lockedStatus = "degraded";
          this.lockedUntilMs = now + this.config.cooldownMs;
          this.lockedDate = today;
        }
      },
      normal: () => {
        if (now >= this.lockedUntilMs) {
          this.lockedStatus = null;
          this.lockedUntilMs = 0;
        }
      },
    };
    lockHandlers[rawStatus]();

    const effectiveStatus: "normal" | "degraded" | "exhausted" =
      this.lockedStatus && now < this.lockedUntilMs
        ? this.lockedStatus
        : rawStatus;

    const pct = Math.round(usageRatio * 100);
    const reason =
      effectiveStatus === "exhausted"
        ? `今日费用 ${formatUsd(spentUsd)} / ${formatUsd(limit)} (${pct}%) 已达 100% 上限，暂停慢车道请求`
        : effectiveStatus === "degraded"
          ? `今日费用 ${formatUsd(spentUsd)} / ${formatUsd(limit)} (${pct}%) 已达告警线，慢车道自动降级轻量模型`
          : undefined;

    return {
      status: effectiveStatus,
      date: today,
      spentUsd,
      dailyLimitUsd: limit,
      usageRatio,
      lockedUntilMs: this.lockedUntilMs,
      reason,
    };
  }

  /** 产出供 ModelRouter 消费的 BudgetOverride */
  toRouteOverride(dateStr?: string): BudgetOverride {
    const snap = this.evaluate(dateStr);
    return {
      status: snap.status,
      reason: snap.reason,
    };
  }
}
