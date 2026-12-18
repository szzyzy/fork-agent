import { getProjectDataDir } from "../paths.ts";
import { BudgetGuard } from "../agent/budget-guard.ts";
import {
  formatGoalDeliveryBriefText,
  runGoalEngine,
  type GoalDeliveryBrief,
  type GoalEngineEvent,
} from "../agent/goal-engine.ts";
import { loadGoalSpecFile } from "../agent/goal-spec.ts";
import { DEFAULT_GOAL_MAX_ROUNDS } from "../agent/goal-runner.ts";
import { runAgentLoop } from "../agent/loop.ts";
import { createPermissionHook } from "../agent/permission.ts";
import type { LoopToolsService } from "../plugin/loop-tools-plugin.ts";
import { SessionTree } from "../session/tree.ts";
import type { CliArgs, HeadlessOutputFormat } from "./args.ts";
import type { BootstrappedRuntime } from "./bootstrap.ts";
import { combinePromptWithStdin, readPipedStdin } from "./headless.ts";

export interface RunHeadlessGoalOptions {
  stdinText?: string;
}

function emitHeadlessGoalError(
  format: HeadlessOutputFormat,
  message: string,
): void {
  if (format === "json" || format === "jsonl") {
    console.log(JSON.stringify({ ok: false, error: message }, null, format === "json" ? 2 : 0));
    return;
  }
  console.error(message);
}

function emitHeadlessGoalEvent(
  format: HeadlessOutputFormat,
  event: GoalEngineEvent,
): void {
  if (format === "jsonl") {
    console.log(JSON.stringify(event));
    return;
  }
  if (format === "json") return;
  const textHandlers: Partial<Record<GoalEngineEvent["type"], () => void>> = {
    start: () => {
      if (event.type !== "start") return;
      console.log(
        `🎯 [Headless Goal] ${event.goal} (最多 ${event.maxRounds} 轮${event.verifyCmds.length > 0 ? ` · verify: ${event.verifyCmds.join(" && ")}` : ""})`,
      );
    },
    round_start: () => {
      if (event.type !== "round_start") return;
      console.log(`── 第 ${event.round}/${event.maxRounds} 轮 ──`);
    },
    verify_pass: () => {
      console.log("✓ 硬验收全部通过");
    },
    verify_fail: () => {
      if (event.type !== "verify_fail") return;
      const failed = event.results.filter((r) => !r.ok).map((r) => r.command).join(", ");
      console.log(`✗ 硬验收未通过 (${failed})，自动退回修复`);
    },
    dod_fail: () => {
      if (event.type !== "dod_fail") return;
      console.log(`✗ DoD 审核未通过: ${event.missing.join("；")}`);
    },
    tamper_warning: () => {
      if (event.type !== "tamper_warning") return;
      for (const w of event.warnings) console.log(`⚠ [防作弊] ${w}`);
    },
    checkpoint_rollback: () => {
      if (event.type !== "checkpoint_rollback") return;
      console.log(
        `↺ [自动回滚] 已还原至干净快照 ${event.targetSnapshotId}（恢复 ${event.restoredCount} 项）`,
      );
    },
    error: () => {
      if (event.type !== "error") return;
      console.error(`✗ [Goal 异常] ${event.message}`);
    },
  };
  textHandlers[event.type]?.();
}

/**
 * 无头持久自治目标模式（`forkagent --goal "..." [--verify "..."] [--max-rounds N] [-o text|json|jsonl]`）
 * 直接复用 src/agent/goal-engine.ts 内核，适用于 CI、定时任务、脚本与无人值守自治执行。
 */
