import { readFileSync } from "node:fs";
import { getProjectDataDir } from "../paths.ts";
import type { BudgetGuard } from "../agent/budget-guard.ts";
import { formatErrorDiagnosisLines } from "../agent/error-analyzer.ts";
import {
  formatGoalDeliveryBriefText,
  runGoalEngine,
  type GoalEngineEvent,
} from "../agent/goal-engine.ts";
import { loadGoalSpecFile } from "../agent/goal-spec.ts";
import {
  cleanAllGoals,
  DEFAULT_GOAL_DONE_RETENTION_HOURS,
  listGoalRecords,
  parseGoalArgs,
} from "../agent/goal-runner.ts";
import type { HookManager } from "../agent/hooks.ts";
import type { PermissionMode } from "../agent/permission.ts";
import type { AppConfig } from "../config.ts";
import type { LLMClient, ReasoningEffort, TokenUsage } from "../llm/types.ts";
import type { SessionTree } from "../session/tree.ts";
import type { ToolRegistry } from "../tools/types.ts";
import { sendDesktopNotification } from "./desktop-notify.ts";
import type { CopyBuffer } from "./markdown.ts";
import type { AiActivityInfo } from "./status-bar.ts";
import { getActiveTheme as T } from "./theme.ts";
import { ANSI, runAgentTurn } from "./turn-runner.ts";

export interface ReplGoalHandlerContext {
  config: AppConfig;
  client: LLMClient;
  session: SessionTree;
  tools: ToolRegistry;
  hooks: HookManager;
  copyBuffer: CopyBuffer;
  currentModel: string;
  currentFastModel: string;
  tracesDir?: string;
  budgetGuard?: BudgetGuard;
  getReasoningEffort?: () => ReasoningEffort | undefined;
  getLastReportedWindowTokens: () => number | null;
  getEffectiveContextMaxTokens: () => number;
  syncWindowTokensFromSession: () => void;
  getPermissionMode: () => PermissionMode;
  unlockPlanMode: () => void;
  recordTurnUsage: (res: Awaited<ReturnType<typeof runAgentTurn>>) => void;
  bindTurnActivity: (
    prefix?: string,
  ) => ((activity: AiActivityInfo | null) => void) | undefined;
  bindTurnUsageUpdates: () => (
    windowTokens: number,
    usage?: TokenUsage,
  ) => void;
}

