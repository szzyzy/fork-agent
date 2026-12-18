import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getProjectDataDir } from "../paths.ts";
import type { ModelPricing } from "../llm/pricing.ts";
import { estimateTokenCostUsd, formatUsd } from "../llm/pricing.ts";
import type { LLMClient, Message, TokenUsage } from "../llm/types.ts";
import type { SessionTree } from "../session/tree.ts";
import {
  getActiveSnapshotManager,
  type SnapshotManager,
} from "../snapshot/manager.ts";
import type { ToolRegistry } from "../tools/types.ts";
import type { BudgetGuard } from "./budget-guard.ts";
import type { CerebellumHub } from "./cerebellum/index.ts";
import { runContextPipeline } from "./context-pipeline.ts";
import {
  analyzeErrorWithFastModel,
  type ErrorDiagnosis,
} from "./error-analyzer.ts";
import {
  buildGoalContinuePrompt,
  buildGoalInitialPrompt,
  computeVerifyFailureFingerprint,
  createGoalRecord,
  evaluateGoalDoneCriteria,
  hasGoalDoneSignal,
  runGoalVerifyCommand,
  updateGoalRecord,
  type DodEvaluationResult,
  type GoalStatus,
} from "./goal-runner.ts";
import {
  captureWorkspaceBaseline,
  captureWorkspaceEvidence,
  runGoalVerifySuite,
  type ChangedFileEntry,
  type VerifyCommandResult,
  type WorkspaceEvidence,
} from "./goal-verifier.ts";
import {
  createForbiddenPathsGuardHook,
  findForbiddenPathViolations,
} from "./goal-spec.ts";
import type { HookManager } from "./hooks.ts";
import {
  appendTurnMessagesWithWindowTokens,
  maybeAutoCompact,
} from "./session-runtime.ts";
import { extractInlineSkillMentions } from "./skill-router.ts";
import { parseSkillFrontmatter, type SkillMeta } from "./skills.ts";
import { TraceRecorder } from "./trace.ts";

export type GoalStopReason =
  | "completed"
  | "budget_blocked"
  | "idle_stopped"
  | "max_rounds"
  | "aborted"
  | "error";

export interface GoalRoundExecutionResult {
  steps: number;
  hadToolError: boolean;
  lastWindowTokens?: number;
  usage?: TokenUsage;
  addedMessages: Message[];
}

export interface GoalRollbackRecord {
  round: number;
  targetSnapshotId: string;
  savedFailedSnapshotId: string | null;
  restoredCount: number;
  reason: string;
}

export interface GoalDeliveryBrief {
  goal: string;
  skillName?: string;
  status: GoalStatus;
  stopReason: GoalStopReason;
  rounds: number;
  maxRounds: number;
  totalSteps: number;
  durationMs: number;
  model: string;
  usage: {
    promptTokens: number;
    completionTokens: number;
    cachedInputTokens: number;
    totalTokens: number;
  };
  estimatedCostUsd: number;
  verifyResults: VerifyCommandResult[];
  dodResult: {
    checked: boolean;
    passed: boolean;
    degraded: boolean;
    missing: string[];
    warning?: string;
  };
  changedFiles: ChangedFileEntry[];
  tamperWarnings: string[];
  rollbacks: GoalRollbackRecord[];
  risks: string[];
  finalSummary: string;
  recordFilePath: string;
  diagnosis?: ErrorDiagnosis;
}

export type GoalEngineEvent =
  | {
      type: "start";
      goal: string;
      maxRounds: number;
      verifyCmds: string[];
      doneCriteria: string[];
      skillName?: string;
    }
  | { type: "round_start"; round: number; maxRounds: number }
  | { type: "compact_start"; usedTokens: number; source: "api" | "estimate" }
  | { type: "compact_done"; tokensBefore: number; tokensAfter: number }
  | { type: "verify_start"; commands: string[] }
  | { type: "verify_pass"; results: VerifyCommandResult[] }
  | {
      type: "verify_fail";
      results: VerifyCommandResult[];
      repeatedCount: number;
    }
  | { type: "tamper_warning"; warnings: string[] }
  | {
      type: "checkpoint_rollback";
      round: number;
      targetSnapshotId: string;
      savedFailedSnapshotId: string | null;
      restoredCount: number;
    }
  | { type: "dod_start"; count: number; fastModel: string }
  | { type: "dod_pass"; degraded?: boolean; warning?: string }
  | { type: "dod_fail"; missing: string[]; repeatedCount: number }
  | { type: "budget_blocked"; spentUsd: number; dailyLimitUsd: number }
  | { type: "idle_stopped"; round: number }
  | { type: "aborted"; round: number }
  | { type: "error"; round: number; message: string; diagnosis: ErrorDiagnosis };

