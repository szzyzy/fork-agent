import {
  DEFAULT_PROBE_TIMEOUT_MS,
  getProbePngBase64,
  normalizeModelProfileKey,
  ProbePipelineRegistry,
  runSingleProbeCall,
  safeParseJsonObject,
  type ModelProfile,
  type ModelProfileL0,
  type ModelProfileL1,
  type ModelProfileL2,
  type ModelProfileTelemetry,
  type ProbeDepth,
  type ProbeProgressEvent,
  type ProbeRunMode,
  type ProbeStep,
  type ProbeStepContext,
  type ProbeStepOutcome,
  type RunModelProbeOptions,
  type RunModelProbeResult,
  type ToolCallingCapability,
} from "./model-probe-core.ts";
import {
  probeL2EditPrecision,
  probeL2ErrorRecovery,
  probeL2ToolDiscipline,
} from "./model-probe-l2.ts";
import type {
  ImageAttachment,
  LLMClient,
  Message,
  ModelInfo,
  ToolDefinition,
} from "./types.ts";

export {
  getProbePngBase64,
  normalizeModelProfileKey,
  ProbePipelineRegistry,
  type ModelProfile,
  type ModelProfileL0,
  type ModelProfileL1,
  type ModelProfileL2,
  type ModelProfileTelemetry,
  type ProbeDepth,
  type ProbeProgressEvent,
  type ProbeRunMode,
  type ProbeStep,
  type ProbeStepContext,
  type ProbeStepOutcome,
  type RunModelProbeOptions,
  type RunModelProbeResult,
  type ToolCallingCapability,
};

const PROBE_TOOL_LOOKUP: ToolDefinition = {
  name: "lookup_file_meta",
  description: "Inspect metadata or line count of a workspace file.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative file path" },
      mode: { type: "string", enum: ["stat", "lines"] },
      limit: { type: "number", description: "Max lines to inspect" },
    },
    required: ["path", "mode", "limit"],
  },
};

const PROBE_TOOL_METRIC: ToolDefinition = {
  name: "read_metric",
  description: "Read current health metric for a named service.",
  parameters: {
    type: "object",
    properties: {
      service: { type: "string", description: "Service name" },
    },
    required: ["service"],
  },
};

