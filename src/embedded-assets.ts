import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import pkgJson from "../package.json" with { type: "text" };
import agentsMd from "../AGENTS.md" with { type: "text" };
import changelogMd from "../CHANGELOG.md" with { type: "text" };
import readmeMd from "../README.md" with { type: "text" };
import roadmapMd from "../ROADMAP.md" with { type: "text" };

import mcpGuideMd from "../docs/MCP_GUIDE.md" with { type: "text" };
import pluginDevMd from "../docs/PLUGIN_DEV.md" with { type: "text" };
import rpcGuideMd from "../docs/RPC_GUIDE.md" with { type: "text" };
import subagentGuideMd from "../docs/SUBAGENT_GUIDE.md" with { type: "text" };
import userGuideMd from "../docs/USER_GUIDE.md" with { type: "text" };

import codingPrompt from "../prompts/coding.md" with { type: "text" };
import researchPrompt from "../prompts/research.md" with { type: "text" };
import reviewPrompt from "../prompts/review.md" with { type: "text" };

import featureDeliverySkill from "../skills/feature-delivery/SKILL.md" with { type: "text" };
import gitCommitReviewSkill from "../skills/git-commit-review/SKILL.md" with { type: "text" };
import skillCreatorSkill from "../skills/skill-creator/SKILL.md" with { type: "text" };

import catppuccinTheme from "../themes/catppuccin.yml" with { type: "text" };
import draculaTheme from "../themes/dracula.yml" with { type: "text" };
import minimalTheme from "../themes/minimal.yml" with { type: "text" };
import tokyoNightTheme from "../themes/tokyo-night.yml" with { type: "text" };

import repoCheckWorkflow from "../workflows/repo-check.yml" with { type: "text" };

export const EMBEDDED_VERSION: string = (() => {
  try {
    const parsed = JSON.parse(pkgJson) as { version?: string };
    return typeof parsed.version === "string" && parsed.version.trim()
      ? parsed.version.trim()
      : "0.1.0";
  } catch {
    return "0.1.0";
  }
})();

export const EMBEDDED_FILES: Record<string, string> = {
  "package.json": pkgJson,
  "README.md": readmeMd,
  "ROADMAP.md": roadmapMd,
  "CHANGELOG.md": changelogMd,
  "AGENTS.md": agentsMd,
  "docs/USER_GUIDE.md": userGuideMd,
  "docs/PLUGIN_DEV.md": pluginDevMd,
  "docs/MCP_GUIDE.md": mcpGuideMd,
  "docs/SUBAGENT_GUIDE.md": subagentGuideMd,
  "docs/RPC_GUIDE.md": rpcGuideMd,
  "prompts/coding.md": codingPrompt,
  "prompts/research.md": researchPrompt,
  "prompts/review.md": reviewPrompt,
  "skills/feature-delivery/SKILL.md": featureDeliverySkill,
  "skills/git-commit-review/SKILL.md": gitCommitReviewSkill,
  "skills/skill-creator/SKILL.md": skillCreatorSkill,
  "themes/tokyo-night.yml": tokyoNightTheme,
  "themes/catppuccin.yml": catppuccinTheme,
  "themes/dracula.yml": draculaTheme,
  "themes/minimal.yml": minimalTheme,
  "workflows/repo-check.yml": repoCheckWorkflow,
};

let cachedAssetsRoot: string | null = null;

export function getForkAgentHome(): string {
  return process.env.FORKAGENT_HOME?.trim()
    ? resolve(process.env.FORKAGENT_HOME.trim())
    : join(homedir(), ".forkagent");
}

/**
 * 获取内置资源根目录：
 * - 源码运行模式：直接返回仓库根目录（保留实时编辑热加载，零落盘开销）
 * - `bun build --compile` 单文件二进制模式（在任意空目录运行，虚拟路径 `/$bunfs` 不含物理目录）：
 *   自动将编译期内嵌的 Prompts / Themes / Skills / Workflows / Docs 解包至 `~/.forkagent/runtime-assets/v<version>/`，
 *   保证所有模块及模型的 `read` 工具都能拿到真实可用的本地文件路径。
 */
export function getBuiltinAssetsRoot(options?: {
  forceMaterializeDir?: string;
}): string {
  if (options?.forceMaterializeDir) {
    materializeEmbeddedAssets(options.forceMaterializeDir);
    return options.forceMaterializeDir;
  }

  if (cachedAssetsRoot && existsSync(join(cachedAssetsRoot, "prompts", "coding.md"))) {
    return cachedAssetsRoot;
  }

  const repoRoot = resolve(import.meta.dir, "..");
  if (
    !repoRoot.includes("$bunfs") &&
    existsSync(join(repoRoot, "prompts", "coding.md")) &&
    existsSync(join(repoRoot, "themes", "tokyo-night.yml"))
  ) {
    cachedAssetsRoot = repoRoot;
    return repoRoot;
  }

  const runtimeDir = join(
    getForkAgentHome(),
    "runtime-assets",
    `v${EMBEDDED_VERSION}`,
  );
  materializeEmbeddedAssets(runtimeDir);
  cachedAssetsRoot = runtimeDir;
  return runtimeDir;
}

export function materializeEmbeddedAssets(targetRoot: string): void {
  const marker = join(targetRoot, ".ready");
  if (
    existsSync(marker) &&
    existsSync(join(targetRoot, "prompts", "coding.md")) &&
    existsSync(join(targetRoot, "themes", "tokyo-night.yml"))
  ) {
    return;
  }
  for (const [relPath, content] of Object.entries(EMBEDDED_FILES)) {
    const abs = join(targetRoot, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf-8");
  }
  writeFileSync(marker, `${EMBEDDED_VERSION}\n`, "utf-8");
}
