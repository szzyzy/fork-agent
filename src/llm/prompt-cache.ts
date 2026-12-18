/**
 * 零第三方依赖、多模型原生的 Prompt Cache 生命周期管理内核
 * （借鉴 Hermes prompt_cache_clock / tier / warmer 架构，按 ForkAgent 分层与表驱动规范精简设计）
 *
 * 架构分层（表驱动 + 路由隔离 + 零侵入装饰器）：
 * 1. 协议策略表（PROMPT_CACHE_POLICIES）：按路由协议类型（anthropic_explicit / auto_prefix / local_vram）
 *    统一声明 TTL 档位、续期语义（restart vs extend）与是否发送显式 cache_control，零 if/else 厂商硬编码；
 * 2. 多模型按路由隔离状态（Map<routeKey, RouteCacheState>，有界 LRU=16）：
 *    - 不同厂商/模型（如 Claude 5m/1h、DeepSeek/OpenAI/GLM 30m 自动前缀、本地 Ollama 显存）各自维护独立时钟、
 *      自适应升档记录与保活熔断状态，切模型再切回（若未过期）无缝保留热态，互不串台；
 * 3. One-shot 零浪费 + 自适应 5m→1h 升档（ttl: "auto"）：
 *    - 辅助单轮无工具请求（起标题、压缩、错误诊断）强制 cacheTtl="off"，杜绝白付 1.25x~2x 写缓存费；
 *    - 机器节奏（-p / --goal / subagent）固定 5m；人机交互（REPL / Web UI）5m 起步，仅在首次停顿 >=5m
 *      （原 5m 缓存已自然过期、绝不破坏热前缀）后自动升档 1h；
 * 4. 有界低成本定时保活（每轮最多 3 次、仅对活跃路由生效、5/6 TTL 触发、maxTokens=1、连续 2 次未命中自动熔断、timer.unref()）。
 */

import { createLogger } from "../logger.ts";
import {
  computeKeepaliveDelayMs,
  computeToolSetSignature,
  DEFAULT_PROMPT_CACHE_CONFIG,
  defaultPromptCacheStrategyRegistry,
  defaultResolveRoute,
  isOneShotRequest,
  PROMPT_CACHE_POLICIES,
  PromptCacheStrategyRegistry,
  TTL_MS,
  type PromptCacheConfig,
  type PromptCacheManagerOptions,
  type PromptCacheProfileStore,
  type PromptCacheRouteDescriptor,
  type PromptCacheRouteProfile,
  type PromptCacheSnapshot,
  type PromptCacheState,
  type PromptCacheWireTier,
  type RouteCacheState,
} from "./prompt-cache-policy.ts";
import type {
  LLMClient,
  ModelInfo,
  PromptCacheRejectedFeature,
  StreamChatOptions,
  StreamEvent,
  ToolDefinition,
} from "./types.ts";

export {
  computeKeepaliveDelayMs,
  computeToolSetSignature,
  createDefaultPromptCacheStrategyRegistry,
  DEFAULT_PROMPT_CACHE_CONFIG,
  defaultPromptCacheStrategyRegistry,
  formatPromptCacheStatusLine,
  isClaudeModelId,
  isLocalBaseUrl,
  isOneShotRequest,
  parsePromptCacheTtlSetting,
  PROMPT_CACHE_POLICIES,
  PromptCacheStrategyRegistry,
  resolveCachePolicy,
  resolveInitialAutoPrefixTtlMs,
  TTL_MS,
  type PromptCacheConfig,
  type PromptCacheManagerOptions,
  type PromptCachePolicy,
  type PromptCachePolicyKind,
  type PromptCachePolicyResolver,
  type PromptCacheProfileStore,
  type PromptCacheRouteDescriptor,
  type PromptCacheRouteProfile,
  type PromptCacheSnapshot,
  type PromptCacheState,
  type PromptCacheTtlSetting,
  type PromptCacheWireTier,
} from "./prompt-cache-policy.ts";

const log = createLogger("prompt-cache");

const MAX_TRACKED_ROUTES = 16;
const ADAPTIVE_UPGRADE_GAP_MS = 5 * 60 * 1000;
const REAL_MISSES_TO_DISABLE_WARMING = 2;
const WARM_MAIN_MISSES_TO_WARN = 3;
const WARM_REQUEST_TIMEOUT_MS = 45_000;
const MIN_CALIBRATION_GAP_MS = 30_000;
const MAX_CALIBRATION_GAP_MS = 2 * 60 * 60 * 1000;
const MIN_OBSERVED_TTL_MS = 2 * 60 * 1000;
const MAX_OBSERVED_TTL_MS = 60 * 60 * 1000;
const DEFAULT_SHORT_MISS_CONFIRM_THRESHOLD = 2;

/**
 * 多模型会话级 Prompt Cache 生命周期管理器（按路由隔离时钟 + 自适应升档 + 有界单活跃定时保活）
 */
