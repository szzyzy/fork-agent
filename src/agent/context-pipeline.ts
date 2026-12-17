import type { Message, ToolDefinition } from "../llm/types.ts";
import { compressToolOutputNoise } from "../tools/output-spill.ts";
import { tryParseToolArgsObject, type ToolProjectionRule } from "../tools/types.ts";
import {
  analyzeContextBudget,
  estimateTokens,
  type ContextBudgetBreakdown,
} from "./context.ts";
import { projectToolResult } from "./result-projector.ts";

export interface ContextFileAttribution {
  path: string;
  reads: number;
  tokens: number;
  foldedReads: number;
}

export interface ContextPipelineOptions {
  messages: Message[];
  toolDefinitions?: ToolDefinition[];
  /** 可选：工作区根目录，用于将绝对路径与相对路径归一化为同一文件键 */
  cwd?: string;
  /** 是否自动折叠同一文件同一范围（或全文件）的陈旧重复 read 输出，以及被后续 write/edit 覆盖的过期 read（默认 true，不改磁盘 JSONL） */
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
  /** 可选：当前路由 Prompt Cache 是否处于热态（warm 时自动跳过回溯改写历史消息，保护 Append-Only 前缀） */
  cacheWarm?: boolean;
  /** 可选：当前上下文窗口占用比例（0~1），达到 0.70 时即便热态也优先释放窗口空间 */
  contextPressureRatio?: number;
  /** 可选：本轮动态注入的粘性技能指令块（后置到末尾 user 消息，严格保护 System Prompt Cache 前缀） */
  injectedSkillsText?: string;
  /** 可选：会话中途增量变更（如 USER.md / AGENTS.md 刷新）以 <context_delta> 后置到末尾 user 消息，绝不改写 system */
  contextDeltaText?: string;
  /** 可选：工具出参投影开关（默认开启：对大 JSON/宽表与长日志在送模型前结构化投影，原文无损落盘） */
  projectToolResults?: boolean;
  /** 可选：按工具名或 server.tool 索引的出参投影规则表 */
  toolProjections?: Record<string, ToolProjectionRule>;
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
  /** 被折叠的陈旧重复或写后过期 read 次数 */
  foldedReadCount: number;
  /** 其中因后续发生成功 write/edit 而自动折叠的过期 read 次数 */
  invalidatedReadCount: number;
  /** 上次 read 后已被 write/edit 修改且尚未重新 read 的文件路径列表 */
  staleUnreadFiles: string[];
  /** 被时间衰减折叠的早期大工具输出次数 */
  decayedToolCount: number;
  /** 被入口噪声节流（去 ANSI/折叠重复行）的工具输出次数 */
  throttledToolCount: number;
  /** 通过折叠重复 read、衰减与入口节流累计节省的估算 Token 数 */
  savedTokens: number;
  /** 是否因 Prompt Cache 处于热态而跳过历史回溯折叠/衰减（保护 Append-Only KV Cache 前缀） */
  prefixPreservedForCache: boolean;
  /** 可选：上下文冗余缓冲（Slack）状态（传入 maxTokens 时提供） */
  slack?: ContextSlackStatus;
  /** 按文件归因的 read 占用排行（降序，供 /context detail 与 Web UI 观测） */
  topReadFiles: ContextFileAttribution[];
}

interface ParsedReadKey {
  /** 归一化后的唯一路径键（如 src/a.ts） */
  path: string;
  rangeKey: string;
  isFullFile: boolean;
}

/**
 * 零依赖统一上下文路径归一化：
 * 将 `./src/a.ts`、`src\\a.ts`、`src//a.ts` 与 `<cwd>/src/a.ts` 归一为同一键，消除重复 read / 写后失效漏识别。
 */