export interface GoalEngineOptions {
  goal: string;
  verifyCmds?: string[];
  /** Spec-First 契约传入的完成判定清单（会与 Skill done_criteria 合并去重） */
  doneCriteria?: string[];
  /** Spec-First 契约声明的禁止修改路径（触碰即硬拦截驳回） */
  forbiddenPaths?: string[];
  maxRounds: number;
  hasExplicitMaxRounds?: boolean;
  cwd: string;
  goalsDir: string;
  tracesDir?: string;
  skills: SkillMeta[];
  client: LLMClient;
  model: string;
  fastModel: string;
  /** 可选：统一小脑协作中枢（DoD 裁判经由 P2 通道执行并入账） */
  cerebellum?: CerebellumHub;
  llmConfigured: boolean;
  systemPrompt: string;
  session: SessionTree;
  tools: ToolRegistry;
  hooks: HookManager;
  pricing?: Record<string, ModelPricing>;
  contextCompactThreshold: number;
  contextKeepRecent: number;
  getLastReportedWindowTokens: () => number | null;
  getEffectiveContextMaxTokens: () => number;
  syncWindowTokensFromSession?: () => void;
  budgetGuard?: BudgetGuard;
  evaluateBudget?: () => {
    status: "ok" | "warning" | "blocked" | "normal" | "degraded" | "exhausted";
    spentUsd: number;
    dailyLimitUsd: number;
  } | null;
  /** 注入单轮执行器（REPL 用流式 runAgentTurn，无头模式用 runAgentLoop） */
  executeRound: (params: {
    round: number;
    maxRounds: number;
    messages: Message[];
    tracer: TraceRecorder;
    signal: AbortSignal;
  }) => Promise<GoalRoundExecutionResult>;
  /** 可选自定义硬验收命令执行器（便于测试注入） */
  verifyRunner?: typeof runGoalVerifyCommand;
  /** 可选快照管理器（默认取全局活跃 SnapshotManager，用于同错 ≥2 次自动回滚至干净检查点） */
  snapshots?: SnapshotManager | null;
  /** 同类硬验收失败 ≥2 次时是否自动回滚至干净检查点（默认 true） */
  autoRollbackOnRepeatedFailure?: boolean;
  /** 可选外部中止信号 */
  signal?: AbortSignal;
  /** 可选注册/清理每轮 SIGINT 绑定（REPL 交互刹车用） */
  bindRoundAbort?: (controller: AbortController) => () => void;
  onEvent?: (event: GoalEngineEvent) => void;
}

function summarizeFinalReply(reply: string): string {
  const cleaned = reply
    .replace(/<(?:GOAL_DONE|TASK_DONE)>/gi, "")
    .trim();
  if (!cleaned) return "(无最终文字总结)";
  return cleaned.length > 600 ? `${cleaned.slice(0, 600)}...` : cleaned;
}

function buildDeliveryRisks(params: {
  status: GoalStatus;
  stopReason: GoalStopReason;
  verifyCmds: string[];
  verifyResults: VerifyCommandResult[];
  dodResult: GoalDeliveryBrief["dodResult"];
  tamperWarnings: string[];
  changedFiles: ChangedFileEntry[];
}): string[] {
  const risks: string[] = [];
  if (params.status !== "done") {
    const reasonMap: Record<GoalStopReason, string> = {
      completed: "",
      budget_blocked: "因触及每日预算上限中止，目标可能尚未完整交付",
      idle_stopped: "连续 2 轮无工具进展自动暂停，需人工介入确认方向",
      max_rounds: "达到最大轮次上限仍未通过全部验收，请检查未完成项",
      aborted: "由用户中断停止，工作区可能处于半成品状态",
      error: "执行期发生异常中止，请核对错误诊断与工作区状态",
    };
    const msg = reasonMap[params.stopReason];
    if (msg) risks.push(msg);
  }
  if (params.verifyCmds.length === 0) {
    risks.push("未配置 --verify 硬验收命令，本次仅依赖模型自查（建议人工跑测试）");
  }
  if (params.verifyResults.some((r) => !r.ok)) {
    risks.push("存在未通过的硬验收命令");
  }
  if (params.dodResult.degraded && params.dodResult.warning) {
    risks.push(params.dodResult.warning);
  }
  for (const w of params.tamperWarnings) {
    risks.push(w);
  }
  if (params.status === "done" && params.changedFiles.length === 0) {
    risks.push("目标标记完成但未检测到新增工作区文件变更（如为纯调研任务可忽略）");
  }
  return risks;
}