const VISION_REFUSAL_RE =
  /(?:cannot\s+(?:view|see|process|read)\s+images?|don'?t\s+support\s+images?|no\s+vision|无法查看图片|不支持图片|看不到图片)/i;

const REASONING_REJECT_RE =
  /(?:reasoning_effort|unknown\s+parameter|unrecognized\s+request\s+argument|unsupported.*reasoning|invalid.*reasoning)/i;

async function probeL0Metadata(
  client: LLMClient,
  model: string,
  knownModels?: ModelInfo[],
): Promise<ModelProfileL0> {
  let list = knownModels ?? [];
  if (list.length === 0 && client.listModels) {
    try {
      list = await client.listModels();
    } catch {
      list = [];
    }
  }
  const targetKey = normalizeModelProfileKey(model);
  const exact =
    list.find((m) => m.id === model) ??
    list.find((m) => normalizeModelProfileKey(m.id) === targetKey);
  if (!exact) return {};
  return {
    ...(exact.contextWindow && exact.contextWindow > 1000
      ? { contextWindow: Math.round(exact.contextWindow) }
      : {}),
    ...(exact.reasoningLevels && exact.reasoningLevels.length > 0
      ? {
          reasoningLevels: [
            ...new Set(
              exact.reasoningLevels.map((l) => l.trim().toLowerCase()).filter(Boolean),
            ),
          ],
        }
      : {}),
    ...(exact.pricing ? { pricing: exact.pricing } : {}),
  };
}

async function probeToolCalling(
  client: LLMClient,
  model: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{
  ok: boolean;
  errorMessage?: string;
  capability: ToolCallingCapability;
  returnsUsage: boolean;
  supportsPromptCache: boolean;
  ttftMs?: number;
  tokens: number;
  note: string;
}> {
  const res = await runSingleProbeCall(
    client,
    {
      model,
      messages: [
        {
          role: "system",
          content: "You are a tool-calling assistant. Call the required tool immediately.",
        },
        {
          role: "user",
          content:
            'Call lookup_file_meta with path="README.md", mode="lines", limit=20.',
        },
      ],
      tools: [PROBE_TOOL_LOOKUP],
      temperature: 0,
      maxTokens: 256,
    },
    timeoutMs,
    signal,
  );

  const returnsUsage = res.totalTokens > 0;
  const supportsPromptCache = res.cachedInputTokens > 0;

  if (!res.ok) {
    return {
      ok: false,
      errorMessage: res.errorMessage,
      capability: "none",
      returnsUsage,
      supportsPromptCache,
      ttftMs: res.ttftMs,
      tokens: res.totalTokens,
      note: `请求失败: ${(res.errorMessage ?? "unknown").slice(0, 80)}`,
    };
  }

  const call = res.toolCalls.find((c) => c.name === "lookup_file_meta") ?? res.toolCalls[0];
  if (call) {
    const args = safeParseJsonObject(call.arguments);
    const validPath =
      typeof args?.path === "string" && args.path.toLowerCase().includes("readme");
    const validMode = args?.mode === "lines";
    const validLimit = typeof args?.limit === "number" && Number.isFinite(args.limit);
    if (call.name === "lookup_file_meta" && validPath && validMode && validLimit) {
      return {
        ok: true,
        capability: "native",
        returnsUsage,
        supportsPromptCache,
        ttftMs: res.ttftMs,
        tokens: res.totalTokens,
        note: "原生 tool_calls 且 Schema/类型完全合法",
      };
    }
    return {
      ok: true,
      capability: "loose",
      returnsUsage,
      supportsPromptCache,
      ttftMs: res.ttftMs,
      tokens: res.totalTokens,
      note: "触发了 tool_calls 但参数存在缺漏或类型偏差",
    };
  }

  const textLooksLikeToolJson =
    res.text.includes("lookup_file_meta") && res.text.includes("{");
  return {
    ok: true,
    capability: textLooksLikeToolJson ? "loose" : "none",
    returnsUsage,
    supportsPromptCache,
    ttftMs: res.ttftMs,
    tokens: res.totalTokens,
    note: textLooksLikeToolJson
      ? "未走原生 tool_calls，把调用 JSON 写进了正文"
      : "未触发工具调用",
  };
}

async function probeParallelTools(
  client: LLMClient,
  model: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; errorMessage?: string; parallel: boolean; tokens: number; note: string }> {
  const res = await runSingleProbeCall(
    client,
    {
      model,
      messages: [
        {
          role: "system",
          content: "Call tools in parallel when multiple independent lookups are requested.",
        },
        {
          role: "user",
          content:
            'Call read_metric in parallel in this single turn for BOTH service="auth" AND service="billing".',
        },
      ],
      tools: [PROBE_TOOL_METRIC],
      temperature: 0,
      maxTokens: 256,
    },
    timeoutMs,
    signal,
  );
  if (!res.ok) {
    return {
      ok: false,
      errorMessage: res.errorMessage,
      parallel: false,
      tokens: res.totalTokens,
      note: "探针请求失败",
    };
  }
  const parallel = res.toolCalls.length >= 2;
  return {
    ok: true,
    parallel,
    tokens: res.totalTokens,
    note: parallel
      ? `单轮并发返回 ${res.toolCalls.length} 个 tool_calls`
      : `单轮仅返回 ${res.toolCalls.length} 个调用（不支持或倾向串行）`,
  };
}

async function probeReasoning(
  client: LLMClient,
  model: string,
  l0: ModelProfileL0,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{
  ok: boolean;
  errorMessage?: string;
  supportsReasoning: boolean;
  canDisableReasoning: boolean;
  reasoningParamRejected: boolean;
  tokens: number;
  note: string;
}> {
  const basePrompt: Message[] = [
    { role: "user", content: "17 * 23 = ? Reply with the number only." },
  ];
  const base = await runSingleProbeCall(
    client,
    { model, messages: basePrompt, temperature: 0, maxTokens: 256 },
    timeoutMs,
    signal,
  );
  if (!base.ok) {
    return {
      ok: false,
      errorMessage: base.errorMessage,
      supportsReasoning: false,
      canDisableReasoning: true,
      reasoningParamRejected: false,
      tokens: base.totalTokens,
      note: `基础请求失败: ${(base.errorMessage ?? "unknown").slice(0, 60)}`,
    };
  }
  let tokens = base.totalTokens;
  const emittedByDefault = base.reasoningText.trim().length > 0;
  const declaredReasoning = (l0.reasoningLevels?.length ?? 0) > 0;

  if (emittedByDefault || declaredReasoning) {
    const offRes = await runSingleProbeCall(
      client,
      {
        model,
        messages: basePrompt,
        temperature: 0,
        maxTokens: 128,
        reasoningEffort: "none",
      },
      timeoutMs,
      signal,
    );
    tokens += offRes.totalTokens;
    if (!offRes.ok) {
      const rejected = REASONING_REJECT_RE.test(offRes.errorMessage ?? "");
      return {
        ok: true,
        supportsReasoning: true,
        canDisableReasoning: false,
        reasoningParamRejected: rejected,
        tokens,
        note: rejected
          ? "输出思考流，但网关拒收 reasoning_effort 参数"
          : "支持思考，但 reasoning_effort=none 不可用",
      };
    }
    const disabled = offRes.reasoningText.trim().length === 0;
    return {
      ok: true,
      supportsReasoning: true,
      canDisableReasoning: disabled,
      reasoningParamRejected: false,
      tokens,
      note: disabled
        ? "支持思考流，且 reasoning_effort=none 可关闭思考"
        : "支持思考流，但无法通过 none 彻底关闭思考",
    };
  }

  // 默认未吐思考流且 L0 未声明时，尝试一次 low 档确认是否可激活思考
  const lowRes = await runSingleProbeCall(
    client,
    {
      model,
      messages: basePrompt,
      temperature: 0,
      maxTokens: 256,
      reasoningEffort: "low",
    },
    timeoutMs,
    signal,
  );
  tokens += lowRes.totalTokens;
  if (!lowRes.ok) {
    const rejected = REASONING_REJECT_RE.test(lowRes.errorMessage ?? "");
    return {
      ok: true,
      supportsReasoning: false,
      canDisableReasoning: true,
      reasoningParamRejected: rejected,
      tokens,
      note: rejected ? "非思考模型（不接受 reasoning_effort 参数）" : "非思考模型",
    };
  }
  if (lowRes.reasoningText.trim().length > 0) {
    return {
      ok: true,
      supportsReasoning: true,
      canDisableReasoning: true,
      reasoningParamRejected: false,
      tokens,
      note: "按需思考模型（默认关闭，reasoning_effort=low 可触发思考流）",
    };
  }
  return {
    ok: true,
    supportsReasoning: false,
    canDisableReasoning: true,
    reasoningParamRejected: false,
    tokens,
    note: "非思考模型（无 reasoning_delta 输出）",
  };
}

function stripOuterJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i);
  return fenced ? fenced[1]!.trim() : trimmed;
}

async function probeStrictJson(
  client: LLMClient,
  model: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; errorMessage?: string; strictJson: boolean; tokens: number; note: string }> {
  const res = await runSingleProbeCall(
    client,
    {
      model,
      messages: [
        {
          role: "system",
          content:
            'Return ONLY a raw JSON object with no markdown fences or extra text: {"tier":"simple"|"complex","readonly":boolean,"count":number}',
        },
        {
          role: "user",
          content: 'Classify: "git status" with count=1.',
        },
      ],
      temperature: 0,
      maxTokens: 128,
    },
    timeoutMs,
    signal,
  );
  if (!res.ok) {
    return {
      ok: false,
      errorMessage: res.errorMessage,
      strictJson: false,
      tokens: res.totalTokens,
      note: "请求失败",
    };
  }
  const cleaned = stripOuterJsonFence(res.text);
  const parsed = safeParseJsonObject(cleaned);
  const valid =
    parsed !== null &&
    (parsed.tier === "simple" || parsed.tier === "complex") &&
    typeof parsed.readonly === "boolean" &&
    typeof parsed.count === "number";
  return {
    ok: true,
    strictJson: valid,
    tokens: res.totalTokens,
    note: valid
      ? "严格 JSON 输出稳定（适合小脑结构化任务）"
      : "输出含多余说明文本或字段/类型不合法",
  };
}

async function probeVision(
  client: LLMClient,
  model: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; errorMessage?: string; supportsVision: boolean; tokens: number; note: string }> {
  const img: ImageAttachment = {
    mimeType: "image/png",
    dataBase64: getProbePngBase64(),
    label: "probe-32x32.png",
  };
  const res = await runSingleProbeCall(
    client,
    {
      model,
      messages: [
        {
          role: "user",
          content: "What is the main color of this image? Reply in 1 word.",
          images: [img],
        },
      ],
      temperature: 0,
      maxTokens: 64,
    },
    timeoutMs,
    signal,
  );
  if (!res.ok) {
    return {
      ok: false,
      errorMessage: res.errorMessage,
      supportsVision: false,
      tokens: res.totalTokens,
      note: `不支持图片输入 (${(res.errorMessage ?? "").slice(0, 60)})`,
    };
  }
  const refused = VISION_REFUSAL_RE.test(res.text);
  const ok = !refused && res.text.trim().length > 0;
  return {
    ok: true,
    supportsVision: ok,
    tokens: res.totalTokens,
    note: ok ? "支持多模态图片输入" : "模型回复无法处理图片",
  };
}

/**
 * 构建内置 L1/L2 声明式探测管道（新增探测项只需 registry.register(step)）
 */
export function createDefaultProbePipelineRegistry(): ProbePipelineRegistry {
  const registry = new ProbePipelineRegistry();

  registry.register({
    id: "toolCalling",
    label: "工具调用能力",
    layer: "L1",
    async run(ctx) {
      const res = await probeToolCalling(ctx.client, ctx.model, ctx.timeoutMs, ctx.signal);
      ctx.l1.toolCalling = res.capability;
      ctx.l1.returnsUsage = res.returnsUsage;
      ctx.l1.supportsPromptCache = res.supportsPromptCache;
      ctx.setTtftMs(res.ttftMs);
      return { ok: res.ok, tokens: res.tokens, note: res.note, errorMessage: res.errorMessage };
    },
  });

  registry.register({
    id: "parallelTools",
    label: "并发工具调用",
    layer: "L1",
    async run(ctx) {
      const res = await probeParallelTools(ctx.client, ctx.model, ctx.timeoutMs, ctx.signal);
      ctx.l1.parallelTools = res.parallel;
      return { ok: res.ok, tokens: res.tokens, note: res.note, errorMessage: res.errorMessage };
    },
  });

  registry.register({
    id: "reasoning",
    label: "深度思考与关思考开关",
    layer: "L1",
    async run(ctx) {
      const res = await probeReasoning(ctx.client, ctx.model, ctx.l0, ctx.timeoutMs, ctx.signal);
      ctx.l1.supportsReasoning = res.supportsReasoning;
      ctx.l1.canDisableReasoning = res.canDisableReasoning;
      ctx.l1.reasoningParamRejected = res.reasoningParamRejected;
      return { ok: res.ok, tokens: res.tokens, note: res.note, errorMessage: res.errorMessage };
    },
  });

  registry.register({
    id: "strictJson",
    label: "严格 JSON 结构化输出",
    layer: "L1",
    async run(ctx) {
      const res = await probeStrictJson(ctx.client, ctx.model, ctx.timeoutMs, ctx.signal);
      ctx.l1.strictJson = res.strictJson;
      return { ok: res.ok, tokens: res.tokens, note: res.note, errorMessage: res.errorMessage };
    },
  });

  registry.register({
    id: "vision",
    label: "多模态视觉输入",
    layer: "L1",
    async run(ctx) {
      const res = await probeVision(ctx.client, ctx.model, ctx.timeoutMs, ctx.signal);
      ctx.l1.supportsVision = res.supportsVision;
      return { ok: res.ok, tokens: res.tokens, note: res.note, errorMessage: res.errorMessage };
    },
  });

  registry.register({
    id: "chatNoToolDiscipline",
    label: "纯问答不乱调工具纪律",
    layer: "L2",
    async run(ctx) {
      const res = await probeL2ToolDiscipline(ctx.client, ctx.model, ctx.timeoutMs, ctx.signal);
      ctx.l2.chatNoToolDiscipline = res.pass;
      return { ok: true, tokens: res.tokens, note: res.note };
    },
  });

  registry.register({
    id: "errorRecovery",
    label: "工具报错恢复能力",
    layer: "L2",
    async run(ctx) {
      const res = await probeL2ErrorRecovery(ctx.client, ctx.model, ctx.timeoutMs, ctx.signal);
      ctx.l2.errorRecovery = res.pass;
      return { ok: true, tokens: res.tokens, note: res.note };
    },
  });

  registry.register({
    id: "editPrecision",
    label: "精确代码编辑定位",
    layer: "L2",
    async run(ctx) {
      const res = await probeL2EditPrecision(ctx.client, ctx.model, ctx.timeoutMs, ctx.signal);
      ctx.l2.editPrecision = res.pass;
      return { ok: true, tokens: res.tokens, note: res.note };
    },
  });

  return registry;
}

export const defaultProbePipelineRegistry = createDefaultProbePipelineRegistry();

/**
 * 统一模型能力探测入口（零 UI 依赖，供 REPL / CLI / RPC 共用）：
 * - mode="fast": 执行 L0 元数据 + L1 硬能力并发探测；
 * - mode="deep": 执行 L0 + L1 + L2 Agent 实战行为探测；
 * - mode="deep-only": 仅补跑 L2（由调用方与已有 L1 档案合并）。
 */
export async function runModelProbe(
  options: RunModelProbeOptions,
): Promise<RunModelProbeResult> {
  const startedAt = performance.now();
  const mode: ProbeRunMode = options.mode ?? "fast";
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const emit = options.onProgress;
  const registry = options.registry ?? defaultProbePipelineRegistry;
  const probeNotes: Record<string, string> = {};
  let totalTokens = 0;

  emit?.({ probeId: "l0", label: "读取网关元数据", layer: "L0", status: "start" });
  const l0 = await probeL0Metadata(options.client, options.model, options.knownModels);
  emit?.({
    probeId: "l0",
    label: "读取网关元数据",
    layer: "L0",
    status: "pass",
    detail: l0.contextWindow ? `ctx=${Math.round(l0.contextWindow / 1000)}k` : "无额外声明",
  });

  const l1: ModelProfileL1 = {
    toolCalling: "none",
    parallelTools: false,
    supportsReasoning: false,
    canDisableReasoning: true,
    reasoningParamRejected: false,
    strictJson: false,
    supportsVision: false,
    returnsUsage: false,
    supportsPromptCache: false,
  };
  const l2Draft: ModelProfileL2 = {
    chatNoToolDiscipline: false,
    errorRecovery: false,
    editPrecision: false,
  };
  let ttftMs: number | undefined;

  const stepCtx: ProbeStepContext = {
    client: options.client,
    model: options.model,
    l0,
    l1,
    l2: l2Draft,
    timeoutMs,
    signal: options.signal,
    probeNotes,
    setTtftMs: (ms) => {
      ttftMs = ms;
    },
  };
  const layerOpts = {
    onlyIds: options.onlyProbes,
    skipIds: options.skipProbes,
    maxConcurrency: options.maxConcurrency,
  };

  if (mode !== "deep-only") {
    emit?.({ probeId: "l1", label: "并发探测 L1 协议硬能力", layer: "L1", status: "start" });
    const l1Runs = await registry.runLayer("L1", stepCtx, layerOpts);
    if (l1Runs.length > 0 && l1Runs.every((r) => !r.outcome.ok)) {
      const sampleErr =
        l1Runs.find((r) => r.outcome.errorMessage)?.outcome.errorMessage ??
        "全部探针请求失败";
      throw new Error(
        `模型探测失败（所有 L1 探针均未连通，已放弃写入档案以防误判）：${sampleErr}`,
      );
    }
    for (const r of l1Runs) totalTokens += r.outcome.tokens;
    if (l1.toolCalling === "none") l1.parallelTools = false;

    emit?.({
      probeId: "l1",
      label: "L1 协议硬能力完成",
      layer: "L1",
      status: l1.toolCalling === "native" ? "pass" : "warn",
      detail: `tools=${l1.toolCalling}, json=${l1.strictJson ? "ok" : "weak"}, vision=${l1.supportsVision ? "ok" : "no"}`,
    });
  }

  let l2: ModelProfileL2 | undefined;
  if (mode === "deep" || mode === "deep-only") {
    emit?.({ probeId: "l2", label: "并发探测 L2 Agent 实战行为", layer: "L2", status: "start" });
    const l2Runs = await registry.runLayer("L2", stepCtx, layerOpts);
    for (const r of l2Runs) totalTokens += r.outcome.tokens;
    l2 = l2Draft;

    emit?.({
      probeId: "l2",
      label: "L2 Agent 实战行为完成",
      layer: "L2",
      status:
        l2.chatNoToolDiscipline && l2.errorRecovery && l2.editPrecision
          ? "pass"
          : "warn",
      detail: `discipline=${l2.chatNoToolDiscipline ? "ok" : "overuse"}, recovery=${l2.errorRecovery ? "ok" : "weak"}, edit=${l2.editPrecision ? "ok" : "weak"}`,
    });
  }

  const profile: ModelProfile = {
    version: 1,
    key: normalizeModelProfileKey(options.model),
    lastModelId: options.model.trim(),
    probedAt: Date.now(),
    depth: mode === "fast" ? "fast" : "deep",
    l0,
    l1,
    ...(l2 ? { l2 } : {}),
    telemetry: {
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      totalProbeMs: Math.round(performance.now() - startedAt),
      probeTokens: totalTokens,
    },
  };

  return { profile, probeNotes };
}
