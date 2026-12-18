import { randomBytes } from "node:crypto";
import { readFileSync, type statSync } from "node:fs";
import type { Message } from "../llm/types.ts";

export interface SessionMetaRecord {
  type: "session_meta";
  sessionId: string;
  createdAt: string;
  cwd: string;
  title?: string;
  model?: string | null;
  fastModel?: string | null;
  prompt?: string | null;
  gate?: "auto" | "off" | "strict" | null;
  reasoning?: Record<string, string | null>;
}

export interface SessionMessageNode {
  type: "message";
  id: string;
  parentId: string | null;
  createdAt: string;
  message: Message;
  windowTokens?: number;
}

export interface SessionBranchLabelRecord {
  type: "branch_label";
  nodeId: string;
  label: string;
  createdAt: string;
}

export interface SessionCompactionNode {
  type: "compaction";
  id: string;
  parentId: string | null;
  createdAt: string;
  summary: string;
  compactedCount: number;
  keptMessages: Message[];
}

export interface SessionHeadUpdateRecord {
  type: "head_update";
  headId: string | null;
  createdAt: string;
}

export type SessionTreeNode = SessionMessageNode | SessionCompactionNode;

export type SessionRecord =
  | SessionMetaRecord
  | SessionMessageNode
  | SessionCompactionNode
  | SessionBranchLabelRecord
  | SessionHeadUpdateRecord;

export interface SessionSummary {
  sessionId: string;
  filePath: string;
  createdAt: string;
  updatedAt: number;
  title: string;
  nodeCount: number;
  branchCount: number;
}

export interface SessionSearchHit {
  summary: SessionSummary;
  matchCount: number;
  snippet: string;
}

export function shortId(): string {
  return randomBytes(4).toString("hex");
}

