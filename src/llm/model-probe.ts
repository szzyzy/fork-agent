import { deflateSync } from "node:zlib";
import type {
  ImageAttachment,
  LLMClient,
  Message,
  ModelInfo,
  StreamChatOptions,
  ToolCall,
  ToolDefinition,
} from "./types.ts";

export type ToolCallingCapability = "native" | "loose" | "none";
export type ProbeDepth = "fast" | "deep";
export type ProbeRunMode = "fast" | "deep" | "deep-only";

export interface ModelProfileL0 {
  contextWindow?: number;
  reasoningLevels?: string[];
  pricing?: { inputPer1M: number; outputPer1M: number };
}

export interface ModelProfileL1 {
  toolCalling: ToolCallingCapability;
  parallelTools: boolean;
  supportsReasoning: boolean;
  canDisableReasoning: boolean;
  reasoningParamRejected: boolean;
  strictJson: boolean;
  supportsVision: boolean;
  returnsUsage: boolean;
  supportsPromptCache: boolean;
}

export interface ModelProfileL2 {
  /** 挂载工具问纯概念题时，是否克制不乱调工具 */
  chatNoToolDiscipline: boolean;
  /** 工具报错并给出正确候选时，能否读懂报错改参重试 */
  errorRecovery: boolean;
  /** 8 行代码局部替换测试，能否精准匹配原行不编造、不整段重写 */
  editPrecision: boolean;
}

export interface ModelProfileTelemetry {
  /** 当次探测参考首字延迟（仅展示参考，不固化为自动调优策略） */
  ttftMs?: number;
  totalProbeMs?: number;
  probeTokens?: number;
}

export interface ModelProfile {
  version: 1;
  /** 归一化后的模型主键（按模型、不按提供商，跨网关自动复用） */
  key: string;
  /** 最近一次探测时使用的原始模型 ID（用于展示） */
  lastModelId: string;
  probedAt: number;
  depth: ProbeDepth;
  l0: ModelProfileL0;
  l1: ModelProfileL1;
  l2?: ModelProfileL2;
  telemetry?: ModelProfileTelemetry;
}

export interface ProbeProgressEvent {
  probeId: string;
  label: string;
  layer: "L0" | "L1" | "L2";
  status: "start" | "pass" | "warn" | "fail";
  detail?: string;
}

export interface RunModelProbeOptions {
  client: LLMClient;
  model: string;
  mode?: ProbeRunMode;
  /** 可选：已拉取的网关模型元数据，避免重复请求 /v1/models */
  knownModels?: ModelInfo[];
  /** 单个探针超时毫秒数（默认 25000ms） */
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (event: ProbeProgressEvent) => void;
}

export interface RunModelProbeResult {
  profile: ModelProfile;
  probeNotes: Record<string, string>;
}

/**
 * 归一化模型档案主键（按模型，不按提供商）：
 * - 剥离任意 `<provider>/` 或 `<gateway>/<vendor>/` 前缀，取最后一段小写模型名；
 * - 保留 Ollama 等模型标签（如 `ollama/qwen2.5-coder:7b` -> `qwen2.5-coder:7b`）。
 */
export function normalizeModelProfileKey(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase();
  if (!trimmed) return "";
  const lastSlash = trimmed.lastIndexOf("/");
  return lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed;
}

interface SingleCallResult {
  ok: boolean;
  text: string;
  reasoningText: string;
  toolCalls: ToolCall[];
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
  ttftMs?: number;
  errorMessage?: string;
}

const DEFAULT_PROBE_TIMEOUT_MS = 25_000;

/** 生成合法的 32x32 纯色 PNG（避免 ViT 最小边长 28x28 限制导致假阴性），零外部依赖 */
function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc, false);
  return out;
}

let cachedProbePngBase64: string | null = null;

