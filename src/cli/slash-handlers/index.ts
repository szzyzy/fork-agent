import { resolveSlashCommandHelp } from "../commands.ts";
import { ANSI } from "../turn-runner.ts";
import { handleCacheSlashCommand } from "./cache.ts";
import { handleConfigSlashCommand } from "./config.ts";
import { handleEvalSlashCommand } from "./eval.ts";
import { handleExtensionsSlashCommand } from "./extensions.ts";
import { handleLogsSlashCommand } from "./logs.ts";
import { handleModelDetectionCommand } from "./model-detection.ts";
import { handleProjectsSlashCommand } from "./projects.ts";
import { handleSessionSlashCommand } from "./session.ts";
import type { SlashCommandContext } from "./types.ts";

export type { SlashCommandContext } from "./types.ts";

/**
 * 统一斜杠命令分发器：先拦截通用 help/--help/-h 子帮助，再按领域依次委派给 session / config / extensions。
 */
export async function handleSlashCommand(
  inputText: string,
  ctx: SlashCommandContext,
): Promise<boolean> {
  const [cmd, ...rest] = inputText.split(/\s+/);
  const arg = rest.join(" ").trim();

  // 通用无限级子帮助拦截：任意内置或插件命令后加 help / --help / -h 均可查看该层用法
  if (cmd && arg) {
    const subHelp = resolveSlashCommandHelp(cmd, arg, ctx.plugins.listCommands());
    if (subHelp) {
      console.log(`${ANSI.dim}${subHelp}${ANSI.reset}`);
      return false;
    }
  }

  const parsed = { cmd, rest, arg };

  const sessionRes = await handleSessionSlashCommand(parsed, ctx);
  if (sessionRes !== null) return sessionRes;

  const configRes = await handleConfigSlashCommand(parsed, ctx);
  if (configRes !== null) return configRes;

  const cacheRes = await handleCacheSlashCommand(parsed, ctx);
  if (cacheRes !== null) return cacheRes;

  const detectionRes = await handleModelDetectionCommand(parsed, ctx);
  if (detectionRes !== null) return detectionRes;

  const evalRes = await handleEvalSlashCommand(parsed, ctx);
  if (evalRes !== null) return evalRes;

  const projectsRes = await handleProjectsSlashCommand(parsed, ctx);
  if (projectsRes !== null) return projectsRes;

  const logsRes = await handleLogsSlashCommand(parsed, ctx);
  if (logsRes !== null) return logsRes;

  return handleExtensionsSlashCommand(parsed, ctx);
}
