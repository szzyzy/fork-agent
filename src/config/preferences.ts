import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getForkAgentHome } from "../embedded-assets.ts";
import { parseYaml } from "./yaml.ts";

export const DEFAULT_USER_NAME = "you";

export interface UserPreferences {
  theme?: string;
  userName?: string;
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
    return {
      theme:
        typeof parsed.theme === "string" && parsed.theme.trim()
          ? parsed.theme.trim()
          : undefined,
      userName:
        typeof rawUserName === "string" && rawUserName.trim()
          ? rawUserName.trim()
          : undefined,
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

  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${lines.join("\n")}\n`, "utf-8");
  return next;
}
