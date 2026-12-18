import { resolve } from "node:path";
import type { ToolDefinition } from "../llm/types.ts";

export interface ToolRetryNotice {
  type: "tool_retry";
  toolName: string;
  attempt: number;
  maxRetries: number;
  errorClass: string;
  delayMs: number;
  reconnected: boolean;
  reason: string;
}

export interface ToolProgressLane {
  id: string;
  label: string;
  status: "pending" | "running" | "done" | "failed";
  step?: number;
  maxSteps?: number;
  tool?: string;
  elapsedMs?: number;
  costUsd?: number;
  worktreeBranch?: string;
  detail?: string;
}

export interface ToolProgressNotice {
  type: "tool_progress";
  callId?: string;
  toolName?: string;
  elapsedMs: number;
  idleMs: number;
  lastLine?: string;
  /** 可选：多路并行子代理结构化实时进度（用于树形看板渲染） */
  lanes?: ToolProgressLane[];
}

export interface ToolContext {
  cwd: string;
  signal?: AbortSignal;
  /** 可选：工具层传输异常自动重试时的观测回调（供 AgentLoop 透出 tool_retry 事件至 UI） */
  onToolRetry?: (event: ToolRetryNotice) => void;
  /** 可选：长耗时工具活性进度回调（实时上报已耗时、静默时长与最新输出行） */
  onProgress?: (event: ToolProgressNotice) => void;
}

export interface ToolResult {
  output: string;
  isError?: boolean;
}

export interface ToolProjectionRule {
  /** JSON 出参字段白名单（仅保留列出的字段） */
  keep?: string[];
  /** JSON 出参字段黑名单（剔除列出的字段） */
  drop?: string[];
  /** JSON 数组最多保留前 N 条（默认 10） */
  maxArrayItems?: number;
  /** 未配置 keep/drop 时，宽 JSON 对象最多保留字段数（默认 16） */
  maxFields?: number;
}

export interface Tool {
  definition: ToolDefinition;
  /** 标记为纯只读无副作用工具：当模型单步返回多个只读工具调用时，AgentLoop 自动并发执行 */
  readOnly?: boolean;
  /** 标记为高风险写入/自治闭环工具（如 run_goal），供权限引擎识别 */
  dangerous?: boolean;
  /** 可选：工具出参投影规则（JSON 字段白名单/黑名单与数组截断） */
  project?: ToolProjectionRule;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

const DEFAULT_MAX_OUTPUT_CHARS = 12_000;

/**
 * 截断过长的工具输出，避免单次 read/bash 直接撑爆大模型上下文窗口。
 * 保留头部与尾部，让模型既能看到开头信息又能看到末尾报错。
 */
export function truncateOutput(
  text: string,
  maxChars: number = DEFAULT_MAX_OUTPUT_CHARS,
): string {
  if (text.length <= maxChars) return text;
  const headSize = Math.floor(maxChars * 0.7);
  const tailSize = maxChars - headSize;
  const omitted = text.length - maxChars;
  return `${text.slice(0, headSize)}\n\n... [已截断 ${omitted} 字符] ...\n\n${text.slice(-tailSize)}`;
}

/**
 * 解析工具传入的路径（支持相对 cwd 的路径或绝对路径）
 */
export function resolveToolPath(cwd: string, targetPath: string): string {
  return resolve(cwd, targetPath);
}

/**
 * 零依赖字符串感知 JSON 修复（仅修复模型输出工具调用参数时的常见语法微瑕，绝不篡改字符串内部代码）：
 * 1. 剥离首尾误包的 ```json ... ``` Markdown 代码块围栏；
 * 2. 转义字符串字面量内部未转义的裸控制字符（\n / \r / \t 等 0x00..0x1F）；
 * 3. 移除字符串外部紧邻 `}` 或 `]` 的尾随逗号（如 `{"a": 1,}`）；
 * 4. 兼容部分流式代理偶发重复拼接同一 JSON 对象（`{"a":1}{"a":1}`）。
 */
function sanitizeMalformedJsonText(input: string): string {
  let s = input.trim();
  const fenceMatch = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    s = fenceMatch[1]!.trim();
  }

  let out = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    const code = ch.charCodeAt(0);

    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        out += ch;
        inString = false;
        continue;
      }
      if (code < 0x20) {
        const ctrlMap: Record<number, string> = {
          0x08: "\\b",
          0x09: "\\t",
          0x0a: "\\n",
          0x0c: "\\f",
          0x0d: "\\r",
        };
        out += ctrlMap[code] ?? `\\u${code.toString(16).padStart(4, "0")}`;
        continue;
      }
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    // 跳过字符串外部的尾随逗号（后续非空白首字符为 `}` 或 `]`）
    if (ch === ",") {
      let look = i + 1;
      while (look < s.length && /\s/.test(s[look]!)) look++;
      const nextNonWs = s[look];
      if (nextNonWs === "}" || nextNonWs === "]") {
        continue;
      }
    }

    out += ch;
  }

  return out;
}

function extractFirstBalancedObjectIfDuplicated(s: string): string | null {
  if (!s.startsWith("{")) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let endIdx = -1;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }

  if (endIdx <= 0 || endIdx >= s.length - 1) return null;
  const firstObj = s.slice(0, endIdx + 1);
  const rest = s.slice(endIdx + 1).trim();
  // 仅当尾部是空白或完全相同的重复块时才安全截取首对象，防止吞掉真实不同内容
  if (!rest || rest === firstObj) {
    return firstObj;
  }
  return null;
}