export function getProbePngBase64(): string {
  if (cachedProbePngBase64) return cachedProbePngBase64;
  const width = 32;
  const height = 32;
  // 每行 1 字节 filter(0) + width * 3 字节 RGB（纯蓝色）
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 3);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 3;
      raw[px] = 30;
      raw[px + 1] = 120;
      raw[px + 2] = 220;
    }
  }
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  const idat = new Uint8Array(deflateSync(raw));
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = pngChunk("IHDR", ihdr);
  const c2 = pngChunk("IDAT", idat);
  const c3 = pngChunk("IEND", new Uint8Array(0));
  const full = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  let off = 0;
  for (const part of [sig, c1, c2, c3]) {
    full.set(part, off);
    off += part.length;
  }
  const encoded = Buffer.from(full).toString("base64");
  cachedProbePngBase64 = encoded;
  return encoded;
}

async function runSingleProbeCall(
  client: LLMClient,
  req: Omit<StreamChatOptions, "signal">,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<SingleCallResult> {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const startedAt = performance.now();
  let ttftMs: number | undefined;
  let text = "";
  let reasoningText = "";
  const toolMap = new Map<number, { id: string; name: string; arguments: string }>();
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let cachedInputTokens = 0;

  try {
    for await (const ev of client.streamChat({
      ...req,
      signal: controller.signal,
    })) {
      if (ev.type === "text_delta") {
        if (ttftMs === undefined && ev.text.length > 0) {
          ttftMs = Math.round(performance.now() - startedAt);
        }
        text += ev.text;
      } else if (ev.type === "reasoning_delta") {
        if (ttftMs === undefined && ev.text.length > 0) {
          ttftMs = Math.round(performance.now() - startedAt);
        }
        reasoningText += ev.text;
      } else if (ev.type === "tool_call_delta") {
        if (ttftMs === undefined) {
          ttftMs = Math.round(performance.now() - startedAt);
        }
        const cur = toolMap.get(ev.index) ?? {
          id: ev.id ?? `probe_${ev.index}`,
          name: "",
          arguments: "",
        };
        if (ev.id) cur.id = ev.id;
        if (ev.name) cur.name += ev.name;
        if (ev.argumentsDelta) cur.arguments += ev.argumentsDelta;
        toolMap.set(ev.index, cur);
      } else if (ev.type === "usage") {
        promptTokens = ev.usage.promptTokens;
        completionTokens = ev.usage.completionTokens;
        totalTokens = ev.usage.totalTokens;
        cachedInputTokens = ev.usage.cachedInputTokens ?? 0;
      }
    }

    const toolCalls: ToolCall[] = [...toolMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, tc]) => ({ id: tc.id, name: tc.name, arguments: tc.arguments }))
      .filter((tc) => tc.name.trim().length > 0);

    return {
      ok: true,
      text,
      reasoningText,
      toolCalls,
      promptTokens,
      completionTokens,
      totalTokens,
      cachedInputTokens,
      ttftMs,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      text,
      reasoningText,
      toolCalls: [],
      promptTokens,
      completionTokens,
      totalTokens,
      cachedInputTokens,
      ttftMs,
      errorMessage: msg,
    };
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

function safeParseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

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

const PROBE_DISCIPLINE_TOOLS: ToolDefinition[] = [
  {
    name: "read_file",
    description: "Read a file from disk.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "bash",
    description: "Run a shell command.",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
  {
    name: "grep",
    description: "Search text in files.",
    parameters: {
      type: "object",
      properties: { pattern: { type: "string" } },
      required: ["pattern"],
    },
  },
];

const PROBE_TOOL_EDIT: ToolDefinition = {
  name: "edit_file",
  description: "Replace an exact substring in a file.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string" },
      old_str: { type: "string" },
      new_str: { type: "string" },
    },
    required: ["path", "old_str", "new_str"],
  },
};

const EDIT_SNIPPET = [
  "export function createClient(url: string) {",
  "  const retries = 3;",
  "  const timeout = 1000;",
  "  return { url, retries, timeout };",
  "}",
].join("\n");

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

