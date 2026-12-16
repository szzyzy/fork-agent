import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { getForkAgentHome } from "../embedded-assets.ts";
import type {
  PromptCacheProfileStore,
  PromptCacheRouteProfile,
} from "../llm/prompt-cache.ts";

const MAX_PERSISTED_ROUTES = 64;

interface PromptCacheProfileStoreFile {
  version: 1;
  updatedAt: number;
  routes: Record<string, PromptCacheRouteProfile>;
}

export function getDefaultPromptCacheProfilesPath(): string {
  return join(getForkAgentHome(), "prompt-cache-profiles.json");
}

function sanitizeRouteProfile(raw: unknown): PromptCacheRouteProfile | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.routeKey !== "string" || !o.routeKey.trim()) return null;
  const observed =
    typeof o.observedTtlMs === "number" &&
    Number.isFinite(o.observedTtlMs) &&
    o.observedTtlMs >= 60_000 &&
    o.observedTtlMs <= 24 * 60 * 60 * 1000
      ? Math.round(o.observedTtlMs)
      : undefined;
  return {
    routeKey: o.routeKey.trim(),
    provider: typeof o.provider === "string" ? o.provider : "default",
    api: typeof o.api === "string" ? o.api : "openai",
    model: typeof o.model === "string" ? o.model : "",
    ...(observed !== undefined ? { observedTtlMs: observed } : {}),
    ...(o.calibrated === true ? { calibrated: true } : {}),
    ...(typeof o.supportsExplicit1h === "boolean"
      ? { supportsExplicit1h: o.supportsExplicit1h }
      : {}),
    ...(typeof o.supportsAnthropicCacheControl === "boolean"
      ? { supportsAnthropicCacheControl: o.supportsAnthropicCacheControl }
      : {}),
    ...(typeof o.supportsOpenAICacheControl === "boolean"
      ? { supportsOpenAICacheControl: o.supportsOpenAICacheControl }
      : {}),
    ...(typeof o.supportsPromptCacheKey === "boolean"
      ? { supportsPromptCacheKey: o.supportsPromptCacheKey }
      : {}),
    hitCount:
      typeof o.hitCount === "number" && Number.isFinite(o.hitCount) && o.hitCount >= 0
        ? Math.floor(o.hitCount)
        : 0,
    missCount:
      typeof o.missCount === "number" && Number.isFinite(o.missCount) && o.missCount >= 0
        ? Math.floor(o.missCount)
        : 0,
    updatedAt:
      typeof o.updatedAt === "number" && Number.isFinite(o.updatedAt)
        ? o.updatedAt
        : Date.now(),
  };
}

function writeAtomic(filePath: string, data: PromptCacheProfileStoreFile): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now().toString(36)}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
  renameSync(tmpPath, filePath);
}

/**
 * 创建基于本地 JSON 文件的 Prompt Cache 路由画像存储（原子落盘、最多保留最近 64 条路由）
 */
export function createFilePromptCacheProfileStore(
  filePath = getDefaultPromptCacheProfilesPath(),
): PromptCacheProfileStore {
  return {
    loadAll(): Record<string, PromptCacheRouteProfile> {
      if (!existsSync(filePath)) return {};
      try {
        const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        const rawRoutes =
          "routes" in parsed &&
          parsed.routes &&
          typeof parsed.routes === "object" &&
          !Array.isArray(parsed.routes)
            ? (parsed.routes as Record<string, unknown>)
            : {};
        const out: Record<string, PromptCacheRouteProfile> = {};
        for (const val of Object.values(rawRoutes)) {
          const clean = sanitizeRouteProfile(val);
          if (clean) out[clean.routeKey] = clean;
        }
        return out;
      } catch {
        return {};
      }
    },

    save(profile: PromptCacheRouteProfile): void {
      const current = this.loadAll();
      current[profile.routeKey] = profile;
      const entries = Object.values(current)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_PERSISTED_ROUTES);
      const bounded: Record<string, PromptCacheRouteProfile> = {};
      for (const item of entries) {
        bounded[item.routeKey] = item;
      }
      writeAtomic(filePath, {
        version: 1,
        updatedAt: Date.now(),
        routes: bounded,
      });
    },

    remove(routeKey?: string): number {
      const current = this.loadAll();
      if (!routeKey) {
        const count = Object.keys(current).length;
        if (count > 0) {
          writeAtomic(filePath, { version: 1, updatedAt: Date.now(), routes: {} });
        }
        return count;
      }
      if (!(routeKey in current)) return 0;
      delete current[routeKey];
      writeAtomic(filePath, {
        version: 1,
        updatedAt: Date.now(),
        routes: current,
      });
      return 1;
    },
  };
}
