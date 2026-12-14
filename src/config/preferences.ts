import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { getForkAgentHome } from "../embedded-assets.ts";
import {
  parseReasoningEffortSetting,
  type ReasoningEffortSetting,
} from "../llm/types.ts";
import { parseYaml } from "./yaml.ts";

export const DEFAULT_USER_NAME = "you";

export interface UserPreferences {
  theme?: string;
  userName?: string;
  /** 全局兜底思考级别（兼容旧版，优先使用按模型维度的 modelReasoning） */
  reasoningEffort?: ReasoningEffortSetting;
  /** 按模型 ID 固定的思考级别映射（如 { "auto/glm-5.4": "high", "auto/deepseek-v4-pro": "xhigh" }） */
  modelReasoning?: Record<string, ReasoningEffortSetting>;
  /** 最近使用过的斜杠命令（MRU 倒序，最多保留 12 条，输入 `/` 时优先置顶） */
  recentCommands?: string[];
}

export function getDefaultPreferencesPath(): string {
  return join(getForkAgentHome(), "preferences.yml");
}

/**
 * 读取全局用户偏好（~/.forkagent/preferences.yml），复用手写零依赖 YAML 解析器
 */
export function loadUserPreferences(filePath = getDefaultPreferencesPath()): UserPreferences {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = parseYaml(readFileSync(filePath, "utf-8"));
    const rawUserName = parsed.user_name ?? parsed.userName;
    const rawReasoning = parsed.reasoning_effort ?? parsed.reasoningEffort;
    const rawModelReasoning = parsed.model_reasoning ?? parsed.modelReasoning;
    const modelReasoning: Record<string, ReasoningEffortSetting> = {};
    if (
      rawModelReasoning &&
      typeof rawModelReasoning === "object" &&
      !Array.isArray(rawModelReasoning)
    ) {
      for (const [mId, lvl] of Object.entries(rawModelReasoning)) {
        if (typeof lvl !== "string") continue;
        const cleanKey = mId.trim().replace(/^["']|["']$/g, "");
        const parsedLvl = parseReasoningEffortSetting(lvl);
        if (cleanKey && parsedLvl) {
          modelReasoning[cleanKey] = parsedLvl;
        }
      }
    }
    const rawRecent = parsed.recent_commands ?? parsed.recentCommands;
    const recentCommands = Array.isArray(rawRecent)
      ? rawRecent
          .filter((x): x is string => typeof x === "string" && x.trim().startsWith("/"))
          .map((x) => x.trim().toLowerCase())
          .slice(0, 12)
      : undefined;
    return {
      theme:
        typeof parsed.theme === "string" && parsed.theme.trim()
          ? parsed.theme.trim()
          : undefined,
      userName:
        typeof rawUserName === "string" && rawUserName.trim()
          ? rawUserName.trim()
          : undefined,
      reasoningEffort:
        typeof rawReasoning === "string"
          ? parseReasoningEffortSetting(rawReasoning)
          : undefined,
      modelReasoning:
        Object.keys(modelReasoning).length > 0 ? modelReasoning : undefined,
      recentCommands: recentCommands?.length ? recentCommands : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * 增量保存全局用户偏好（~/.forkagent/preferences.yml，跨所有项目与会话记忆）
 */
export function saveUserPreferences(
  patch: Partial<UserPreferences>,
  filePath = getDefaultPreferencesPath(),
): UserPreferences {
  const current = loadUserPreferences(filePath);
  const mergedModelReasoning =
    patch.modelReasoning !== undefined
      ? { ...(current.modelReasoning ?? {}), ...patch.modelReasoning }
      : current.modelReasoning;
  const next: UserPreferences = {
    ...current,
    ...patch,
    ...(mergedModelReasoning ? { modelReasoning: mergedModelReasoning } : {}),
  };

  const lines = [
    "# ForkAgent 全局用户偏好（由 /theme、/name、/think、--init 自动记忆，跨所有项目与会话生效）",
  ];
  if (next.theme) {
    lines.push(`theme: ${next.theme}`);
  }
  if (next.userName) {
    lines.push(`user_name: ${JSON.stringify(next.userName)}`);
  }
  if (next.reasoningEffort) {
    lines.push(`reasoning_effort: ${next.reasoningEffort}`);
  }
  if (next.modelReasoning && Object.keys(next.modelReasoning).length > 0) {
    lines.push("model_reasoning:");
    for (const [mId, lvl] of Object.entries(next.modelReasoning)) {
      const safeKey = /[:#\s"']/.test(mId) ? JSON.stringify(mId) : mId;
      lines.push(`  ${safeKey}: ${lvl}`);
    }
  }
  if (next.recentCommands && next.recentCommands.length > 0) {
    lines.push(
      `recent_commands: [${next.recentCommands.slice(0, 12).map((c) => JSON.stringify(c)).join(", ")}]`,
    );
  }

  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now().toString(36)}.tmp`;
  writeFileSync(tmpPath, `${lines.join("\n")}\n`, "utf-8");
  renameSync(tmpPath, filePath);
  return next;
}

/**
 * 记录一次最近使用的斜杠命令（MRU 置顶去重，最多保留 12 条，持久化到 ~/.forkagent/preferences.yml）
 */
export function recordRecentCommand(
  cmd: string,
  filePath = getDefaultPreferencesPath(),
): string[] {
  const normalized = cmd.trim().toLowerCase();
  if (!normalized.startsWith("/") || normalized === "/exit" || normalized === "/quit") {
    return loadUserPreferences(filePath).recentCommands ?? [];
  }
  const current = loadUserPreferences(filePath).recentCommands ?? [];
  const next = [normalized, ...current.filter((c) => c !== normalized)].slice(0, 12);
  try {
    saveUserPreferences({ recentCommands: next }, filePath);
  } catch {
    // 忽略只读环境持久化失败
  }
  return next;
}

export function getDefaultModelContextCachePath(): string {
  return join(getForkAgentHome(), "model-context-cache.json");
}

export interface CachedModelCapabilities {
  supportsReasoning?: boolean;
  reasoningLevels?: string[];
  pricing?: { inputPer1M: number; outputPer1M: number };
}

export function getDefaultModelCapabilitiesCachePath(): string {
  return join(getForkAgentHome(), "model-capabilities-cache.json");
}

/** 读取本地缓存的真实模型能力（reasoningLevels / pricing，启动首帧 0ms 可用） */
export function loadModelCapabilitiesCache(
  filePath = getDefaultModelCapabilitiesCachePath(),
): Record<string, CachedModelCapabilities> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, CachedModelCapabilities>;
  } catch {
    return {};
  }
}

/** 增量持久化 /v1/models 返回的真实模型能力（reasoningLevels + pricing） */
export function saveModelCapabilitiesCache(
  models: Array<{
    id: string;
    supportsReasoning?: boolean;
    reasoningLevels?: string[];
    pricing?: { inputPer1M: number; outputPer1M: number };
  }>,
  filePath = getDefaultModelCapabilitiesCachePath(),
): Record<string, CachedModelCapabilities> {
  const current = loadModelCapabilitiesCache(filePath);
  let changed = false;
  for (const m of models) {
    if (!m.id) continue;
    if (
      m.supportsReasoning === undefined &&
      (!m.reasoningLevels || m.reasoningLevels.length === 0) &&
      !m.pricing
    ) {
      continue;
    }
    const nextEntry: CachedModelCapabilities = {
      ...(m.supportsReasoning !== undefined
        ? { supportsReasoning: m.supportsReasoning }
        : {}),
      ...(m.reasoningLevels && m.reasoningLevels.length > 0
        ? { reasoningLevels: m.reasoningLevels }
        : {}),
      ...(m.pricing ? { pricing: m.pricing } : {}),
    };
    if (JSON.stringify(current[m.id]) !== JSON.stringify(nextEntry)) {
      current[m.id] = nextEntry;
      changed = true;
    }
  }
  if (changed) {
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, `${JSON.stringify(current, null, 2)}\n`, "utf-8");
    } catch {
      // 忽略只读环境持久化失败
    }
  }
  return current;
}

/**
 * 读取本地缓存的模型 contextWindow 映射（~/.forkagent/model-context-cache.json），
 * 让 REPL / RPC 启动首帧就能显示模型真实上下文上限，避免异步探测前从 64k 闪烁跳变到 1000k。
 */
export function loadModelContextCache(
  filePath = getDefaultModelContextCachePath(),
): Record<string, number> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 1000) {
        out[k] = Math.round(v);
      }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 增量持久化探测到的模型 contextWindow（仅写入有效 > 1000 的值，忽略只读环境写入异常）
 */
export function saveModelContextCache(
  models: Array<{ id: string; contextWindow?: number }>,
  filePath = getDefaultModelContextCachePath(),
): Record<string, number> {
  const current = loadModelContextCache(filePath);
  let changed = false;
  for (const m of models) {
    if (
      m.id &&
      typeof m.contextWindow === "number" &&
      Number.isFinite(m.contextWindow) &&
      m.contextWindow > 1000
    ) {
      const rounded = Math.round(m.contextWindow);
      if (current[m.id] !== rounded) {
        current[m.id] = rounded;
        changed = true;
      }
    }
  }
  if (changed) {
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, `${JSON.stringify(current, null, 2)}\n`, "utf-8");
    } catch {
      // 忽略只读环境持久化失败
    }
  }
  return current;
}
