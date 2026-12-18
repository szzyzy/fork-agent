import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getProjectDataDir } from "../../paths.ts";
import type { Tool } from "../../tools/registry.ts";
import type { JsonSchemaLite } from "./schema.ts";

/** 下行：编排器发给 Subagent 的结构化任务简报 */
export interface HandoffBrief {
  taskId: string;
  goal: string;
  profile?: string;
  scopeFiles?: string[];
  constraints?: string[];
  expectedSchema?: JsonSchemaLite;
  readOnly?: boolean;
  budgetSlice?: { maxSteps?: number; timeoutMs?: number };
  /** 仅透传必要上游摘要，严禁透传主会话全量聊天历史 */
  upstreamDigests?: Array<{ refId: string; source: string; summary: string }>;
  /** 可选：动态扇出子任务间的依赖任务 ID 列表 */
  dependsOn?: string[];
}

/** 上行：Subagent 返回给编排器的精简契约摘要 */
export interface SubagentDigest {
  refId: string;
  source: string;
  ok: boolean;
  /** 严格控长的结论摘要（<= 800 字符） */
  summary: string;
  /** 通过 Schema 校验的结构化载荷 */
  structuredData?: Record<string, unknown>;
  /** Schema 校验是否通过（仅节点配置 outputSchema 时设置） */
  schemaValid?: boolean;
  /** 溯源引用（文件行号 / 命令 / 外部链接） */
  citations?: string[];
  usage?: { steps: number; totalTokens?: number; usd?: number; durationMs: number };
}

export interface StoredRefPayload {
  refId: string;
  runId: string;
  source: string;
  ok: boolean;
  createdAt: string;
  summary: string;
  fullOutput: string;
  structuredData?: Record<string, unknown>;
  schemaValid?: boolean;
  schemaErrors?: string[];
  metadata?: Record<string, unknown>;
}

const MAX_DIGEST_SUMMARY_CHARS = 800;

export function buildCompactSummary(raw: string, maxChars = MAX_DIGEST_SUMMARY_CHARS): string {
  const clean = raw.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 18)}… [详情见 refId]`;
}

/**
 * 将结构化 HandoffBrief 渲染为确定性子代理提示词（不泄漏主会话历史）
 */
export function formatHandoffBriefPrompt(brief: HandoffBrief): string {
  const sections: string[] = [
    `## 任务简报 (${brief.taskId})`,
    `目标：${brief.goal}`,
  ];
  if (brief.scopeFiles && brief.scopeFiles.length > 0) {
    sections.push(`关注文件范围：\n${brief.scopeFiles.map((f) => `- ${f}`).join("\n")}`);
  }
  if (brief.constraints && brief.constraints.length > 0) {
    sections.push(`执行约束：\n${brief.constraints.map((c) => `- ${c}`).join("\n")}`);
  }
  if (brief.upstreamDigests && brief.upstreamDigests.length > 0) {
    const lines = brief.upstreamDigests.map(
      (d) => `- [${d.source}] (ref=${d.refId}): ${d.summary}`,
    );
    sections.push(`上游精简摘要（严禁假设未提供的上下文）：\n${lines.join("\n")}`);
  }
  if (brief.expectedSchema) {
    sections.push(
      `输出契约（必须输出合法 JSON 并严格满足以下 Schema）：\n\`\`\`json\n${JSON.stringify(brief.expectedSchema, null, 2)}\n\`\`\``,
    );
  }
  return sections.join("\n\n");
}

function sanitizePathSegment(seg: string): string {
  return seg.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "ref";
}

export function getRefsDir(cwd: string, runId: string): string {
  return getProjectDataDir(cwd, "runs", sanitizePathSegment(runId), "refs");
}

/**
 * 将子代理完整输出与元数据落盘至 `.forkagent/runs/<runId>/refs/<refId>.json`，返回溯源 refId。
 */
export function saveGraphRef(
  cwd: string,
  runId: string,
  entry: Omit<StoredRefPayload, "refId" | "runId" | "createdAt">,
): string {
  const refId = `ref_${sanitizePathSegment(entry.source)}_${randomBytes(4).toString("hex")}`;
  const dir = getRefsDir(cwd, runId);
  mkdirSync(dir, { recursive: true });
  const payload: StoredRefPayload = {
    refId,
    runId,
    createdAt: new Date().toISOString(),
    ...entry,
  };
  writeFileSync(
    join(dir, `${refId}.json`),
    `${JSON.stringify(payload, null, 2)}\n`,
    "utf-8",
  );
  return refId;
}

