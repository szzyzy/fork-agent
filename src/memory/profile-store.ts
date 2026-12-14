import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getForkAgentHome } from "../embedded-assets.ts";

export const MAX_USER_PROFILE_CHARS = 1800;

export function getDefaultUserProfilePath(): string {
  return join(getForkAgentHome(), "USER.md");
}

const DEFAULT_PROFILE_SKELETON = `# 用户画像（USER.md）

## 身份与基础信息
- 称呼: 

## 沟通与输出风格

## 工程与架构品味

## 常用工具与环境

## 近期关注焦点
`;

/**
 * L1 用户身份画像存储（~/.forkagent/USER.md）：
 * - 人类可直接阅读/编辑，跨所有项目全局生效；
 * - 严格限长（<= 1800 字符，~450 tokens），静态注入 System Prompt 保 Prompt Cache 命中率。
 */
export class UserProfileStore {
  public readonly filePath: string;

  constructor(filePath = getDefaultUserProfilePath()) {
    this.filePath = filePath;
  }

  exists(): boolean {
    return existsSync(this.filePath);
  }

  readRaw(): string {
    if (!existsSync(this.filePath)) return "";
    try {
      return readFileSync(this.filePath, "utf-8").trim();
    } catch {
      return "";
    }
  }

  writeRaw(markdown: string): void {
    const clean = markdown.trim().slice(0, MAX_USER_PROFILE_CHARS);
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, `${clean}\n`, "utf-8");
  }

  /**
   * 手动追加一条偏好/事实到画像末尾（若尚无画像则按标准骨架初始化）
   */
  appendNote(note: string): string {
    const clean = note.trim();
    if (!clean) return this.readRaw();
    const existing = this.readRaw() || DEFAULT_PROFILE_SKELETON.trim();
    const bullet = clean.startsWith("-") ? clean : `- ${clean}`;
    const next = `${existing}\n${bullet}`.slice(0, MAX_USER_PROFILE_CHARS);
    this.writeRaw(next);
    return next;
  }

  clear(): boolean {
    if (!existsSync(this.filePath)) return false;
    try {
      unlinkSync(this.filePath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 格式化为可静态注入 System Prompt 的轻量 <user_profile> 块
   */
  formatPromptBlock(): string | undefined {
    const raw = this.readRaw();
    if (!raw) return undefined;
    return [
      "<user_profile>",
      "以下是当前用户的长期个人画像（跨项目生效，对话与决策请优先贴合以下偏好与背景）：",
      raw.slice(0, MAX_USER_PROFILE_CHARS),
      "</user_profile>",
    ].join("\n");
  }
}
