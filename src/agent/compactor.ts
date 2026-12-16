import { completeText } from "../llm/complete.ts";
import { isFastModelFatallyUnhealthy } from "../llm/health.ts";
import type { LLMClient, Message } from "../llm/types.ts";
import { formatCompactionBoundaryMessage } from "../session/compaction-format.ts";
import { tryParseToolArgsObject } from "../tools/types.ts";
import { analyzeContextBudget } from "./context.ts";

export { formatCompactionBoundaryMessage };

export interface CompactionSplit {
  /** 待送去给小脑压缩的早期消息 */
  toCompact: Message[];
  /** 原样保留的最近消息（保证从干净边界开始，绝不劈断 tool_calls + tool 组） */
  toKeep: Message[];
}

export interface CompactOptions {
  client: LLMClient;
  fastModel: string;
  /** 不含 system 的当前活跃分支消息 */
  historyMessages: Message[];
  keepRecentMessages?: number;
  focusHint?: string;
  timeoutMs?: number;
}

export interface CompactResult {
  summary: string;
  compactedCount: number;
  keptMessages: Message[];
  tokensBefore: number;
  tokensAfter: number;
  durationMs: number;
}

/**
 * 安全切分待压缩消息与保留消息：
 * 关键规则：绝不能把 `assistant(toolCalls)` 与紧随其后的 `role: "tool"` 从中间劈断，
 * 否则后续发给 OpenAI/DeepSeek/GLM API 会报 400（孤立 tool 消息）。
 * 1. 优先向前回退到干净的 `user` 消息起点；
 * 2. 若处于超长单轮多步工具链（仅首条为 `user`，后跟数十步 `assistant(toolCalls)+tool`），
 *    回退到最近的非 `tool`（即 `assistant`）边界，避免长单轮任务完全无法压缩撑爆窗口。
 */
export function splitForCompaction(
  historyMessages: Message[],
  keepRecentMessages = 6,
): CompactionSplit {
  if (historyMessages.length <= keepRecentMessages) {
    return { toCompact: [], toKeep: [...historyMessages] };
  }

  const targetCut = Math.max(0, historyMessages.length - keepRecentMessages);

  // 1) 优先向前回退至干净的 user 边界
  let cutIdx = targetCut;
  while (cutIdx > 0 && historyMessages[cutIdx]!.role !== "user") {
    cutIdx--;
  }

  // 2) 若整段都是同一轮 user 触发的长工具链，则退而对齐到不劈断 tool_calls/tool 组的 assistant 边界
  if (cutIdx === 0) {
    let fallbackIdx = targetCut;
    while (fallbackIdx > 0 && historyMessages[fallbackIdx]!.role === "tool") {
      fallbackIdx--;
    }
    if (fallbackIdx > 0) {
      cutIdx = fallbackIdx;
    }
  }

  if (cutIdx === 0) {
    return { toCompact: [], toKeep: [...historyMessages] };
  }

  return {
    toCompact: historyMessages.slice(0, cutIdx),
    toKeep: historyMessages.slice(cutIdx),
  };
}

const MAX_TRANSCRIPT_CHARS = 16_000;
const HEAD_ANCHOR_CHARS = 4_000;
const TAIL_TRAJECTORY_CHARS = 10_500;

interface CompactionLedger {
  priorCompactions: string[];
  modifiedFiles: string[];
  readOnlyFiles: string[];
  recentCommands: string[];
  unresolvedErrors: string[];
  toolStats: string;
}

