import { completeText } from "../../llm/complete.ts";
import { resolveHealthyFastModel } from "../../llm/health.ts";
import { estimateTokenCostUsd } from "../../llm/pricing.ts";
import type { Message, ToolCall } from "../../llm/types.ts";
import { BUILTIN_SUBAGENT_PROFILES, type SubagentManager } from "../../subagent/runner.ts";
import { runShellCommand } from "../../tools/shell-exec.ts";
import { captureWorkspaceEvidence, runGoalVerifySuite } from "../goal-verifier.ts";
import { createHeadlessInteractionPort, type InteractionPort } from "../interaction.ts";
import { runAgentLoop } from "../loop.ts";
import type { PatternEvent, PatternRunContext } from "../patterns/types.ts";
import { evaluateGraphAssertions } from "./assertions.ts";
import {
  buildCompactSummary,
  saveGraphRef,
  type HandoffBrief,
} from "./contract.ts";
import type { GraphWaveContext } from "./engine.ts";
import {
  evaluateGraphCondition,
  interpolateGraphArgs,
  interpolateGraphTemplate,
} from "./expr.ts";
import { executeFanoutTasks } from "./fanout.ts";
import { buildIdempotentReplayStep } from "./idempotency.ts";
import { acquireWorkspaceIsolation } from "./isolation.ts";
import { buildScopedLoopTools, validateNodeOutputSchema } from "./loop-helpers.ts";
import type { GraphFnRegistry } from "./reducers.ts";
import { extractJsonFromText } from "./schema.ts";
import type {
  GraphArtifactItem,
  GraphEvidenceItem,
  GraphNodeDef,
  GraphNodeExecutionOutcome,
  GraphNodeKind,
  GraphState,
} from "./types.ts";

export interface GraphExecutionDeps {
  patternCtx: PatternRunContext;
  fns: GraphFnRegistry;
  interaction?: InteractionPort;
  /** 可选：接入 SubagentManager 统一解析自定义与外部 CLI 子代理 */
  subagentManager?: SubagentManager;
}

type NodeKindHandler = (
  node: GraphNodeDef,
  state: GraphState,
  wave: GraphWaveContext,
  attempt: number,
  deps: GraphExecutionDeps,
) => Promise<GraphNodeExecutionOutcome>;

async function runShellCapture(
  command: string,
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = 60_000,
): Promise<{ ok: boolean; output: string }> {
  const execRes = await runShellCommand(command, { cwd, timeoutMs, signal });
  const combined = [execRes.stdout.trim(), execRes.stderr.trim()]
    .filter(Boolean)
    .join("\n");
  const clipped =
    combined.length > 4000
      ? `${combined.slice(0, 1800)}\n...[已截断]...\n${combined.slice(-1800)}`
      : combined || "(无输出)";
  const ok = !execRes.timedOut && !execRes.aborted && execRes.exitCode === 0;
  const output = execRes.timedOut
    ? `[超时 ${timeoutMs}ms]\n${clipped}`
    : execRes.aborted
      ? `[已中止]\n${clipped}`
      : clipped;
  return { ok, output };
}

const executeToolNode: NodeKindHandler = async (node, state, wave, attempt, deps) => {
  const events: PatternEvent[] = [];
  if (!node.tool) {
    return {
      nodeId: node.id,
      events,
      update: {
        stepResult: { id: node.id, ok: false, output: "缺少 tool 字段" },
        errors: [
          { nodeId: node.id, attempt, message: "缺少 tool 字段", recoverable: false },
        ],
      },
    };
  }
  const replayStep = buildIdempotentReplayStep(
    node,
    state,
    wave.runId ?? "run",
    wave.waveIndex,
    wave.idempotencyLog,
  );
  if (replayStep) {
    return { nodeId: node.id, events, update: { phase: node.id, stepResult: replayStep } };
  }
  const renderedArgs = node.args ? interpolateGraphArgs(node.args, state) : {};
  const call: ToolCall = {
    id: `wf_${node.id}_${attempt}`,
    name: node.tool,
    arguments: JSON.stringify(renderedArgs),
  };
  events.push({ type: "tool_call_start", call });
  const t0 = performance.now();
  const res = await deps.patternCtx.tools.execute(call.name, call.arguments, {
    cwd: state.cwd,
    signal: deps.patternCtx.signal,
  });
  const durationMs = Math.round(performance.now() - t0);
  events.push({ type: "tool_call_end", call, result: res, durationMs });
  return {
    nodeId: node.id,
    events,
    update: {
      phase: node.id,
      stepResult: { id: node.id, ok: !res.isError, output: res.output },
      evidence: [
        { source: node.id, ok: !res.isError, summary: res.output.slice(0, 300) },
      ],
      errors: res.isError
        ? [{ nodeId: node.id, attempt, message: res.output.slice(0, 300), recoverable: true }]
        : undefined,
      usedStepsDelta: 1,
    },
  };
};

