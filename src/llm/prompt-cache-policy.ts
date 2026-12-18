import { createHash } from "node:crypto";
import type {
  LLMClient,
  Message,
  StreamChatOptions,
  ToolDefinition,
} from "./types.ts";

export type PromptCacheTtlSetting = "auto" | "5m" | "1h" | "off";
export type PromptCacheWireTier = "5m" | "10m" | "15m" | "30m" | "1h";
export type PromptCachePolicyKind = "anthropic_explicit" | "auto_prefix" | "local_vram";
export type PromptCacheState = "warm" | "cold" | "local" | "unknown";

/** 跨会话持久化的单路由 Prompt Cache 实测画像（按 provider|api|baseUrl|model 隔离） */
export interface PromptCacheRouteProfile {
  routeKey: string;
  provider: string;
  api: string;
  model: string;
  observedTtlMs?: number;
  calibrated?: boolean;
  supportsExplicit1h?: boolean;
  supportsAnthropicCacheControl?: boolean;
  supportsOpenAICacheControl?: boolean;
  supportsPromptCacheKey?: boolean;
  hitCount: number;
  missCount: number;
  updatedAt: number;
}

/** 可注入的路由画像持久化接口（保持 llm/ 无环分层，具体文件存储由 config/ 注入） */
export interface PromptCacheProfileStore {
  loadAll(): Record<string, PromptCacheRouteProfile>;
  save(profile: PromptCacheRouteProfile): void;
  remove?(routeKey?: string): number;
}

export interface PromptCacheRouteDescriptor {
  routeKey: string;
  provider: string;
  api: string;
  baseUrl?: string;
  model: string;
}

export interface PromptCachePolicy {
  readonly kind: PromptCachePolicyKind;
  readonly supportsExplicitTtl: boolean;
  readonly defaultTier: PromptCacheWireTier | null;
  readonly allowKeepalive: boolean;
  readonly refreshDeadline: (prevDeadline: number | null, tierMs: number, at: number) => number;
}

export const TTL_MS: Record<PromptCacheWireTier, number> = {
  "5m": 5 * 60 * 1000,
  "10m": 10 * 60 * 1000,
  "15m": 15 * 60 * 1000,
  "30m": 30 * 60 * 1000,
  "1h": 60 * 60 * 1000,
};

export interface PromptCachePolicyResolver {
  readonly id: string;
  /** 优先级越高越先匹配（内置规则 0~100，自定义覆盖可用 >100） */
  readonly priority: number;
  match(
    route: PromptCacheRouteDescriptor,
    profile?: PromptCacheRouteProfile,
  ): boolean;
  resolvePolicy(
    route: PromptCacheRouteDescriptor,
    profile?: PromptCacheRouteProfile,
  ): PromptCachePolicy;
  resolveInitialTtlMs?(route: PromptCacheRouteDescriptor): number;
}

/**
 * 可插拔 Prompt Cache 协议策略注册表（Strategy Registry）
 * 新增协议/厂商缓存规则只需 register()，无需修改 PromptCacheManager 状态机。
 */
export class PromptCacheStrategyRegistry {
  private readonly resolvers: PromptCachePolicyResolver[] = [];

  register(resolver: PromptCachePolicyResolver): () => void {
    const idx = this.resolvers.findIndex((r) => r.id === resolver.id);
    if (idx !== -1) this.resolvers.splice(idx, 1);
    this.resolvers.push(resolver);
    this.resolvers.sort((a, b) => b.priority - a.priority);
    return () => {
      const i = this.resolvers.indexOf(resolver);
      if (i !== -1) this.resolvers.splice(i, 1);
    };
  }

  list(): readonly PromptCachePolicyResolver[] {
    return this.resolvers;
  }

  resolve(
    route: PromptCacheRouteDescriptor,
    profile?: PromptCacheRouteProfile,
  ): { policy: PromptCachePolicy; initialTtlMs: number; resolverId: string } {
    for (const r of this.resolvers) {
      if (r.match(route, profile)) {
        const policy = r.resolvePolicy(route, profile);
        const initialTtlMs =
          r.resolveInitialTtlMs?.(route) ??
          (policy.defaultTier ? TTL_MS[policy.defaultTier] : TTL_MS["15m"]);
        return { policy, initialTtlMs, resolverId: r.id };
      }
    }
    return {
      policy: PROMPT_CACHE_POLICIES.auto_prefix,
      initialTtlMs: TTL_MS["15m"],
      resolverId: "fallback",
    };
  }
}

