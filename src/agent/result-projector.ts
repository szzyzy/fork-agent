import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getProjectDataDir } from "../paths.ts";
import type { Message } from "../llm/types.ts";
import type { ToolProjectionRule, ToolRegistry } from "../tools/types.ts";

export interface ProjectionOptions {
  /** 工作区根目录（用于将完整原文落盘至 .forkagent/tool-results/） */
  cwd?: string;
  /** 单工具投影规则（优先级高于默认规则表） */
  rule?: ToolProjectionRule;
  /** 按工具名或 server.tool 索引的投影规则表 */
  rulesByTool?: Record<string, ToolProjectionRule>;
  /** 数组默认最多保留条数（默认 10） */
  defaultMaxArrayItems?: number;
  /** 未配置 keep/drop 时，宽 JSON 对象默认最多保留字段数（默认 16） */
  defaultMaxObjectFields?: number;
  /** 日志触发投影的最小行数阈值（默认 80） */
  logLineThreshold?: number;
  /** 日志首尾各保留行数（默认 15） */
  logEdgeLines?: number;
  /** 日志中段最多保留错误行条数（默认 25） */
  logMaxErrorLines?: number;
}

export interface ProjectionOutcome {
  output: string;
  projected: boolean;
  kind: "none" | "json" | "log";
  savedChars: number;
  spilledPath?: string;
}

const PRIORITY_JSON_KEYS = new Set([
  "id",
  "name",
  "status",
  "ok",
  "success",
  "error",
  "errors",
  "message",
  "msg",
  "code",
  "type",
  "title",
  "path",
  "file",
  "url",
  "summary",
  "total",
  "count",
  "created_at",
  "updated_at",
]);

const LOG_ERROR_LINE_RE =
  /\b(error|err|fatal|panic|exception|fail|failed|traceback|caused by|ts\d{4}|syntaxerror|typeerror|referenceerror)\b|^at\s+\S+|✗|❌|错误:/i;

const ALREADY_PROJECTED_RE = /\[出参投影\]\s*完整结果已落盘/;

let spillCounter = 0;

function spillFullResult(
  cwd: string | undefined,
  toolName: string,
  rawText: string,
  ext: "json" | "log",
): string | undefined {
  if (!cwd) return undefined;
  const dir = getProjectDataDir(cwd, "tool-results");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const safeTool = toolName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48) || "tool";
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  spillCounter++;
  const filePath = join(dir, `${ts}-${spillCounter}-${safeTool}.${ext}`);
  writeFileSync(filePath, rawText, "utf-8");
  return filePath;
}

function resolveRuleForTool(
  toolName: string,
  explicit?: ToolProjectionRule,
  rulesByTool?: Record<string, ToolProjectionRule>,
): ToolProjectionRule | undefined {
  if (explicit) return explicit;
  if (!rulesByTool) return undefined;
  if (rulesByTool[toolName]) return rulesByTool[toolName];
  // 兼容 MCP 工具名 `mcp__<server>__<tool>` 与配置键 `<server>.<tool>`
  const mcpMatch = toolName.match(/^mcp__([^_]+(?:_[^_]+)*)__(.+)$/);
  if (mcpMatch) {
    const dotKey = `${mcpMatch[1]}.${mcpMatch[2]}`;
    if (rulesByTool[dotKey]) return rulesByTool[dotKey];
  }
  return rulesByTool["*"];
}