let activeGoalRunCount = 0;

/** 查询当前进程是否已处于 GoalEngine 自治闭环内部（供 run_goal 工具防递归套娃） */
export function isGoalEngineActive(): boolean {
  return activeGoalRunCount > 0;
}

/**
 * 统一核心 Goal 自治执行引擎（位于 src/agent/ 内核，供 REPL / CLI --goal / RPC / AI 工具共用）
 */
export async function runGoalEngine(
  opts: GoalEngineOptions,
): Promise<GoalDeliveryBrief> {
  activeGoalRunCount++;
  try {
    return await runGoalEngineInternal(opts);
  } finally {
    activeGoalRunCount = Math.max(0, activeGoalRunCount - 1);
  }
}

async function runGoalEngineInternal(
  opts: GoalEngineOptions,
): Promise<GoalDeliveryBrief> {
  const goalStart = performance.now();
  const baseline = captureWorkspaceBaseline(opts.cwd);
  const verifyRunner = opts.verifyRunner ?? runGoalVerifyCommand;
  const snapshots =
    opts.snapshots === undefined ? getActiveSnapshotManager() : opts.snapshots;
  const autoRollback = opts.autoRollbackOnRepeatedFailure !== false;

  // Goal 启动前打下干净 Checkpoint，供连续同错升维时安全回滚
  let cleanCheckpointId: string | null = null;
  if (snapshots && !snapshots.disabled) {
    const captured = await snapshots.captureIfChanged({
      tool: "goal",
      step: 0,
      label: `goal-checkpoint-start:${opts.goal.slice(0, 40)}`,
    });
    cleanCheckpointId = captured?.id ?? snapshots.head()?.id ?? null;
  }

  // Goal = Skill + Loop：若目标文本中带 $skill-name，自动继承该 Skill 的 SOP / verify / max_rounds / done_criteria
  const goalSkills = extractInlineSkillMentions(opts.goal, opts.skills);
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

  const cliVerifyCmds = (opts.verifyCmds ?? []).map((c) => c.trim()).filter(Boolean);
  const effectiveVerifyCmds =
    cliVerifyCmds.length > 0
      ? cliVerifyCmds
      : primarySkill?.verify
        ? [primarySkill.verify]
        : [];
  const primaryVerifyLabel =
    effectiveVerifyCmds.length > 0 ? effectiveVerifyCmds.join(" && ") : undefined;
  const effectiveMaxRounds = opts.hasExplicitMaxRounds
    ? opts.maxRounds
    : (primarySkill?.maxRounds ?? opts.maxRounds);
  const effectiveDoneCriteria = Array.from(
    new Set([
      ...(opts.doneCriteria ?? []),
      ...(primarySkill?.doneCriteria ?? []),
    ]),
  );
  const forbiddenPaths = (opts.forbiddenPaths ?? [])
    .map((p) => p.trim())
    .filter(Boolean);
  const hasForbiddenGuard = forbiddenPaths.length > 0;
  if (hasForbiddenGuard) {
    opts.hooks.use(createForbiddenPathsGuardHook(forbiddenPaths, opts.cwd));
  }

  try {
    return await executeGoalRoundsWithGuard({
      opts,
      goalStart,
      baseline,
      verifyRunner,
      snapshots,
      autoRollback,
      initialCleanCheckpointId: cleanCheckpointId,
      primarySkill,
      skillSopBody,
      effectiveVerifyCmds,
      primaryVerifyLabel,
      effectiveMaxRounds,
      effectiveDoneCriteria,
      forbiddenPaths,
    });
  } finally {
    if (hasForbiddenGuard) {
      opts.hooks.unregister("goal-forbidden-paths-guard");
    }
  }
}

