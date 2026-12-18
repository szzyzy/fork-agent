/**
 * 零第三方依赖统一运行态路径解析内核（src/paths.ts）
 *
 * 设计原则：
 * 1. 所有 ForkAgent 运行态数据统一收口在 `~/.forkagent/` 下，绝不在用户项目目录自动创建 `.forkagent/`；
 * 2. 项目级运行态数据（sessions / snapshots / memory.db / traces / goals / plans / graphs / runs /
 *    bg-jobs / tool-outputs / tool-results / attachments / cerebellum / eval / worktrees 等）按项目隔离在
 *    `~/.forkagent/projects/<目录名-8位sha256>/` 下，互不串扰；
 * 3. 全局共享目录（logs / config.yml / provider.yml / preferences.yml / USER.md / skills 等）位于 `~/.forkagent/`；
 * 4. 支持环境变量 `FORKAGENT_HOME` 覆盖根目录（便于单测、CI 与多环境隔离）；
 * 5. 零向上依赖：位于 src/ 根层，供所有分层无环复用。
 */

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

export function getForkAgentHome(): string {
  const override = process.env.FORKAGENT_HOME?.trim();
  return override ? resolve(override) : join(homedir(), ".forkagent");
}

export function getProjectKey(cwd: string): string {
  let canonical = resolve(cwd);
  try {
    canonical = realpathSync.native(canonical);
  } catch {
    // 目标目录尚未创建时回退 resolve 规范路径
  }
  const slug =
    basename(canonical)
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 40) || "workspace";
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 8);
  return `${slug}-${hash}`;
}

export function getProjectDataDir(cwd: string, ...segments: string[]): string {
  return join(getForkAgentHome(), "projects", getProjectKey(cwd), ...segments);
}

export function getGlobalDataPath(...segments: string[]): string {
  return join(getForkAgentHome(), ...segments);
}
