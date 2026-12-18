import { existsSync } from "node:fs";
import { getProjectDataDir } from "../paths.ts";
import { BudgetGuard } from "../agent/budget-guard.ts";
import { runContextPipeline } from "../agent/context-pipeline.ts";
import { collectToolProjectionRules } from "../agent/result-projector.ts";
import {
  analyzeErrorWithFastModel,
  formatErrorDiagnosisLines,
  type ErrorDiagnosis,
} from "../agent/error-analyzer.ts";
import { createPermissionHook } from "../agent/permission.ts";
import {
  buildSystemPrompt,
  resolvePromptTemplatePath,
} from "../agent/prompt.ts";
import {
  executeRoutedTurnStream,
  prepareRoutedTurn,
} from "../agent/routed-turn.ts";
import {
  appendTurnMessagesWithWindowTokens,
  maybeAutoCompact,
} from "../agent/session-runtime.ts";
import {
  extractInlineSkillMentions,
  formatAssembledSkillsForTurn,
  routeSkillsWithFastModel,
  shouldUseSkillRouter,
} from "../agent/skill-router.ts";
import { TraceRecorder, type RouteLane } from "../agent/trace.ts";
import { getModelProfile } from "../config/model-profiles.ts";
import { mergeCapabilityWithProfile } from "../agent/model-adapter.ts";
import { loadModelCapabilitiesCache } from "../config/preferences.ts";
import { getFastModelHealthTracker } from "../llm/health.ts";
import { estimateCacheSavingsUsd, estimateTokenCostUsd } from "../llm/pricing.ts";
import type { Message, ReasoningEffortSetting } from "../llm/types.ts";
import type { LoopToolsService } from "../plugin/loop-tools-plugin.ts";
import type { MemoryService } from "../plugin/memory-plugin.ts";
import { SessionTree } from "../session/tree.ts";
import type { SubagentManager } from "../subagent/runner.ts";
import type { CliArgs, HeadlessOutputFormat } from "./args.ts";
import type { BootstrappedRuntime } from "./bootstrap.ts";
import { runAgentTurn } from "./repl.ts";

const MAX_STDIN_BYTES = 200 * 1024;

export interface HeadlessJsonResult {
  ok: boolean;
  output: string;
  sessionId?: string;
  model: string;
  lane: RouteLane;
  pattern: string;
  steps: number;
  durationMs: number;
  ttftMs: number | null;
  usage: {
    promptTokens: number;
    completionTokens: number;
    cachedInputTokens: number;
    totalTokens: number;
  };
  estimatedCostUsd: number;
  cacheSavedUsd: number;
  stopReason?: string;
  error?: string;
  diagnosis?: ErrorDiagnosis;
}

/** 读取非 TTY 管道输入（如 `git diff | forkagent -p "审查"`），超限自动安全截断 */
export async function readPipedStdin(
  maxBytes = MAX_STDIN_BYTES,
): Promise<string> {
  if (process.stdin.isTTY) return "";
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;
    for await (const chunk of process.stdin) {
      const buf =
        chunk instanceof Uint8Array
          ? chunk
          : Buffer.from(String(chunk), "utf-8");
      if (total + buf.byteLength > maxBytes) {
        const remain = Math.max(0, maxBytes - total);
        if (remain > 0) chunks.push(buf.subarray(0, remain));
        truncated = true;
        break;
      }
      chunks.push(buf);
      total += buf.byteLength;
    }
    if (total === 0) return "";
    const text = Buffer.concat(chunks).toString("utf-8").trim();
    return truncated
      ? `${text}\n\n[stdin 已截断：超过 ${Math.round(maxBytes / 1024)}KB 上限]`
      : text;
  } catch {
    return "";
  }
}

/** 将命令行 prompt 与管道 stdin 拼装为统一任务文本 */
export function combinePromptWithStdin(
  prompt: string,
  stdinText: string,
): string {
  const p = prompt.trim();
  const s = stdinText.trim();
  if (p && s) {
    return `${p}\n\n<stdin>\n${s}\n</stdin>`;
  }
  return p || s;
}