export function makeSessionId(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${stamp}-${randomBytes(2).toString("hex")}`;
}

interface CachedSessionSummaryEntry {
  mtimeMs: number;
  size: number;
  summary: SessionSummary | null;
}

const MAX_SESSION_SUMMARY_CACHE = 512;
const sessionSummaryCache = new Map<string, CachedSessionSummaryEntry>();

export function parseSessionSummaryFromLines(
  filePath: string,
  mtimeMs: number,
  lines: string[],
): SessionSummary | null {
  let sessionId = "";
  let createdAt = "";
  let title = "";
  const nodeIds = new Set<string>();
  const parentIds = new Set<string>();

  for (const line of lines) {
    if (!line.trim()) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!rec || typeof rec !== "object") continue;
    const type = rec.type;
    if (type === "session_meta") {
      if (!sessionId && typeof rec.sessionId === "string") {
        sessionId = rec.sessionId;
        createdAt = typeof rec.createdAt === "string" ? rec.createdAt : "";
      }
      if (typeof rec.title === "string" && rec.title.trim()) {
        title = rec.title.trim();
      }
      continue;
    }
    if ((type === "message" || type === "compaction") && typeof rec.id === "string") {
      nodeIds.add(rec.id);
      if (typeof rec.parentId === "string" && rec.parentId) {
        parentIds.add(rec.parentId);
      }
    }
  }

  if (!sessionId || nodeIds.size === 0) return null;
  let leafCount = 0;
  for (const id of nodeIds) {
    if (!parentIds.has(id)) leafCount++;
  }

  return {
    sessionId,
    filePath,
    createdAt,
    updatedAt: mtimeMs,
    title: title || "(未命名会话)",
    nodeCount: nodeIds.size,
    branchCount: leafCount,
  };
}

export function getOrLoadSessionSummary(
  filePath: string,
  st: ReturnType<typeof statSync>,
): SessionSummary | null {
  const cached = sessionSummaryCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    sessionSummaryCache.delete(filePath);
    sessionSummaryCache.set(filePath, cached);
    return cached.summary;
  }

  const raw = readFileSync(filePath, "utf-8");
  const summary = parseSessionSummaryFromLines(filePath, st.mtimeMs, raw.split(/\r?\n/));
  if (sessionSummaryCache.size >= MAX_SESSION_SUMMARY_CACHE) {
    const oldestKey = sessionSummaryCache.keys().next().value;
    if (oldestKey !== undefined) sessionSummaryCache.delete(oldestKey);
  }
  sessionSummaryCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, summary });
  return summary;
}

export function summarizeSessionNode(node: SessionTreeNode): string {
  if (node.type === "compaction") {
    const preview = node.summary.replace(/\s+/g, " ").trim().slice(0, 42);
    return `🗜️ compaction(-${node.compactedCount} msgs, keep=${node.keptMessages.length}): ${preview}`;
  }
  const msg = node.message;
  if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
    const calls = msg.toolCalls.map((c) => c.name).join(",");
    const text = msg.content.replace(/\s+/g, " ").trim().slice(0, 30);
    return `assistant(calls:${calls})${text ? `: ${text}` : ""}`;
  }
  if (msg.role === "tool") {
    const preview = msg.content.replace(/\s+/g, " ").trim().slice(0, 42);
    return `tool(${msg.name}): ${preview}`;
  }
  const preview = msg.content.replace(/\s+/g, " ").trim().slice(0, 50);
  return `${msg.role}: ${preview}`;
}

export function formatBranchMarkdown(params: {
  sessionId: string;
  title: string;
  headId: string | null;
  cwd: string;
  activeMessages: Message[];
  userName?: string;
}): string {
  const displayUser = params.userName?.trim() || "you";
  const header = [
    `# ${params.title || `ForkAgent 会话 ${params.sessionId}`}`,
    "",
    `- **Session ID**: \`${params.sessionId}\``,
    `- **HEAD**: \`${params.headId ?? "root"}\``,
    `- **工作目录**: \`${params.cwd}\``,
    `- **导出时间**: ${new Date().toISOString()}`,
    "",
    "---",
    "",
  ];
  const body: string[] = [];
  for (const m of params.activeMessages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      body.push(`## 👤 ${displayUser}`, "", m.content.trim(), "");
    } else if (m.role === "assistant") {
      body.push("## ✦ ForkAgent", "");
      if (m.content.trim()) body.push(m.content.trim(), "");
      if (m.toolCalls && m.toolCalls.length > 0) {
        body.push(`> ⚙ 调用工具: ${m.toolCalls.map((c) => `\`${c.name}\``).join(", ")}`, "");
      }
    } else if (m.role === "tool") {
      const preview = m.content.trim().slice(0, 600);
      body.push(
        `<details><summary>工具结果: ${m.name}</summary>`,
        "",
        "```text",
        preview + (m.content.trim().length > 600 ? "\n...(已截断)" : ""),
        "```",
        "",
        "</details>",
        "",
      );
    }
  }
  if (body.length === 0) body.push("*(当前分支暂无对话内容)*", "");
  return [...header, ...body].join("\n");
}

export function renderSessionTreeAscii(params: {
  nodes: Map<string, SessionTreeNode>;
  children: Map<string | null, string[]>;
  labels: Map<string, string[]>;
  headId: string | null;
}): string {
  const roots = params.children.get(null) ?? [];
  if (roots.length === 0) return "(当前会话暂无消息节点)";
  const lines: string[] = [];
  const visit = (nodeId: string, prefix: string, isLast: boolean, isRoot: boolean) => {
    const node = params.nodes.get(nodeId);
    if (!node) return;
    const connector = isRoot ? "" : isLast ? "└─ " : "├─ ";
    const headMark = node.id === params.headId ? " *HEAD*" : "";
    const tagList = params.labels.get(node.id);
    const tagText = tagList && tagList.length > 0 ? ` [${tagList.join(", ")}]` : "";
    lines.push(`${prefix}${connector}[${node.id}]${headMark}${tagText} ${summarizeSessionNode(node)}`);
    const kids = params.children.get(node.id) ?? [];
    const childPrefix = isRoot ? "" : prefix + (isLast ? "   " : "│  ");
    kids.forEach((kidId, idx) => visit(kidId, childPrefix, idx === kids.length - 1, false));
  };
  roots.forEach((rootId, idx) => visit(rootId, "", idx === roots.length - 1, true));
  return lines.join("\n");
}
