import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BudgetGuard } from "../agent/budget-guard.ts";
import { runContextPipeline } from "../agent/context-pipeline.ts";
import {
  analyzeErrorWithFastModel,
  formatErrorDiagnosisLines,
} from "../agent/error-analyzer.ts";
import {
  buildGoalContinuePrompt,
  buildGoalInitialPrompt,
  cleanAllGoals,
  computeVerifyFailureFingerprint,
  createGoalRecord,
  DEFAULT_GOAL_DONE_RETENTION_HOURS,
  evaluateGoalDoneCriteria,
  hasGoalDoneSignal,
  listGoalRecords,
  parseGoalArgs,
  runGoalVerifyCommand,
  updateGoalRecord,
} from "../agent/goal-runner.ts";
import type { HookManager } from "../agent/hooks.ts";
import type { PermissionMode } from "../agent/permission.ts";
import {
  appendTurnMessagesWithWindowTokens,
  maybeAutoCompact,
} from "../agent/session-runtime.ts";
import { extractInlineSkillMentions } from "../agent/skill-router.ts";
import { parseSkillFrontmatter } from "../agent/skills.ts";
import { TraceRecorder } from "../agent/trace.ts";
import type { AppConfig } from "../config.ts";
import type { LLMClient, ReasoningEffort, TokenUsage } from "../llm/types.ts";
import type { SessionTree } from "../session/tree.ts";
import type { ToolRegistry } from "../tools/types.ts";
import type { CopyBuffer } from "./markdown.ts";
import type { AiActivityInfo } from "./status-bar.ts";
import { getActiveTheme as T } from "./theme.ts";
import { ANSI, runAgentTurn, type RunTurnResult } from "./turn-runner.ts";
import { sendDesktopNotification } from "./desktop-notify.ts";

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
  recordTurnUsage: (res: RunTurnResult) => void;
  bindTurnActivity: (
    prefix?: string,
  ) => ((activity: AiActivityInfo | null) => void) | undefined;
  bindTurnUsageUpdates: () => (
    windowTokens: number,
    usage?: TokenUsage,
  ) => void;
}

/**
 * 执行 `/goal` 与 `/task` 持久自治目标循环（含 list / clean / show 子命令、
 * Skill SOP 继承、自动 Compaction、--verify 硬验收与小脑 DoD 软验收）
 */