export function parseResilientToolArguments(rawArguments: string): unknown {
  const trimmed = rawArguments.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch (firstErr) {
    const sanitized = sanitizeMalformedJsonText(trimmed);
    try {
      return JSON.parse(sanitized);
    } catch {
      const deduped = extractFirstBalancedObjectIfDuplicated(sanitized);
      if (deduped) {
        return JSON.parse(deduped);
      }
      throw firstErr;
    }
  }
}

/**
 * 安全解析工具调用参数为普通 JSON 对象（供 beforeTool 安全护栏、权限引擎、快照与上下文管线与 ToolRegistry 保持 100% 解析一致）
 */
export function tryParseToolArgsObject(
  rawArguments: string | undefined | null,
): Record<string, unknown> | null {
  try {
    const parsed = parseResilientToolArguments(rawArguments ?? "");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 按工具 JSON Schema 对顶层及嵌套数组项参数执行安全类型对齐：
 * 关键修复：将字符串 `"false"` / `"true"` 精确还原为布尔值（彻底消灭 JS `Boolean("false") === true` 隐患），
 * 并将数字字符串与字符串化 JSON 数组按 Schema 还原。
 */
export function coerceToolArgsBySchema(
  args: Record<string, unknown>,
  schema: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!schema || typeof schema !== "object") return args;
  const props = schema.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return args;

  const out: Record<string, unknown> = { ...args };
  for (const [key, propSpec] of Object.entries(props as Record<string, unknown>)) {
    if (!(key in out) || !propSpec || typeof propSpec !== "object") continue;
    const spec = propSpec as Record<string, unknown>;
    const declaredType = spec.type;
    const val = out[key];

    if (declaredType === "boolean" && typeof val === "string") {
      const norm = val.trim().toLowerCase();
      if (norm === "true") out[key] = true;
      else if (norm === "false") out[key] = false;
      continue;
    }

    if (
      (declaredType === "integer" || declaredType === "number") &&
      typeof val === "string" &&
      val.trim() !== ""
    ) {
      const num = Number(val.trim());
      if (Number.isFinite(num)) {
        out[key] = declaredType === "integer" ? Math.trunc(num) : num;
      }
      continue;
    }

    if (declaredType === "object" && val && typeof val === "object" && !Array.isArray(val)) {
      out[key] = coerceToolArgsBySchema(val as Record<string, unknown>, spec);
      continue;
    }

    if (declaredType === "array") {
      let arrVal: unknown = val;
      if (typeof val === "string" && val.trim().startsWith("[")) {
        try {
          const parsed = parseResilientToolArguments(val.trim());
          if (Array.isArray(parsed)) arrVal = parsed;
        } catch {
          // 保持原值交由具体工具报错
        }
      }
      const itemSpec = spec.items;
      if (
        Array.isArray(arrVal) &&
        itemSpec &&
        typeof itemSpec === "object" &&
        (itemSpec as Record<string, unknown>).type === "object"
      ) {
        out[key] = arrVal.map((item) =>
          item && typeof item === "object" && !Array.isArray(item)
            ? coerceToolArgsBySchema(
                item as Record<string, unknown>,
                itemSpec as Record<string, unknown>,
              )
            : item,
        );
      } else {
        out[key] = arrVal;
      }
    }
  }

  return out;
}

/**
 * 工具注册表：负责管理工具定义导出与安全调度执行。
 * 关键设计原则：工具执行失败绝不抛异常炸掉整个 Agent Loop，而是把错误信息包装成 ToolResult 喂回给模型自纠。
 */
export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  register(tool: Tool): this {
    this.tools.set(tool.definition.name, tool);
    return this;
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  list(): Tool[] {
    return [...this.tools.values()];
  }

  definitions(): ToolDefinition[] {
    return this.list()
      .map((t) => t.definition)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * 派生一个只包含满足条件工具的只读视图（不修改原注册表）。
   * 供快车道只读裁剪（t.readOnly）或技能 allowed_tools 硬约束使用。
   */
  filter(predicate: (tool: Tool) => boolean): ToolRegistry {
    const view = new ToolRegistry();
    for (const tool of this.tools.values()) {
      if (predicate(tool)) {
        view.register(tool);
      }
    }
    return view;
  }

  /** 按允许的工具名白名单派生工具子集视图（大小写精确匹配） */
  subset(allowedNames: Iterable<string>): ToolRegistry {
    const allowed = new Set(allowedNames);
    return this.filter((t) => allowed.has(t.definition.name));
  }

  async execute(
    name: string,
    rawArguments: string,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return {
        output: `Error: 未知工具 "${name}"。可用工具: ${[...this.tools.keys()].join(", ")}`,
        isError: true,
      };
    }

    let parsedArgs: Record<string, unknown>;
    try {
      const raw = parseResilientToolArguments(rawArguments);
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return {
          output: `Error: 工具 "${name}" 的参数必须是 JSON 对象，实际收到: ${rawArguments}`,
          isError: true,
        };
      }
      parsedArgs = coerceToolArgsBySchema(
        raw as Record<string, unknown>,
        tool.definition.parameters,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        output: `Error: 工具 "${name}" 参数 JSON 解析失败 (${msg})。原始参数: ${rawArguments}`,
        isError: true,
      };
    }

    try {
      return await tool.execute(parsedArgs, ctx);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        output: `Error: 工具 "${name}" 执行异常: ${msg}`,
        isError: true,
      };
    }
  }
}