export function isClaudeModelId(model: string): boolean {
  return /(^|\/)claude[-_a-z0-9.]*/i.test(model.trim());
}

export function createDefaultPromptCacheStrategyRegistry(): PromptCacheStrategyRegistry {
  const registry = new PromptCacheStrategyRegistry();
  const hint = (route: PromptCacheRouteDescriptor) =>
    `${route.provider}/${route.model}`;

  registry.register({
    id: "local_vram",
    priority: 100,
    match: (route) => isLocalBaseUrl(route.baseUrl),
    resolvePolicy: () => PROMPT_CACHE_POLICIES.local_vram,
    resolveInitialTtlMs: () => 0,
  });

  registry.register({
    id: "anthropic_api",
    priority: 80,
    match: (route) => route.api.trim().toLowerCase() === "anthropic",
    resolvePolicy: (_route, profile) =>
      profile?.supportsAnthropicCacheControl === false
        ? PROMPT_CACHE_POLICIES.auto_prefix
        : PROMPT_CACHE_POLICIES.anthropic_explicit,
    resolveInitialTtlMs: () => TTL_MS["5m"],
  });

  registry.register({
    id: "claude_over_openai",
    priority: 70,
    match: (route, profile) =>
      isClaudeModelId(route.model) &&
      profile?.supportsOpenAICacheControl !== false,
    resolvePolicy: () => PROMPT_CACHE_POLICIES.anthropic_explicit,
    resolveInitialTtlMs: () => TTL_MS["5m"],
  });

  registry.register({
    id: "gemini_auto_prefix",
    priority: 50,
    match: (route) => /gemini/i.test(hint(route)),
    resolvePolicy: () => PROMPT_CACHE_POLICIES.auto_prefix,
    resolveInitialTtlMs: () => TTL_MS["5m"],
  });

  registry.register({
    id: "openai_auto_prefix",
    priority: 40,
    match: (route) => /\b(gpt-|o[134]-|o[134]\b|chatgpt)/i.test(hint(route)),
    resolvePolicy: () => PROMPT_CACHE_POLICIES.auto_prefix,
    resolveInitialTtlMs: () => TTL_MS["10m"],
  });

  registry.register({
    id: "cn_auto_prefix",
    priority: 30,
    match: (route) =>
      /(deepseek|qwen|kimi|moonshot|glm|minimax|doubao)/i.test(hint(route)),
    resolvePolicy: () => PROMPT_CACHE_POLICIES.auto_prefix,
    resolveInitialTtlMs: () => TTL_MS["15m"],
  });

  registry.register({
    id: "default_auto_prefix",
    priority: 0,
    match: () => true,
    resolvePolicy: () => PROMPT_CACHE_POLICIES.auto_prefix,
    resolveInitialTtlMs: () => TTL_MS["15m"],
  });

  return registry;
}

export const defaultPromptCacheStrategyRegistry =
  createDefaultPromptCacheStrategyRegistry();

export function resolveInitialAutoPrefixTtlMs(
  route: PromptCacheRouteDescriptor,
  registry: PromptCacheStrategyRegistry = defaultPromptCacheStrategyRegistry,
): number {
  return registry.resolve(route).initialTtlMs;
}

export const PROMPT_CACHE_POLICIES: Record<PromptCachePolicyKind, PromptCachePolicy> = {
  anthropic_explicit: {
    kind: "anthropic_explicit",
    supportsExplicitTtl: true,
    defaultTier: "5m",
    allowKeepalive: true,
    refreshDeadline: (_prev, tierMs, at) => at + tierMs,
  },
  auto_prefix: {
    kind: "auto_prefix",
    supportsExplicitTtl: false,
    defaultTier: "30m",
    allowKeepalive: true,
    refreshDeadline: (prev, tierMs, at) =>
      prev !== null ? Math.max(prev, at + tierMs) : at + tierMs,
  },
  local_vram: {
    kind: "local_vram",
    supportsExplicitTtl: false,
    defaultTier: null,
    allowKeepalive: false,
    refreshDeadline: () => 0,
  },
};