/** 编码 workflow 模式参数（兼容纯名称与附带 --var / stdin 变量） */
export function encodeWorkflowPatternArgs(
  workflowName: string,
  vars: Record<string, string>,
): string {
  const keys = Object.keys(vars);
  if (keys.length === 0) return workflowName;
  return JSON.stringify({ name: workflowName, vars });
}

function emitHeadlessError(
  format: HeadlessOutputFormat,
  message: string,
  meta: { model: string; pattern: string; diagnosis?: ErrorDiagnosis },
): void {
  if (format === "json") {
    const payload: HeadlessJsonResult = {
      ok: false,
      output: "",
      model: meta.model,
      lane: "slow",
      pattern: meta.pattern,
      steps: 0,
      durationMs: 0,
      ttftMs: null,
      usage: {
        promptTokens: 0,
        completionTokens: 0,
        cachedInputTokens: 0,
        totalTokens: 0,
      },
      estimatedCostUsd: 0,
      cacheSavedUsd: 0,
      error: message,
      ...(meta.diagnosis ? { diagnosis: meta.diagnosis } : {}),
    };
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  if (format === "jsonl") {
    console.log(
      JSON.stringify({
        type: "error",
        message,
        ...(meta.diagnosis ? { diagnosis: meta.diagnosis } : {}),
      }),
    );
    return;
  }
  console.error(message);
  if (meta.diagnosis) {
    for (const line of formatErrorDiagnosisLines(meta.diagnosis)) {
      console.error(line);
    }
  }
}

export interface RunHeadlessOptions {
  /** 测试注入用 stdin 文本，缺省自动从 process.stdin 管道读取 */
  stdinText?: string;
}

/**
 * 统一无头执行引擎（Print / Pipe / CI Mode）：
 * - 支持 stdin 管道输入；
 * - 支持 text / json / jsonl 三种输出格式；
 * - 支持 --max-cost 与 --max-steps CI 预算与步数硬护栏；
 * - 支持 --var k=v 变量透传至确定性 YAML Workflow。
 */
export async function runHeadlessPrintMode(
  args: CliArgs,
  rt: BootstrappedRuntime,
  options?: RunHeadlessOptions,
): Promise<HeadlessJsonResult | null> {
  const format: HeadlessOutputFormat = args.outputFormat ?? "text";
  const patternName = args.pattern ?? "react";
  const rawPrompt = (args.printPrompt ?? "").trim();
  const stdinText =
    options?.stdinText !== undefined
      ? options.stdinText
      : await readPipedStdin();

  const effectivePrompt =
    patternName === "workflow"
      ? rawPrompt
      : combinePromptWithStdin(rawPrompt, stdinText);

  if (!effectivePrompt) {
    emitHeadlessError(
      format,
      "错误: -p / --print 需要提供提示词内容或通过 stdin 管道传入输入。",
      { model: rt.config.model, pattern: patternName },
    );
    process.exitCode = 1;
    await rt.plugins.disposeAll();
    return null;
  }

  if (!rt.config.llmConfigured && patternName !== "workflow") {
    emitHeadlessError(
      format,
      `尚未配置大模型（${rt.config.llmMissingReason ?? "未配置"}）。请运行 forkagent --init 或设置 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL。`,
      { model: rt.config.model, pattern: patternName },
    );
    process.exitCode = 1;
    await rt.plugins.disposeAll();
    return null;
  }

  let userContent = effectivePrompt;
  if (patternName !== "workflow") {
    const inlineMentions = extractInlineSkillMentions(
      effectivePrompt,
      rt.config.skills,
    );
    if (inlineMentions.length > 0) {
      if (format === "text") {
        console.log(
          `\x1b[2m⚡ [行内挂载技能] ${inlineMentions.map((s) => s.name).join(", ")}\x1b[0m`,
        );
      }
      userContent = formatAssembledSkillsForTurn(inlineMentions, effectivePrompt);
    } else if (
      shouldUseSkillRouter(
        rt.config.skills.length,
        rt.config.skillRouterMode,
        rt.config.skillRouterThreshold,
      )
    ) {
      const routed = await routeSkillsWithFastModel({
        client: rt.client,
        fastModel: rt.config.fastModel,
        skills: rt.config.skills,
        userQuery: effectivePrompt,
        maxSelected: rt.config.skillMaxSelected,
      });
      if (routed.selected.length > 0) {
        if (format === "text") {
          console.log(
            `\x1b[2m🧠 [小脑装配技能] ${routed.selected.map((s) => s.name).join(", ")} (${routed.durationMs}ms)\x1b[0m`,
          );
        }
        userContent = formatAssembledSkillsForTurn(
          routed.selected,
          effectivePrompt,
        );
      }
    }
  }

  const selectedPattern = args.pattern
    ? rt.patterns.get(args.pattern)
    : undefined;
  if (args.pattern && !selectedPattern) {
    emitHeadlessError(
      format,
      `错误: 未找到执行范式 "${args.pattern}"，可用: ${rt.patterns
        .list()
        .map((p) => p.name)
        .join(" | ")}`,
      { model: rt.config.model, pattern: patternName },
    );
    process.exitCode = 1;
    await rt.plugins.disposeAll();
    return null;
  }

  const permRules = rt.config.permissions;
  const needPermHook =
    Boolean(args.mode) ||
    (permRules?.deny?.length ?? 0) > 0 ||
    (permRules?.allow?.length ?? 0) > 0 ||
    rt.config.writeGuardMode !== "off";
  const permissionHook = needPermHook
    ? createPermissionHook({
        cwd: rt.config.cwd,
        getMode: () => args.mode ?? "auto",
        getRules: () => rt.config.permissions,
        askApproval: async () => "allow_once",
      })
    : null;
  if (permissionHook) {
    rt.hooks.use(permissionHook);
  }

  const workflowVars: Record<string, string> = {
    ...(args.vars ?? {}),
    ...(stdinText.trim() && !args.vars?.input ? { input: stdinText.trim() } : {}),
  };
  const patternArgs =
    selectedPattern?.name === "workflow"
      ? encodeWorkflowPatternArgs(effectivePrompt, workflowVars)
      : undefined;

  let resumedSession: SessionTree | null = null;
  if (typeof args.sessionTarget === "string") {
    const found = SessionTree.findSession(rt.sessionsDir, args.sessionTarget);
    if (!found) {
      emitHeadlessError(
        format,
        `错误: 未找到可恢复的会话 "${args.sessionTarget}"（可用 --sessions 查看列表）。`,
        { model: rt.config.model, pattern: patternName },
      );
      process.exitCode = 1;
      await rt.plugins.disposeAll();
      return null;
    }
    resumedSession = SessionTree.load(found.filePath);
  }

  const effectiveMainModel =
    args.model || resumedSession?.modelOverride || rt.config.model;
  const effectiveFastModel =
    args.fastModel || resumedSession?.fastModelOverride || rt.config.fastModel;
  getFastModelHealthTracker(rt.client)?.setFastModelGetter(
    () => effectiveFastModel,
  );
  rt.plugins.getService<SubagentManager>("subagent")?.updateRuntimeLLM({
    client: rt.client,
    model: effectiveMainModel,
    fastModel: effectiveFastModel,
  });
  rt.plugins.getService<MemoryService>("memory")?.updateRuntime?.({
    client: rt.client,
    fastModel: effectiveFastModel,
    userName: rt.config.userName,
  });
  rt.plugins.getService<LoopToolsService>("loopTools")?.updateRuntime?.({
    client: rt.client,
    model: effectiveMainModel,
    fastModel: effectiveFastModel,
    config: rt.config,
    getSession: () => resumedSession ?? null,
  });
  let effectiveSystemPrompt = rt.config.systemPrompt;
  if (resumedSession?.promptOverride && !args.promptProfile) {
    const resolved = resolvePromptTemplatePath(
      rt.config.cwd,
      resumedSession.promptOverride,
    );
    if (existsSync(resolved.filePath)) {
      effectiveSystemPrompt = buildSystemPrompt({
        cwd: rt.config.cwd,
        prompt: resumedSession.promptOverride,
        agentsMd: rt.config.agentsMdContent,
        skillsIndex: rt.config.skillsIndex,
        extraInstructions: rt.config.extraInstructions,
        userProfile: rt.config.userProfileBlock,
      });
    }
  }
  const effectiveModelReasoning: Record<string, ReasoningEffortSetting> = {
    ...rt.config.modelReasoning,
  };
  if (resumedSession) {
    for (const [mId, lvl] of Object.entries(resumedSession.reasoningOverrides)) {
      if (lvl) effectiveModelReasoning[mId] = lvl as ReasoningEffortSetting;
    }
  }
  if (args.reasoningEffort) {
    effectiveModelReasoning[effectiveMainModel] = args.reasoningEffort;
  }

  try {
    const tracesDir = getProjectDataDir(rt.config.cwd, "traces");
    const budgetGuard = new BudgetGuard(
      tracesDir,
      rt.config.budget,
      rt.config.pricing,
    );
    const modelCapabilities = loadModelCapabilitiesCache();
    const activeProfile = getModelProfile(effectiveMainModel);
    if (activeProfile) {
      const cap = mergeCapabilityWithProfile(modelCapabilities[effectiveMainModel], activeProfile);
      if (cap) {
        modelCapabilities[effectiveMainModel] = {
          ...(modelCapabilities[effectiveMainModel] ?? {}),
          ...cap,
        };
      }
    }
    const preparedRoute = await prepareRoutedTurn({
      userQuery: effectivePrompt,
      client: rt.client,
      mainModel: effectiveMainModel,
      fastModel: effectiveFastModel,
      routing: rt.config.routing,
      reasoningEffort: args.reasoningEffort ?? rt.config.reasoningEffort,
      modelReasoning: effectiveModelReasoning,
      modelCapabilities,
      budgetGuard,
      tools: rt.tools,
      cwd: rt.config.cwd,
      writeGuardMode: rt.config.writeGuardMode,
      permissionMode: args.mode ?? "auto",
      cerebellum: rt.cerebellum,
    });

    if (
      permissionHook &&
      preparedRoute.writeGuard.turnPermissionModeOverride &&
      (args.mode ?? "auto") !== "plan"
    ) {
      permissionHook.setTurnModeOverride(
        preparedRoute.writeGuard.turnPermissionModeOverride,
        preparedRoute.writeGuard.posture.reason,
      );
    }

    if (preparedRoute.decision.blocked) {
      emitHeadlessError(
        format,
        `[预算熔断] ${preparedRoute.decision.blockReason ?? "已达到每日费用预算上限"}`,
        { model: preparedRoute.decision.model, pattern: patternName },
      );
      process.exitCode = 2;
      return null;
    }

    const effectiveMaxSteps =
      args.maxSteps ?? preparedRoute.decision.maxSteps;
    preparedRoute.decision.maxSteps = effectiveMaxSteps;
    const effectiveRouting = args.maxSteps
      ? {
          ...rt.config.routing,
          fastMaxSteps: effectiveMaxSteps,
          slowMaxSteps: effectiveMaxSteps,
        }
      : rt.config.routing;

    let baseMessages: Message[];
    if (resumedSession) {
      const compactRes = await maybeAutoCompact({
        session: resumedSession,
        client: rt.client,
        fastModel: effectiveFastModel,
        systemPrompt: effectiveSystemPrompt,
        toolDefinitions: rt.tools.definitions(),
        lastReportedWindowTokens: resumedSession.getHeadWindowTokens(),
        maxTokens: rt.config.contextMaxTokens,
        compactThreshold: rt.config.contextCompactThreshold,
        keepRecentMessages: rt.config.contextKeepRecent,
      });
      baseMessages = compactRes.activeMessages;
    } else {
      baseMessages = [{ role: "system", content: effectiveSystemPrompt }];
    }
    const checkpointLen = baseMessages.length;
    const pipeRes = runContextPipeline({
      messages: [...baseMessages, { role: "user", content: userContent }],
      toolDefinitions: rt.tools.definitions(),
      cwd: rt.config.cwd,
      foldDuplicateReads: true,
      toolProjections: collectToolProjectionRules(rt.tools),
    });
    const messages: Message[] = pipeRes.messages;
    const tracer = new TraceRecorder(
      resumedSession ? resumedSession.sessionId : `oneshot-${Date.now()}`,
      tracesDir,
      rt.config.pricing,
    );
    tracer.startTurn({
      model: preparedRoute.decision.model,
      pattern: selectedPattern?.name ?? "react",
      lane: preparedRoute.decision.lane,
      readonly: preparedRoute.decision.readonly,
      routerFallback: preparedRoute.decision.routerFallback,
      degraded: preparedRoute.decision.degraded,
      toolCount: preparedRoute.turnTools.list().length,
      foldedReadCount: pipeRes.foldedReadCount,
      savedTokens: pipeRes.savedTokens,
    });

    let activeModel = preparedRoute.decision.model;
    let activeLane: RouteLane = preparedRoute.decision.lane;
    const ac = new AbortController();
    const routedStream = executeRoutedTurnStream({
      client: rt.client,
      prepared: preparedRoute,
      mainModel: effectiveMainModel,
      fastModel: effectiveFastModel,
      routing: effectiveRouting,
      reasoningEffort: args.reasoningEffort ?? rt.config.reasoningEffort,
      modelReasoning: effectiveModelReasoning,
      modelCapabilities,
      messages,
      fullTools: rt.tools,
      cwd: rt.config.cwd,
      maxTurnTokens: rt.config.budget.maxTokensPerTurn,
      toolBudget: rt.config.toolBudget,
      hooks: rt.hooks,
      pattern: selectedPattern,
      patternArgs,
      trace: tracer,
      pricingOverrides: rt.config.pricing,
      signal: ac.signal,
      onFallback: (info) => {
        activeModel = info.toModel;
      },
      onEscalate: (info) => {
        activeModel = info.toModel;
        activeLane = "slow";
      },
    });

    // 文本流模式：直接复用终端渲染
    if (format === "text" && !args.maxCostUsd) {
      const turnRes = await runAgentTurn({
        client: rt.client,
        model: preparedRoute.decision.model,
        fastModel: effectiveFastModel,
        messages,
        tools: preparedRoute.turnTools,
        hooks: rt.hooks,
        cwd: rt.config.cwd,
        maxSteps: effectiveMaxSteps,
        maxTurnTokens: rt.config.budget.maxTokensPerTurn,
        reasoningEffort: preparedRoute.decision.reasoningEffort,
        lane: preparedRoute.decision.lane,
        pricingOverrides: rt.config.pricing,
        pattern: selectedPattern,
        patternArgs,
        eventStream: routedStream,
        trace: tracer,
      });
      const newMsgs = messages.slice(checkpointLen);
      if (newMsgs[0]?.role === "user") {
        newMsgs[0] = { role: "user", content: effectivePrompt };
      }
      if (resumedSession) {
        appendTurnMessagesWithWindowTokens(
          resumedSession,
          newMsgs,
          turnRes.lastWindowTokens,
        );
      }
      await rt.hooks.runAfterTurn({
        steps: turnRes.steps,
        hadToolError: turnRes.hadToolError,
        newMessages: newMsgs,
        cwd: rt.config.cwd,
      });
      if (turnRes.finishReason === "workflow_failed") {
        process.exitCode = 1;
      } else if (turnRes.stopReason === "budget_exceeded") {
        process.exitCode = 2;
      }
      return null;
    }

    // 结构化 JSON / JSONL 或带 --max-cost 实时守卫的执行循环
    const startMs = performance.now();
    let ttftMs: number | null = null;
    let outputText = "";
    let steps = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedInputTokens = 0;
    let lastWindowTokens = 0;
    let estimatedCostUsd = 0;
    let cacheSavedUsd = 0;
    let stopReason: string | undefined;
    let finishReason: string | null = null;
    let costError: string | undefined;
    let hadToolError = false;

    for await (const event of routedStream) {
      if (format === "jsonl") {
        console.log(JSON.stringify(event));
      }

      switch (event.type) {
        case "text_delta":
          if (ttftMs === null) ttftMs = Math.round(performance.now() - startMs);
          outputText += event.text;
          if (format === "text") process.stdout.write(event.text);
          break;
        case "reasoning_delta":
          if (ttftMs === null) ttftMs = Math.round(performance.now() - startMs);
          break;
        case "step_start":
          steps = Math.max(steps, event.step);
          break;
        case "tool_call_end":
          if (event.result.isError) hadToolError = true;
          break;
        case "usage": {
          const cachedIn = event.usage.cachedInputTokens ?? 0;
          promptTokens += event.usage.promptTokens;
          completionTokens += event.usage.completionTokens;
          cachedInputTokens += cachedIn;
          lastWindowTokens =
            event.usage.promptTokens + event.usage.completionTokens;
          estimatedCostUsd += estimateTokenCostUsd(
            activeModel,
            event.usage.promptTokens,
            event.usage.completionTokens,
            rt.config.pricing,
            {
              cachedInputTokens: cachedIn,
              cacheCreationInputTokens: event.usage.cacheCreationInputTokens,
            },
          );
          if (cachedIn > 0) {
            cacheSavedUsd += estimateCacheSavingsUsd(
              activeModel,
              cachedIn,
              rt.config.pricing,
            );
          }
          if (args.maxCostUsd && estimatedCostUsd > args.maxCostUsd) {
            costError = `触发 --max-cost 预算上限 ($${estimatedCostUsd.toFixed(6)} > $${args.maxCostUsd})`;
            ac.abort();
          }
          break;
        }
        case "done":
          steps = event.steps;
          stopReason = event.stopReason;
          finishReason = event.finishReason;
          break;
      }
      if (costError) break;
    }

    const persistedNewMsgs = messages.slice(checkpointLen);
    if (persistedNewMsgs[0]?.role === "user") {
      persistedNewMsgs[0] = { role: "user", content: effectivePrompt };
    }
    if (resumedSession) {
      appendTurnMessagesWithWindowTokens(
        resumedSession,
        persistedNewMsgs,
        lastWindowTokens,
      );
    }
    await rt.hooks.runAfterTurn({
      steps,
      hadToolError,
      newMessages: persistedNewMsgs,
      cwd: rt.config.cwd,
    });

    const workflowFailed = finishReason === "workflow_failed";
    const budgetExceeded = stopReason === "budget_exceeded";
    const finalError =
      costError ??
      (workflowFailed
        ? "确定性工作流执行未通过（节点或门禁失败）"
        : budgetExceeded
          ? "单轮 Token 预算已达上限"
          : undefined);

    const durationMs = Math.round(performance.now() - startMs);
    const result: HeadlessJsonResult = {
      ok: !finalError,
      output: outputText.trim(),
      ...(resumedSession ? { sessionId: resumedSession.sessionId } : {}),
      model: activeModel,
      lane: activeLane,
      pattern: selectedPattern?.name ?? "react",
      steps,
      durationMs,
      ttftMs,
      usage: {
        promptTokens,
        completionTokens,
        cachedInputTokens,
        totalTokens: promptTokens + completionTokens,
      },
      estimatedCostUsd: Math.round(estimatedCostUsd * 1_000_000) / 1_000_000,
      cacheSavedUsd: Math.round(cacheSavedUsd * 1_000_000) / 1_000_000,
      ...(stopReason ? { stopReason } : {}),
      ...(finalError ? { error: finalError } : {}),
    };

    if (format === "json") {
      console.log(JSON.stringify(result, null, 2));
    } else if (format === "jsonl") {
      console.log(JSON.stringify({ type: "result", ...result }));
    } else {
      if (outputText && !outputText.endsWith("\n")) process.stdout.write("\n");
      if (finalError) console.error(`\n[执行中止] ${finalError}`);
    }

    if (costError || budgetExceeded) {
      process.exitCode = 2;
    } else if (workflowFailed) {
      process.exitCode = 1;
    }
    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const diagnosis = await analyzeErrorWithFastModel({
      error: err,
      stage: "headless",
      client: rt.client,
      fastModel: effectiveFastModel,
      llmConfigured: rt.config.llmConfigured,
      activeModel: effectiveMainModel,
      pattern: patternName,
      contextHint: effectivePrompt.slice(0, 120),
    });
    emitHeadlessError(format, msg, {
      model: effectiveMainModel,
      pattern: patternName,
      diagnosis,
    });
    process.exitCode = 1;
    return null;
  } finally {
    permissionHook?.clearTurnModeOverride();
    await rt.plugins.disposeAll();
  }
}