async function executeGoalRoundsWithGuard(ctx: {
  opts: GoalEngineOptions;
  goalStart: number;
  baseline: Set<string>;
  verifyRunner: typeof runGoalVerifyCommand;
  snapshots: SnapshotManager | null | undefined;
  autoRollback: boolean;
  initialCleanCheckpointId: string | null;
  primarySkill: SkillMeta | undefined;
  skillSopBody: string | undefined;
  effectiveVerifyCmds: string[];
  primaryVerifyLabel: string | undefined;
  effectiveMaxRounds: number;
  effectiveDoneCriteria: string[];
  forbiddenPaths: string[];
}): Promise<GoalDeliveryBrief> {
  const {
    opts,
    goalStart,
    baseline,
    verifyRunner,
    snapshots,
    autoRollback,
    primarySkill,
    skillSopBody,
    effectiveVerifyCmds,
    primaryVerifyLabel,
    effectiveMaxRounds,
    effectiveDoneCriteria,
    forbiddenPaths,
  } = ctx;
  let cleanCheckpointId = ctx.initialCleanCheckpointId;

  const goalRec = createGoalRecord(opts.goalsDir, {
    sessionId: opts.session.sessionId,
    goal: opts.goal,
    verifyCmd: primaryVerifyLabel,
    maxRounds: effectiveMaxRounds,
  });

  opts.onEvent?.({
    type: "start",
    goal: opts.goal,
    maxRounds: effectiveMaxRounds,
    verifyCmds: effectiveVerifyCmds,
    doneCriteria: effectiveDoneCriteria,
    skillName: primarySkill?.name,
  });

  let roundPrompt = buildGoalInitialPrompt(
    opts.goal,
    effectiveVerifyCmds,
    effectiveMaxRounds,
    primarySkill
      ? {
          skillName: primarySkill.name,
          sopBody: skillSopBody,
          doneCriteria: effectiveDoneCriteria,
        }
      : undefined,
  );

  let totalSteps = 0;
  let idleRounds = 0;
  let finalStatus: GoalStatus = "stopped";
  let stopReason: GoalStopReason = "max_rounds";
  let completedRounds = 0;
  let lastVerifyFailureFp = "";
  let sameVerifyFailureCount = 0;
  let lastCriteriaFailureFp = "";
  let sameCriteriaFailureCount = 0;
  let lastReplyText = "";
  let lastVerifyResults: VerifyCommandResult[] = [];
  let lastEvidence: WorkspaceEvidence | undefined;
  let lastDod: DodEvaluationResult | undefined;
  let finalDiagnosis: ErrorDiagnosis | undefined;
  const rollbacks: GoalRollbackRecord[] = [];

  const usageTotals = {
    promptTokens: 0,
    completionTokens: 0,
    cachedInputTokens: 0,
    totalTokens: 0,
  };

  for (let round = 1; round <= effectiveMaxRounds; round++) {
    if (opts.signal?.aborted) {
      stopReason = "aborted";
      finalStatus = "stopped";
      opts.onEvent?.({ type: "aborted", round });
      break;
    }

    const budgetSnap = opts.evaluateBudget
      ? opts.evaluateBudget()
      : opts.budgetGuard
        ? opts.budgetGuard.evaluate()
        : null;
    if (
      budgetSnap &&
      (budgetSnap.status === "blocked" || budgetSnap.status === "exhausted")
    ) {
      opts.onEvent?.({
        type: "budget_blocked",
        spentUsd: budgetSnap.spentUsd,
        dailyLimitUsd: budgetSnap.dailyLimitUsd,
      });
      finalStatus = "stopped";
      stopReason = "budget_blocked";
      break;
    }

    completedRounds = round;
    opts.onEvent?.({ type: "round_start", round, maxRounds: effectiveMaxRounds });

    const goalCompact = await maybeAutoCompact({
      session: opts.session,
      client: opts.client,
      fastModel: opts.fastModel,
      systemPrompt: opts.systemPrompt,
      toolDefinitions: opts.tools.list().map((t) => t.definition),
      lastReportedWindowTokens: opts.getLastReportedWindowTokens() ?? undefined,
      maxTokens: opts.getEffectiveContextMaxTokens(),
      compactThreshold: opts.contextCompactThreshold,
      keepRecentMessages: opts.contextKeepRecent,
      onBeforeCompact: ({ usedTokens, source }) => {
        opts.onEvent?.({ type: "compact_start", usedTokens, source });
      },
      onCompacted: (compacted) => {
        opts.onEvent?.({
          type: "compact_done",
          tokensBefore: compacted.tokensBefore,
          tokensAfter: compacted.tokensAfter,
        });
      },
    });
    if (goalCompact.compacted) {
      opts.syncWindowTokensFromSession?.();
    }

    const rawGoalMessages: Message[] = [
      ...goalCompact.activeMessages,
      { role: "user", content: roundPrompt },
    ];
    const pipeRes = runContextPipeline({
      messages: rawGoalMessages,
      toolDefinitions: opts.tools.definitions(),
      cwd: opts.cwd,
      foldDuplicateReads: true,
    });
    const goalMessages = pipeRes.messages;

    const tracesDir = opts.tracesDir ?? getProjectDataDir(opts.cwd, "traces");
    const tracer = new TraceRecorder(
      opts.session.sessionId,
      tracesDir,
      opts.pricing,
    );
    tracer.startTurn({
      model: opts.model,
      pattern: "goal",
      lane: "slow",
      readonly: false,
      toolCount: opts.tools.list().length,
      foldedReadCount: pipeRes.foldedReadCount,
      savedTokens: pipeRes.savedTokens,
    });

    const roundAbort = new AbortController();
    const onExternalAbort = () => roundAbort.abort();
    opts.signal?.addEventListener("abort", onExternalAbort, { once: true });
    const unbindAbort = opts.bindRoundAbort?.(roundAbort);

    try {
      const turnRes = await opts.executeRound({
        round,
        maxRounds: effectiveMaxRounds,
        messages: goalMessages,
        tracer,
        signal: roundAbort.signal,
      });

      totalSteps += turnRes.steps;
      if (turnRes.usage) {
        usageTotals.promptTokens += turnRes.usage.promptTokens;
        usageTotals.completionTokens += turnRes.usage.completionTokens;
        usageTotals.cachedInputTokens += turnRes.usage.cachedInputTokens ?? 0;
        usageTotals.totalTokens += turnRes.usage.totalTokens;
      }

      opts.session.appendMessage({ role: "user", content: roundPrompt });
      const added = turnRes.addedMessages;
      appendTurnMessagesWithWindowTokens(
        opts.session,
        added,
        turnRes.lastWindowTokens ?? 0,
      );
      await opts.hooks.runAfterTurn({
        steps: turnRes.steps,
        hadToolError: turnRes.hadToolError,
        newMessages: [{ role: "user", content: roundPrompt }, ...added],
        cwd: opts.cwd,
      });

      const lastAssistant = [...added]
        .reverse()
        .find((m) => m.role === "assistant" && m.content.trim().length > 0);
      const replyText = lastAssistant?.content ?? "";
      lastReplyText = replyText;
      const toolCallCount = added.filter(
        (m) =>
          m.role === "tool" ||
          (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0),
      ).length;

      if (hasGoalDoneSignal(replyText)) {
        if (effectiveVerifyCmds.length > 0) {
          opts.onEvent?.({ type: "verify_start", commands: effectiveVerifyCmds });
          const suiteRes = await runGoalVerifySuite({
            commands: effectiveVerifyCmds,
            cwd: opts.cwd,
            signal: roundAbort.signal,
            runner: verifyRunner,
          });
          lastVerifyResults = suiteRes.results;
          if (!suiteRes.ok) {
            const verifyFp = computeVerifyFailureFingerprint(
              suiteRes.combinedFailureOutput,
            );
            sameVerifyFailureCount =
              verifyFp && verifyFp === lastVerifyFailureFp
                ? sameVerifyFailureCount + 1
                : 1;
            lastVerifyFailureFp = verifyFp;
            opts.onEvent?.({
              type: "verify_fail",
              results: suiteRes.results,
              repeatedCount: sameVerifyFailureCount,
            });
            idleRounds = 0;

            let rollbackHint =
              "可先用 git diff / 快照审视已改动文件，必要时撤销失效补丁后换方案";
            if (
              autoRollback &&
              sameVerifyFailureCount >= 2 &&
              snapshots &&
              !snapshots.disabled &&
              cleanCheckpointId
            ) {
              try {
                // 先备份当前失败状态，保证任何改动可随时 /restore 救回
                const savedFailed = await snapshots.captureIfChanged({
                  tool: "goal",
                  step: round,
                  label: `goal-failed-r${round}`,
                });
                const restored = await snapshots.restore(cleanCheckpointId);
                const restoredCount = restored.restored + restored.deleted;
                rollbacks.push({
                  round,
                  targetSnapshotId: cleanCheckpointId,
                  savedFailedSnapshotId: savedFailed?.id ?? null,
                  restoredCount,
                  reason: `第 ${sameVerifyFailureCount} 次命中同类硬验收失败`,
                });
                opts.onEvent?.({
                  type: "checkpoint_rollback",
                  round,
                  targetSnapshotId: cleanCheckpointId,
                  savedFailedSnapshotId: savedFailed?.id ?? null,
                  restoredCount,
                });
                rollbackHint = `系统已自动将工作区回滚至干净检查点 ${cleanCheckpointId}（恢复 ${restoredCount} 处变更${savedFailed ? `，失效尝试已备份为 ${savedFailed.id}` : ""}），请彻底抛弃旧补丁思路并重新设计方案`;
              } catch {
                // 快照回滚异常绝不阻断主循环，降级为文字提示
              }
            }

            roundPrompt = buildGoalContinuePrompt({
              round: round + 1,
              maxRounds: effectiveMaxRounds,
              goal: opts.goal,
              verifyFailure: suiteRes.combinedFailureOutput,
              repeatedFailureCount: sameVerifyFailureCount,
              rollbackHint,
            });
            continue;
          }
          lastVerifyFailureFp = "";
          sameVerifyFailureCount = 0;
          if (snapshots && !snapshots.disabled) {
            const passedSnap = await snapshots.captureIfChanged({
              tool: "goal",
              step: round,
              label: `goal-verify-pass-r${round}`,
            });
            if (passedSnap) cleanCheckpointId = passedSnap.id;
          }
          opts.onEvent?.({ type: "verify_pass", results: suiteRes.results });
        }

        // 采集客观工作区证据、防作弊扫描与 Spec 禁改边界检查
        lastEvidence = captureWorkspaceEvidence(opts.cwd, baseline);
        const forbiddenViolations = findForbiddenPathViolations(
          lastEvidence.changedFiles,
          forbiddenPaths,
        );
        if (forbiddenViolations.length > 0) {
          lastEvidence.tamperWarnings.push(...forbiddenViolations);
        }
        if (lastEvidence.tamperWarnings.length > 0) {
          opts.onEvent?.({
            type: "tamper_warning",
            warnings: lastEvidence.tamperWarnings,
          });
        }
        if (forbiddenViolations.length > 0) {
          idleRounds = 0;
          roundPrompt = buildGoalContinuePrompt({
            round: round + 1,
            maxRounds: effectiveMaxRounds,
            goal: opts.goal,
            criteriaMissing: forbiddenViolations,
            repeatedFailureCount: 1,
          });
          continue;
        }

        if (effectiveDoneCriteria.length > 0) {
          opts.onEvent?.({
            type: "dod_start",
            count: effectiveDoneCriteria.length,
            fastModel: opts.fastModel,
          });
          const evalRes = await evaluateGoalDoneCriteria({
            client: opts.client,
            fastModel: opts.fastModel,
            fallbackModel: opts.model,
            goal: opts.goal,
            doneCriteria: effectiveDoneCriteria,
            finalReply: replyText,
            evidence: lastEvidence,
            verifyResults: lastVerifyResults,
            cerebellum: opts.cerebellum,
            toolCallCount,
            signal: roundAbort.signal,
          });
          lastDod = evalRes;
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
            opts.onEvent?.({
              type: "dod_fail",
              missing: evalRes.missing,
              repeatedCount: sameCriteriaFailureCount,
            });
            idleRounds = 0;
            roundPrompt = buildGoalContinuePrompt({
              round: round + 1,
              maxRounds: effectiveMaxRounds,
              goal: opts.goal,
              criteriaMissing: evalRes.missing,
              repeatedFailureCount: sameCriteriaFailureCount,
            });
            continue;
          }
          lastCriteriaFailureFp = "";
          sameCriteriaFailureCount = 0;
          opts.onEvent?.({
            type: "dod_pass",
            degraded: evalRes.degraded,
            warning: evalRes.warning,
          });
        }

        finalStatus = "done";
        stopReason = "completed";
        break;
      }

      if (toolCallCount === 0) {
        idleRounds++;
        if (idleRounds >= 2) {
          opts.onEvent?.({ type: "idle_stopped", round });
          finalStatus = "stopped";
          stopReason = "idle_stopped";
          break;
        }
      } else {
        idleRounds = 0;
      }

      roundPrompt = buildGoalContinuePrompt({
        round: round + 1,
        maxRounds: effectiveMaxRounds,
        goal: opts.goal,
      });
    } catch (err) {
      if (roundAbort.signal.aborted) {
        opts.onEvent?.({ type: "aborted", round });
        finalStatus = "stopped";
        stopReason = "aborted";
      } else {
        const message = err instanceof Error ? err.message : String(err);
        const diag = await analyzeErrorWithFastModel({
          error: err,
          stage: "goal",
          client: opts.client,
          fastModel: opts.fastModel,
          llmConfigured: opts.llmConfigured,
          activeModel: opts.model,
          contextHint: `Goal 第 ${round}/${effectiveMaxRounds} 轮: ${opts.goal.slice(0, 100)}`,
        });
        finalDiagnosis = diag;
        opts.onEvent?.({ type: "error", round, message, diagnosis: diag });
        finalStatus = "failed";
        stopReason = "error";
      }
      break;
    } finally {
      opts.signal?.removeEventListener("abort", onExternalAbort);
      unbindAbort?.();
      updateGoalRecord(goalRec.filePath, {
        status: finalStatus === "done" ? "done" : "running",
        goal: opts.goal,
        verifyCmd: primaryVerifyLabel,
        rounds: completedRounds,
        maxRounds: effectiveMaxRounds,
        createdAt: goalRec.createdAt,
      });
    }
  }

  const finalEvidence = lastEvidence ?? captureWorkspaceEvidence(opts.cwd, baseline);
  const durationMs = Math.round(performance.now() - goalStart);
  const estimatedCostUsd = estimateTokenCostUsd(
    opts.model,
    usageTotals.promptTokens,
    usageTotals.completionTokens,
    opts.pricing,
    { cachedInputTokens: usageTotals.cachedInputTokens },
  );

  const dodResult: GoalDeliveryBrief["dodResult"] = {
    checked: effectiveDoneCriteria.length > 0 && lastDod !== undefined,
    passed: lastDod ? lastDod.passed : effectiveDoneCriteria.length === 0,
    degraded: Boolean(lastDod?.degraded),
    missing: lastDod?.missing ?? [],
    ...(lastDod?.warning ? { warning: lastDod.warning } : {}),
  };

  const risks = buildDeliveryRisks({
    status: finalStatus,
    stopReason,
    verifyCmds: effectiveVerifyCmds,
    verifyResults: lastVerifyResults,
    dodResult,
    tamperWarnings: finalEvidence.tamperWarnings,
    changedFiles: finalEvidence.changedFiles,
  });

  const brief: GoalDeliveryBrief = {
    goal: opts.goal,
    ...(primarySkill ? { skillName: primarySkill.name } : {}),
    status: finalStatus,
    stopReason,
    rounds: completedRounds,
    maxRounds: effectiveMaxRounds,
    totalSteps,
    durationMs,
    model: opts.model,
    usage: usageTotals,
    estimatedCostUsd,
    verifyResults: lastVerifyResults,
    dodResult,
    changedFiles: finalEvidence.changedFiles,
    tamperWarnings: finalEvidence.tamperWarnings,
    rollbacks,
    risks,
    finalSummary: summarizeFinalReply(lastReplyText),
    recordFilePath: goalRec.filePath,
    ...(finalDiagnosis ? { diagnosis: finalDiagnosis } : {}),
  };

  updateGoalRecord(goalRec.filePath, {
    status: finalStatus,
    goal: opts.goal,
    verifyCmd: primaryVerifyLabel,
    rounds: completedRounds,
    maxRounds: effectiveMaxRounds,
    createdAt: goalRec.createdAt,
    notes: formatGoalDeliveryBriefMarkdown(brief),
  });

  return brief;
}