export function normalizeContextPath(rawPath: string, cwd?: string): string {
  let p = rawPath.trim().replace(/\\/g, "/");
  if (!p) return "";
  if (cwd) {
    const normCwd = cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (normCwd && p.startsWith(`${normCwd}/`)) {
      p = p.slice(normCwd.length + 1);
    }
  }
  p = p.replace(/\/+/g, "/");
  while (p.startsWith("./")) {
    p = p.slice(2);
  }
  if (p.length > 1 && p.endsWith("/")) {
    p = p.replace(/\/+$/, "");
  }
  return p;
}

function isErrorToolOutput(content: string): boolean {
  const trimmed = content.trimStart();
  return (
    trimmed.startsWith("Error:") ||
    trimmed.startsWith("错误:") ||
    trimmed.startsWith("⛔") ||
    trimmed.startsWith("[已中止]") ||
    trimmed.startsWith("[防越权护栏") ||
    trimmed.startsWith("[Ask 审批模式]") ||
    trimmed.startsWith("[用户已拒绝]") ||
    trimmed.startsWith("[用户选择跳过]") ||
    trimmed.startsWith("安全护栏")
  );
}

function parseReadToolArgs(rawArgs: string, cwd?: string): ParsedReadKey | null {
  const parsed = tryParseToolArgsObject(rawArgs);
  if (!parsed) return null;
  const rawPath =
    typeof parsed.path === "string"
      ? parsed.path
      : typeof parsed.file_path === "string"
        ? parsed.file_path
        : "";
  const path = normalizeContextPath(rawPath, cwd);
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
}

function parseMutatingToolPath(rawArgs: string, cwd?: string): string | null {
  const parsed = tryParseToolArgsObject(rawArgs);
  if (!parsed) return null;
  const rawPath =
    typeof parsed.path === "string"
      ? parsed.path
      : typeof parsed.file_path === "string"
        ? parsed.file_path
        : "";
  const norm = normalizeContextPath(rawPath, cwd);
  return norm || null;
}

function parseBatchReadPaths(rawArgs: string, cwd?: string): string[] {
  const parsed = tryParseToolArgsObject(rawArgs);
  if (!parsed) return [];
  const out: string[] = [];
  if (Array.isArray(parsed.paths)) {
    for (const item of parsed.paths) {
      if (typeof item === "string") {
        const norm = normalizeContextPath(item, cwd);
        if (norm) out.push(norm);
      }
    }
  }
  if (Array.isArray(parsed.files)) {
    for (const item of parsed.files) {
      if (item && typeof item === "object" && typeof (item as { path?: unknown }).path === "string") {
        const norm = normalizeContextPath((item as { path: string }).path, cwd);
        if (norm) out.push(norm);
      }
    }
  }
  return out;
}

/**
 * 判定是否应为保护 Prompt Cache 热前缀而跳过回溯改写历史消息（Append-Only Prefix 策略）：
 * 仅当缓存处于 warm 状态且窗口压力低于阈值（默认 70%）时跳过；冷态或高压力时正常折叠释压。
 */
export function shouldPreserveWarmPrefix(options: {
  cacheWarm?: boolean;
  contextPressureRatio?: number;
  preserveThreshold?: number;
}): boolean {
  if (!options.cacheWarm) return false;
  const threshold = options.preserveThreshold ?? 0.7;
  return (options.contextPressureRatio ?? 0) < threshold;
}

/**
 * 可观测上下文装配管线（ContextPipeline）：
 * 1. 严格保护 Prompt Cache 静态前缀（不改动 index 0 的 system 消息，热态且低压力时跳过回溯改写历史消息）；
 * 2. 冷态或高压力时自动折叠陈旧重复 `read` 与衰减早期大工具输出，零损落盘历史；
 * 3. 输出按类别与按文件的 Token 归因，供 `/context detail` 与 RPC/Web UI 消费。
 */