export async function handleReplGoalCommand(
  rawGoalArg: string,
  ctx: ReplGoalHandlerContext,
): Promise<void> {
  const { config, client, session } = ctx;
  const parsedGoal = parseGoalArgs(rawGoalArg);
  const goalsDir = join(config.cwd, ".forkagent", "goals");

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

  if (!parsedGoal.goal) {
    console.log(
      `${ANSI.yellow}用法: /goal [--verify "bun test"] [--max-rounds 10] <总目标>${ANSI.reset}\n`,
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

  // Goal = Skill + Loop：若目标文本中带 $skill-name，自动继承该 Skill 的 SOP / verify / max_rounds / done_criteria
  const goalSkills = extractInlineSkillMentions(parsedGoal.goal, config.skills);
  const primarySkill = goalSkills[0];
  let skillSopBody: string | undefined;
  if (primarySkill && existsSync(primarySkill.filePath)) {
    try {
      skillSopBody = parseSkillFrontmatter(
        readFileSync(primarySkill.filePath, "utf-8"),
      ).body;
    } catch {
      // 忽略读取异常
    }
  }
  const effectiveVerifyCmd = parsedGoal.verifyCmd ?? primarySkill?.verify;
  const effectiveMaxRounds = rawGoalArg.includes("--max-rounds")
    ? parsedGoal.maxRounds
    : (primarySkill?.maxRounds ?? parsedGoal.maxRounds);
  const effectiveDoneCriteria = primarySkill?.doneCriteria ?? [];

  const goalStart = performance.now();
  const goalRec = createGoalRecord(goalsDir, {
    sessionId: session.sessionId,
    goal: parsedGoal.goal,
    verifyCmd: effectiveVerifyCmd,
    maxRounds: effectiveMaxRounds,
  });

  const { colors: gc } = T();
  const skillTag = primarySkill ? ` · Skill: $${primarySkill.name}` : "";
  const dodTag =
    effectiveDoneCriteria.length > 0
      ? ` · DoD: ${effectiveDoneCriteria.length} 条`
      : "";
  console.log(
    `${gc.primary}╭─ 🎯 启动持久自治目标 (/goal)${gc.reset} ${gc.muted}(最多 ${effectiveMaxRounds} 轮${skillTag}${effectiveVerifyCmd ? ` · 验收: ${effectiveVerifyCmd}` : ""}${dodTag})${gc.reset}\n` +
      `${gc.primary}╰─${gc.reset} ${parsedGoal.goal} ${gc.muted}(随时按 Ctrl+C 安全刹车)${gc.reset}\n`,
  );

  let roundPrompt = buildGoalInitialPrompt(
    parsedGoal.goal,
    effectiveVerifyCmd,
    effectiveMaxRounds,
    primarySkill
      ? {
          skillName: primarySkill.name,
          sopBody: skillSopBody,
          doneCriteria: effectiveDoneCriteria,
        }
      : undefined,
  );
  let totalGoalSteps = 0;
  let idleRounds = 0;
  let finalStatus: "done" | "stopped" | "failed" = "stopped";
  let completedRounds = 0;
  let lastVerifyFailureFp = "";
  let sameVerifyFailureCount = 0;
  let lastCriteriaFailureFp = "";
  let sameCriteriaFailureCount = 0;

  for (let round = 1; round <= effectiveMaxRounds; round++) {
    if (ctx.budgetGuard) {
      ctx.budgetGuard.updateConfig(config.budget);
      const budgetSnap = ctx.budgetGuard.evaluate();
      if (budgetSnap.status === "blocked") {
        console.log(
          `${ANSI.yellow}⚠ [Goal 预算熔断] 今日费用已达每日预算上限（$${budgetSnap.spentUsd.toFixed(4)} / $${budgetSnap.dailyLimitUsd.toFixed(2)}），已安全停止推进。${ANSI.reset}\n`,
        );
        finalStatus = "stopped";
        break;
      }
    }

    completedRounds = round;
    console.log(
      `${ANSI.dim}──── 🎯 [Goal 第 ${round}/${effectiveMaxRounds} 轮] ────${ANSI.reset}`,
    );

    const goalCompact = await maybeAutoCompact({
      session,
      client,
      fastModel: ctx.currentFastModel,
      systemPrompt: config.systemPrompt,
      toolDefinitions: ctx.tools.list().map((t) => t.definition),
      lastReportedWindowTokens: ctx.getLastReportedWindowTokens(),
      maxTokens: ctx.getEffectiveContextMaxTokens(),
      compactThreshold: config.contextCompactThreshold,
      keepRecentMessages: config.contextKeepRecent,
      onBeforeCompact: ({ usedTokens, source }) => {
        const prefix = source === "api" ? "" : "~";
        console.log(
          `${ANSI.dim}🗜️ [Goal 自动压缩上下文] ${prefix}${usedTokens} tokens，小脑无损压缩中...${ANSI.reset}`,
        );
      },
      onCompacted: (compacted) => {
        console.log(
          `${ANSI.green}✓ 压缩完成${ANSI.reset} ${ANSI.dim}(~${compacted.tokensBefore} -> ~${compacted.tokensAfter} tokens)${ANSI.reset}`,
        );
      },
    });
    if (goalCompact.compacted) {
      ctx.syncWindowTokensFromSession();
    }
    const rawGoalMessages = [
      ...goalCompact.activeMessages,
      { role: "user" as const, content: roundPrompt },
    ];
    const pipeRes = runContextPipeline({
      messages: rawGoalMessages,
      toolDefinitions: ctx.tools.definitions(),
      foldDuplicateReads: true,
    });
    const goalMessages = pipeRes.messages;
    const prevLen = goalMessages.length;
    const tracesDir =
      ctx.tracesDir ?? join(config.cwd, ".forkagent", "traces");
    const tracer = new TraceRecorder(session.sessionId, tracesDir, config.pricing);
    tracer.startTurn({
      model: ctx.currentModel,
      pattern: "goal",
      lane: "slow",
      readonly: false,
      toolCount: ctx.tools.list().length,
      foldedReadCount: pipeRes.foldedReadCount,
      savedTokens: pipeRes.savedTokens,
    });

    const roundAbort = new AbortController();
    const onGoalSigint = () => roundAbort.abort();
    process.once("SIGINT", onGoalSigint);

    try {
      const turnRes = await runAgentTurn({
        client,
        model: ctx.currentModel,
        fastModel: ctx.currentFastModel,
        messages: goalMessages,
        tools: ctx.tools,
        hooks: ctx.hooks,
        cwd: config.cwd,
        maxSteps: config.maxSteps,
        maxTurnTokens: config.budget.maxTokensPerTurn,
        reasoningEffort: ctx.getReasoningEffort?.(),
        lane: "slow",
        pricingOverrides: config.pricing,
        copyBuffer: ctx.copyBuffer,
        signal: roundAbort.signal,
        showMeta: true,
        trace: tracer,
        onActivityChange: ctx.bindTurnActivity(`目标 #${round} · `),
        onUsageUpdate: ctx.bindTurnUsageUpdates(),
      });
      totalGoalSteps += turnRes.steps;
      ctx.recordTurnUsage(turnRes);

      session.appendMessage({ role: "user", content: roundPrompt });
      const added = goalMessages.slice(prevLen);
      appendTurnMessagesWithWindowTokens(
        session,
        added,
        turnRes.lastWindowTokens,
      );
      await ctx.hooks.runAfterTurn({
        steps: turnRes.steps,
        hadToolError: turnRes.hadToolError,
        newMessages: [{ role: "user", content: roundPrompt }, ...added],
        cwd: config.cwd,
      });

      const lastAssistant = [...added]
        .reverse()
        .find((m) => m.role === "assistant" && m.content.trim().length > 0);
      const replyText = lastAssistant?.content ?? "";
      const hadToolCall = added.some(
        (m) =>
          m.role === "tool" ||
          (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0),
      );

      if (hasGoalDoneSignal(replyText)) {
        if (effectiveVerifyCmd) {
          console.log(
            `${ANSI.dim}🔍 [Goal 硬验收门禁] 正在执行: ${effectiveVerifyCmd}${ANSI.reset}`,
          );
          const verifyRes = await runGoalVerifyCommand(
            effectiveVerifyCmd,
            config.cwd,
            roundAbort.signal,
          );
          if (!verifyRes.ok) {
            const verifyFp = computeVerifyFailureFingerprint(verifyRes.output);
            sameVerifyFailureCount =
              verifyFp && verifyFp === lastVerifyFailureFp
                ? sameVerifyFailureCount + 1
                : 1;
            lastVerifyFailureFp = verifyFp;
            const escalateTag =
              sameVerifyFailureCount >= 2
                ? ` · ⚡ 同错第 ${sameVerifyFailureCount} 次，强制升维换路`
                : "";
            console.log(
              `${ANSI.red}✗ [硬验收未通过] exit_code=${verifyRes.exitCode}${escalateTag}，自动驳回并进入下一轮修复...${ANSI.reset}\n`,
            );
            idleRounds = 0;
            roundPrompt = buildGoalContinuePrompt({
              round: round + 1,
              maxRounds: effectiveMaxRounds,
              goal: parsedGoal.goal,
              verifyFailure: verifyRes.output,
              repeatedFailureCount: sameVerifyFailureCount,
              rollbackHint:
                "可先用 git diff / 快照审视已改动文件，必要时撤销失效补丁后换方案",
            });
            continue;
          }
          lastVerifyFailureFp = "";
          sameVerifyFailureCount = 0;
          console.log(`${ANSI.green}✓ [硬验收通过] exit_code=0${ANSI.reset}`);
        }
        if (effectiveDoneCriteria.length > 0) {
          console.log(
            `${ANSI.dim}🧠 [Goal DoD 软验收] 正在由小脑 (${ctx.currentFastModel}) 逐条核验 ${effectiveDoneCriteria.length} 项完成标准...${ANSI.reset}`,
          );
          const evalRes = await evaluateGoalDoneCriteria({
            client,
            fastModel: ctx.currentFastModel,
            fallbackModel: ctx.currentModel,
            goal: parsedGoal.goal,
            doneCriteria: effectiveDoneCriteria,
            finalReply: replyText,
            signal: roundAbort.signal,
          });
          if (!evalRes.passed) {
            const criteriaFp = evalRes.missing
              .map((s) => s.trim())
              .sort()
              .join("||");
            sameCriteriaFailureCount =
              criteriaFp && criteriaFp === lastCriteriaFailureFp
                ? sameCriteriaFailureCount + 1
                : 1;
            lastCriteriaFailureFp = criteriaFp;
            const escalateTag =
              sameCriteriaFailureCount >= 2
                ? ` · ⚡ 同项第 ${sameCriteriaFailureCount} 次缺失，强制升维`
                : "";
            console.log(
              `${ANSI.red}✗ [DoD 审核未通过] 缺失项: ${evalRes.missing.join("；")}${escalateTag}，自动驳回继续补齐...${ANSI.reset}\n`,
            );
            idleRounds = 0;
            roundPrompt = buildGoalContinuePrompt({
              round: round + 1,
              maxRounds: effectiveMaxRounds,
              goal: parsedGoal.goal,
              criteriaMissing: evalRes.missing,
              repeatedFailureCount: sameCriteriaFailureCount,
            });
            continue;
          }
          lastCriteriaFailureFp = "";
          sameCriteriaFailureCount = 0;
          console.log(
            `${ANSI.green}✓ [DoD 软验收通过] 所有完成标准已核验达标${ANSI.reset}`,
          );
        }
        finalStatus = "done";
        break;
      }

      if (!hadToolCall) {
        idleRounds++;
        if (idleRounds >= 2) {
          console.log(
            `${ANSI.yellow}⏸ [Goal 自动暂停] 连续 2 轮无工具进展且未完成，已交还控制权给你。${ANSI.reset}\n`,
          );
          finalStatus = "stopped";
          break;
        }
      } else {
        idleRounds = 0;
      }

      roundPrompt = buildGoalContinuePrompt({
        round: round + 1,
        maxRounds: effectiveMaxRounds,
        goal: parsedGoal.goal,
      });
    } catch (err) {
      if (roundAbort.signal.aborted) {
        console.log(
          `\n${ANSI.yellow}⏹ [Goal 已由用户 Ctrl+C 刹车] 已保留前 ${round} 轮所有进度。${ANSI.reset}\n`,
        );
        finalStatus = "stopped";
      } else {
        console.error(
          `\n${ANSI.red}[Goal 异常中止] ${err instanceof Error ? err.message : String(err)}${ANSI.reset}`,
        );
        const diag = await analyzeErrorWithFastModel({
          error: err,
          stage: "goal",
          client,
          fastModel: ctx.currentFastModel,
          llmConfigured: config.llmConfigured,
          activeModel: ctx.currentModel,
          contextHint: `Goal 第 ${round}/${effectiveMaxRounds} 轮: ${parsedGoal.goal.slice(0, 100)}`,
        });
        for (const line of formatErrorDiagnosisLines(diag)) {
          console.error(`${ANSI.yellow}${line}${ANSI.reset}`);
        }
        console.error("");
        finalStatus = "failed";
      }
      break;
    } finally {
      process.off("SIGINT", onGoalSigint);
      updateGoalRecord(goalRec.filePath, {
        status: finalStatus === "done" ? "done" : "running",
        goal: parsedGoal.goal,
        verifyCmd: effectiveVerifyCmd,
        rounds: completedRounds,
        maxRounds: effectiveMaxRounds,
        createdAt: goalRec.createdAt,
      });
    }
  }

  updateGoalRecord(goalRec.filePath, {
    status: finalStatus,
    goal: parsedGoal.goal,
    verifyCmd: effectiveVerifyCmd,
    rounds: completedRounds,
    maxRounds: effectiveMaxRounds,
    createdAt: goalRec.createdAt,
  });

  const elapsedSec = ((performance.now() - goalStart) / 1000).toFixed(1);
  if (finalStatus === "done") {
    console.log(
      `${ANSI.green}🏁 [Goal 目标已彻底达成]${ANSI.reset} ${ANSI.dim}共 ${completedRounds} 轮 · ${totalGoalSteps} 步 · ${elapsedSec}s（记录保留 ${DEFAULT_GOAL_DONE_RETENTION_HOURS}h 后自动清理）${ANSI.reset}\n`,
    );
    sendDesktopNotification({
      title: "ForkAgent /goal 已达成",
      body: `${parsedGoal.goal.slice(0, 80)}（${completedRounds} 轮 · ${elapsedSec}s）`,
    });
    return;
  }
  if (finalStatus === "failed") {
    sendDesktopNotification({
      title: "ForkAgent /goal 异常中止",
      body: `${parsedGoal.goal.slice(0, 80)}（${elapsedSec}s）`,
    });
    return;
  }
  if (completedRounds >= effectiveMaxRounds) {
    console.log(
      `${ANSI.yellow}⚠ [Goal 达到最大轮次上限 (${effectiveMaxRounds})]${ANSI.reset} ${ANSI.dim}共 ${totalGoalSteps} 步 · ${elapsedSec}s，可增大 --max-rounds 继续推进。${ANSI.reset}\n`,
    );
    sendDesktopNotification({
      title: "ForkAgent /goal 达到轮次上限",
      body: `${parsedGoal.goal.slice(0, 80)}（${completedRounds} 轮 · ${elapsedSec}s）`,
    });
  }
}