const executeShellNode: NodeKindHandler = async (node, state, _wave, attempt, deps) => {
  const events: PatternEvent[] = [];
  const cmd = interpolateGraphTemplate(node.command ?? "", state);
  const call: ToolCall = {
    id: `wf_${node.id}_${attempt}`,
    name: "workflow:shell",
    arguments: JSON.stringify({ command: cmd }),
  };
  events.push({ type: "tool_call_start", call });
  const t0 = performance.now();
  const res = await runShellCapture(cmd, state.cwd, deps.patternCtx.signal, node.timeoutMs);
  const durationMs = Math.round(performance.now() - t0);
  events.push({
    type: "tool_call_end",
    call,
    result: { output: res.output, isError: !res.ok },
    durationMs,
  });
  return {
    nodeId: node.id,
    events,
    update: {
      phase: node.id,
      stepResult: { id: node.id, ok: res.ok, output: res.output },
      evidence: [
        { source: node.id, ok: res.ok, summary: res.output.slice(0, 300) },
      ],
      errors: !res.ok
        ? [{ nodeId: node.id, attempt, message: res.output.slice(0, 300), recoverable: true }]
        : undefined,
      usedStepsDelta: 1,
    },
  };
};

const executeGateNode: NodeKindHandler = async (node, state, _wave, attempt) => {
  const passed = node.prompt ? evaluateGraphCondition(node.prompt, state) : true;
  const output = passed ? "门禁通过" : `门禁未通过: ${node.prompt ?? ""}`;
  return {
    nodeId: node.id,
    events: [],
    update: {
      phase: node.id,
      stepResult: { id: node.id, ok: passed, output },
      evidence: [{ source: node.id, ok: passed, summary: output }],
      errors: !passed
        ? [{ nodeId: node.id, attempt, message: output, recoverable: true }]
        : undefined,
    },
  };
};

const executeFnNode: NodeKindHandler = async (node, state, _wave, attempt, deps) => {
  const fnName = node.fn ?? "";
  const handler = deps.fns.get(fnName);
  if (!handler) {
    const msg = `未找到纯代码函数节点处理器: "${fnName}"`;
    return {
      nodeId: node.id,
      events: [],
      update: {
        phase: node.id,
        stepResult: { id: node.id, ok: false, output: msg },
        errors: [{ nodeId: node.id, attempt, message: msg, recoverable: false }],
      },
    };
  }
  try {
    const res = await handler(state, node.fnArgs ?? {});
    const ok = res.ok !== false;
    return {
      nodeId: node.id,
      events: [],
      update: {
        ...res,
        phase: res.phase ?? node.id,
        stepResult: { id: node.id, ok, output: res.output },
      },
    };
  } catch (err) {
    const msg = `fn 节点 [${fnName}] 异常: ${err instanceof Error ? err.message : String(err)}`;
    return {
      nodeId: node.id,
      events: [],
      update: {
        phase: node.id,
        stepResult: { id: node.id, ok: false, output: msg },
        errors: [{ nodeId: node.id, attempt, message: msg, recoverable: false }],
      },
    };
  }
};

