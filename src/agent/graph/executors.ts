import { completeText } from "../../llm/complete.ts";
import { resolveHealthyFastModel } from "../../llm/health.ts";
import { estimateTokenCostUsd } from "../../llm/pricing.ts";
import type { Message, ToolCall } from "../../llm/types.ts";
import { BUILTIN_SUBAGENT_PROFILES } from "../../subagent/runner.ts";
import { runShellCommand } from "../../tools/shell-exec.ts";
import { captureWorkspaceEvidence, runGoalVerifySuite } from "../goal-verifier.ts";
import { createHeadlessInteractionPort, type InteractionPort } from "../interaction.ts";
import { runAgentLoop } from "../loop.ts";
import type { PatternEvent, PatternRunContext } from "../patterns/types.ts";
import type { GraphWaveContext } from "./engine.ts";
import {
  evaluateGraphCondition,
  interpolateGraphArgs,
  interpolateGraphTemplate,
} from "./expr.ts";
import { acquireWorkspaceIsolation } from "./isolation.ts";
import type { GraphFnRegistry } from "./reducers.ts";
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

const executeToolNode: NodeKindHandler = async (node, state, _wave, attempt, deps) => {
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
  const loopCfg = node.loop ?? {};
  const profile = loopCfg.profile
    ? BUILTIN_SUBAGENT_PROFILES.find((p) => p.name === loopCfg.profile)
    : undefined;

  const lease = await acquireWorkspaceIsolation(node, state.cwd, wave);
  const allowedTools = loopCfg.allowedTools ?? profile?.tools;
  // 局部 Loop 节点始终剔除 run_workflow/run_goal 防止递归套娃
  const baseScoped = ctx.tools.filter(
    (t) =>
      t.definition.name !== "run_workflow" && t.definition.name !== "run_goal",
  );
  const scopedTools =
    allowedTools && allowedTools.length > 0
      ? baseScoped.filter((t) => allowedTools.includes(t.definition.name))
      : baseScoped;

  const rawPrompt = loopCfg.prompt ?? node.prompt ?? state.input;
  const renderedPrompt = interpolateGraphTemplate(rawPrompt, state);
  const sysPrompt =
    profile?.systemPrompt ??
    `你是 Graph 节点 [${node.id}] 的局部执行 Agent，请聚焦本节点任务并输出简明客观的结果。`;

  const messages: Message[] = [
    { role: "system", content: sysPrompt },
    { role: "user", content: renderedPrompt },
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

  try {
    for await (const ev of runAgentLoop({
      ...ctx,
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
        textOut += ev.text;
      }
      if (ev.type === "tool_call_end" && ev.result.isError) {
        hadToolError = true;
      }
      events.push(ev);
    }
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

  const finalized = await lease.finalize();
  const artifacts: GraphArtifactItem[] = [...finalized.artifacts];
  const combinedOut = [textOut.trim(), finalized.summary].filter(Boolean).join("\n\n");
  const ok = !ctx.signal?.aborted && !(hadToolError && !textOut.trim());

  return {
    nodeId: node.id,
    events,
    update: {
      phase: node.id,
      stepResult: { id: node.id, ok, output: combinedOut || "(局部 Loop 已完成)" },
      evidence: [
        {
          source: node.id,
          ok,
          summary: (combinedOut || "(已完成)").slice(0, 300),
          data: { isolation: lease.mode, usedSteps },
        },
      ],
      artifacts: artifacts.length > 0 ? artifacts : undefined,
      errors: !ok
        ? [{ nodeId: node.id, attempt, message: combinedOut.slice(0, 300), recoverable: true }]
        : undefined,
      usedStepsDelta: Math.max(1, usedSteps),
      usedUsdDelta,
    },
  };
};

const executeVerifyNode: NodeKindHandler = async (node, state, _wave, attempt, deps) => {
  const verifyCfg = node.verify ?? { commands: [] };
  const commands = verifyCfg.commands.map((c) => interpolateGraphTemplate(c, state));
  const suite = await runGoalVerifySuite({
    commands,
    cwd: state.cwd,
    signal: deps.patternCtx.signal,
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
  });
  const wsEvidence =
    verifyCfg.detectTampering !== false
      ? captureWorkspaceEvidence(state.cwd)
      : undefined;
  const tamperWarnings = wsEvidence?.tamperWarnings ?? [];
  const ok = suite.ok && tamperWarnings.length === 0;

  const summaryParts: string[] = [];
  for (const r of suite.results) {
    summaryParts.push(
      `${r.ok ? "✓" : "✗"} \`${r.command}\` (exit=${r.exitCode}, ${r.durationMs}ms)`,
    );
  }
  if (tamperWarnings.length > 0) {
    summaryParts.push(`⚠ 防作弊告警:\n${tamperWarnings.map((w) => `- ${w}`).join("\n")}`);
  }
  if (!suite.ok && suite.combinedFailureOutput) {
    summaryParts.push(suite.combinedFailureOutput.slice(0, 1500));
  }

  const output = summaryParts.join("\n") || "验证通过（无待执行命令）";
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