export function readGraphRef(
  cwd: string,
  runId: string,
  refId: string,
): StoredRefPayload | null {
  const filePath = join(getRefsDir(cwd, runId), `${sanitizePathSegment(refId)}.json`);
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf-8")) as StoredRefPayload;
  } catch {
    return null;
  }
}

export interface InspectRefOptions {
  section?: "fullOutput" | "structuredData" | "metadata" | "summary";
  offset?: number;
  limit?: number;
}

export function inspectGraphRef(
  cwd: string,
  runId: string,
  refId: string,
  opts?: InspectRefOptions,
): { ok: boolean; content: string } {
  const payload = readGraphRef(cwd, runId, refId);
  if (!payload) {
    return { ok: false, content: `未找到溯源引用: runId=${runId}, refId=${refId}` };
  }
  const section = opts?.section ?? "fullOutput";
  const offset = Math.max(0, Math.floor(opts?.offset ?? 0));
  const limit = Math.min(16_000, Math.max(100, Math.floor(opts?.limit ?? 4000)));

  const sectionRenderers: Record<NonNullable<InspectRefOptions["section"]>, () => string> = {
    fullOutput: () => payload.fullOutput,
    summary: () => payload.summary,
    structuredData: () => JSON.stringify(payload.structuredData ?? null, null, 2),
    metadata: () =>
      JSON.stringify(
        {
          refId: payload.refId,
          runId: payload.runId,
          source: payload.source,
          ok: payload.ok,
          schemaValid: payload.schemaValid,
          schemaErrors: payload.schemaErrors,
          createdAt: payload.createdAt,
          metadata: payload.metadata,
        },
        null,
        2,
      ),
  };

  const fullText = (sectionRenderers[section] ?? sectionRenderers.fullOutput)();
  const sliced = fullText.slice(offset, offset + limit);
  const more =
    offset + limit < fullText.length
      ? `\n... [已返回 ${offset}..${offset + sliced.length}/${fullText.length} 字符，可传 offset=${offset + limit} 继续读取]`
      : "";
  return { ok: true, content: `${sliced}${more}` };
}

/**
 * 内置只读溯源回查工具 `inspect_ref`，供主智能体在合成阶段按需读取子代理原始输出细节。
 */
export function createInspectRefTool(defaultRunId?: string): Tool {
  return {
    definition: {
      name: "inspect_ref",
      description:
        "按 refId 分段回查子代理完整原始输出、结构化载荷或元数据（用于多代理合成阶段按需核验细节）。",
      parameters: {
        type: "object",
        properties: {
          refId: { type: "string", description: "SubagentDigest 中的 refId" },
          runId: { type: "string", description: "可选：Graph 运行 ID（默认当前 runId）" },
          section: {
            type: "string",
            enum: ["fullOutput", "structuredData", "metadata", "summary"],
            description: "读取分区（默认 fullOutput）",
          },
          offset: { type: "number", description: "字符起始偏移（默认 0）" },
          limit: { type: "number", description: "最大返回字符数（默认 4000，上限 16000）" },
        },
        required: ["refId"],
      },
    },
    async execute(rawArgs, ctx) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(rawArgs || "{}") as Record<string, unknown>;
      } catch {
        return { output: "Error: 参数必须为合法 JSON", isError: true };
      }
      const refId = typeof args.refId === "string" ? args.refId.trim() : "";
      const runId =
        typeof args.runId === "string" && args.runId.trim()
          ? args.runId.trim()
          : (defaultRunId ?? "");
      if (!refId || !runId) {
        return { output: "Error: 缺少 refId 或 runId", isError: true };
      }
      const res = inspectGraphRef(ctx.cwd, runId, refId, {
        section: args.section as InspectRefOptions["section"],
        offset: typeof args.offset === "number" ? args.offset : undefined,
        limit: typeof args.limit === "number" ? args.limit : undefined,
      });
      return { output: res.content, isError: !res.ok };
    },
  };
}