function projectJsonValue(
  value: unknown,
  opts: {
    keep?: Set<string>;
    drop?: Set<string>;
    maxArrayItems: number;
    maxObjectFields: number;
    depth: number;
  },
  stats: { changed: boolean; truncatedArrays: number; droppedFields: number },
): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    if (typeof value === "string" && value.length > 600 && opts.depth > 0) {
      stats.changed = true;
      return `${value.slice(0, 300)}...[已省略 ${value.length - 300} 字符]`;
    }
    return value;
  }

  if (Array.isArray(value)) {
    const total = value.length;
    const sliced = total > opts.maxArrayItems ? value.slice(0, opts.maxArrayItems) : value;
    if (total > opts.maxArrayItems) {
      stats.changed = true;
      stats.truncatedArrays++;
    }
    const projectedItems = sliced.map((item) =>
      projectJsonValue(item, { ...opts, depth: opts.depth + 1 }, stats),
    );
    if (total > opts.maxArrayItems) {
      projectedItems.push({
        __truncated__: `数组共 ${total} 条，已保留前 ${opts.maxArrayItems} 条`,
      });
    }
    return projectedItems;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  let selectedKeys: string[];

  if (opts.keep && opts.keep.size > 0) {
    selectedKeys = keys.filter((k) => opts.keep!.has(k));
    if (selectedKeys.length < keys.length) {
      stats.changed = true;
      stats.droppedFields += keys.length - selectedKeys.length;
    }
  } else if (opts.drop && opts.drop.size > 0) {
    selectedKeys = keys.filter((k) => !opts.drop!.has(k));
    if (selectedKeys.length < keys.length) {
      stats.changed = true;
      stats.droppedFields += keys.length - selectedKeys.length;
    }
  } else if (keys.length > opts.maxObjectFields) {
    const priority = keys.filter((k) => PRIORITY_JSON_KEYS.has(k.toLowerCase()));
    const rest = keys.filter((k) => !PRIORITY_JSON_KEYS.has(k.toLowerCase()));
    selectedKeys = [...priority, ...rest].slice(0, opts.maxObjectFields);
    stats.changed = true;
    stats.droppedFields += keys.length - selectedKeys.length;
  } else {
    selectedKeys = keys;
  }

  const out: Record<string, unknown> = {};
  for (const k of selectedKeys) {
    out[k] = projectJsonValue(record[k], { ...opts, depth: opts.depth + 1 }, stats);
  }
  const omitted = keys.length - selectedKeys.length;
  if (omitted > 0) {
    out.__omitted_fields__ = omitted;
  }
  return out;
}

