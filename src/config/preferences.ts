import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getForkAgentHome } from "../embedded-assets.ts";
import { parseYaml } from "./yaml.ts";

export const DEFAULT_USER_NAME = "you";

export interface UserPreferences {
  theme?: string;
  userName?: string;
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
  const next: UserPreferences = { ...current, ...patch };

  const lines = [
    "# ForkAgent 全局用户偏好（由 /theme、/name、--init 自动记忆，跨所有项目与会话生效）",
  ];
  if (next.theme) {
    lines.push(`theme: ${next.theme}`);
  }
  if (next.userName) {
    lines.push(`user_name: ${JSON.stringify(next.userName)}`);
  }
  if (next.recentCommands && next.recentCommands.length > 0) {
    lines.push(
      `recent_commands: [${next.recentCommands.slice(0, 12).map((c) => JSON.stringify(c)).join(", ")}]`,
    );
  }

  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${lines.join("\n")}\n`, "utf-8");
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