export interface PromptCacheConfig {
  ttl: PromptCacheTtlSetting;
  keepalive: boolean;
  maxIdleWarms: number;
  minWarmTokens: number;
}

export const DEFAULT_PROMPT_CACHE_CONFIG: PromptCacheConfig = {
  ttl: "auto",
  keepalive: true,
  maxIdleWarms: 3,
  minWarmTokens: 4096,
};

export function parsePromptCacheTtlSetting(
  raw: unknown,
  fallback: PromptCacheTtlSetting = "auto",
): PromptCacheTtlSetting {
  if (typeof raw !== "string") return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "auto" || v === "5m" || v === "1h") return v;
  if (v === "off" || v === "none" || v === "false") return "off";
  return fallback;
}

export function isOneShotRequest(
  messages: Message[] | undefined,
  tools: ToolDefinition[] | undefined,
): boolean {
  if (tools && tools.length > 0) return false;
  if (!messages || messages.length === 0) return true;
  let userCount = 0;
  for (const m of messages) {
    if (m.role === "assistant" || m.role === "tool") return false;
    if (m.role === "user") userCount++;
  }
  return userCount <= 1;
}

export function isLocalBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const host = new URL(baseUrl).hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
    if (
      host === "localhost" ||
      host === "::1" ||
      host.endsWith(".local") ||
      host.endsWith(".localhost")
    ) {
      return true;
    }
    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4) {
      const a = Number(ipv4[1]);
      const b = Number(ipv4[2]);
      if (a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)) {
        return true;
      }
    }
  } catch {
    // 非法 URL 忽略
  }
  return false;
}

export function resolveCachePolicy(
  route: PromptCacheRouteDescriptor,
  profile?: PromptCacheRouteProfile,
  registry: PromptCacheStrategyRegistry = defaultPromptCacheStrategyRegistry,
): PromptCachePolicy {
  return registry.resolve(route, profile).policy;
}

function canonicalizeJsonValue(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalizeJsonValue);
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      out[key] = canonicalizeJsonValue((val as Record<string, unknown>)[key]);
    }
    return out;
  }
  return val;
}

export function computeToolSetSignature(tools: ToolDefinition[] | undefined): string {
  if (!tools || tools.length === 0) return "";
  const normalized = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: canonicalizeJsonValue(t.parameters ?? {}),
  }));
  return createHash("sha1").update(JSON.stringify(normalized)).digest("hex");
}

export function computeKeepaliveDelayMs(ttlMs: number): number | null {
  if (!Number.isFinite(ttlMs) || ttlMs <= 10_000) return null;
  return Math.max(1_000, Math.min(Math.floor((ttlMs * 5) / 6), ttlMs - 10_000));
}

export interface RouteCacheState {
  route: PromptCacheRouteDescriptor;
  policy: PromptCachePolicy;
  tier: PromptCacheWireTier | null;
  effectiveTtlMs: number | null;
  observedTtlMs: number | null;
  calibrated: boolean;
  supportsExplicit1h: boolean;
  supportsAnthropicCacheControl: boolean;
  supportsOpenAICacheControl: boolean;
  supportsPromptCacheKey: boolean;
  hadCacheActivity: boolean;
  lastToolSignature: string | null;
  hitCount: number;
  missCount: number;
  pendingShortMissCount: number;
  pendingShortMissMinGapMs: number | null;
  guaranteedUntil: number | null;
  lastTouchedAt: number | null;
  lastCachedTokens: number;
  lastCacheWriteTokens: number;
  lastPromptTokens: number;
  adaptiveUpgraded: boolean;
  keepaliveUsed: number;
  consecutiveMisses: number;
  mainConsecutiveMisses: number;
  anomalyWarning: string | null;
  disabledReason: string | null;
  lastReplayClient: LLMClient | null;
  lastReplayOptions: StreamChatOptions | null;
}