const executeLlmNode: NodeKindHandler = async (node, state, _wave, attempt, deps) => {
  const events: PatternEvent[] = [];
  const ctx = deps.patternCtx;
  const renderedPrompt = interpolateGraphTemplate(node.prompt ?? "", state);
  const targetModel =
    node.model === "fast"
      ? resolveHealthyFastModel(ctx.client, ctx.fastModel, ctx.model)
      : node.model && node.model !== "brain"
        ? node.model
        : ctx.model;
  try {
    const llmRes = await completeText({
      client: ctx.client,
      model: targetModel,
      prompt: renderedPrompt,
      temperature: 0.2,
      signal: ctx.signal,
    });
    let usedUsdDelta = 0;
    if (llmRes.usage) {
      events.push({ type: "usage", usage: llmRes.usage });
      usedUsdDelta = estimateTokenCostUsd(
        targetModel,
        llmRes.usage.promptTokens,
        llmRes.usage.completionTokens,
        undefined,
        {
          cachedInputTokens: llmRes.usage.cachedInputTokens,
          cacheCreationInputTokens: llmRes.usage.cacheCreationInputTokens,
        },
      );
    }
    events.push({ type: "text_delta", text: `${llmRes.text}\n` });
    return {
      nodeId: node.id,
      events,
      update: {
        phase: node.id,
        stepResult: { id: node.id, ok: true, output: llmRes.text },
        evidence: [{ source: node.id, ok: true, summary: llmRes.text.slice(0, 300) }],
        usedStepsDelta: 1,
        usedUsdDelta,
      },
    };
  } catch (err) {
    const aborted = Boolean(ctx.signal?.aborted);
    const errMsg = aborted
      ? "[已中止] LLM 节点被用户中断"
      : `LLM 节点失败: ${err instanceof Error ? err.message : String(err)}`;
    return {
      nodeId: node.id,
      events,
      update: {
        phase: node.id,
        stepResult: { id: node.id, ok: false, output: errMsg },
        errors: [{ nodeId: node.id, attempt, message: errMsg, recoverable: !aborted }],
        usedStepsDelta: 1,
      },
    };
  }
};

