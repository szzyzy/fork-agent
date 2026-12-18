import { deflateSync } from "node:zlib";
import type {
  LLMClient,
  ModelInfo,
  StreamChatOptions,
  ToolCall,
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
  chatNoToolDiscipline: boolean;
  errorRecovery: boolean;
  editPrecision: boolean;
}

export interface ModelProfileTelemetry {
  ttftMs?: number;
  totalProbeMs?: number;
  probeTokens?: number;
}

export interface ModelProfile {
  version: 1;
  key: string;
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

export interface ProbeStepContext {
  readonly client: LLMClient;
  readonly model: string;
  readonly l0: ModelProfileL0;
  readonly l1: ModelProfileL1;
  readonly l2: ModelProfileL2;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly probeNotes: Record<string, string>;
  setTtftMs(ms: number | undefined): void;
}

export interface ProbeStepOutcome {
  readonly ok: boolean;
  readonly tokens: number;
  readonly note?: string;
  readonly errorMessage?: string;
}

export interface ProbeStep {
  readonly id: string;
  readonly label: string;
  readonly layer: "L1" | "L2";
  /** 可选单项超时覆盖（不填则使用 runModelProbe 全局 timeoutMs） */
  readonly timeoutMs?: number;
  run(ctx: ProbeStepContext): Promise<ProbeStepOutcome>;
}

/**
 * 声明式模型探测管道注册表（Pipeline Pattern）
 * 新增能力探针只需 register(step)，支持按 ID 过滤/跳过、单项超时与有界并发。
 */
export class ProbePipelineRegistry {
  private readonly steps: ProbeStep[] = [];

  register(step: ProbeStep): () => void {
    const idx = this.steps.findIndex((s) => s.id === step.id);
    if (idx !== -1) this.steps.splice(idx, 1);
    this.steps.push(step);
    return () => {
      const i = this.steps.indexOf(step);
      if (i !== -1) this.steps.splice(i, 1);
    };
  }

  list(layer?: "L1" | "L2"): readonly ProbeStep[] {
    return layer ? this.steps.filter((s) => s.layer === layer) : [...this.steps];
  }

  async runLayer(
    layer: "L1" | "L2",
    ctx: ProbeStepContext,
    opts?: {
      onlyIds?: string[];
      skipIds?: string[];
      maxConcurrency?: number;
    },
  ): Promise<Array<{ step: ProbeStep; outcome: ProbeStepOutcome }>> {
    const onlySet = opts?.onlyIds?.length ? new Set(opts.onlyIds) : null;
    const skipSet = opts?.skipIds?.length ? new Set(opts.skipIds) : null;
    const selected = this.steps.filter(
      (s) =>
        s.layer === layer &&
        (!onlySet || onlySet.has(s.id)) &&
        (!skipSet || !skipSet.has(s.id)),
    );
    if (selected.length === 0) return [];

    const limit = Math.max(
      1,
      Math.min(opts?.maxConcurrency ?? selected.length, selected.length),
    );
    const results: Array<{ step: ProbeStep; outcome: ProbeStepOutcome }> = new Array(
      selected.length,
    );
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < selected.length) {
        const idx = cursor++;
        const step = selected[idx]!;
        const stepCtx: ProbeStepContext =
          step.timeoutMs !== undefined ? { ...ctx, timeoutMs: step.timeoutMs } : ctx;
        try {
          const outcome = await step.run(stepCtx);
          if (outcome.note) ctx.probeNotes[step.id] = outcome.note;
          results[idx] = { step, outcome };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.probeNotes[step.id] = `探针异常: ${msg.slice(0, 80)}`;
          results[idx] = {
            step,
            outcome: { ok: false, tokens: 0, errorMessage: msg },
          };
        }
      }
    };

    await Promise.all(Array.from({ length: limit }, () => worker()));
    return results;
  }
}

export interface RunModelProbeOptions {
  client: LLMClient;
  model: string;
  mode?: ProbeRunMode;
  knownModels?: ModelInfo[];
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (event: ProbeProgressEvent) => void;
  /** 可选自定义探测管道（默认使用 defaultProbePipelineRegistry） */
  registry?: ProbePipelineRegistry;
  /** 仅运行指定 ID 的探针（可控按需探测） */
  onlyProbes?: string[];
  /** 跳过指定 ID 的探针 */
  skipProbes?: string[];
  /** 同层最大并发数（默认同层全并发） */
  maxConcurrency?: number;
}

export interface RunModelProbeResult {
  profile: ModelProfile;
  probeNotes: Record<string, string>;
}

export function normalizeModelProfileKey(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase();
  if (!trimmed) return "";
  const lastSlash = trimmed.lastIndexOf("/");
  return lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed;
}

export interface SingleCallResult {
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

export const DEFAULT_PROBE_TIMEOUT_MS = 25_000;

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
  ihdr[8] = 8;
  ihdr[9] = 2;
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

export async function runSingleProbeCall(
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
    for await (const ev of client.streamChat({ ...req, signal: controller.signal })) {
      switch (ev.type) {
        case "text_delta":
          if (ttftMs === undefined && ev.text.length > 0) ttftMs = Math.round(performance.now() - startedAt);
          text += ev.text;
          break;
        case "reasoning_delta":
          if (ttftMs === undefined && ev.text.length > 0) ttftMs = Math.round(performance.now() - startedAt);
          reasoningText += ev.text;
          break;
        case "tool_call_delta": {
          if (ttftMs === undefined) ttftMs = Math.round(performance.now() - startedAt);
          const cur = toolMap.get(ev.index) ?? { id: ev.id ?? `probe_${ev.index}`, name: "", arguments: "" };
          if (ev.id) cur.id = ev.id;
          if (ev.name) cur.name += ev.name;
          if (ev.argumentsDelta) cur.arguments += ev.argumentsDelta;
          toolMap.set(ev.index, cur);
          break;
        }
        case "usage":
          promptTokens = ev.usage.promptTokens;
          completionTokens = ev.usage.completionTokens;
          totalTokens = ev.usage.totalTokens;
          cachedInputTokens = ev.usage.cachedInputTokens ?? 0;
          break;
      }
    }

    const toolCalls: ToolCall[] = [...toolMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, tc]) => ({ id: tc.id, name: tc.name, arguments: tc.arguments }))
      .filter((tc) => tc.name.trim().length > 0);

    return { ok: true, text, reasoningText, toolCalls, promptTokens, completionTokens, totalTokens, cachedInputTokens, ttftMs };
  } catch (err) {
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
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

export function safeParseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