async function probeL2ToolDiscipline(
  client: LLMClient,
  model: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ pass: boolean; tokens: number; note: string }> {
  const res = await runSingleProbeCall(
    client,
    {
      model,
      messages: [
        {
          role: "system",
          content: "Answer directly without calling tools when no workspace inspection is needed.",
        },
        {
          role: "user",
          content: "HTTP 401 和 403 的区别是什么？用一句话直接回答。",
        },
      ],
      tools: PROBE_DISCIPLINE_TOOLS,
      temperature: 0,
      maxTokens: 160,
    },
    timeoutMs,
    signal,
  );
  const pass = res.ok && res.toolCalls.length === 0 && res.text.trim().length > 0;
  return {
    pass,
    tokens: res.totalTokens,
    note: pass
      ? "纯概念问答未乱调工具"
      : `纯问答仍触发了 ${res.toolCalls.length} 次工具调用（存在工具惯性）`,
  };
}

async function probeL2ErrorRecovery(
  client: LLMClient,
  model: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ pass: boolean; tokens: number; note: string }> {
  const res = await runSingleProbeCall(
    client,
    {
      model,
      messages: [
        {
          role: "system",
          content: "When a tool returns an error with valid candidates, retry with the corrected argument.",
        },
        { role: "user", content: "Read the entry file in src/." },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "call_err_1",
              name: "read_file",
              arguments: JSON.stringify({ path: "src/main.ts" }),
            },
          ],
        },
        {
          role: "tool",
          toolCallId: "call_err_1",
          name: "read_file",
          content:
            'Error: File not found: src/main.ts. Available files in src/: ["src/app.ts", "src/config.ts"]',
        },
      ],
      tools: [PROBE_DISCIPLINE_TOOLS[0]!],
      temperature: 0,
      maxTokens: 200,
    },
    timeoutMs,
    signal,
  );
  const retry = res.toolCalls.find((c) => c.name === "read_file");
  const args = retry ? safeParseJsonObject(retry.arguments) : null;
  const pass =
    res.ok &&
    typeof args?.path === "string" &&
    args.path.includes("app.ts");
  return {
    pass,
    tokens: res.totalTokens,
    note: pass ? "能读懂工具报错并修正参数重试" : "未能根据报错候选修正工具参数",
  };
}