export interface PromptCacheSnapshot {
  state: PromptCacheState;
  routeKey: string;
  provider: string;
  model: string;
  policyKind: PromptCachePolicyKind | null;
  tier: PromptCacheWireTier | null;
  effectiveTtlMs: number | null;
  calibrated: boolean;
  supportsExplicit1h: boolean;
  supportsOpenAICacheControl: boolean;
  supportsPromptCacheKey: boolean;
  ttlSetting: PromptCacheTtlSetting;
  adaptiveUpgraded: boolean;
  guaranteedUntil: number | null;
  remainingMs: number;
  lastTouchedAt: number | null;
  lastCachedTokens: number;
  lastCacheWriteTokens: number;
  lastPromptTokens: number;
  keepaliveEnabled: boolean;
  keepaliveScheduledAt: number | null;
  keepaliveUsed: number;
  keepaliveBudget: number;
  keepaliveDisabledReason: string | null;
  anomalyWarning: string | null;
  trackedRoutes: number;
}

export interface PromptCacheManagerOptions {
  config?: Partial<PromptCacheConfig>;
  humanPaced?: boolean;
  resolveRoute?: (model: string) => PromptCacheRouteDescriptor;
  strategyRegistry?: PromptCacheStrategyRegistry;
  profileStore?: PromptCacheProfileStore;
  nowFn?: () => number;
  missConfirmThreshold?: number;
}

export function defaultResolveRoute(model: string): PromptCacheRouteDescriptor {
  const clean = model.trim();
  const low = clean.toLowerCase();
  const isAnthropic = low.includes("claude") || low.startsWith("anthropic/");
  const api = isAnthropic ? "anthropic" : "openai";
  return {
    routeKey: `default|${api}|${clean}`,
    provider: "default",
    api,
    model: clean,
  };
}

export function formatPromptCacheStatusLine(snap: PromptCacheSnapshot): string {
  const fmtDur = (ms: number): string => {
    const sec = Math.max(0, Math.round(ms / 1000));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return m > 0 ? `${m}m${String(s).padStart(2, "0")}s` : `${s}s`;
  };
  const fmtTok = (n: number): string =>
    n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);

  if (snap.ttlSetting === "off") return "Prompt Cache: OFF（已在配置中关闭）";
  if (snap.state === "local") return "Prompt Cache: LOCAL（本地推理节点按显存淘汰，无需时钟保活）";
  if (snap.state === "unknown") {
    return `Prompt Cache: 待激活（策略=${snap.ttlSetting}${snap.keepaliveEnabled ? ` · 保活上限 ${snap.keepaliveBudget}次/轮` : ""}）`;
  }

  const stateLabel =
    snap.state === "warm"
      ? `WARM（剩余 ${fmtDur(snap.remainingMs)}）`
      : "COLD（已过期，下轮将重建前缀）";
  const tierHint =
    snap.policyKind === "anthropic_explicit" && !snap.supportsExplicit1h
      ? "(网关仅支持5m)"
      : snap.policyKind === "anthropic_explicit" && snap.ttlSetting === "auto"
        ? snap.adaptiveUpgraded
          ? "(auto→1h)"
          : "(auto:5m起步)"
        : snap.calibrated
          ? `(实测校准 ${fmtDur(snap.effectiveTtlMs ?? 0)})`
          : "";
  const parts = [`Prompt Cache: ${stateLabel}`, `档位=${snap.tier ?? "?"}${tierHint}`];
  if (snap.lastCachedTokens > 0) parts.push(`上步命中=${fmtTok(snap.lastCachedTokens)}`);
  else if (snap.lastCacheWriteTokens > 0) parts.push(`上步写入=${fmtTok(snap.lastCacheWriteTokens)}`);
  if (snap.keepaliveDisabledReason) parts.push(`保活=已停用(${snap.keepaliveDisabledReason})`);
  else if (snap.keepaliveEnabled) parts.push(`保活=${snap.keepaliveUsed}/${snap.keepaliveBudget}`);
  if (snap.anomalyWarning) parts.push(`⚠ ${snap.anomalyWarning}`);
  return parts.join(" · ");
}
