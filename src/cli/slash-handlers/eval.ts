import { getProjectDataDir } from "../../paths.ts";
import {
  captureBadCaseFromSession,
  listCapturedBadCases,
  parseEvalCaptureArgs,
} from "../../eval/bad-case-capture.ts";
import {
  harvestBadCasesFromTraces,
  loadGoldenRoutingCases,
  optimizeRoutingHarness,
} from "../../eval/optimizer.ts";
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
  const captureDir = getProjectDataDir(config.cwd, "eval-captured");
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

  if (trimmed === "harvest") {
    const tracesDir = getProjectDataDir(config.cwd, "traces");
    const items = harvestBadCasesFromTraces(tracesDir, { limit: 15 });
    if (items.length === 0) {
      console.log(
        `${ANSI.dim}近期 Trace 中未发现异常熔断、被迫升档或高重试损耗（≥30%）的 Bad-Case 候选。${ANSI.reset}\n`,
      );
      return false;
    }
    console.log(`\n从 Trace 自动挖掘出 ${items.length} 条高价值 Bad-Case 候选：`);
    for (const item of items) {
      const wastePct = Math.round(item.retryWasteRatio * 100);
      console.log(
        `  - [${item.ts.slice(0, 16)}] ${ANSI.cyan}${item.sessionId}${ANSI.reset} (${item.model}/${item.lane}) · 信号: ${ANSI.yellow}${item.reasons.join(",")}${ANSI.reset} · 步数=${item.steps} · 重试损耗=${wastePct}%`,
      );
    }
    console.log(
      `${ANSI.dim}提示: 可用 /resume <id> 复现后执行 /eval capture 沉淀进黄金回归集。${ANSI.reset}\n`,
    );
    return false;
  }

  if (trimmed === "optimize") {
    const cases = loadGoldenRoutingCases(config.cwd);
    if (cases.length === 0) {
      console.log(
        `${ANSI.yellow}⚠ 未找到黄金路由样本（eval/routing-cases.json 或 ~/.forkagent/projects/<id>/eval-captured/routing-captured.json）。${ANSI.reset}\n`,
      );
      return false;
    }
    const ranked = optimizeRoutingHarness(cases);
    console.log(`\nHarness 路由策略帕累托寻优报告（黄金样本 ${cases.length} 条）：`);
    for (let i = 0; i < ranked.length; i++) {
      const r = ranked[i]!;
      const crown = i === 0 ? `${ANSI.green}★ 推荐${ANSI.reset} ` : "       ";
      console.log(
        `  ${crown}${ANSI.cyan}${r.name.padEnd(18)}${ANSI.reset} 综合=${(r.paretoScore * 100).toFixed(1)}% · 写安全=${(r.writeSafety * 100).toFixed(1)}% · 准确=${(r.accuracy * 100).toFixed(1)}% · 快车道=${(r.fastLaneRate * 100).toFixed(1)}%`,
      );
      console.log(`           ${ANSI.dim}${r.description}${ANSI.reset}`);
    }
    console.log();
    return false;
  }

  console.log(
    `${ANSI.yellow}用法: /eval [list | capture [--type task|routing] [--verify "<cmd>"] [--save-repo] [说明] | harvest | optimize]${ANSI.reset}\n`,
  );
  return false;
}