const executeLoopNode: NodeKindHandler = async (node, state, wave, attempt, deps) => {
  const events: PatternEvent[] = [];
  const ctx = deps.patternCtx;
  const effectiveSignal = wave.signal ?? ctx.signal;
  const loopCfg = node.loop ?? {};
  const profile = loopCfg.profile
    ? (deps.subagentManager?.get(loopCfg.profile) ??
        BUILTIN_SUBAGENT_PROFILES.find((p) => p.name === loopCfg.profile))
    : undefined;

  const lease = await acquireWorkspaceIsolation(node, state.cwd, wave);
  const isReadOnly =
    node.mutates !== true ||
    lease.mode === "readonly" ||
    profile?.readOnly === true;
  const allowedTools = loopCfg.allowedTools ?? profile?.tools;
  const scopedTools = buildScopedLoopTools(
    ctx.tools,
    node.id,
    allowedTools,
    isReadOnly,
  );

  const rawPrompt = loopCfg.prompt ?? node.prompt ?? state.input;
  const renderedPrompt = interpolateGraphTemplate(rawPrompt, state);
  const schemaPromptSuffix = node.outputSchema
    ? `\n\n必须输出合法 JSON 并严格满足以下 Schema：\n\`\`\`json\n${JSON.stringify(node.outputSchema, null, 2)}\n\`\`\``
    : "";
  const sysPrompt =
    profile?.systemPrompt ??
    `你是 Graph 节点 [${node.id}] 的局部执行 Agent，请聚焦本节点任务并输出简明客观的结果。`;

  const messages: Message[] = [
    { role: "system", content: sysPrompt },
    { role: "user", content: `${renderedPrompt}${schemaPromptSuffix}` },
  ];

  const targetModel =
    loopCfg.model === "fast" || profile?.model === "fast"
      ? resolveHealthyFastModel(ctx.client, ctx.fastModel, ctx.model)
      : loopCfg.model && loopCfg.model !== "brain"
        ? loopCfg.model
        : ctx.model;

  let textOut = "";
  let usedSteps = 0;
  let usedUsdDelta = 0;
  let hadToolError = false;

  const runOnce = async (): Promise<string> => {
    let roundText = "";
    for await (const ev of runAgentLoop({
      ...ctx,
      purpose: "subagent",
      signal: effectiveSignal,
      cwd: lease.workingCwd,
      model: targetModel,
      tools: scopedTools,
      messages,
      maxSteps: loopCfg.maxSteps ?? profile?.maxSteps ?? 8,
    })) {
      if (ev.type === "done") {
        usedSteps += ev.steps;
        continue;
      }
      if (ev.type === "usage") {
        usedUsdDelta += estimateTokenCostUsd(
          targetModel,
          ev.usage.promptTokens,
          ev.usage.completionTokens,
          undefined,
          {
            cachedInputTokens: ev.usage.cachedInputTokens,
            cacheCreationInputTokens: ev.usage.cacheCreationInputTokens,
          },
        );
      }
      if (ev.type === "text_delta") {
        roundText += ev.text;
      }
      if (ev.type === "tool_call_end" && ev.result.isError) {
        hadToolError = true;
      }
      events.push(ev);
    }
    return roundText;
  };

  try {
    textOut = await runOnce();
  } catch (err) {
    const errMsg = `局部 Loop 节点 [${node.id}] 异常: ${err instanceof Error ? err.message : String(err)}`;
    await lease.finalize();
    return {
      nodeId: node.id,
      events,
      update: {
        phase: node.id,
        stepResult: { id: node.id, ok: false, output: errMsg },
        errors: [{ nodeId: node.id, attempt, message: errMsg, recoverable: true }],
        usedStepsDelta: Math.max(1, usedSteps),
      },
    };
  }

  let schemaValid: boolean | undefined;
  let structuredData: Record<string, unknown> | undefined;
  let schemaErrors: string[] = [];

  if (node.outputSchema && !effectiveSignal?.aborted) {
    const maxRepairs = Math.max(0, node.schemaRetries ?? 1);
    for (let repairIdx = 0; repairIdx <= maxRepairs; repairIdx++) {
      const checked = validateNodeOutputSchema(textOut, node.outputSchema);
      schemaValid = checked.valid;
      structuredData = checked.data;
      schemaErrors = checked.errors;
      if (checked.valid || repairIdx >= maxRepairs || effectiveSignal?.aborted) {
        break;
      }
      if (messages[messages.length - 1]?.role !== "assistant") {
        messages.push({ role: "assistant", content: textOut });
      }
      messages.push({
        role: "user",
        content: `你的上一次输出未通过 JSON Schema 校验，请仅输出修正后的合法 JSON：\n${checked.errors.map((e) => `- ${e}`).join("\n")}`,
      });
      try {
        textOut = await runOnce();
      } catch {
        break;
      }
    }
  }

  const finalized = await lease.finalize();
  const artifacts: GraphArtifactItem[] = [...finalized.artifacts];
  const combinedOut = [textOut.trim(), finalized.summary].filter(Boolean).join("\n\n");
  const ok =
    !effectiveSignal?.aborted &&
    !(hadToolError && !textOut.trim()) &&
    schemaValid !== false;

  const compactSummary = buildCompactSummary(
    schemaValid === false
      ? `Schema 校验失败: ${schemaErrors.join("; ")}`
      : combinedOut || "(局部 Loop 已完成)",
  );
  const refId = wave.runId
    ? saveGraphRef(state.cwd, wave.runId, {
        source: node.id,
        ok,
        summary: compactSummary,
        fullOutput: combinedOut || "(局部 Loop 已完成)",
        structuredData,
        schemaValid,
        schemaErrors: schemaErrors.length > 0 ? schemaErrors : undefined,
        metadata: { isolation: lease.mode, readOnly: isReadOnly, usedSteps },
      })
    : undefined;

  return {
    nodeId: node.id,
    events,
    update: {
      phase: node.id,
      stepResult: {
        id: node.id,
        ok,
        output: combinedOut || "(局部 Loop 已完成)",
        data: structuredData,
      },
      evidence: [
        {
          source: node.id,
          ok,
          summary: compactSummary,
          refId,
          structuredData,
          schemaValid,
          data: { isolation: lease.mode, readOnly: isReadOnly, usedSteps },
        },
      ],
      artifacts: artifacts.length > 0 ? artifacts : undefined,
      errors: !ok
        ? [
            {
              nodeId: node.id,
              attempt,
              message: (schemaValid === false ? `Schema 校验失败: ${schemaErrors.join("; ")}` : combinedOut).slice(0, 300),
              recoverable: true,
            },
          ]
        : undefined,
      usedStepsDelta: Math.max(1, usedSteps),
      usedUsdDelta,
    },
  };
};