function renderGoalEvent(event: GoalEngineEvent): void {
  const { colors: gc } = T();
  const handlers: Record<GoalEngineEvent["type"], () => void> = {
    start: () => {
      if (event.type !== "start") return;
      const skillTag = event.skillName ? ` · Skill: $${event.skillName}` : "";
      const verifyTag =
        event.verifyCmds.length > 0
          ? ` · 验收: ${event.verifyCmds.join(" && ")}`
          : "";
      const dodTag =
        event.doneCriteria.length > 0
          ? ` · DoD: ${event.doneCriteria.length} 条`
          : "";
      console.log(
        `${gc.primary}╭─ 🎯 启动持久自治目标 (/goal)${gc.reset} ${gc.muted}(最多 ${event.maxRounds} 轮${skillTag}${verifyTag}${dodTag})${gc.reset}\n` +
          `${gc.primary}╰─${gc.reset} ${event.goal} ${gc.muted}(随时按 Ctrl+C 安全刹车)${gc.reset}\n`,
      );
    },
    round_start: () => {
      if (event.type !== "round_start") return;
      console.log(
        `${ANSI.dim}──── 🎯 [Goal 第 ${event.round}/${event.maxRounds} 轮] ────${ANSI.reset}`,
      );
    },
    compact_start: () => {
      if (event.type !== "compact_start") return;
      const prefix = event.source === "api" ? "" : "~";
      console.log(
        `${ANSI.dim}🗜️ [Goal 自动压缩上下文] ${prefix}${event.usedTokens} tokens，小脑无损压缩中...${ANSI.reset}`,
      );
    },
    compact_done: () => {
      if (event.type !== "compact_done") return;
      console.log(
        `${ANSI.green}✓ 压缩完成${ANSI.reset} ${ANSI.dim}(~${event.tokensBefore} -> ~${event.tokensAfter} tokens)${ANSI.reset}`,
      );
    },
    verify_start: () => {
      if (event.type !== "verify_start") return;
      console.log(
        `${ANSI.dim}🔍 [Goal 硬验收门禁] 正在执行 (${event.commands.length}): ${event.commands.join(" && ")}${ANSI.reset}`,
      );
    },
    verify_pass: () => {
      if (event.type !== "verify_pass") return;
      const summary = event.results
        .map((r) => `${r.command} (${r.durationMs}ms)`)
        .join(" | ");
      console.log(`${ANSI.green}✓ [硬验收通过] ${summary}${ANSI.reset}`);
    },
    verify_fail: () => {
      if (event.type !== "verify_fail") return;
      const failed = event.results
        .filter((r) => !r.ok)
        .map((r) => `${r.command} (exit=${r.exitCode})`)
        .join(", ");
      const escalateTag =
        event.repeatedCount >= 2
          ? ` · ⚡ 同错第 ${event.repeatedCount} 次，强制升维换路`
          : "";
      console.log(
        `${ANSI.red}✗ [硬验收未通过] ${failed}${escalateTag}，自动驳回并进入下一轮修复...${ANSI.reset}\n`,
      );
    },
    tamper_warning: () => {
      if (event.type !== "tamper_warning") return;
      for (const w of event.warnings) {
        console.log(`${ANSI.yellow}⚠ [防作弊扫描] ${w}${ANSI.reset}`);
      }
    },
    checkpoint_rollback: () => {
      if (event.type !== "checkpoint_rollback") return;
      console.log(
        `${ANSI.cyan}↺ [同错自动回滚] 已还原工作区至干净快照 ${event.targetSnapshotId}（恢复 ${event.restoredCount} 项${event.savedFailedSnapshotId ? ` · 原尝试备份为 ${event.savedFailedSnapshotId}` : ""}），即将换路重试...${ANSI.reset}\n`,
      );
    },
    dod_start: () => {
      if (event.type !== "dod_start") return;
      console.log(
        `${ANSI.dim}🧠 [Goal 证据驱动 DoD 软验收] 正在由小脑 (${event.fastModel}) 核验 ${event.count} 项完成标准...${ANSI.reset}`,
      );
    },
    dod_pass: () => {
      if (event.type !== "dod_pass") return;
      if (event.degraded) {
        console.log(
          `${ANSI.yellow}⚠ [DoD 软验收降级放行] ${event.warning ?? "请人工复核"}${ANSI.reset}`,
        );
        return;
      }
      console.log(
        `${ANSI.green}✓ [DoD 软验收通过] 所有完成标准已结合客观证据核验达标${ANSI.reset}`,
      );
    },
    dod_fail: () => {
      if (event.type !== "dod_fail") return;
      const escalateTag =
        event.repeatedCount >= 2
          ? ` · ⚡ 同项第 ${event.repeatedCount} 次缺失，强制升维`
          : "";
      console.log(
        `${ANSI.red}✗ [DoD 审核未通过] 缺失项: ${event.missing.join("；")}${escalateTag}，自动驳回继续补齐...${ANSI.reset}\n`,
      );
    },
    budget_blocked: () => {
      if (event.type !== "budget_blocked") return;
      console.log(
        `${ANSI.yellow}⚠ [Goal 预算熔断] 今日费用已达每日预算上限（$${event.spentUsd.toFixed(4)} / $${event.dailyLimitUsd.toFixed(2)}），已安全停止推进。${ANSI.reset}\n`,
      );
    },
    idle_stopped: () => {
      console.log(
        `${ANSI.yellow}⏸ [Goal 自动暂停] 连续 2 轮无工具进展且未完成，已交还控制权给你。${ANSI.reset}\n`,
      );
    },
    aborted: () => {
      if (event.type !== "aborted") return;
      console.log(
        `\n${ANSI.yellow}⏹ [Goal 已由用户 Ctrl+C 刹车] 已保留前 ${event.round} 轮所有进度。${ANSI.reset}\n`,
      );
    },
    error: () => {
      if (event.type !== "error") return;
      console.error(`\n${ANSI.red}[Goal 异常中止] ${event.message}${ANSI.reset}`);
      for (const line of formatErrorDiagnosisLines(event.diagnosis)) {
        console.error(`${ANSI.yellow}${line}${ANSI.reset}`);
      }
      console.error("");
    },
  };
  handlers[event.type]();
}

/**
 * 执行 `/goal` 与 `/task` 持久自治目标循环（薄表现层，核心编排已下沉至 src/agent/goal-engine.ts）
 */