function extractCompactionLedger(messages: Message[]): CompactionLedger {
  const priorCompactions: string[] = [];
  const touchedFiles = new Set<string>();
  const modifiedFiles = new Set<string>();
  const recentCommands: string[] = [];
  const toolCounts = new Map<string, number>();
  const callNameById = new Map<string, string>();
  const latestErrorByTool = new Map<string, string>();

  for (const m of messages) {
    if (m.role === "user" && m.content.includes("<context_compaction")) {
      const cleaned = m.content
        .replace(/<\/?context_compaction[^>]*>/g, "")
        .trim();
      if (cleaned) priorCompactions.push(cleaned.slice(0, 1800));
      continue;
    }
    if (m.role === "assistant" && m.toolCalls) {
      for (const tc of m.toolCalls) {
        callNameById.set(tc.id, tc.name);
        toolCounts.set(tc.name, (toolCounts.get(tc.name) ?? 0) + 1);
        const parsed = tryParseToolArgsObject(tc.arguments);
        if (parsed) {
          const rawP =
            typeof parsed.path === "string"
              ? parsed.path
              : typeof parsed.file_path === "string"
                ? parsed.file_path
                : "";
          const p = rawP.trim();
          if (p) {
            touchedFiles.add(p);
            if (tc.name === "write" || tc.name === "edit") {
              modifiedFiles.add(p);
            }
          }
          if (Array.isArray(parsed.files)) {
            for (const f of parsed.files) {
              if (f && typeof f === "object" && typeof (f as { path?: unknown }).path === "string") {
                const fp = (f as { path: string }).path.trim();
                if (fp) touchedFiles.add(fp);
              }
            }
          }
          if (tc.name === "bash" && typeof parsed.command === "string" && parsed.command.trim()) {
            recentCommands.push(parsed.command.trim().slice(0, 100));
          }
        }
      }
      continue;
    }
    if (m.role === "tool") {
      const toolName = (m.toolCallId && callNameById.get(m.toolCallId)) || m.name || "tool";
      const trimmed = m.content.trim();
      const isErr =
        trimmed.startsWith("Error:") ||
        trimmed.startsWith("错误:") ||
        trimmed.startsWith("⛔") ||
        /^exit_code=(?!0\b)\d+/.test(trimmed);
      if (isErr) {
        latestErrorByTool.set(
          toolName,
          `${toolName}: ${trimmed.replace(/\s+/g, " ").slice(0, 160)}`,
        );
      } else {
        latestErrorByTool.delete(toolName);
      }
    }
  }

  const readOnlyFiles = [...touchedFiles].filter((f) => !modifiedFiles.has(f));
  const toolStats = [...toolCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, cnt]) => `${name}×${cnt}`)
    .join(", ");

  return {
    priorCompactions,
    modifiedFiles: [...modifiedFiles],
    readOnlyFiles,
    recentCommands: recentCommands.slice(-5),
    unresolvedErrors: [...latestErrorByTool.values()],
    toolStats,
  };
}

/**
 * 构造喂给小脑压缩器的高保真转录稿（首尾双锚点 + 确定性文件/报错账本）：
 * 解决原先单纯 `.slice(-16_000)` 在超长会话中直接切丢首轮用户原始需求与上一轮 `<context_compaction>` 摘要的“二次压缩失忆”缺陷。
 */
export function formatMessagesForCompactor(messages: Message[]): string {
  const ledger = extractCompactionLedger(messages);
  const chunks: string[] = [];
  for (const m of messages) {
    switch (m.role) {
      case "user":
        chunks.push(`[USER]\n${m.content.slice(0, 1400)}`);
        break;
      case "assistant": {
        const calls =
          m.toolCalls && m.toolCalls.length > 0
            ? ` (calls: ${m.toolCalls.map((c) => `${c.name}(${c.arguments.slice(0, 120)})`).join(", ")})`
            : "";
        chunks.push(`[ASSISTANT${calls}]\n${m.content.slice(0, 1200)}`);
        break;
      }
      case "tool":
        chunks.push(`[TOOL:${m.name}]\n${m.content.slice(0, 600)}`);
        break;
    }
  }

  const ledgerLines: string[] = [];
  if (ledger.modifiedFiles.length > 0) {
    ledgerLines.push(`已修改文件: ${ledger.modifiedFiles.slice(0, 15).join(", ")}`);
  }
  if (ledger.recentCommands.length > 0) {
    ledgerLines.push(`近期执行命令: ${ledger.recentCommands.join(" | ")}`);
  }
  if (ledger.unresolvedErrors.length > 0) {
    ledgerLines.push(`尚未消除报错: ${ledger.unresolvedErrors.join(" ; ")}`);
  }
  const ledgerBlock =
    ledgerLines.length > 0
      ? `[客观执行账本]\n${ledgerLines.join("\n")}\n\n`
      : "";

  const fullText = chunks.join("\n\n");
  if (ledgerBlock.length + fullText.length <= MAX_TRANSCRIPT_CHARS) {
    return `${ledgerBlock}${fullText}`;
  }

  const headPart = fullText.slice(0, HEAD_ANCHOR_CHARS);
  const tailPart = fullText.slice(-TAIL_TRAJECTORY_CHARS);
  return `${ledgerBlock}${headPart}\n\n... [中段对话已由上方客观账本归纳] ...\n\n${tailPart}`;
}

