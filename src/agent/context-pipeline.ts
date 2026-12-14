import type { Message, ToolDefinition } from "../llm/types.ts";
import { compressToolOutputNoise } from "../tools/output-spill.ts";
import {
  analyzeContextBudget,
  estimateTokens,
  type ContextBudgetBreakdown,
} from "./context.ts";

export interface ContextFileAttribution {
  path: string;
  reads: number;
  tokens: number;
  foldedReads: number;
}

export interface ContextPipelineOptions {
  messages: Message[];
  toolDefinitions?: ToolDefinition[];
  /** 是否自动折叠同一文件同一范围（或全文件）的陈旧重复 read 输出（默认 true，不改磁盘 JSONL） */
  foldDuplicateReads?: boolean;
  /** 是否对早期的陈旧大工具输出（bash / grep / glob 等）做时间衰减折叠（默认 true，保留最近 N 条原文） */
  decayStaleToolOutputs?: boolean;
  /** 是否对保留原文的近期大工具输出做入口噪声节流（剥离 ANSI + 折叠连续重复行，默认 true） */
  throttleNoisyToolOutputs?: boolean;
  /** 保留原文的最近工具输出条数（默认 6） */
  keepRecentToolMessages?: number;
  /** 可选：上下文窗口上限，用于计算冗余缓冲（Slack）健康度 */
  maxTokens?: number;
  /** 冗余缓冲保留比例（默认 0.15，即 15% 思考缓冲带） */
  slackRatio?: number;
  /** 可选：本轮动态注入的粘性技能指令块（后置到末尾 user 消息，严格保护 System Prompt Cache 前缀） */
  injectedSkillsText?: string;
}

export interface ContextSlackStatus {
  maxTokens: number;
  reservedSlackTokens: number;
  remainingBeforeSlack: number;
  slackHealthy: boolean;
}

export interface ContextPipelineResult {
  /** 装配后的最终消息列表（保证 System Prompt 前缀稳定，不修改原始输入数组） */
  messages: Message[];
  /** 本地估算明细（含 Tool Schema） */
  budget: ContextBudgetBreakdown;
  /** 被折叠的陈旧重复 read 次数 */
  foldedReadCount: number;
  /** 被时间衰减折叠的早期大工具输出次数 */
  decayedToolCount: number;
  /** 被入口噪声节流（去 ANSI/折叠重复行）的工具输出次数 */
  throttledToolCount: number;
  /** 通过折叠重复 read、衰减与入口节流累计节省的估算 Token 数 */
  savedTokens: number;
  /** 可选：上下文冗余缓冲（Slack）状态（传入 maxTokens 时提供） */
  slack?: ContextSlackStatus;
  /** 按文件归因的 read 占用排行（降序，供 /context detail 与 Web UI 观测） */
  topReadFiles: ContextFileAttribution[];
}

interface ParsedReadKey {
  path: string;
  rangeKey: string;
  isFullFile: boolean;
}

function parseReadToolArgs(rawArgs: string): ParsedReadKey | null {
  try {
    const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
    const path =
      typeof parsed.path === "string"
        ? parsed.path.trim()
        : typeof parsed.file_path === "string"
          ? parsed.file_path.trim()
          : "";
    if (!path) return null;
    const offset =
      typeof parsed.offset === "number"
        ? parsed.offset
        : typeof parsed.start_line === "number"
          ? parsed.start_line
          : undefined;
    const limit =
      typeof parsed.limit === "number"
        ? parsed.limit
        : typeof parsed.end_line === "number"
          ? parsed.end_line
          : undefined;
    const isFullFile = offset === undefined && limit === undefined;
    const rangeKey = isFullFile ? "*" : `${offset ?? 1}:${limit ?? "*"}`;
    return { path, rangeKey, isFullFile };
  } catch {
    return null;
  }
}

/**
 * 可观测上下文装配管线（ContextPipeline）：
 * 1. 严格保护 Prompt Cache 静态前缀（不改动 index 0 的 system 消息）；
 * 2. 自动折叠同一文件同一范围（或被后续整文件读取覆盖）的陈旧 `read` 工具输出，零损落盘历史；
 * 3. 输出按类别与按文件的 Token 归因，供 `/context detail` 与 RPC/Web UI 消费。
 */
