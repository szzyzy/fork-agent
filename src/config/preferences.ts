import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseYaml } from "./yaml.ts";

export interface UserPreferences {
  theme?: string;
}

export function getDefaultPreferencesPath(): string {
  return join(homedir(), ".forkagent", "preferences.yml");
}

/**
 * 读取全局用户偏好（~/.forkagent/preferences.yml），复用手写零依赖 YAML 解析器
 */
export function loadUserPreferences(filePath = getDefaultPreferencesPath()): UserPreferences {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = parseYaml(readFileSync(filePath, "utf-8"));
    return {
      theme:
        typeof parsed.theme === "string" && parsed.theme.trim()
          ? parsed.theme.trim()
          : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * 增量保存全局用户偏好（~/.forkagent/preferences.yml）
 */
export function saveUserPreferences(
  patch: Partial<UserPreferences>,
  filePath = getDefaultPreferencesPath(),
): UserPreferences {
  const current = loadUserPreferences(filePath);
  const next: UserPreferences = { ...current, ...patch };

  const lines = [
    "# ForkAgent 全局用户偏好（由 /theme 等交互命令自动记忆，跨项目生效）",
  ];
  if (next.theme) {
    lines.push(`theme: ${next.theme}`);
  }

  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${lines.join("\n")}\n`, "utf-8");
  return next;
}
