import { join } from "node:path";
import {
  captureBadCaseFromSession,
  listCapturedBadCases,
  parseEvalCaptureArgs,
} from "../../eval/bad-case-capture.ts";
import { ANSI } from "../turn-runner.ts";
import type { ParsedSlashInput, SlashCommandContext } from "./types.ts";

/**
 * 处理 `/eval` 斜杠命令（Bad-Case 一键脱敏沉淀为 Eval 回归集，打通 Loop 3 → Loop 1 闭环）
 */
export async function handleEvalSlashCommand(
  { cmd, arg }: ParsedSlashInput,
  ctx: SlashCommandContext,
): Promise<boolean | null> {
  if (cmd !== "/eval") return null;

  const config = ctx.getConfig();
  const session = ctx.getSession();
  const captureDir = join(config.cwd, ".forkagent", "eval-captured");
  const trimmed = arg.trim();

  if (!trimmed || trimmed === "list") {
    const list = listCapturedBadCases(captureDir);
    if (list.length === 0) {
      console.log(
        `${ANSI.dim}暂无已沉淀的 Bad-Case 回归样本。用法: /eval capture [--type task|routing] [--verify "bun test"] [--save-repo] [说明]${ANSI.reset}\n`,
      );
      return false;
    }
    console.log(`\n已沉淀 Bad-Case 回归样本 (${list.length}) — 目录: ${captureDir}`);
    for (const item of list.slice(0, 20)) {
      const tag = item.type === "routing" ? `${ANSI.cyan}[routing]${ANSI.reset}` : `${ANSI.green}[task]${ANSI.reset}`;
      console.log(`  - ${item.fileName} ${tag} ${item.id} — ${item.title}`);
    }
    console.log(
      `${ANSI.dim}提示: 可运行 \`bun run eval:tasks --gold\` 或 \`bun run eval\` 校验回归集。${ANSI.reset}\n`,
    );
    return false;
  }

  if (trimmed === "capture" || trimmed.startsWith("capture ")) {
    const subArg = trimmed.slice("capture".length).trim();
    const parsed = parseEvalCaptureArgs(subArg);
    try {
      const res = captureBadCaseFromSession({
        cwd: config.cwd,
        messages: session.getActiveMessages(config.systemPrompt),
        parsed,
      });
      console.log(
        `${ANSI.green}✓ [Eval 沉淀完成]${ANSI.reset} type=${res.type} · id=${ANSI.cyan}${res.id}${ANSI.reset}\n` +
          `${ANSI.dim}  文件: ${res.filePath}\n` +
          `  已自动脱敏凭据与本机路径（提取工作区变更文件: ${res.changedFileCount} 个）${ANSI.reset}\n`,
      );
    } catch (err) {
      console.log(
        `${ANSI.yellow}⚠ ${err instanceof Error ? err.message : String(err)}${ANSI.reset}\n`,
      );
    }
    return false;
  }

  console.log(
    `${ANSI.yellow}用法: /eval [list | capture [--type task|routing] [--verify "<cmd>"] [--save-repo] [说明]]${ANSI.reset}\n`,
  );
  return false;
}