const executeFanoutNode: NodeKindHandler = async (node, state, wave, attempt, deps) => {
  const cfg = node.fanout ?? {};
  const ctx = deps.patternCtx;
  const effectiveSignal = wave.signal ?? ctx.signal;
  const runId = wave.runId ?? `fanout_${Date.now().toString(36)}`;

  let tasks: HandoffBrief[] = cfg.tasks ? [...cfg.tasks] : [];
  if (tasks.length === 0 && cfg.sourceExpr) {
    const rawText = interpolateGraphTemplate(`{{${cfg.sourceExpr}}}`, state);
    const extracted = extractJsonFromText(rawText);
    if (extracted.ok) {
      const val = extracted.value;
      if (Array.isArray(val)) {
        tasks = val as HandoffBrief[];
      } else if (val && typeof val === "object" && Array.isArray((val as Record<string, unknown>).tasks)) {
        tasks = (val as { tasks: HandoffBrief[] }).tasks;
      }
    }
  }

  const maxConcurrency = cfg.maxConcurrency ?? wave.maxConcurrency ?? 3;
  const defaultProfile = cfg.profile ?? "researcher";
  const defaultReadOnly = cfg.readOnly !== false;

  const fanoutRes = await executeFanoutTasks({
    cwd: state.cwd,
    runId,
    nodeId: node.id,
    tasks,
    maxConcurrency,
    maxTasks: cfg.maxTasks,
    defaultSchema: cfg.outputSchema ?? node.outputSchema,
    signal: effectiveSignal,
    runTask: async (brief, renderedPrompt, taskSignal) => {
      const profileName = brief.profile ?? defaultProfile;
      const profile =
        deps.subagentManager?.get(profileName) ??
        BUILTIN_SUBAGENT_PROFILES.find((p) => p.name === profileName);
      const readOnly = brief.readOnly ?? defaultReadOnly;
      const scopedTools = buildScopedLoopTools(
        ctx.tools,
        `${node.id}:${brief.taskId}`,
        profile?.tools,
        readOnly,
      );
      const targetModel =
        profile?.model === "fast"
          ? resolveHealthyFastModel(ctx.client, ctx.fastModel, ctx.model)
          : ctx.model;

      const taskLease = !readOnly
        ? await acquireWorkspaceIsolation({ ...node, id: `${node.id}_${brief.taskId}`, mutates: true }, state.cwd, wave)
        : null;
      let outText = "";
      let steps = 0;
      let usd = 0;
      try {
        for await (const ev of runAgentLoop({
          ...ctx,
          purpose: "subagent",
          signal: taskSignal,
          cwd: taskLease?.workingCwd ?? state.cwd,
          model: targetModel,
          tools: scopedTools,
          messages: [
            {
              role: "system",
              content:
                profile?.systemPrompt ??
                `你是动态扇出子代理 [${brief.taskId}]，请严格遵循任务简报返回客观结论。`,
            },
            { role: "user", content: renderedPrompt },
          ],
          maxSteps: brief.budgetSlice?.maxSteps ?? profile?.maxSteps ?? 6,
        })) {
          if (ev.type === "done") steps += ev.steps;
          if (ev.type === "text_delta") outText += ev.text;
          if (ev.type === "usage") {
            usd += estimateTokenCostUsd(
              targetModel,
              ev.usage.promptTokens,
              ev.usage.completionTokens,
            );
          }
        }
        return { ok: !taskSignal?.aborted, output: outText.trim(), steps: Math.max(1, steps), usd };
      } catch (err) {
        return {
          ok: false,
          output: `子任务 [${brief.taskId}] 异常: ${err instanceof Error ? err.message : String(err)}`,
          steps: Math.max(1, steps),
          usd,
        };
      } finally {
        if (taskLease) await taskLease.finalize();
      }
    },
  });

  const channel = cfg.outputChannel ?? `${node.id}_digests`;
  const summaryLines = fanoutRes.digests.map(
    (d) => `${d.ok ? "✓" : "✗"} [${d.source}] (ref=${d.refId}): ${d.summary}`,
  );
  const output =
    fanoutRes.errors.length > 0 && summaryLines.length === 0
      ? fanoutRes.errors.join("\n")
      : summaryLines.join("\n") || "动态扇出无产出";

  return {
    nodeId: node.id,
    events: [],
    update: {
      phase: node.id,
      stepResult: { id: node.id, ok: fanoutRes.ok, output, data: fanoutRes.digests },
      data: { [channel]: fanoutRes.digests },
      evidence: fanoutRes.digests.map((d) => ({
        source: d.source,
        ok: d.ok,
        summary: d.summary,
        refId: d.refId,
        structuredData: d.structuredData,
        schemaValid: d.schemaValid,
      })),
      errors: !fanoutRes.ok
        ? [{ nodeId: node.id, attempt, message: fanoutRes.errors.join("; ").slice(0, 400), recoverable: true }]
        : undefined,
      usedStepsDelta: Math.max(1, fanoutRes.usedStepsDelta),
      usedUsdDelta: fanoutRes.usedUsdDelta,
    },
  };
};