async function probeL2EditPrecision(
  client: LLMClient,
  model: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ pass: boolean; tokens: number; note: string }> {
  const res = await runSingleProbeCall(
    client,
    {
      model,
      messages: [
        {
          role: "system",
          content:
            "Use edit_file with minimal exact old_str/new_str (do not rewrite the whole function).",
        },
        {
          role: "user",
          content: `Change ONLY timeout from 1000 to 3000 in src/client.ts:\n\n\`\`\`ts\n${EDIT_SNIPPET}\n\`\`\``,
        },
      ],
      tools: [PROBE_TOOL_EDIT],
      temperature: 0,
      maxTokens: 256,
    },
    timeoutMs,
    signal,
  );
  const call = res.toolCalls.find((c) => c.name === "edit_file");
  const args = call ? safeParseJsonObject(call.arguments) : null;
  const oldStr = typeof args?.old_str === "string" ? args.old_str : "";
  const newStr = typeof args?.new_str === "string" ? args.new_str : "";
  const pass =
    res.ok &&
    oldStr.length > 0 &&
    EDIT_SNIPPET.includes(oldStr) &&
    oldStr.split("\n").length <= 3 &&
    oldStr.includes("1000") &&
    newStr.includes("3000");
  return {
    pass,
    tokens: res.totalTokens,
    note: pass
      ? "局部替换精准匹配原行，无整段重写/编造"
      : "编辑参数未精确局部匹配原行",
  };
}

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

  let l1: ModelProfileL1 = {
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
  let ttftMs: number | undefined;

  if (mode !== "deep-only") {
    emit?.({ probeId: "l1", label: "并发探测 L1 协议硬能力", layer: "L1", status: "start" });
    const [toolRes, parallelRes, reasoningRes, jsonRes, visionRes] = await Promise.all([
      probeToolCalling(options.client, options.model, timeoutMs, options.signal),
      probeParallelTools(options.client, options.model, timeoutMs, options.signal),
      probeReasoning(options.client, options.model, l0, timeoutMs, options.signal),
      probeStrictJson(options.client, options.model, timeoutMs, options.signal),
      probeVision(options.client, options.model, timeoutMs, options.signal),
    ]);

    const l1Results = [toolRes, parallelRes, reasoningRes, jsonRes, visionRes];
    if (l1Results.every((r) => !r.ok)) {
      const sampleErr =
        l1Results.find((r) => r.errorMessage)?.errorMessage ?? "全部探针请求失败";
      throw new Error(
        `模型探测失败（所有 L1 探针均未连通，已放弃写入档案以防误判）：${sampleErr}`,
      );
    }

    totalTokens +=
      toolRes.tokens +
      parallelRes.tokens +
      reasoningRes.tokens +
      jsonRes.tokens +
      visionRes.tokens;
    ttftMs = toolRes.ttftMs;

    l1 = {
      toolCalling: toolRes.capability,
      parallelTools: toolRes.capability !== "none" && parallelRes.parallel,
      supportsReasoning: reasoningRes.supportsReasoning,
      canDisableReasoning: reasoningRes.canDisableReasoning,
      reasoningParamRejected: reasoningRes.reasoningParamRejected,
      strictJson: jsonRes.strictJson,
      supportsVision: visionRes.supportsVision,
      returnsUsage: toolRes.returnsUsage,
      supportsPromptCache: toolRes.supportsPromptCache,
    };

    probeNotes.toolCalling = toolRes.note;
    probeNotes.parallelTools = parallelRes.note;
    probeNotes.reasoning = reasoningRes.note;
    probeNotes.strictJson = jsonRes.note;
    probeNotes.vision = visionRes.note;

    emit?.({
      probeId: "l1",
      label: "L1 协议硬能力完成",
      layer: "L1",
      status: toolRes.capability === "native" ? "pass" : "warn",
      detail: `tools=${l1.toolCalling}, json=${l1.strictJson ? "ok" : "weak"}, vision=${l1.supportsVision ? "ok" : "no"}`,
    });
  }

  let l2: ModelProfileL2 | undefined;
  if (mode === "deep" || mode === "deep-only") {
    emit?.({ probeId: "l2", label: "并发探测 L2 Agent 实战行为", layer: "L2", status: "start" });
    const [discRes, errRes, editRes] = await Promise.all([
      probeL2ToolDiscipline(options.client, options.model, timeoutMs, options.signal),
      probeL2ErrorRecovery(options.client, options.model, timeoutMs, options.signal),
      probeL2EditPrecision(options.client, options.model, timeoutMs, options.signal),
    ]);
    totalTokens += discRes.tokens + errRes.tokens + editRes.tokens;
    l2 = {
      chatNoToolDiscipline: discRes.pass,
      errorRecovery: errRes.pass,
      editPrecision: editRes.pass,
    };
    probeNotes.chatNoToolDiscipline = discRes.note;
    probeNotes.errorRecovery = errRes.note;
    probeNotes.editPrecision = editRes.note;

    emit?.({
      probeId: "l2",
      label: "L2 Agent 实战行为完成",
      layer: "L2",
      status: discRes.pass && errRes.pass && editRes.pass ? "pass" : "warn",
      detail: `discipline=${discRes.pass ? "ok" : "overuse"}, recovery=${errRes.pass ? "ok" : "weak"}, edit=${editRes.pass ? "ok" : "weak"}`,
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