export function buildFallbackSummary(messages: Message[]): string {
  const ledger = extractCompactionLedger(messages);
  const realUserMessages = messages.filter(
    (m) => m.role === "user" && !m.content.includes("<context_compaction"),
  );
  const firstUser = realUserMessages[0];
  const recentUsers = realUserMessages.slice(firstUser ? 1 : 0).slice(-5);
  const userPoints: string[] = [];
  if (firstUser) {
    userPoints.push(
      `- 初始核心目标: ${firstUser.content.replace(/\s+/g, " ").slice(0, 180)}`,
    );
  }
  for (const m of recentUsers) {
    userPoints.push(
      `- 后续用户指令: ${m.content.replace(/\s+/g, " ").slice(0, 140)}`,
    );
  }

  const recentConclusions = messages
    .filter((m) => m.role === "assistant" && m.content.trim().length > 0)
    .slice(-3)
    .map((m) => `- 阶段进展: ${m.content.replace(/\s+/g, " ").slice(0, 160)}`);

  const lines: string[] = ["### 已压缩早期对话要点（离线降级摘要）"];
  if (ledger.priorCompactions.length > 0) {
    lines.push(
      `- 继承前序压缩记忆: ${ledger.priorCompactions[ledger.priorCompactions.length - 1]!.replace(/\s+/g, " ").slice(0, 420)}`,
    );
  }
  lines.push(...userPoints);
  if (recentConclusions.length > 0) {
    lines.push(...recentConclusions);
  }
  if (ledger.modifiedFiles.length > 0) {
    lines.push(`- 已修改文件: ${ledger.modifiedFiles.slice(0, 12).join(", ")}`);
  }
  if (ledger.readOnlyFiles.length > 0) {
    lines.push(`- 已查阅文件: ${ledger.readOnlyFiles.slice(0, 12).join(", ")}`);
  }
  if (ledger.recentCommands.length > 0) {
    lines.push(`- 已执行命令: ${ledger.recentCommands.join(" | ")}`);
  }
  if (ledger.unresolvedErrors.length > 0) {
    lines.push(`- 待修复报错: ${ledger.unresolvedErrors.join(" ; ")}`);
  }
  if (ledger.toolStats) {
    lines.push(`- 历史工具调用: ${ledger.toolStats}`);
  }
  lines.push(`- 共压缩 ${messages.length} 条历史消息。`);
  return lines.join("\n");
}

/**
 * 调用小脑模型（fastModel）将早期历史浓缩为高密度结构化摘要。
 */
export async function compactHistoryWithFastModel(
  options: CompactOptions,
): Promise<CompactResult> {
  const start = performance.now();
  const keepRecent = options.keepRecentMessages ?? 6;
  const { toCompact, toKeep } = splitForCompaction(
    options.historyMessages,
    keepRecent,
  );

  if (toCompact.length === 0) {
    throw new Error(
      `当前活跃分支历史较短（仅 ${options.historyMessages.length} 条），暂无需压缩。`,
    );
  }

  const tokensBefore = analyzeContextBudget(options.historyMessages).totalTokens;
  const transcript = formatMessagesForCompactor(toCompact);

  let summary: string;
  if (isFastModelFatallyUnhealthy(options.client)) {
    summary = buildFallbackSummary(toCompact);
  } else {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 25_000);
    try {
      const { text } = await completeText({
        client: options.client,
        model: options.fastModel,
        systemPrompt: [
          "你是 Coding Agent 的上下文压缩专家（Compactor）。",
          "请将以下较早的对话与工具调用记录浓缩为一份**高密度、无废话的中文 Markdown 交接摘要**，供主模型无缝继续工作。",
          "必须包含以下 4 个小节（无内容可简写“无”）：",
          "1. **已完成目标与结论**",
          "2. **涉及的文件路径、符号与关键代码变更**",
          "3. **已确认的约束、用户偏好与踩过的坑**",
          "4. **当前未完成事项 / 下一步**",
          "严禁编造未出现过的文件名或命令结果。",
        ].join("\n"),
        prompt: [
          options.focusHint ? `用户要求重点保留：${options.focusHint}\n` : "",
          `待压缩历史（共 ${toCompact.length} 条消息）：\n${transcript}`,
        ]
          .filter(Boolean)
          .join("\n"),
        temperature: 0.1,
        maxTokens: 1200,
        signal: controller.signal,
      });
      summary = text.trim() || buildFallbackSummary(toCompact);
    } catch {
      summary = buildFallbackSummary(toCompact);
    } finally {
      clearTimeout(timer);
    }
  }

  const compactedPreview: Message[] = [
    { role: "user", content: formatCompactionBoundaryMessage(summary, toCompact.length) },
    ...toKeep,
  ];
  const tokensAfter = analyzeContextBudget(compactedPreview).totalTokens;

  return {
    summary,
    compactedCount: toCompact.length,
    keptMessages: toKeep,
    tokensBefore,
    tokensAfter,
    durationMs: Math.round(performance.now() - start),
  };
}