export async function runHeadlessGoalMode(
  args: CliArgs,
  rt: BootstrappedRuntime,
  options?: RunHeadlessGoalOptions,
): Promise<GoalDeliveryBrief | null> {
  const format: HeadlessOutputFormat = args.outputFormat ?? "text";
  let specContract: ReturnType<typeof loadGoalSpecFile> | null = null;
  if (args.goalSpecFile) {
    try {
      specContract = loadGoalSpecFile(args.goalSpecFile, rt.config.cwd);
    } catch (err) {
      emitHeadlessGoalError(
        format,
        err instanceof Error ? err.message : String(err),
      );
      process.exitCode = 1;
      await rt.plugins.disposeAll();
      return null;
    }
  }

  const rawGoal = (args.goalPrompt ?? "").trim();
  const stdinText =
    options?.stdinText !== undefined
      ? options.stdinText
      : await readPipedStdin();
  const cliGoal = combinePromptWithStdin(rawGoal, stdinText);
  const effectiveGoal = specContract
    ? cliGoal
      ? `${specContract.goal}\n\n补充说明：${cliGoal}`
      : specContract.goal
    : cliGoal;

  if (!effectiveGoal) {
    emitHeadlessGoalError(
      format,
      "错误: --goal 或 --goal-file 需要提供目标描述或契约文件。",
    );
    process.exitCode = 1;
    await rt.plugins.disposeAll();
    return null;
  }

  if (!rt.config.llmConfigured) {
    emitHeadlessGoalError(
      format,
      `尚未配置大模型（${rt.config.llmMissingReason ?? "未配置"}）。请运行 forkagent --init 或设置 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL。`,
    );
    process.exitCode = 1;
    await rt.plugins.disposeAll();
    return null;
  }

  // 无头模式挂载权限护栏（默认 auto，支持 --mode plan 限制只读）
  const permissionMode = args.mode ?? "auto";
  rt.hooks.use(
    createPermissionHook({
      cwd: rt.config.cwd,
      getMode: () => permissionMode,
      getRules: () => rt.config.permissions,
      askApproval: async () => "allow_once",
    }),
  );

  const session =
    typeof args.sessionTarget === "string"
      ? (() => {
          const found = SessionTree.findSession(rt.sessionsDir, args.sessionTarget);
          return found
            ? SessionTree.load(found.filePath)
            : SessionTree.create(rt.sessionsDir, rt.config.cwd);
        })()
      : SessionTree.create(rt.sessionsDir, rt.config.cwd);

  const tracesDir = getProjectDataDir(rt.config.cwd, "traces");
  const goalsDir = getProjectDataDir(rt.config.cwd, "goals");
  const budgetConfig = {
    ...rt.config.budget,
    ...(typeof args.maxCostUsd === "number"
      ? { dailyUsd: args.maxCostUsd }
      : {}),
  };
  const budgetGuard = new BudgetGuard(tracesDir, budgetConfig, rt.config.pricing);
  rt.plugins.getService<LoopToolsService>("loopTools")?.updateRuntime?.({
    client: rt.client,
    model: rt.config.model,
    fastModel: rt.config.fastModel,
    config: rt.config,
    getSession: () => session,
  });
  const effectiveMaxTokens = rt.config.contextMaxTokens || 128_000;
  let lastWindowTokens: number | null = null;
  const maxSteps = args.maxSteps ?? rt.config.maxSteps;
  const maxRounds = args.maxRounds ?? DEFAULT_GOAL_MAX_ROUNDS;

  const abortController = new AbortController();
  const onStop = () => abortController.abort();
  process.once("SIGINT", onStop);
  process.once("SIGTERM", onStop);

  try {
    const effectiveVerifyCmds =
      args.verifyCmds.length > 0
        ? args.verifyCmds
        : (specContract?.verifyCmds ?? []);
    const effectiveMaxRounds =
      args.maxRounds ?? specContract?.maxRounds ?? DEFAULT_GOAL_MAX_ROUNDS;

    const brief = await runGoalEngine({
      goal: effectiveGoal,
      verifyCmds: effectiveVerifyCmds,
      doneCriteria: specContract?.doneCriteria,
      forbiddenPaths: specContract?.forbiddenPaths,
      maxRounds: effectiveMaxRounds,
      hasExplicitMaxRounds:
        typeof args.maxRounds === "number" ||
        typeof specContract?.maxRounds === "number",
      cwd: rt.config.cwd,
      goalsDir,
      tracesDir,
      skills: rt.config.skills,
      client: rt.client,
      model: rt.config.model,
      fastModel: rt.config.fastModel,
      llmConfigured: rt.config.llmConfigured,
      systemPrompt: rt.config.systemPrompt,
      session,
      tools: rt.tools,
      hooks: rt.hooks,
      pricing: rt.config.pricing,
      contextCompactThreshold: rt.config.contextCompactThreshold,
      contextKeepRecent: rt.config.contextKeepRecent,
      getLastReportedWindowTokens: () => lastWindowTokens,
      getEffectiveContextMaxTokens: () => effectiveMaxTokens,
      budgetGuard,
      snapshots: rt.snapshots,
      signal: abortController.signal,
      onEvent: (ev) => emitHeadlessGoalEvent(format, ev),
      executeRound: async ({ messages, tracer, signal }) => {
        const prevLen = messages.length;
        let steps = 0;
        let hadToolError = false;
        let usage = {
          promptTokens: 0,
          completionTokens: 0,
          cachedInputTokens: 0,
          totalTokens: 0,
        };
        let roundWindowTokens: number | undefined;

        for await (const ev of runAgentLoop({
          client: rt.client,
          model: rt.config.model,
          messages,
          tools: rt.tools,
          hooks: rt.hooks,
          cwd: rt.config.cwd,
          maxSteps,
          maxTurnTokens: rt.config.budget.maxTokensPerTurn,
          toolBudget: rt.config.toolBudget,
          ...(args.reasoningEffort && args.reasoningEffort !== "auto"
            ? { reasoningEffort: args.reasoningEffort }
            : rt.config.reasoningEffort !== "auto"
              ? { reasoningEffort: rt.config.reasoningEffort }
              : {}),
          signal,
        })) {
          tracer.recordEvent(ev);
          if (ev.type === "step_start") {
            steps = ev.step;
            continue;
          }
          if (ev.type === "tool_call_end" && ev.result.isError) {
            hadToolError = true;
            continue;
          }
          if (ev.type === "usage") {
            usage.promptTokens += ev.usage.promptTokens;
            usage.completionTokens += ev.usage.completionTokens;
            usage.cachedInputTokens += ev.usage.cachedInputTokens ?? 0;
            usage.totalTokens += ev.usage.totalTokens;
            roundWindowTokens = ev.usage.promptTokens;
          }
        }

        if (typeof roundWindowTokens === "number") {
          lastWindowTokens = roundWindowTokens;
        }

        return {
          steps,
          hadToolError,
          lastWindowTokens: roundWindowTokens,
          usage,
          addedMessages: messages.slice(prevLen),
        };
      },
    });

    const outputRenderers: Record<HeadlessOutputFormat, () => void> = {
      json: () => {
        console.log(
          JSON.stringify({ ok: brief.status === "done", ...brief }, null, 2),
        );
      },
      jsonl: () => {
        console.log(
          JSON.stringify({
            type: "delivery_brief",
            ok: brief.status === "done",
            ...brief,
          }),
        );
      },
      text: () => {
        console.log(`\n${formatGoalDeliveryBriefText(brief)}\n`);
      },
    };
    outputRenderers[format]();

    if (brief.status !== "done") {
      process.exitCode = 1;
    }
    return brief;
  } finally {
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
    await rt.plugins.disposeAll();
  }
}