export async function handleReplGoalCommand(
  rawGoalArg: string,
  ctx: ReplGoalHandlerContext,
): Promise<void> {
  const { config, client, session } = ctx;
  const parsedGoal = parseGoalArgs(rawGoalArg);
  const goalsDir = getProjectDataDir(config.cwd, "goals");

  if (parsedGoal.subcommand === "list") {
    const recs = listGoalRecords(goalsDir);
    if (recs.length === 0) {
      console.log(
        `${ANSI.dim}暂无自治目标记录。用法: /goal [--verify "bun test"] [--max-rounds 10] <目标>${ANSI.reset}\n`,
      );
      return;
    }
    console.log(`\n自治目标记录 (${recs.length}) — 目录: ${goalsDir}`);
    const statusBadge: Record<string, string> = {
      done: `${ANSI.green}[done]${ANSI.reset}`,
      stopped: `${ANSI.yellow}[stopped]${ANSI.reset}`,
      failed: `${ANSI.red}[failed]${ANSI.reset}`,
      running: `${ANSI.cyan}[running]${ANSI.reset}`,
    };
    for (const r of recs.slice(0, 15)) {
      const badge = statusBadge[r.status] ?? `${ANSI.cyan}[${r.status}]${ANSI.reset}`;
      const rem =
        r.status === "done"
          ? `剩余 ${r.remainingHours}h`
          : `剩余 ${r.remainingDays} 天`;
      console.log(
        `  - ${ANSI.cyan}${r.fileName}${ANSI.reset} ${badge} (${r.rounds}/${r.maxRounds}轮 · ${rem}) — ${r.goal}`,
      );
    }
    console.log("");
    return;
  }

  if (parsedGoal.subcommand === "clean") {
    const n = cleanAllGoals(goalsDir);
    console.log(`${ANSI.green}已清理 ${n} 个自治目标记录文件。${ANSI.reset}\n`);
    return;
  }

  if (parsedGoal.subcommand === "show") {
    const recs = listGoalRecords(goalsDir);
    if (recs.length === 0) {
      console.log(`${ANSI.dim}暂无自治目标记录。${ANSI.reset}\n`);
      return;
    }
    const hit = parsedGoal.target
      ? recs.find(
          (r) =>
            r.fileName === parsedGoal.target ||
            r.fileName.includes(parsedGoal.target!),
        )
      : recs[0];
    if (!hit) {
      console.log(
        `${ANSI.yellow}未找到匹配的 Goal 记录: ${parsedGoal.target}（用 /goal list 查看）${ANSI.reset}\n`,
      );
      return;
    }
    console.log(`\n${ANSI.cyan}── ${hit.fileName} ──${ANSI.reset}`);
    console.log(readFileSync(hit.filePath, "utf-8").trim());
    console.log("");
    return;
  }

  let specContract: ReturnType<typeof loadGoalSpecFile> | null = null;
  if (parsedGoal.specFile) {
    try {
      specContract = loadGoalSpecFile(parsedGoal.specFile, config.cwd);
    } catch (err) {
      console.log(
        `${ANSI.yellow}⚠ ${err instanceof Error ? err.message : String(err)}${ANSI.reset}\n`,
      );
      return;
    }
  }

  const effectiveGoal = specContract
    ? parsedGoal.goal
      ? `${specContract.goal}\n\n补充说明：${parsedGoal.goal}`
      : specContract.goal
    : parsedGoal.goal;

  if (!effectiveGoal) {
    console.log(
      `${ANSI.yellow}用法: /goal [--spec <spec.md>] [--verify "bun test"] [--max-rounds 10] <总目标>${ANSI.reset}\n`,
    );
    return;
  }
  if (!config.llmConfigured) {
    console.log(
      `${ANSI.yellow}⚠ 尚未配置大模型（${config.llmMissingReason ?? "未配置"}），请先输入 /init 完成配置后再启动 /goal。${ANSI.reset}\n`,
    );
    return;
  }

  if (ctx.getPermissionMode() === "plan") {
    ctx.unlockPlanMode();
  }

  const cliVerifyCmds =
    parsedGoal.verifyCmds ?? (parsedGoal.verifyCmd ? [parsedGoal.verifyCmd] : []);
  const verifyCmds =
    cliVerifyCmds.length > 0 ? cliVerifyCmds : (specContract?.verifyCmds ?? []);
  const hasExplicitMaxRounds =
    rawGoalArg.includes("--max-rounds") ||
    typeof specContract?.maxRounds === "number";
  const maxRounds = rawGoalArg.includes("--max-rounds")
    ? parsedGoal.maxRounds
    : (specContract?.maxRounds ?? parsedGoal.maxRounds);

  const brief = await runGoalEngine({
    goal: effectiveGoal,
    verifyCmds,
    doneCriteria: specContract?.doneCriteria,
    forbiddenPaths: specContract?.forbiddenPaths,
    maxRounds,
    hasExplicitMaxRounds,
    cwd: config.cwd,
    goalsDir,
    tracesDir: ctx.tracesDir,
    skills: config.skills,
    client,
    model: ctx.currentModel,
    fastModel: ctx.currentFastModel,
    llmConfigured: config.llmConfigured,
    systemPrompt: config.systemPrompt,
    session,
    tools: ctx.tools,
    hooks: ctx.hooks,
    pricing: config.pricing,
    contextCompactThreshold: config.contextCompactThreshold,
    contextKeepRecent: config.contextKeepRecent,
    getLastReportedWindowTokens: ctx.getLastReportedWindowTokens,
    getEffectiveContextMaxTokens: ctx.getEffectiveContextMaxTokens,
    syncWindowTokensFromSession: ctx.syncWindowTokensFromSession,
    evaluateBudget: () => {
      if (!ctx.budgetGuard) return null;
      ctx.budgetGuard.updateConfig(config.budget);
      return ctx.budgetGuard.evaluate();
    },
    bindRoundAbort: (controller) => {
      const onSigint = () => controller.abort();
      process.once("SIGINT", onSigint);
      return () => process.off("SIGINT", onSigint);
    },
    onEvent: renderGoalEvent,
    executeRound: async ({ round, messages, tracer, signal }) => {
      const prevLen = messages.length;
      const turnRes = await runAgentTurn({
        client,
        model: ctx.currentModel,
        fastModel: ctx.currentFastModel,
        messages,
        tools: ctx.tools,
        hooks: ctx.hooks,
        cwd: config.cwd,
        maxSteps: config.maxSteps,
        maxTurnTokens: config.budget.maxTokensPerTurn,
        reasoningEffort: ctx.getReasoningEffort?.(),
        lane: "slow",
        pricingOverrides: config.pricing,
        copyBuffer: ctx.copyBuffer,
        signal,
        showMeta: true,
        trace: tracer,
        onActivityChange: ctx.bindTurnActivity(`目标 #${round} · `),
        onUsageUpdate: ctx.bindTurnUsageUpdates(),
      });
      ctx.recordTurnUsage(turnRes);
      return {
        steps: turnRes.steps,
        hadToolError: turnRes.hadToolError,
        lastWindowTokens: turnRes.lastWindowTokens,
        usage: {
          promptTokens: turnRes.promptTokens,
          completionTokens: turnRes.completionTokens,
          cachedInputTokens: turnRes.cachedInputTokens,
          totalTokens: turnRes.promptTokens + turnRes.completionTokens,
        },
        addedMessages: messages.slice(prevLen),
      };
    },
  });

  console.log(`\n${formatGoalDeliveryBriefText(brief)}\n`);

  const elapsedSec = (brief.durationMs / 1000).toFixed(1);
  if (brief.status === "done") {
    console.log(
      `${ANSI.dim}（记录已写入交付卡，保留 ${DEFAULT_GOAL_DONE_RETENTION_HOURS}h 后自动清理，可用 /goal show 随时回看）${ANSI.reset}\n`,
    );
    sendDesktopNotification({
      title: "ForkAgent /goal 已达成",
      body: `${brief.goal.slice(0, 80)}（${brief.rounds} 轮 · ${elapsedSec}s）`,
    });
    return;
  }
  if (brief.status === "failed") {
    sendDesktopNotification({
      title: "ForkAgent /goal 异常中止",
      body: `${brief.goal.slice(0, 80)}（${elapsedSec}s）`,
    });
    return;
  }
  if (brief.stopReason === "max_rounds") {
    sendDesktopNotification({
      title: "ForkAgent /goal 达到轮次上限",
      body: `${brief.goal.slice(0, 80)}（${brief.rounds} 轮 · ${elapsedSec}s）`,
    });
  }
}