export class PromptCacheManager {
  private config: PromptCacheConfig;
  private humanPaced: boolean;
  private readonly resolveRoute: (model: string) => PromptCacheRouteDescriptor;
  private readonly strategyRegistry: PromptCacheStrategyRegistry;
  private readonly profileStore?: PromptCacheProfileStore;
  private readonly persistedProfiles: Record<string, PromptCacheRouteProfile>;
  private readonly nowFn: () => number;
  private readonly missConfirmThreshold: number;

  private readonly routes = new Map<string, RouteCacheState>();
  private activeRouteKey: string | null = null;
  private sessionCacheKey: string;
  private inFlightTool = false;

  // 全局仅维护 1 个活跃路由的保活定时器（切模型时自动取消旧定时器）
  private warmTimer: ReturnType<typeof setTimeout> | null = null;
  private warmAbort: AbortController | null = null;
  private keepaliveScheduledAt: number | null = null;

  constructor(opts?: PromptCacheManagerOptions) {
    this.config = { ...DEFAULT_PROMPT_CACHE_CONFIG, ...(opts?.config ?? {}) };
    this.humanPaced = opts?.humanPaced ?? true;
    this.resolveRoute = opts?.resolveRoute ?? defaultResolveRoute;
    this.strategyRegistry =
      opts?.strategyRegistry ?? defaultPromptCacheStrategyRegistry;
    this.profileStore = opts?.profileStore;
    this.persistedProfiles = opts?.profileStore ? opts.profileStore.loadAll() : {};
    this.nowFn = opts?.nowFn ?? (() => Date.now());
    this.missConfirmThreshold = Math.max(
      1,
      opts?.missConfirmThreshold ?? DEFAULT_SHORT_MISS_CONFIRM_THRESHOLD,
    );
    this.sessionCacheKey = `forkagent-${Math.random().toString(36).slice(2, 10)}`;
  }

  setSessionCacheKey(sessionId: string | null | undefined): void {
    const clean = sessionId?.trim();
    this.sessionCacheKey = clean
      ? `forkagent-${clean.slice(0, 48)}`
      : `forkagent-${Math.random().toString(36).slice(2, 10)}`;
  }

  getConfig(): PromptCacheConfig {
    return { ...this.config };
  }

  /**
   * 标记当前是否正处于耗时工具执行期：
   * 工具执行期间允许 5m 路由提前排程保活，防止长编译/测试期间缓存自然过期。
   */
  setInFlightTool(active: boolean): void {
    if (this.inFlightTool === active) return;
    this.inFlightTool = active;
    if (active && this.activeRouteKey) {
      const slot = this.routes.get(this.activeRouteKey);
      if (slot && !this.warmTimer) {
        this.scheduleNextKeepalive(slot);
      }
    }
  }