export function runContextPipeline(
  options: ContextPipelineOptions,
): ContextPipelineResult {
  const foldEnabled = options.foldDuplicateReads ?? true;
  const decayEnabled = options.decayStaleToolOutputs ?? true;
  const throttleEnabled = options.throttleNoisyToolOutputs ?? true;
  const keepRecentTools = options.keepRecentToolMessages ?? 6;

  // 1. 建立 toolCallId -> read 参数映射，并定位需要保留原文的最近 N 条 tool 消息下标
  const readCallMap = new Map<string, ParsedReadKey>();
  const toolMessageIndices: number[] = [];
  for (let i = 0; i < options.messages.length; i++) {
    const m = options.messages[i]!;
    if (m.role === "assistant" && m.toolCalls) {
      for (const tc of m.toolCalls) {
        if (tc.name === "read") {
          const parsed = parseReadToolArgs(tc.arguments);
          if (parsed) readCallMap.set(tc.id, parsed);
        }
      }
    } else if (m.role === "tool") {
      toolMessageIndices.push(i);
    }
  }
  const recentToolSet = new Set(toolMessageIndices.slice(-keepRecentTools));

  // 2. 找出每个 (path, rangeKey) 与每个 path 整文件读取的「最后一次出现下标」
  const lastExactIdx = new Map<string, number>();
  const lastFullFileIdx = new Map<string, number>();

  for (let i = 0; i < options.messages.length; i++) {
    const m = options.messages[i]!;
    if (m.role !== "tool" || !m.toolCallId) continue;
    const info = readCallMap.get(m.toolCallId);
    if (!info) continue;
    // 只对非报错的成功读取做覆盖判定
    if (m.content.startsWith("错误:") || m.content.startsWith("Error:")) continue;
    lastExactIdx.set(`${info.path}@@${info.rangeKey}`, i);
    if (info.isFullFile) {
      lastFullFileIdx.set(info.path, i);
    }
  }

  // 3. 构造输出消息数组：折叠陈旧重复 read + 衰减早期大工具输出 + 近期输出入口节流，同时统计按文件归因
  let foldedReadCount = 0;
  let decayedToolCount = 0;
  let throttledToolCount = 0;
  let savedTokens = 0;
  const fileStats = new Map<string, ContextFileAttribution>();

  const assembled: Message[] = options.messages.map((m, idx) => {
    if (m.role !== "tool") return m;
    const info = m.toolCallId ? readCallMap.get(m.toolCallId) : undefined;
    if (!info) {
      // 非 read 类陈旧大工具输出（如多轮前的 bash/grep 日志）做时间衰减折叠，保工作记忆高信噪比
      if (decayEnabled && !recentToolSet.has(idx) && m.content.length >= 600) {
        const origTokens = estimateTokens(m.content);
        const headPreview = m.content
          .split(/\r?\n/)
          .slice(0, 2)
          .join(" | ")
          .slice(0, 140);
        const placeholder = `${headPreview}\n[已衰减折叠早期 ${m.name ?? "tool"} 输出（原 ~${origTokens} tokens），如需完整内容可重新执行]`;
        const newTokens = estimateTokens(placeholder);
        decayedToolCount++;
        savedTokens += Math.max(0, origTokens - newTokens);
        return { ...m, content: placeholder };
      }
      // 保留原文的近期大工具输出：仅在显式开启或包含 ANSI 脏码时做二次噪声节流，尊重“最近 N 条干净原文保留”契约
      const hasAnsiNoise = m.content.includes("\x1b[");
      if (
        (options.throttleNoisyToolOutputs === true ||
          (throttleEnabled && hasAnsiNoise)) &&
        m.content.length >= 400
      ) {
        const compressed = compressToolOutputNoise(m.content);
        if (compressed.savedChars >= 80) {
          const origTokens = estimateTokens(m.content);
          const newTokens = estimateTokens(compressed.text);
          throttledToolCount++;
          savedTokens += Math.max(0, origTokens - newTokens);
          return { ...m, content: compressed.text };
        }
      }
      return m;
    }

    const origTokens = estimateTokens(m.content);
    const stat = fileStats.get(info.path) ?? {
      path: info.path,
      reads: 0,
      tokens: 0,
      foldedReads: 0,
    };
    stat.reads++;

    const exactLatest = lastExactIdx.get(`${info.path}@@${info.rangeKey}`);
    const fullLatest = lastFullFileIdx.get(info.path);
    const isSuperseded =
      foldEnabled &&
      origTokens >= 80 &&
      ((exactLatest !== undefined && idx < exactLatest) ||
        (fullLatest !== undefined && idx < fullLatest));

    if (isSuperseded) {
      const placeholder = `[已折叠旧版 read: ${info.path} (${info.rangeKey}) — 后续已有更新读取，节省 ~${origTokens} tokens]`;
      const newTokens = estimateTokens(placeholder);
      foldedReadCount++;
      savedTokens += Math.max(0, origTokens - newTokens);
      stat.foldedReads++;
      stat.tokens += newTokens;
      fileStats.set(info.path, stat);
      return { ...m, content: placeholder };
    }

    stat.tokens += origTokens;
    fileStats.set(info.path, stat);
    return m;
  });

  // 4. 可选：动态粘性技能后置到末尾 user 消息（保持 System Prompt Cache 前缀不变）
  if (options.injectedSkillsText && options.injectedSkillsText.trim()) {
    for (let i = assembled.length - 1; i >= 0; i--) {
      if (assembled[i]!.role === "user") {
        assembled[i] = {
          ...assembled[i]!,
          content: `${assembled[i]!.content}\n\n${options.injectedSkillsText.trim()}`,
        };
        break;
      }
    }
  }

  const budget = analyzeContextBudget(assembled, options.toolDefinitions);
  const topReadFiles = [...fileStats.values()].sort(
    (a, b) => b.tokens - a.tokens,
  );
  const slackRatio = Math.max(0.05, Math.min(0.4, options.slackRatio ?? 0.15));
  const slack: ContextSlackStatus | undefined =
    options.maxTokens && options.maxTokens > 0
      ? (() => {
          const reservedSlackTokens = Math.floor(
            options.maxTokens * slackRatio,
          );
          const usableBudget = options.maxTokens - reservedSlackTokens;
          const remainingBeforeSlack = usableBudget - budget.totalTokens;
          return {
            maxTokens: options.maxTokens,
            reservedSlackTokens,
            remainingBeforeSlack,
            slackHealthy: remainingBeforeSlack >= 0,
          };
        })()
      : undefined;

  return {
    messages: assembled,
    budget,
    foldedReadCount,
    decayedToolCount,
    throttledToolCount,
    savedTokens,
    ...(slack ? { slack } : {}),
    topReadFiles,
  };
}