export function runContextPipeline(
  options: ContextPipelineOptions,
): ContextPipelineResult {
  const prefixPreservedForCache = shouldPreserveWarmPrefix({
    cacheWarm: options.cacheWarm,
    contextPressureRatio: options.contextPressureRatio,
  });
  const foldEnabled = !prefixPreservedForCache && (options.foldDuplicateReads ?? true);
  const decayEnabled = !prefixPreservedForCache && (options.decayStaleToolOutputs ?? true);
  const throttleEnabled = !prefixPreservedForCache && (options.throttleNoisyToolOutputs ?? true);
  const keepRecentTools = options.keepRecentToolMessages ?? 6;

  // 1. 建立 toolCallId -> read / batch_read / write|edit 参数映射，并定位需要保留原文的最近 N 条 tool 消息下标
  const readCallMap = new Map<string, ParsedReadKey>();
  const batchReadCallMap = new Map<string, string[]>();
  const mutationCallMap = new Map<string, string>();
  const toolMessageIndices: number[] = [];
  for (let i = 0; i < options.messages.length; i++) {
    const m = options.messages[i]!;
    if (m.role === "assistant" && m.toolCalls) {
      for (const tc of m.toolCalls) {
        if (tc.name === "read") {
          const parsed = parseReadToolArgs(tc.arguments, options.cwd);
          if (parsed) readCallMap.set(tc.id, parsed);
        } else if (tc.name === "write" || tc.name === "edit") {
          const mutPath = parseMutatingToolPath(tc.arguments, options.cwd);
          if (mutPath) mutationCallMap.set(tc.id, mutPath);
        } else if (tc.name === "batch_read") {
          const paths = parseBatchReadPaths(tc.arguments, options.cwd);
          if (paths.length > 0) batchReadCallMap.set(tc.id, paths);
        }
      }
    } else if (m.role === "tool") {
      toolMessageIndices.push(i);
    }
  }
  const recentToolSet = new Set(toolMessageIndices.slice(-keepRecentTools));

  // 2. 找出每个 (path, rangeKey)、整文件读取、任意读取以及成功 write/edit 的「最后一次出现下标」
  const lastExactIdx = new Map<string, number>();
  const lastFullFileIdx = new Map<string, number>();
  const firstReadIdx = new Map<string, number>();
  const lastAnyReadIdx = new Map<string, number>();
  const lastMutationIdx = new Map<string, number>();

  for (let i = 0; i < options.messages.length; i++) {
    const m = options.messages[i]!;
    if (m.role !== "tool" || !m.toolCallId) continue;
    if (isErrorToolOutput(m.content)) continue;

    const mutPath = mutationCallMap.get(m.toolCallId);
    if (mutPath) {
      lastMutationIdx.set(mutPath, i);
      continue;
    }

    const batchPaths = batchReadCallMap.get(m.toolCallId);
    if (batchPaths) {
      for (const bp of batchPaths) {
        if (!firstReadIdx.has(bp)) firstReadIdx.set(bp, i);
        lastAnyReadIdx.set(bp, i);
      }
      continue;
    }

    const info = readCallMap.get(m.toolCallId);
    if (!info) continue;
    if (!firstReadIdx.has(info.path)) firstReadIdx.set(info.path, i);
    lastAnyReadIdx.set(info.path, i);
    lastExactIdx.set(`${info.path}@@${info.rangeKey}`, i);
    if (info.isFullFile) {
      lastFullFileIdx.set(info.path, i);
    }
  }

  // 检测「先 read、后被 edit/write 修改、且此后从未重读」的文件列表
  const staleUnreadFiles: string[] = [];
  for (const [mutPath, mutIdx] of lastMutationIdx.entries()) {
    const earliestRead = firstReadIdx.get(mutPath);
    const latestRead = lastAnyReadIdx.get(mutPath);
    if (
      earliestRead !== undefined &&
      earliestRead < mutIdx &&
      (latestRead === undefined || latestRead < mutIdx)
    ) {
      staleUnreadFiles.push(mutPath);
    }
  }

  // 3. 构造输出消息数组：折叠陈旧重复/写后过期 read + 衰减早期大工具输出 + 近期输出入口节流，同时统计按文件归因
  let foldedReadCount = 0;
  let invalidatedReadCount = 0;
  let decayedToolCount = 0;
  let throttledToolCount = 0;
  let savedTokens = 0;
  const fileStats = new Map<string, ContextFileAttribution>();

  const lastToolMsgIdx = (() => {
    for (let i = options.messages.length - 1; i >= 0; i--) {
      if (options.messages[i]?.role === "tool") return i;
    }
    return -1;
  })();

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
      // 保留原文的近期大工具输出：结构化出参投影（热态保护历史前缀，但最新一条工具输出仍允许投影防大 JSON 撑爆上下文）
      if (
        options.projectToolResults !== false &&
        (!prefixPreservedForCache || idx === lastToolMsgIdx)
      ) {
        const proj = projectToolResult(m.name, m.content, {
          cwd: options.cwd,
          rulesByTool: options.toolProjections,
        });
        if (proj.projected) {
          const origTokens = estimateTokens(m.content);
          const newTokens = estimateTokens(proj.output);
          throttledToolCount++;
          savedTokens += Math.max(0, origTokens - newTokens);
          return { ...m, content: proj.output };
        }
      }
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
    const mutLatest = lastMutationIdx.get(info.path);
    const isInvalidatedByMutation =
      foldEnabled &&
      !isErrorToolOutput(m.content) &&
      origTokens >= 40 &&
      mutLatest !== undefined &&
      idx < mutLatest;
    const isSupersededByNewerRead =
      foldEnabled &&
      !isInvalidatedByMutation &&
      origTokens >= 80 &&
      ((exactLatest !== undefined && idx < exactLatest) ||
        (fullLatest !== undefined && idx < fullLatest));

    if (isInvalidatedByMutation || isSupersededByNewerRead) {
      const placeholder = isInvalidatedByMutation
        ? `[已折叠过期 read: ${info.path} (${info.rangeKey}) — 该文件随后已被 edit/write 修改，旧行号与内容已失效；如需继续编辑请先 read 最新内容，节省 ~${origTokens} tokens]`
        : `[已折叠旧版 read: ${info.path} (${info.rangeKey}) — 后续已有更新读取，节省 ~${origTokens} tokens]`;
      const newTokens = estimateTokens(placeholder);
      foldedReadCount++;
      if (isInvalidatedByMutation) invalidatedReadCount++;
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

  // 4. 可选：动态粘性技能、中途系统增量 (<context_delta>) 及热态过期 read 警示 (<stale_reads_notice>) 后置到末尾 user 消息
  // 注意：热态 <stale_reads_notice> 仅在最末尾消息确为本轮新 user 消息时挂载，绝不回溯改写历史中间的旧 user 消息
  const tailIsFreshUser =
    assembled.length > 0 && assembled[assembled.length - 1]!.role === "user";
  const tailAdditions: string[] = [];
  if (prefixPreservedForCache && tailIsFreshUser && staleUnreadFiles.length > 0) {
    tailAdditions.push(
      `<stale_reads_notice>\n注意：以下文件在上次 read 后已被 edit/write 修改且尚未重读（${staleUnreadFiles.slice(0, 8).join(", ")}）。上下文中的旧 read 行号与片段已过期，如需再次 edit 请先局部 read 最新内容。\n</stale_reads_notice>`,
    );
  }
  if (options.contextDeltaText && options.contextDeltaText.trim()) {
    tailAdditions.push(options.contextDeltaText.trim());
  }
  if (options.injectedSkillsText && options.injectedSkillsText.trim()) {
    tailAdditions.push(options.injectedSkillsText.trim());
  }
  if (tailAdditions.length > 0) {
    const joined = tailAdditions.join("\n\n");
    for (let i = assembled.length - 1; i >= 0; i--) {
      if (assembled[i]!.role === "user") {
        assembled[i] = {
          ...assembled[i]!,
          content: `${assembled[i]!.content}\n\n${joined}`,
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
    invalidatedReadCount,
    staleUnreadFiles,
    decayedToolCount,
    throttledToolCount,
    savedTokens,
    prefixPreservedForCache,
    ...(slack ? { slack } : {}),
    topReadFiles,
  };
}