  /** 列出全部已学习（含持久化）路由画像，供 /cache 与 --doctor 展示 */
  listRouteProfiles(): PromptCacheRouteProfile[] {
    const merged: Record<string, PromptCacheRouteProfile> = {
      ...this.persistedProfiles,
    };
    for (const slot of this.routes.values()) {
      merged[slot.route.routeKey] = {
        routeKey: slot.route.routeKey,
        provider: slot.route.provider,
        api: slot.route.api,
        model: slot.route.model,
        ...(slot.observedTtlMs !== null ? { observedTtlMs: slot.observedTtlMs } : {}),
        ...(slot.calibrated ? { calibrated: true } : {}),
        supportsExplicit1h: slot.supportsExplicit1h,
        supportsOpenAICacheControl: slot.supportsOpenAICacheControl,
        supportsPromptCacheKey: slot.supportsPromptCacheKey,
        hitCount: slot.hitCount,
        missCount: slot.missCount,
        updatedAt: slot.lastTouchedAt ?? this.nowFn(),
      };
    }
    return Object.values(merged).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** 重置指定路由（或全部路由）的学习画像与降级标记 */
  resetProfiles(routeFilter?: string): number {
    const filter = routeFilter?.trim().toLowerCase();
    let removed = 0;
    for (const key of Object.keys(this.persistedProfiles)) {
      if (!filter || key.toLowerCase().includes(filter)) {
        delete this.persistedProfiles[key];
        this.profileStore?.remove?.(key);
        removed++;
      }
    }
    if (!filter) {
      const storeRemoved = this.profileStore?.remove?.();
      if (typeof storeRemoved === "number" && storeRemoved > removed) {
        removed = storeRemoved;
      }
    }
    for (const slot of this.routes.values()) {
      if (filter && !slot.route.routeKey.toLowerCase().includes(filter)) continue;
      slot.observedTtlMs = null;
      slot.calibrated = false;
      slot.supportsExplicit1h = true;
      slot.supportsAnthropicCacheControl = true;
      slot.supportsOpenAICacheControl = true;
      slot.supportsPromptCacheKey = true;
      slot.adaptiveUpgraded = false;
      slot.consecutiveMisses = 0;
      slot.mainConsecutiveMisses = 0;
      slot.pendingShortMissCount = 0;
      slot.pendingShortMissMinGapMs = null;
      slot.anomalyWarning = null;
      slot.disabledReason = null;
      const resolved = this.strategyRegistry.resolve(slot.route);
      slot.policy = resolved.policy;
      slot.effectiveTtlMs =
        slot.policy.kind === "auto_prefix" ? resolved.initialTtlMs : null;
    }
    return removed;
  }

  private persistSlotProfile(slot: RouteCacheState): void {
    const profile: PromptCacheRouteProfile = {
      routeKey: slot.route.routeKey,
      provider: slot.route.provider,
      api: slot.route.api,
      model: slot.route.model,
      ...(slot.observedTtlMs !== null ? { observedTtlMs: slot.observedTtlMs } : {}),
      ...(slot.calibrated ? { calibrated: true } : {}),
      supportsExplicit1h: slot.supportsExplicit1h,
      supportsAnthropicCacheControl: slot.supportsAnthropicCacheControl,
      supportsOpenAICacheControl: slot.supportsOpenAICacheControl,
      supportsPromptCacheKey: slot.supportsPromptCacheKey,
      hitCount: slot.hitCount,
      missCount: slot.missCount,
      updatedAt: this.nowFn(),
    };
    this.persistedProfiles[slot.route.routeKey] = profile;
    try {
      this.profileStore?.save(profile);
    } catch (err) {
      log.debug("持久化 Prompt Cache 路由画像失败（忽略）", {
        routeKey: slot.route.routeKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private getOrCreateRoute(model: string): RouteCacheState {
    const desc = this.resolveRoute(model);
    const existing = this.routes.get(desc.routeKey);
    if (existing) {
      // 刷新 LRU 位置
      this.routes.delete(desc.routeKey);
      this.routes.set(desc.routeKey, existing);
      return existing;
    }
    const saved = this.persistedProfiles[desc.routeKey];
    const resolved = this.strategyRegistry.resolve(desc, saved);
    const policy = resolved.policy;
    const created: RouteCacheState = {
      route: desc,
      policy,
      tier: null,
      effectiveTtlMs:
        saved?.observedTtlMs ??
        (policy.kind === "auto_prefix" ? resolved.initialTtlMs : null),
      observedTtlMs: saved?.observedTtlMs ?? null,
      calibrated: Boolean(saved?.calibrated),
      supportsExplicit1h: saved?.supportsExplicit1h !== false,
      supportsAnthropicCacheControl: saved?.supportsAnthropicCacheControl !== false,
      supportsOpenAICacheControl: saved?.supportsOpenAICacheControl !== false,
      supportsPromptCacheKey: saved?.supportsPromptCacheKey !== false,
      hadCacheActivity: false,
      lastToolSignature: null,
      hitCount: saved?.hitCount ?? 0,
      missCount: saved?.missCount ?? 0,
      pendingShortMissCount: 0,
      pendingShortMissMinGapMs: null,
      guaranteedUntil: null,
      lastTouchedAt: null,
      lastCachedTokens: 0,
      lastCacheWriteTokens: 0,
      lastPromptTokens: 0,
      adaptiveUpgraded: false,
      keepaliveUsed: 0,
      consecutiveMisses: 0,
      mainConsecutiveMisses: 0,
      anomalyWarning: null,
      disabledReason: null,
      lastReplayClient: null,
      lastReplayOptions: null,
    };
    this.routes.set(desc.routeKey, created);
    while (this.routes.size > MAX_TRACKED_ROUTES) {
      const oldestKey = this.routes.keys().next().value;
      if (!oldestKey || oldestKey === this.activeRouteKey) break;
      this.routes.delete(oldestKey);
    }
    return created;
  }

  /**
   * 协议层遇到 400/422 拒绝缓存扩展字段时调用：即时降级并跨会话持久化，避免后续重复试错
   */
  recordFeatureRejected(model: string, feature: PromptCacheRejectedFeature): void {
    const slot = this.getOrCreateRoute(model);
    if (feature === "explicit_1h") {
      if (!slot.supportsExplicit1h) return;
      slot.supportsExplicit1h = false;
      slot.adaptiveUpgraded = false;
      if (slot.tier === "1h") {
        slot.tier = "5m";
        slot.effectiveTtlMs = TTL_MS["5m"];
      }
      log.warn("网关不支持显式 1h Prompt Cache，已自动降级为 5m 并写入路由画像", {
        provider: slot.route.provider,
        model: slot.route.model,
      });
      this.persistSlotProfile(slot);
      return;
    }
    if (feature === "anthropic_cache_control") {
      if (!slot.supportsAnthropicCacheControl) return;
      slot.supportsAnthropicCacheControl = false;
      const resolved = this.strategyRegistry.resolve(slot.route, {
        ...slot.route,
        supportsAnthropicCacheControl: false,
        hitCount: slot.hitCount,
        missCount: slot.missCount,
        updatedAt: this.nowFn(),
      });
      slot.policy = resolved.policy;
      slot.effectiveTtlMs = slot.observedTtlMs ?? resolved.initialTtlMs;
      log.warn("Anthropic 兼容代理不支持 cache_control，已自动降级为无断点模式并写入画像", {
        provider: slot.route.provider,
        model: slot.route.model,
      });
      this.persistSlotProfile(slot);
      return;
    }
    if (feature === "openai_cache_control") {
      if (!slot.supportsOpenAICacheControl) return;
      slot.supportsOpenAICacheControl = false;
      const resolved = this.strategyRegistry.resolve(slot.route, {
        ...slot.route,
        supportsOpenAICacheControl: false,
        hitCount: slot.hitCount,
        missCount: slot.missCount,
        updatedAt: this.nowFn(),
      });
      slot.policy = resolved.policy;
      slot.effectiveTtlMs = slot.observedTtlMs ?? resolved.initialTtlMs;
      log.warn("OpenAI 兼容网关拒绝 cache_control 块，已自动切回隐式自动前缀策略并写入画像", {
        provider: slot.route.provider,
        model: slot.route.model,
      });
      this.persistSlotProfile(slot);
      return;
    }
    if (feature === "openai_prompt_cache_key") {
      if (!slot.supportsPromptCacheKey) return;
      slot.supportsPromptCacheKey = false;
      log.warn("OpenAI 兼容网关不支持 prompt_cache_key，已自动停用该字段并写入画像", {
        provider: slot.route.provider,
        model: slot.route.model,
      });
      this.persistSlotProfile(slot);
    }
  }

  /** 为 OpenAI 隐式前缀路由生成会话级粘性 prompt_cache_key（不支持的网关自动跳过） */
  resolveRequestPromptCacheKey(options: StreamChatOptions): string | undefined {
    if (options.promptCacheKey) return options.promptCacheKey;
    if (this.config.ttl === "off") return undefined;
    if (
      options.purpose === "fast" ||
      options.purpose === "wrapup" ||
      isOneShotRequest(options.messages, options.tools)
    ) {
      return undefined;
    }
    const slot = this.getOrCreateRoute(options.model);
    if (
      slot.policy.kind !== "auto_prefix" ||
      slot.route.api.trim().toLowerCase() !== "openai" ||
      !slot.supportsPromptCacheKey
    ) {
      return undefined;
    }
    return this.sessionCacheKey;
  }

  setHumanPaced(humanPaced: boolean): void {
    this.humanPaced = humanPaced;
    if (!humanPaced) {
      this.cancelKeepalive();
    }
  }

  updateConfig(patch: Partial<PromptCacheConfig>): void {
    this.config = { ...this.config, ...patch };
    if (!this.config.keepalive || this.config.ttl === "off") {
      this.cancelKeepalive();
    }
  }

  /**
   * 为即将发出的请求解析应携带的 cacheTtl（one-shot 跳过 + 按路由自适应 5m→1h 升档）
   */
  resolveRequestCacheTtl(options: StreamChatOptions): "5m" | "1h" | "off" {
    if (options.cacheTtl) return options.cacheTtl;
    if (this.config.ttl === "off") return "off";
    if (
      options.purpose === "fast" ||
      options.purpose === "wrapup" ||
      isOneShotRequest(options.messages, options.tools)
    ) {
      return "off";
    }

    const slot = this.getOrCreateRoute(options.model);
    if (!slot.policy.supportsExplicitTtl) {
      return "off";
    }
    if (this.config.ttl === "5m") return "5m";
    if (this.config.ttl === "1h") {
      return slot.supportsExplicit1h ? "1h" : "5m";
    }

    // ttl === "auto"（机器节奏与进程内 subagent 固定 5m，避免短生命周期任务白付 2x 1h 写缓存费）
    if (!this.humanPaced || options.purpose === "subagent" || !slot.supportsExplicit1h) {
      return "5m";
    }
    if (slot.adaptiveUpgraded) return "1h";

    const now = this.nowFn();
    if (
      slot.lastTouchedAt !== null &&
      (slot.guaranteedUntil === null || now >= slot.guaranteedUntil) &&
      now - slot.lastTouchedAt >= ADAPTIVE_UPGRADE_GAP_MS
    ) {
      slot.adaptiveUpgraded = true;
      log.info("检测到人机交互首次 >5m 空闲停顿，路由 Prompt Cache 自适应升档 5m -> 1h", {
        provider: slot.route.provider,
        model: slot.route.model,
      });
      return "1h";
    }
    return "5m";
  }

  /**
   * 新主对话步骤开始前调用：取消在途保活、切换活跃路由、重置保活预算，并检测工具集 Schema 变更自动失效旧热态
   */
  onMainRequestStart(
    model: string,
    isKeepalive = false,
    tools?: ToolDefinition[],
  ): void {
    if (isKeepalive) return;
    this.cancelKeepalive();
    const slot = this.getOrCreateRoute(model);
    this.activeRouteKey = slot.route.routeKey;
    slot.keepaliveUsed = 0;
    const nextToolSig = computeToolSetSignature(tools);
    if (slot.lastToolSignature !== null && slot.lastToolSignature !== nextToolSig) {
      slot.guaranteedUntil = null;
      slot.mainConsecutiveMisses = 0;
      slot.anomalyWarning = null;
      slot.lastReplayOptions = null;
      log.debug("检测到工具集 Schema 变更，自动重置该路由前缀热态", {
        provider: slot.route.provider,
        model: slot.route.model,
      });
    }
    slot.lastToolSignature = nextToolSig;
  }

  /**
   * 折叠一次成功响应的缓存用量，按策略表推进该路由时钟并排程下次保活
   */
  recordResponseUsage(params: {
    client: LLMClient;
    options: StreamChatOptions;
    resolvedTtl: "5m" | "1h" | "off";
    promptTokens: number;
    cachedInputTokens: number;
    cacheCreationInputTokens: number;
    isKeepalive?: boolean;
  }): void {
    const now = this.nowFn();
    const { options, resolvedTtl, promptTokens, cachedInputTokens, cacheCreationInputTokens } = params;
    const isKeepalive = Boolean(params.isKeepalive);
    const slot = this.getOrCreateRoute(options.model);

    if (!isKeepalive) {
      this.activeRouteKey = slot.route.routeKey;
    }

    slot.lastPromptTokens = promptTokens;
    slot.lastCachedTokens = cachedInputTokens;
    slot.lastCacheWriteTokens = cacheCreationInputTokens;

    if (isKeepalive) {
      if (cachedInputTokens > 0) {
        slot.consecutiveMisses = 0;
      } else {
        slot.consecutiveMisses++;
        if (slot.consecutiveMisses >= REAL_MISSES_TO_DISABLE_WARMING) {
          slot.disabledReason = `连续 ${slot.consecutiveMisses} 次保活未命中，该路由已自动停用保活`;
          log.warn("Prompt Cache 保活连续未命中，已对该路由自动熔断停用", {
            provider: slot.route.provider,
            model: slot.route.model,
            misses: slot.consecutiveMisses,
          });
          this.cancelKeepalive();
          return;
        }
      }
    }

    const prevTouchedAt = slot.lastTouchedAt;
    const prevGuaranteedUntil = slot.guaranteedUntil;
    const hadPriorCache = slot.hadCacheActivity;
    const touchedCache = cachedInputTokens > 0 || cacheCreationInputTokens > 0;
    if (slot.policy.kind === "local_vram") {
      slot.tier = null;
      slot.effectiveTtlMs = null;
      slot.guaranteedUntil = null;
      slot.lastTouchedAt = now;
      this.cancelKeepalive();
      return;
    }

    // 主对话热窗异常自诊断：在 warm 窗口内且前缀足够大时，连续 3 轮主对话返回 0 命中给出排查告警
    if (
      !isKeepalive &&
      promptTokens >= this.config.minWarmTokens &&
      prevGuaranteedUntil !== null &&
      now < prevGuaranteedUntil
    ) {
      if (cachedInputTokens > 0) {
        slot.mainConsecutiveMisses = 0;
        slot.anomalyWarning = null;
      } else {
        slot.mainConsecutiveMisses++;
        if (slot.mainConsecutiveMisses >= WARM_MAIN_MISSES_TO_WARN) {
          slot.anomalyWarning =
            `warm 窗口内连续 ${slot.mainConsecutiveMisses} 轮主对话未命中缓存（请检查工具集抖动、前缀改写或网关是否透传缓存）`;
          log.warn("Prompt Cache 热窗异常未命中告警", {
            provider: slot.route.provider,
            model: slot.route.model,
            consecutiveMisses: slot.mainConsecutiveMisses,
          });
        }
      }
    }

    // 零成本被动实测校准（抗噪连续确认 + EWMA 平滑）：仅对隐式 auto_prefix 路由依据真实 (Δt, hit/miss) 收敛有效 TTL
    let profileDirty = false;
    if (
      slot.policy.kind === "auto_prefix" &&
      prevTouchedAt !== null &&
      promptTokens >= this.config.minWarmTokens
    ) {
      const gapMs = now - prevTouchedAt;
      if (gapMs >= MIN_CALIBRATION_GAP_MS && gapMs <= MAX_CALIBRATION_GAP_MS) {
        const currentEst =
          slot.observedTtlMs ??
          this.strategyRegistry.resolve(slot.route).initialTtlMs;
        if (cachedInputTokens > 0) {
          slot.hitCount++;
          slot.pendingShortMissCount = 0;
          slot.pendingShortMissMinGapMs = null;
          const clampedGap = Math.min(
            MAX_OBSERVED_TTL_MS,
            Math.max(MIN_OBSERVED_TTL_MS, gapMs),
          );
          if (slot.observedTtlMs === null) {
            slot.observedTtlMs = clampedGap;
            slot.effectiveTtlMs = slot.observedTtlMs;
            slot.calibrated = true;
            profileDirty = true;
          } else if (clampedGap > slot.observedTtlMs) {
            slot.observedTtlMs = Math.min(
              MAX_OBSERVED_TTL_MS,
              Math.round(slot.observedTtlMs * 0.4 + clampedGap * 0.6),
            );
            slot.effectiveTtlMs = slot.observedTtlMs;
            slot.calibrated = true;
            profileDirty = true;
          }
        } else if (hadPriorCache && gapMs < currentEst) {
          slot.missCount++;
          slot.pendingShortMissCount++;
          slot.pendingShortMissMinGapMs =
            slot.pendingShortMissMinGapMs === null
              ? gapMs
              : Math.min(slot.pendingShortMissMinGapMs, gapMs);
          if (slot.pendingShortMissCount >= this.missConfirmThreshold) {
            const candidate = Math.max(
              MIN_OBSERVED_TTL_MS,
              Math.floor(slot.pendingShortMissMinGapMs * 0.85),
            );
            slot.observedTtlMs =
              slot.observedTtlMs === null
                ? candidate
                : Math.max(
                    MIN_OBSERVED_TTL_MS,
                    Math.round(slot.observedTtlMs * 0.3 + candidate * 0.7),
                  );
            slot.effectiveTtlMs = slot.observedTtlMs;
            slot.calibrated = true;
            slot.pendingShortMissCount = 0;
            slot.pendingShortMissMinGapMs = null;
            profileDirty = true;
            log.info("连续被动实测确认隐式缓存提前过期，已平滑收紧路由有效 TTL", {
              provider: slot.route.provider,
              model: slot.route.model,
              gapSec: Math.round(gapMs / 1000),
              calibratedTtlSec: Math.round(slot.observedTtlMs / 1000),
            });
          }
        }
      }
    }

    if (touchedCache) {
      slot.hadCacheActivity = true;
    }

    if (slot.policy.kind === "anthropic_explicit" && resolvedTtl !== "off") {
      const wireTier: PromptCacheWireTier =
        resolvedTtl === "1h" && slot.supportsExplicit1h ? "1h" : "5m";
      if (touchedCache || promptTokens >= 1024) {
        slot.tier = wireTier;
        slot.effectiveTtlMs = TTL_MS[wireTier];
        slot.lastTouchedAt = now;
        slot.guaranteedUntil = slot.policy.refreshDeadline(
          slot.guaranteedUntil,
          TTL_MS[wireTier],
          now,
        );
      }
    } else if (touchedCache && slot.policy.defaultTier) {
      const effMs =
        slot.observedTtlMs ??
        this.strategyRegistry.resolve(slot.route).initialTtlMs;
      slot.effectiveTtlMs = effMs;
      slot.tier =
        effMs <= TTL_MS["5m"]
          ? "5m"
          : effMs <= TTL_MS["10m"]
            ? "10m"
            : effMs <= TTL_MS["15m"]
              ? "15m"
              : effMs <= TTL_MS["30m"]
                ? "30m"
                : "1h";
      slot.lastTouchedAt = now;
      slot.guaranteedUntil = slot.policy.refreshDeadline(
        slot.guaranteedUntil,
        effMs,
        now,
      );
    }

    if (profileDirty) {
      this.persistSlotProfile(slot);
    }

    if (!isKeepalive) {
      slot.lastToolSignature = computeToolSetSignature(options.tools);
      slot.lastReplayClient = params.client;
      slot.lastReplayOptions = {
        model: options.model,
        messages: options.messages.map((m) => ({ ...m })),
        tools: options.tools,
        // 保活重放严禁携带 reasoningEffort（避免 Anthropic thinkingBudget 将 max_tokens 放大到 20480 或 OpenAI 推理模型 400）
        reasoningEffort: undefined,
        cacheTtl: resolvedTtl,
        ...(options.promptCacheKey ? { promptCacheKey: options.promptCacheKey } : {}),
        purpose: "main",
      };
    }

    if (this.activeRouteKey === slot.route.routeKey) {
      this.scheduleNextKeepalive(slot);
    }
  }

  /**
   * 会话重置（/clear / /new / /compact）时立即失效所有路由前缀时钟并取消保活
   */
  invalidate(reason: string, options?: { resetAdaptiveTier?: boolean }): void {
    this.cancelKeepalive();
    for (const slot of this.routes.values()) {
      slot.guaranteedUntil = null;
      slot.lastTouchedAt = null;
      slot.lastCachedTokens = 0;
      slot.lastCacheWriteTokens = 0;
      slot.lastPromptTokens = 0;
      slot.keepaliveUsed = 0;
      slot.mainConsecutiveMisses = 0;
      slot.pendingShortMissCount = 0;
      slot.pendingShortMissMinGapMs = null;
      slot.anomalyWarning = null;
      slot.lastToolSignature = null;
      slot.lastReplayOptions = null;
      if (options?.resetAdaptiveTier) {
        slot.adaptiveUpgraded = false;
        slot.consecutiveMisses = 0;
        slot.disabledReason = null;
      }
    }
    log.debug("Prompt Cache 时钟已失效", { reason, routes: this.routes.size });
  }

  cancelKeepalive(): void {
    if (this.warmTimer) {
      clearTimeout(this.warmTimer);
      this.warmTimer = null;
    }
    this.keepaliveScheduledAt = null;
    if (this.warmAbort) {
      this.warmAbort.abort();
      this.warmAbort = null;
    }
  }

  dispose(): void {
    this.cancelKeepalive();
    for (const slot of this.routes.values()) {
      slot.lastReplayClient = null;
      slot.lastReplayOptions = null;
    }
  }

  private canScheduleKeepalive(slot: RouteCacheState): boolean {
    if (!this.config.keepalive || this.config.ttl === "off") return false;
    if (!this.humanPaced || !slot.policy.allowKeepalive) return false;
    if (slot.disabledReason) return false;
    if (slot.keepaliveUsed >= this.config.maxIdleWarms) return false;
    if (!slot.tier || !slot.guaranteedUntil) return false;
    if (!slot.lastReplayClient || !slot.lastReplayOptions) return false;
    // auto 自适应模式对 Anthropic 路由在首次停顿前静默（先观察用户是否真的停顿 >5m），
    // 但若当前处于长耗时工具执行期（inFlightTool=true），允许 5m 路由提前保活防工具跑完前过期
    if (
      this.config.ttl === "auto" &&
      slot.policy.supportsExplicitTtl &&
      !slot.adaptiveUpgraded &&
      !this.inFlightTool
    ) {
      return false;
    }
    // 仅当该路由至少真实产生过一次缓存读或缓存写（hadCacheActivity=true）才允许发后台保活，杜绝对不支持缓存的网关白发请求
    if (!slot.hadCacheActivity) return false;
    const effectiveCached = Math.max(
      slot.lastCachedTokens,
      slot.lastCacheWriteTokens,
    );
    return effectiveCached >= this.config.minWarmTokens;
  }

  private scheduleNextKeepalive(slot: RouteCacheState): void {
    if (this.warmTimer) {
      clearTimeout(this.warmTimer);
      this.warmTimer = null;
      this.keepaliveScheduledAt = null;
    }
    if (!this.canScheduleKeepalive(slot) || !slot.guaranteedUntil) return;

    const ttlMs = slot.effectiveTtlMs ?? (slot.tier ? TTL_MS[slot.tier] : 0);
    const delayMs = computeKeepaliveDelayMs(ttlMs);
    if (delayMs === null) return;

    const now = this.nowFn();
    const targetAt = Math.min(now + delayMs, slot.guaranteedUntil - 10_000);
    const waitMs = Math.max(1_000, targetAt - now);
    this.keepaliveScheduledAt = now + waitMs;

    this.warmTimer = setTimeout(() => {
      this.warmTimer = null;
      this.keepaliveScheduledAt = null;
      void this.runKeepaliveOnce();
    }, waitMs);
    const timerHandle = this.warmTimer as unknown as { unref?: () => void };
    timerHandle.unref?.();
  }

  /**
   * 对当前活跃路由执行单次低成本保活重放（maxTokens: 1），供定时器或单测调用
   */
  async runKeepaliveOnce(): Promise<boolean> {
    if (!this.activeRouteKey) return false;
    const slot = this.routes.get(this.activeRouteKey);
    if (!slot || !this.canScheduleKeepalive(slot) || !slot.lastReplayClient || !slot.lastReplayOptions) {
      return false;
    }
    const client = slot.lastReplayClient;
    const baseOpts = slot.lastReplayOptions;
    slot.keepaliveUsed++;

    const ac = new AbortController();
    this.warmAbort = ac;
    const timeout = setTimeout(() => ac.abort(), WARM_REQUEST_TIMEOUT_MS);
    let promptTokens = 0;
    let cachedInputTokens = 0;
    let cacheCreationInputTokens = 0;

    try {
      for await (const ev of client.streamChat({
        ...baseOpts,
        maxTokens: 1,
        temperature: 0,
        isKeepalive: true,
        onCacheFeatureRejected: (feat) => this.recordFeatureRejected(baseOpts.model, feat),
        signal: ac.signal,
      })) {
        if (ev.type === "usage") {
          promptTokens = ev.usage.promptTokens;
          cachedInputTokens = ev.usage.cachedInputTokens ?? 0;
          cacheCreationInputTokens = ev.usage.cacheCreationInputTokens ?? 0;
        }
      }
      if (ac.signal.aborted) return false;
      this.recordResponseUsage({
        client,
        options: baseOpts,
        resolvedTtl: baseOpts.cacheTtl ?? "5m",
        promptTokens,
        cachedInputTokens,
        cacheCreationInputTokens,
        isKeepalive: true,
      });
      log.debug("Prompt Cache 保活完成", {
        provider: slot.route.provider,
        model: baseOpts.model,
        cachedInputTokens,
        used: slot.keepaliveUsed,
        budget: this.config.maxIdleWarms,
      });
      return cachedInputTokens > 0;
    } catch (err) {
      if (!ac.signal.aborted) {
        log.debug("Prompt Cache 保活请求失败（静默忽略）", {
          provider: slot.route.provider,
          model: baseOpts.model,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return false;
    } finally {
      clearTimeout(timeout);
      if (this.warmAbort === ac) {
        this.warmAbort = null;
      }
    }
  }

  /**
   * 获取指定模型（或当前活跃路由）的缓存快照
   */
  getSnapshot(modelOrNow?: string | number, maybeNow?: number): PromptCacheSnapshot {
    const modelArg = typeof modelOrNow === "string" ? modelOrNow : undefined;
    const now = typeof modelOrNow === "number" ? modelOrNow : (maybeNow ?? this.nowFn());
    const slot = modelArg
      ? this.routes.get(this.resolveRoute(modelArg).routeKey)
      : this.activeRouteKey
        ? this.routes.get(this.activeRouteKey)
        : undefined;

    if (!slot) {
      return {
        state: "unknown",
        routeKey: "",
        provider: "",
        model: modelArg ?? "",
        policyKind: null,
        tier: null,
        effectiveTtlMs: null,
        calibrated: false,
        supportsExplicit1h: true,
        supportsOpenAICacheControl: true,
        supportsPromptCacheKey: true,
        ttlSetting: this.config.ttl,
        adaptiveUpgraded: false,
        guaranteedUntil: null,
        remainingMs: 0,
        lastTouchedAt: null,
        lastCachedTokens: 0,
        lastCacheWriteTokens: 0,
        lastPromptTokens: 0,
        keepaliveEnabled: this.config.keepalive && this.humanPaced && this.config.ttl !== "off",
        keepaliveScheduledAt: null,
        keepaliveUsed: 0,
        keepaliveBudget: this.config.maxIdleWarms,
        keepaliveDisabledReason: null,
        anomalyWarning: null,
        trackedRoutes: this.routes.size,
      };
    }

    let state: PromptCacheState = "unknown";
    let remainingMs = 0;
    if (slot.policy.kind === "local_vram") {
      state = "local";
    } else if (slot.guaranteedUntil !== null) {
      if (now < slot.guaranteedUntil) {
        state = "warm";
        remainingMs = slot.guaranteedUntil - now;
      } else {
        state = "cold";
      }
    }

    const isActive = this.activeRouteKey === slot.route.routeKey;
    return {
      state,
      routeKey: slot.route.routeKey,
      provider: slot.route.provider,
      model: slot.route.model,
      policyKind: slot.policy.kind,
      tier: slot.tier,
      effectiveTtlMs: slot.effectiveTtlMs,
      calibrated: slot.calibrated,
      supportsExplicit1h: slot.supportsExplicit1h,
      supportsOpenAICacheControl: slot.supportsOpenAICacheControl,
      supportsPromptCacheKey: slot.supportsPromptCacheKey,
      ttlSetting: this.config.ttl,
      adaptiveUpgraded: slot.adaptiveUpgraded,
      guaranteedUntil: slot.guaranteedUntil,
      remainingMs,
      lastTouchedAt: slot.lastTouchedAt,
      lastCachedTokens: slot.lastCachedTokens,
      lastCacheWriteTokens: slot.lastCacheWriteTokens,
      lastPromptTokens: slot.lastPromptTokens,
      keepaliveEnabled:
        this.config.keepalive &&
        this.humanPaced &&
        this.config.ttl !== "off" &&
        slot.policy.allowKeepalive,
      keepaliveScheduledAt: isActive ? this.keepaliveScheduledAt : null,
      keepaliveUsed: slot.keepaliveUsed,
      keepaliveBudget: this.config.maxIdleWarms,
      keepaliveDisabledReason: slot.disabledReason,
      anomalyWarning: slot.anomalyWarning,
      trackedRoutes: this.routes.size,
    };
  }
}

export {
  getPromptCacheManager,
  PromptCacheObservingLLMClient,
} from "./prompt-cache-client.ts";