/**
 * 格式化决策级交付包（Markdown 版，落盘至 .forkagent/goals/goal-*.md，供 /goal show 查阅）
 */
export function formatGoalDeliveryBriefMarkdown(brief: GoalDeliveryBrief): string {
  const sec = (brief.durationMs / 1000).toFixed(1);
  const lines: string[] = [
    "## 交付摘要 (Delivery Brief)",
    `- 状态: **${brief.status}** (${brief.stopReason})`,
    `- 轮次/步数/耗时: ${brief.rounds}/${brief.maxRounds} 轮 · ${brief.totalSteps} 步 · ${sec}s`,
    `- 模型与成本: \`${brief.model}\` · ${brief.usage.totalTokens} tokens · ${formatUsd(brief.estimatedCostUsd)}`,
  ];

  if (brief.verifyResults.length > 0) {
    lines.push("", "### 硬验收门禁");
    for (const r of brief.verifyResults) {
      const countStr = r.testCounts
        ? ` (pass=${r.testCounts.passed ?? "?"}, fail=${r.testCounts.failed ?? 0})`
        : "";
      lines.push(
        `- [${r.ok ? "PASS" : "FAIL"}] \`${r.command}\` (${r.durationMs}ms)${countStr}`,
      );
    }
  }

  if (brief.dodResult.checked) {
    const dodStatus = brief.dodResult.degraded
      ? "降级放行（需人工复核）"
      : brief.dodResult.passed
        ? "全部达标"
        : `未通过（缺失 ${brief.dodResult.missing.length} 项）`;
    lines.push("", `### DoD 软验收: ${dodStatus}`);
    for (const m of brief.dodResult.missing) {
      lines.push(`- 缺失: ${m}`);
    }
  }

  if (brief.changedFiles.length > 0) {
    lines.push("", `### 变更文件 (${brief.changedFiles.length})`);
    for (const f of brief.changedFiles.slice(0, 25)) {
      lines.push(`- \`${f.status}\` ${f.path} (${f.kind})`);
    }
    if (brief.changedFiles.length > 25) {
      lines.push(`- ... 其余 ${brief.changedFiles.length - 25} 个文件`);
    }
  }

  if (brief.rollbacks.length > 0) {
    lines.push("", `### 自动检查点回滚 (${brief.rollbacks.length} 次)`);
    for (const rb of brief.rollbacks) {
      lines.push(
        `- 第 ${rb.round} 轮：回滚至 \`${rb.targetSnapshotId}\`（恢复 ${rb.restoredCount} 项${rb.savedFailedSnapshotId ? `，原失败状态已备份为 \`${rb.savedFailedSnapshotId}\`` : ""}）— ${rb.reason}`,
      );
    }
  }

  if (brief.risks.length > 0) {
    lines.push("", "### 需人工关注的风险与拍板项");
    for (const r of brief.risks) {
      lines.push(`- ⚠ ${r}`);
    }
  }

  lines.push("", "### 执行者总结", brief.finalSummary);
  return lines.join("\n");
}

/**
 * 格式化决策级交付包（紧凑终端展示版，供 REPL 与无头文本模式共用）
 */
export function formatGoalDeliveryBriefText(brief: GoalDeliveryBrief): string {
  const sec = (brief.durationMs / 1000).toFixed(1);
  const statusIcon: Record<GoalStatus, string> = {
    done: "🏁 已达成",
    stopped: "⏸ 已停止",
    failed: "✗ 异常中止",
    running: "▶ 运行中",
  };
  const lines: string[] = [
    `╭─ 📦 Goal 交付卡 (${statusIcon[brief.status]} · ${brief.rounds}/${brief.maxRounds} 轮 · ${brief.totalSteps} 步 · ${sec}s · ${formatUsd(brief.estimatedCostUsd)})`,
    `│ 目标: ${brief.goal}`,
  ];

  if (brief.verifyResults.length > 0) {
    const summary = brief.verifyResults
      .map((r) => `${r.ok ? "✓" : "✗"} ${r.command} (${r.durationMs}ms)`)
      .join(" | ");
    lines.push(`│ 验收: ${summary}`);
  } else {
    lines.push("│ 验收: (未配置 --verify 硬验收)");
  }

  if (brief.dodResult.checked) {
    const dodText = brief.dodResult.degraded
      ? `⚠ 降级放行 (${brief.dodResult.warning ?? "请人工复核"})`
      : brief.dodResult.passed
        ? "✓ 全部达标"
        : `✗ 未通过 (${brief.dodResult.missing.join("；")})`;
    lines.push(`│ DoD:  ${dodText}`);
  }

  if (brief.changedFiles.length > 0) {
    const byKind = { code: 0, test: 0, doc: 0, config: 0 };
    for (const f of brief.changedFiles) byKind[f.kind]++;
    const preview = brief.changedFiles
      .slice(0, 6)
      .map((f) => f.path)
      .join(", ");
    const more = brief.changedFiles.length > 6 ? ` 等 ${brief.changedFiles.length} 个` : "";
    lines.push(
      `│ 变更: code=${byKind.code} test=${byKind.test} doc=${byKind.doc} config=${byKind.config} (${preview}${more})`,
    );
  } else {
    lines.push("│ 变更: (无新增工作区文件变更)");
  }

  if (brief.rollbacks.length > 0) {
    lines.push(
      `│ 回滚: ↺ 触发 ${brief.rollbacks.length} 次同错自动回滚（最近还原至 ${brief.rollbacks[brief.rollbacks.length - 1]!.targetSnapshotId}）`,
    );
  }

  if (brief.risks.length > 0) {
    lines.push(`│ 风险: ⚠ ${brief.risks.join("；")}`);
  }
  lines.push(`╰─ 台账: ${brief.recordFilePath}`);
  return lines.join("\n");
}