function tryProjectJson(
  toolName: string,
  rawOutput: string,
  rule: ToolProjectionRule | undefined,
  opts: ProjectionOptions,
): ProjectionOutcome | null {
  const trimmed = rawOutput.trim();
  if (
    !(trimmed.startsWith("{") && trimmed.endsWith("}")) &&
    !(trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const maxArrayItems = rule?.maxArrayItems ?? opts.defaultMaxArrayItems ?? 10;
  const maxObjectFields = rule?.maxFields ?? opts.defaultMaxObjectFields ?? 16;
  const keep = rule?.keep && rule.keep.length > 0 ? new Set(rule.keep) : undefined;
  const drop = rule?.drop && rule.drop.length > 0 ? new Set(rule.drop) : undefined;
  const stats = { changed: false, truncatedArrays: 0, droppedFields: 0 };

  const projectedObj = projectJsonValue(
    parsed,
    { keep, drop, maxArrayItems, maxObjectFields, depth: 0 },
    stats,
  );
  if (!stats.changed) return null;

  const compactJson = JSON.stringify(projectedObj, null, 2);
  if (compactJson.length >= rawOutput.length && !keep && !drop) {
    return null;
  }

  const spilledPath = spillFullResult(opts.cwd, toolName, rawOutput, "json");
  const footer = spilledPath
    ? `\n[出参投影] JSON 已裁剪（省略字段=${stats.droppedFields}，截断数组=${stats.truncatedArrays}）；完整结果已落盘 ${spilledPath}（可用 read 回看）`
    : `\n[出参投影] JSON 已裁剪（省略字段=${stats.droppedFields}，截断数组=${stats.truncatedArrays}）`;
  const finalOut = `${compactJson}${footer}`;
  return {
    output: finalOut,
    projected: true,
    kind: "json",
    savedChars: Math.max(0, rawOutput.length - finalOut.length),
    spilledPath,
  };
}

function tryProjectLog(
  toolName: string,
  rawOutput: string,
  opts: ProjectionOptions,
): ProjectionOutcome | null {
  const lines = rawOutput.split(/\r?\n/);
  const threshold = opts.logLineThreshold ?? 80;
  if (lines.length < threshold) return null;

  const edge = opts.logEdgeLines ?? 15;
  const maxErr = opts.logMaxErrorLines ?? 25;
  const head = lines.slice(0, edge);
  const tail = lines.slice(-edge);
  const middle = lines.slice(edge, lines.length - edge);

  const errorLines: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < middle.length; i++) {
    const line = middle[i]!;
    const trimmed = line.trim();
    if (!trimmed || !LOG_ERROR_LINE_RE.test(trimmed)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    errorLines.push(`L${edge + i + 1}: ${line}`);
    if (errorLines.length >= maxErr) break;
  }

  const spilledPath = spillFullResult(opts.cwd, toolName, rawOutput, "log");
  const parts: string[] = [
    ...head,
    `\n... [日志投影：省略中段 ${middle.length} 行，提取关键错误/堆栈 ${errorLines.length} 行] ...`,
    ...(errorLines.length > 0 ? errorLines : ["(中段无显式错误行)"]),
    "... [尾部保留] ...\n",
    ...tail,
    spilledPath
      ? `\n[出参投影] 完整结果已落盘 ${spilledPath}（可用 read 按行回看）`
      : "\n[出参投影] 已保留首尾与错误行",
  ];
  const finalOut = parts.join("\n");
  if (finalOut.length >= rawOutput.length) return null;
  return {
    output: finalOut,
    projected: true,
    kind: "log",
    savedChars: Math.max(0, rawOutput.length - finalOut.length),
    spilledPath,
  };
}

/**
 * 工具出参投影器（Context 层 Payload Projection）：
 * - JSON 结构化字段白名单/黑名单裁剪与数组截断
 * - 长日志/堆栈仅保留错误行与首尾
 * - 完整原文落盘 `.forkagent/tool-results/`，仅在送模型前投影，不破坏会话历史原文
 */
export class ToolResultProjector {
  constructor(private readonly defaults: ProjectionOptions = {}) {}

  project(
    toolName: string,
    rawOutput: string,
    override?: ProjectionOptions,
  ): ProjectionOutcome {
    if (!rawOutput || ALREADY_PROJECTED_RE.test(rawOutput)) {
      return { output: rawOutput, projected: false, kind: "none", savedChars: 0 };
    }
    const merged: ProjectionOptions = { ...this.defaults, ...override };
    const rule = resolveRuleForTool(toolName, merged.rule, merged.rulesByTool);

    const jsonRes = tryProjectJson(toolName, rawOutput, rule, merged);
    if (jsonRes) return jsonRes;

    const logRes = tryProjectLog(toolName, rawOutput, merged);
    if (logRes) return logRes;

    return { output: rawOutput, projected: false, kind: "none", savedChars: 0 };
  }

  /**
   * 零损投影 Message[] 中所有 tool 消息（返回新数组，绝不修改传入的持久化历史消息）
   */
  projectMessagesForModel(
    messages: readonly Message[],
    override?: ProjectionOptions,
  ): { messages: Message[]; projectedCount: number; savedChars: number } {
    let projectedCount = 0;
    let savedChars = 0;
    const out = messages.map((m) => {
      if (m.role !== "tool") return m;
      const res = this.project(m.name, m.content, override);
      if (!res.projected) return m;
      projectedCount++;
      savedChars += res.savedChars;
      return { ...m, content: res.output };
    });
    return { messages: out, projectedCount, savedChars };
  }
}

export function projectToolResult(
  toolName: string,
  rawOutput: string,
  options?: ProjectionOptions,
): ProjectionOutcome {
  return new ToolResultProjector(options).project(toolName, rawOutput);
}

/**
 * 从 ToolRegistry 自动汇总所有声明了 `project` 规则的工具映射表，供 context-pipeline 零损投影使用
 */
export function collectToolProjectionRules(
  tools: ToolRegistry,
): Record<string, ToolProjectionRule> {
  const rules: Record<string, ToolProjectionRule> = {};
  for (const t of tools.list()) {
    if (t.project) {
      rules[t.definition.name] = t.project;
    }
  }
  return rules;
}
