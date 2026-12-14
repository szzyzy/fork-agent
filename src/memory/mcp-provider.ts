import { basename } from "node:path";
import type {
  ConsolidationReport,
  MemoryCategory,
  MemoryEntry,
  MemoryProvider,
  MemoryQuery,
  MemoryScope,
  MemoryWriteInput,
} from "./types.ts";

export interface McpToolInvoker {
  callServerTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ output: string; isError?: boolean }>;
}

const CATEGORY_TO_TOPIC: Record<MemoryCategory, string> = {
  fact: "fact",
  preference: "convention",
  decision: "decision",
  pitfall: "pitfall",
};

function parseJsonValue(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function parseJsonSafe(raw: string): Record<string, unknown> | null {
  const parsed = parseJsonValue(raw);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

function parseTagsField(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === "string" && raw.trim().startsWith("[")) {
    const arr = parseJsonValue(raw);
    if (Array.isArray(arr)) return arr.map(String);
  }
  return [];
}

function mapCategory(raw: unknown, topic: unknown): MemoryCategory {
  const val = String(raw ?? topic ?? "").toLowerCase();
  if (val === "preference" || val === "convention" || val === "profile") {
    return "preference";
  }
  if (val === "decision") return "decision";
  if (val === "pitfall") return "pitfall";
  return "fact";
}

/**
 * 外部 MCP 记忆提供者（如 shared-memory MCP）：
 * 将 MemoryProvider 接口 1:1 映射到 MCP 工具（memory_context / memory_search / memory_write / memory_forget / memory_maintain），
 * 实现与 Antigravity / Hermes / Codex / Cursor 等多端 Agent 共享同一份记忆与画像。
 */
export class McpMemoryProvider implements MemoryProvider {
  public readonly name: string;
  private readonly projectName: string;

  constructor(
    private readonly options: {
      serverName: string;
      cwd: string;
      invoker: McpToolInvoker;
    },
  ) {
    this.name = `mcp:${options.serverName}`;
    this.projectName = basename(options.cwd) || "default";
  }

  async recall(query: MemoryQuery): Promise<MemoryEntry[]> {
    const res = await this.options.invoker.callServerTool(
      this.options.serverName,
      "memory_search",
      {
        query: query.query ?? "",
        project: this.projectName,
        limit: query.limit ?? 10,
      },
    );
    if (res.isError) return [];
    const parsed = parseJsonValue(res.output);
    const items = Array.isArray(parsed)
      ? (parsed as Array<Record<string, unknown>>)
      : parsed && typeof parsed === "object"
        ? Array.isArray((parsed as Record<string, unknown>).results)
          ? ((parsed as Record<string, unknown>).results as Array<Record<string, unknown>>)
          : Array.isArray((parsed as Record<string, unknown>).memories)
            ? ((parsed as Record<string, unknown>).memories as Array<Record<string, unknown>>)
            : []
        : [];
    return items.map((r, idx) => ({
      id: String(r.id ?? idx + 1),
      scope: r.scope === "global" ? "global" : "project",
      category: mapCategory(r.category, r.topic),
      content: String(r.content ?? r.text ?? "").trim(),
      tags: parseTagsField(r.tags),
      pinned: Boolean(r.pinned),
    }));
  }

  async remember(
    input: MemoryWriteInput,
  ): Promise<{ entry: MemoryEntry; deduped: boolean }> {
    const scope = input.scope ?? "project";
    const category = input.category ?? "fact";
    const res = await this.options.invoker.callServerTool(
      this.options.serverName,
      "memory_write",
      {
        content: input.content,
        scope,
        topic: CATEGORY_TO_TOPIC[category],
        project: this.projectName,
        ...(input.tags && input.tags.length > 0 ? { tags: input.tags } : {}),
      },
    );
    if (res.isError) {
      throw new Error(`MCP 记忆写入失败: ${res.output}`);
    }
    const parsed = parseJsonSafe(res.output);
    return {
      deduped: Boolean(parsed?.deduped),
      entry: {
        id: String(parsed?.id ?? "mcp"),
        scope,
        category,
        content: input.content,
        tags: input.tags ?? [],
        pinned: Boolean(input.pinned),
      },
    };
  }

  async forget(id: string): Promise<boolean> {
    const res = await this.options.invoker.callServerTool(
      this.options.serverName,
      "memory_forget",
      { id: Number.isFinite(Number(id)) ? Number(id) : id, project: this.projectName },
    );
    return !res.isError;
  }

  async formatContextBlock(opts?: {
    query?: string;
    limit?: number;
  }): Promise<string | undefined> {
    const res = await this.options.invoker.callServerTool(
      this.options.serverName,
      "memory_context",
      {
        project: this.projectName,
        ...(opts?.limit ? { limit: opts.limit } : {}),
      },
    );
    if (res.isError || !res.output.trim()) return undefined;
    const parsed = parseJsonSafe(res.output);
    const body =
      typeof parsed?.context === "string" ? parsed.context.trim() : res.output.trim();
    if (!body) return undefined;
    return [
      `<long_term_memory source="${this.name}">`,
      body.slice(0, 3000),
      "</long_term_memory>",
    ].join("\n");
  }

  async consolidate(): Promise<ConsolidationReport> {
    const res = await this.options.invoker.callServerTool(
      this.options.serverName,
      "memory_maintain",
      { project: this.projectName },
    );
    return {
      summary: res.isError ? `维护失败: ${res.output}` : "已完成外部 MCP 记忆维护",
      details: res.output,
    };
  }
}