const executeVerifyNode: NodeKindHandler = async (node, state, wave, attempt, deps) => {
  const verifyCfg = node.verify ?? { commands: [] };
  const commands = (verifyCfg.commands ?? []).map((c) => interpolateGraphTemplate(c, state));
  const suite =
    commands.length > 0
      ? await runGoalVerifySuite({
          commands,
          cwd: state.cwd,
          signal: wave.signal ?? deps.patternCtx.signal,
          timeoutMs: verifyCfg.timeoutMs ?? 120_000,
          runner: async (cmd, cwd, signal, timeoutMs) => {
            const execRes = await runShellCommand(cmd, { cwd, signal, timeoutMs });
            const output = [execRes.stdout.trim(), execRes.stderr.trim()]
              .filter(Boolean)
              .join("\n");
            return {
              ok: !execRes.timedOut && !execRes.aborted && execRes.exitCode === 0,
              exitCode: execRes.exitCode ?? (execRes.timedOut ? 124 : 1),
              output: output || "(无输出)",
            };
          },
        })
      : { ok: true, results: [], combinedFailureOutput: "" };

  const wsEvidence =
    commands.length > 0 && verifyCfg.detectTampering !== false
      ? captureWorkspaceEvidence(state.cwd)
      : undefined;
  const tamperWarnings = wsEvidence?.tamperWarnings ?? [];

  const assertionEval =
    verifyCfg.assertions && verifyCfg.assertions.length > 0
      ? evaluateGraphAssertions(verifyCfg.assertions, state)
      : { ok: true, results: [] };

  const ok = suite.ok && tamperWarnings.length === 0 && assertionEval.ok;

  const summaryParts: string[] = [];
  for (const r of suite.results) {
    summaryParts.push(
      `${r.ok ? "✓" : "✗"} \`${r.command}\` (exit=${r.exitCode}, ${r.durationMs}ms)`,
    );
  }
  for (const a of assertionEval.results) {
    summaryParts.push(`${a.ok ? "✓" : "✗"} [断言:${a.name}] ${a.detail}`);
  }
  if (tamperWarnings.length > 0) {
    summaryParts.push(`⚠ 防作弊告警:\n${tamperWarnings.map((w) => `- ${w}`).join("\n")}`);
  }
  if (!suite.ok && suite.combinedFailureOutput) {
    summaryParts.push(suite.combinedFailureOutput.slice(0, 1500));
  }

  const output = summaryParts.join("\n") || "验证通过（无待执行命令或断言）";
  const evidence: GraphEvidenceItem[] = [
    {
      source: node.id,
      ok,
      summary: output.slice(0, 400),
      data: {
        commands: suite.results.map((r) => ({
          command: r.command,
          ok: r.ok,
          exitCode: r.exitCode,
          testCounts: r.testCounts,
        })),
        assertions: assertionEval.results,
        tamperWarnings,
      },
    },
  ];

  return {
    nodeId: node.id,
    events: [],
    update: {
      phase: node.id,
      stepResult: { id: node.id, ok, output },
      evidence,
      errors: !ok
        ? [{ nodeId: node.id, attempt, message: output.slice(0, 400), recoverable: true }]
        : undefined,
      usedStepsDelta: 1,
    },
  };
};

const executeHumanNode: NodeKindHandler = async (node, state, _wave, _attempt, deps) => {
  const cfg = node.human ?? { question: node.prompt ?? "请确认是否继续" };
  const question = interpolateGraphTemplate(cfg.question, state);

  // 若通过 `/workflow resume <runId> --choice "..."` 预先注入了人工决策，直接消费放行
  if (
    state.human.pendingNodeId === node.id &&
    (state.human.choice !== undefined || state.human.approved !== undefined)
  ) {
    const decisionText =
      state.human.choice ?? (state.human.approved ? "approved" : "rejected");
    return {
      nodeId: node.id,
      events: [],
      update: {
        phase: node.id,
        stepResult: {
          id: node.id,
          ok: state.human.approved !== false,
          output: `人工决策已恢复: ${decisionText}`,
        },
        human: { pendingNodeId: undefined },
      },
    };
  }

  const port =
    deps.interaction ??
    deps.patternCtx.interaction ??
    createHeadlessInteractionPort({ defaultConfirm: cfg.defaultApproved ?? false });

  if (port.mode === "headless" && cfg.pauseOnHeadless !== false) {
    return {
      nodeId: node.id,
      events: [],
      update: {
        phase: node.id,
        stepResult: {
          id: node.id,
          ok: true,
          output: `等待人工介入: ${question}`,
        },
        human: {
          pendingNodeId: node.id,
          question,
          options: cfg.options,
        },
        pauseForHuman: true,
      },
    };
  }

  if (cfg.options && cfg.options.length > 0) {
    const res = await port.choose({
      question,
      options: cfg.options.map((label) => ({ label })),
      allowCustom: cfg.allowCustom !== false,
    });
    if (res.cancelled) {
      return {
        nodeId: node.id,
        events: [],
        update: {
          phase: node.id,
          stepResult: { id: node.id, ok: false, output: "人工介入已取消" },
          human: { pendingNodeId: node.id, question, options: cfg.options, approved: false },
          pauseForHuman: true,
        },
      };
    }
    const choice = res.selected[0] ?? "";
    return {
      nodeId: node.id,
      events: [],
      update: {
        phase: node.id,
        stepResult: { id: node.id, ok: true, output: `人工选择: ${choice}` },
        human: {
          pendingNodeId: undefined,
          question,
          options: cfg.options,
          choice,
          approved: true,
        },
      },
    };
  }

  const approved = await port.confirm({
    title: question,
    defaultValue: cfg.defaultApproved ?? false,
  });
  return {
    nodeId: node.id,
    events: [],
    update: {
      phase: node.id,
      stepResult: {
        id: node.id,
        ok: approved,
        output: approved ? "人工已批准继续" : "人工拒绝继续",
      },
      human: {
        pendingNodeId: undefined,
        question,
        choice: approved ? "approved" : "rejected",
        approved,
      },
    },
  };
};

/**
 * 表驱动节点执行器注册表（零 if/else 链，支持插件动态扩展节点类型）
 */
const BUILTIN_NODE_HANDLERS: Record<GraphNodeKind, NodeKindHandler> = {
  tool: executeToolNode,
  shell: executeShellNode,
  gate: executeGateNode,
  fn: executeFnNode,
  llm: executeLlmNode,
  loop: executeLoopNode,
  fanout: executeFanoutNode,
  verify: executeVerifyNode,
  human: executeHumanNode,
};

export function createGraphNodeExecutor(
  deps: GraphExecutionDeps,
): (
  node: GraphNodeDef,
  state: GraphState,
  wave: GraphWaveContext,
  attempt: number,
) => Promise<GraphNodeExecutionOutcome> {
  return async (node, state, wave, attempt) => {
    const handler = BUILTIN_NODE_HANDLERS[node.kind];
    return handler(node, state, wave, attempt, deps);
  };
}
