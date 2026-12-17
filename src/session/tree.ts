import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { formatCompactionBoundaryMessage } from "./compaction-format.ts";
import { repairDanglingToolCalls } from "../llm/protocol-repair.ts";
import type { Message } from "../llm/types.ts";
import { getDlpService } from "../security/service.ts";

/**
 * 树形 JSONL 会话存储（借鉴 Pi 的 append-only 对话树设计，真正实现 ForkAgent 的分叉与回滚）
 *
 * 每行是一条独立 JSON 记录（只追加不覆写，崩溃安全）：
 *   1. session_meta  — 会话元信息（创建时写入，也用于更新标题）
 *   2. message       — 对话树节点（id + parentId + Message）
 *   3. branch_label  — 给任意节点贴分支/分叉标签
 *
 * 当前活跃上下文 = 从 headId 沿 parentId 一路回溯到根节点，再反序得到的线性 Message[]。
 */

export interface SessionMetaRecord {
  type: "session_meta";
  sessionId: string;
  createdAt: string;
  cwd: string;
  title?: string;
  /** 可选：该会话专属的大脑模型覆盖（`/model -s` 写入；null 表示清除回退默认配置） */
  model?: string | null;
  /** 可选：该会话专属的小脑模型覆盖（`/fast-model -s` 写入；null 表示清除回退默认配置） */
  fastModel?: string | null;
  /** 可选：该会话专属的 Prompt 预设覆盖（`/prompt` 写入；null 表示清除回退默认配置） */
  prompt?: string | null;
  /** 可选：该会话专属的意图门禁覆盖（`/gate` 写入；null 表示清除回退默认配置） */
  gate?: "auto" | "off" | "strict" | null;
  /** 可选：该会话专属的思考级别覆盖（`/think -s` 写入，按模型 ID 映射；null 表示清除该模型覆盖） */
  reasoning?: Record<string, string | null>;
}

export interface SessionMessageNode {
  type: "message";
  id: string;
  parentId: string | null;
  createdAt: string;
  message: Message;
  /** 可选：该节点落盘时最近一步 API 真实回传的窗口占用 Token（prompt+completion），供 /resume /checkout 精准还原 */
  windowTokens?: number;
}

export interface SessionBranchLabelRecord {
  type: "branch_label";
  nodeId: string;
  label: string;
  createdAt: string;
}

/**
 * 无损压缩边界节点（append-only）：
 * 挂在当前 HEAD 下并推进 HEAD，不删除任何更早历史节点。
 * 回溯活跃分支时遇到该节点即停止向上遍历，改用 summary + keptMessages 组装轻量上下文。
 */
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
  /** 文件最后活跃时间（ms），用于排序与 3 天过期清理 */
  updatedAt: number;
  title: string;
  nodeCount: number;
  branchCount: number;
}

function shortId(): string {
  return randomBytes(4).toString("hex");
}

function makeSessionId(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${stamp}-${randomBytes(2).toString("hex")}`;
}

export interface SessionSearchHit {
  summary: SessionSummary;
  matchCount: number;
  snippet: string;
}

interface CachedSessionSummaryEntry {
  mtimeMs: number;
  size: number;
  summary: SessionSummary | null;
}

const MAX_SESSION_SUMMARY_CACHE = 512;
const sessionSummaryCache = new Map<string, CachedSessionSummaryEntry>();

function parseSessionSummaryFromLines(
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

function getOrLoadSessionSummary(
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
  const summary = parseSessionSummaryFromLines(
    filePath,
    st.mtimeMs,
    raw.split(/\r?\n/),
  );
  if (sessionSummaryCache.size >= MAX_SESSION_SUMMARY_CACHE) {
    const oldestKey = sessionSummaryCache.keys().next().value;
    if (oldestKey !== undefined) sessionSummaryCache.delete(oldestKey);
  }
  sessionSummaryCache.set(filePath, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    summary,
  });
  return summary;
}

export class SessionTree {
  public readonly sessionId: string;
  public readonly filePath: string;
  public readonly createdAt: string;
  public readonly cwd: string;
  public title: string;
  public modelOverride?: string;
  public fastModelOverride?: string;
  public promptOverride?: string;
  public gateOverride?: "auto" | "off" | "strict";
  public readonly reasoningOverrides: Record<string, string> = {};

  /** 当前指针（类似 Git 的 HEAD）：新消息会挂在这个节点下面 */
  public headId: string | null = null;

  private readonly nodes = new Map<string, SessionTreeNode>();
  private readonly children = new Map<string | null, string[]>();
  private readonly labels = new Map<string, string[]>();

  private constructor(meta: SessionMetaRecord, filePath: string) {
    this.sessionId = meta.sessionId;
    this.filePath = filePath;
    this.createdAt = meta.createdAt;
    this.cwd = meta.cwd;
    this.title = meta.title ?? "";
    this.applyMetaRecord(meta);
  }

  private applyMetaRecord(rec: SessionMetaRecord): void {
    if (rec.title) this.title = rec.title;
    if (rec.model !== undefined) {
      this.modelOverride =
        typeof rec.model === "string" && rec.model.trim()
          ? rec.model.trim()
          : undefined;
    }
    if (rec.fastModel !== undefined) {
      this.fastModelOverride =
        typeof rec.fastModel === "string" && rec.fastModel.trim()
          ? rec.fastModel.trim()
          : undefined;
    }
    if (rec.prompt !== undefined) {
      this.promptOverride =
        typeof rec.prompt === "string" && rec.prompt.trim()
          ? rec.prompt.trim()
          : undefined;
    }
    if (rec.gate !== undefined) {
      this.gateOverride =
        rec.gate === "auto" || rec.gate === "off" || rec.gate === "strict"
          ? rec.gate
          : undefined;
    }
    if (rec.reasoning && typeof rec.reasoning === "object") {
      for (const [mId, lvl] of Object.entries(rec.reasoning)) {
        if (!mId) continue;
        if (typeof lvl === "string" && lvl.trim()) {
          this.reasoningOverrides[mId] = lvl.trim();
        } else {
          delete this.reasoningOverrides[mId];
        }
      }
    }
  }

  /**
   * 创建新会话并立即落盘第一行 session_meta
   */
  static create(sessionsDir: string, cwd: string, title = ""): SessionTree {
    mkdirSync(sessionsDir, { recursive: true });
    const sessionId = makeSessionId();
    const filePath = join(sessionsDir, `${sessionId}.jsonl`);
    const meta: SessionMetaRecord = {
      type: "session_meta",
      sessionId,
      createdAt: new Date().toISOString(),
      cwd,
      ...(title ? { title } : {}),
    };
    const tree = new SessionTree(meta, filePath);
    tree.writeRecord(meta);
    return tree;
  }

  /**
   * 从磁盘 JSONL 重放整棵对话树
   */
  static load(filePath: string): SessionTree {
    if (!existsSync(filePath)) {
      throw new Error(`会话文件不存在: ${filePath}`);
    }
    const raw = readFileSync(filePath, "utf-8");
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);

    let firstMeta: SessionMetaRecord | null = null;
    const records: SessionRecord[] = [];
    for (const line of lines) {
      let rec: SessionRecord;
      try {
        rec = JSON.parse(line) as SessionRecord;
      } catch {
        // 崩溃容错：跳过异常中断导致的残缺 JSONL 行，确保其余对话历史可完整恢复
        continue;
      }
      if (!rec || typeof rec !== "object") continue;
      records.push(rec);
      if (rec.type === "session_meta" && !firstMeta) {
        firstMeta = rec;
      }
    }

    if (!firstMeta) {
      throw new Error(`会话文件缺少 session_meta 头: ${filePath}`);
    }

    const tree = new SessionTree(firstMeta, filePath);
    const replayHandlers: Record<SessionRecord["type"], (rec: SessionRecord) => void> = {
      session_meta: (rec) => tree.applyMetaRecord(rec as SessionMetaRecord),
      message: (rec) => {
        const node = rec as SessionMessageNode;
        tree.indexNode(node);
        tree.headId = node.id;
      },
      compaction: (rec) => {
        const node = rec as SessionCompactionNode;
        tree.indexNode(node);
        tree.headId = node.id;
      },
      branch_label: (rec) => {
        const lbl = rec as SessionBranchLabelRecord;
        tree.indexLabel(lbl.nodeId, lbl.label);
      },
      head_update: (rec) => {
        const upd = rec as SessionHeadUpdateRecord;
        if (upd.headId === null || tree.nodes.has(upd.headId)) {
          tree.headId = upd.headId;
        }
      },
    };
    for (const rec of records) {
      replayHandlers[rec.type]?.(rec);
    }

    return tree;
  }

  /**
   * 列出目录下全部历史会话（按最后活跃时间倒序，跳过 0 节点空会话；基于 mtime+size 轻量缓存免重复全量建树）
   */
  static listSessions(sessionsDir: string): SessionSummary[] {
    if (!existsSync(sessionsDir)) return [];
    const files = readdirSync(sessionsDir).filter((f) => f.endsWith(".jsonl"));

    const summaries: SessionSummary[] = [];
    for (const file of files) {
      const filePath = join(sessionsDir, file);
      try {
        const st = statSync(filePath);
        const summary = getOrLoadSessionSummary(filePath, st);
        if (summary) summaries.push(summary);
      } catch {
        // 忽略损坏文件
      }
    }
    return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * 自动清理超过 retentionDays 天未活跃的会话文件（默认保留 3 天）
   */
  static pruneExpired(
    sessionsDir: string,
    retentionDays = 3,
    excludeSessionId?: string,
  ): number {
    if (!existsSync(sessionsDir) || retentionDays <= 0) return 0;
    const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    let removed = 0;

    for (const file of readdirSync(sessionsDir)) {
      if (!file.endsWith(".jsonl")) continue;
      if (excludeSessionId && file === `${excludeSessionId}.jsonl`) continue;
      const filePath = join(sessionsDir, file);
      try {
        const st = statSync(filePath);
        if (st.mtimeMs < cutoffMs) {
          unlinkSync(filePath);
          removed++;
        }
      } catch {
        // 忽略并发删除或权限异常
      }
    }
    return removed;
  }

  /**
   * 若本会话全程没有任何消息节点，退出时自动清理空文件，避免污染历史列表
   */
  deleteIfEmpty(): boolean {
    if (this.nodes.size > 0) return false;
    try {
      if (existsSync(this.filePath)) {
        unlinkSync(this.filePath);
        return true;
      }
    } catch {
      // 忽略
    }
    return false;
  }

  /**
   * 跨历史会话全文检索（单遍扫描：原始行 0 成本预过滤 + 按需 JSON.parse，消除双重全量读盘）
   */
  static searchSessions(
    sessionsDir: string,
    query: string,
    limit = 15,
  ): SessionSearchHit[] {
    const q = query.trim().toLowerCase();
    if (!q || !existsSync(sessionsDir)) return [];
    const files = readdirSync(sessionsDir).filter((f) => f.endsWith(".jsonl"));
    const hits: SessionSearchHit[] = [];

    for (const file of files) {
      const filePath = join(sessionsDir, file);
      let st: ReturnType<typeof statSync>;
      let raw: string;
      try {
        st = statSync(filePath);
        raw = readFileSync(filePath, "utf-8");
      } catch {
        continue;
      }

      // 整文件快速预筛：若原文不含目标词且不含 \u 转义，直接跳过解析
      const rawLower = raw.toLowerCase();
      if (!rawLower.includes(q) && !raw.includes("\\u")) continue;

      const lines = raw.split(/\r?\n/);
      const summary = getOrLoadSessionSummary(filePath, st);
      if (!summary) continue;

      let matchCount = 0;
      let snippet = "";
      if (summary.title && summary.title.toLowerCase().includes(q)) {
        matchCount++;
        snippet = `[标题] ${summary.title}`;
      }

      for (const line of lines) {
        if (!line.trim()) continue;
        if (!line.includes('"message"')) continue;
        if (!line.toLowerCase().includes(q) && !line.includes("\\u")) continue;
        let rec: Record<string, unknown>;
        try {
          rec = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (rec.type !== "message") continue;
        const msg = rec.message as { role?: string; content?: string } | undefined;
        if (!msg || (msg.role !== "user" && msg.role !== "assistant")) continue;
        const text = typeof msg.content === "string" ? msg.content : "";
        const idx = text.toLowerCase().indexOf(q);
        if (idx === -1) continue;
        matchCount++;
        if (!snippet) {
          const start = Math.max(0, idx - 24);
          const end = Math.min(text.length, idx + q.length + 56);
          const rawSlice = text.slice(start, end).replace(/\s+/g, " ").trim();
          snippet = `${start > 0 ? "..." : ""}${rawSlice}${end < text.length ? "..." : ""}`;
        }
      }

      if (matchCount > 0) {
        hits.push({ summary, matchCount, snippet });
      }
    }

    return hits
      .sort((a, b) => b.matchCount - a.matchCount || b.summary.updatedAt - a.summary.updatedAt)
      .slice(0, Math.max(1, limit));
  }

  /**
   * 按 ID 或前缀查找会话文件；不传 query 时返回最新一条
   */
  static findSession(
    sessionsDir: string,
    query?: string,
  ): SessionSummary | null {
    const all = SessionTree.listSessions(sessionsDir);
    if (all.length === 0) return null;
    if (!query) return all[0]!;

    const exact = all.find((s) => s.sessionId === query);
    if (exact) return exact;

    const matches = all.filter((s) => s.sessionId.includes(query));
    return matches.length === 1 ? matches[0]! : null;
  }

  private writeRecord(record: SessionRecord): void {
    appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, "utf-8");
  }

  private indexNode(node: SessionTreeNode): void {
    this.nodes.set(node.id, node);
    const siblings = this.children.get(node.parentId) ?? [];
    siblings.push(node.id);
    this.children.set(node.parentId, siblings);
  }

  private indexLabel(nodeId: string, label: string): void {
    const existing = this.labels.get(nodeId) ?? [];
    if (!existing.includes(label)) {
      existing.push(label);
      this.labels.set(nodeId, existing);
    }
  }

  private sanitizeMessageForPersistence(message: Message): Message {
    const dlp = getDlpService();
    const cfg = dlp.getConfig();
    if (!dlp.isActive() || !cfg.persistGuard) return message;

    let content = message.content;
    if (typeof content === "string" && content) {
      content = dlp.redact(content, {
        stage: "session_persist",
        target: message.role,
        useVault: false,
      }).text;
    }

    if (message.role === "assistant" && message.toolCalls) {
      const toolCalls = message.toolCalls.map((tc) => ({
        ...tc,
        arguments: tc.arguments
          ? dlp.redact(tc.arguments, {
              stage: "session_persist",
              target: `tool_call:${tc.name}`,
              useVault: false,
            }).text
          : tc.arguments,
      }));
      return {
        ...message,
        content,
        toolCalls,
      };
    }

    return {
      ...message,
      content,
    };
  }

  /**
   * 在当前 headId 下追加一条消息节点并持久化到 JSONL
   */
  appendMessage(
    message: Message,
    meta?: { windowTokens?: number },
  ): SessionMessageNode {
    const persistedMessage = this.sanitizeMessageForPersistence(message);
    const node: SessionMessageNode = {
      type: "message",
      id: shortId(),
      parentId: this.headId,
      createdAt: new Date().toISOString(),
      message: persistedMessage,
      ...(meta?.windowTokens && meta.windowTokens > 0
        ? { windowTokens: Math.round(meta.windowTokens) }
        : {}),
    };
    this.indexNode(node);
    this.headId = node.id;
    this.writeRecord(node);
    return node;
  }

  /**
   * 读取当前 HEAD 节点记录的真实 API 窗口占用 Token（未记录或位于 root/compaction 节点时返回 0，调用方回退本地估算）
   */
  getHeadWindowTokens(): number {
    if (!this.headId) return 0;
    const node = this.nodes.get(this.headId);
    if (!node || node.type !== "message") return 0;
    return typeof node.windowTokens === "number" && node.windowTokens > 0
      ? node.windowTokens
      : 0;
  }

  /**
   * 追加一个无损压缩边界节点并推进 HEAD（原历史节点完好保留，随时可 /checkout 回溯）
   */
  appendCompaction(params: {
    summary: string;
    compactedCount: number;
    keptMessages: Message[];
  }): SessionCompactionNode {
    const dlp = getDlpService();
    const persistGuard = dlp.isActive() && dlp.getConfig().persistGuard;
    const summary = persistGuard
      ? dlp.redact(params.summary, {
          stage: "session_persist",
          target: "compaction_summary",
          useVault: false,
        }).text
      : params.summary;
    const keptMessages = persistGuard
      ? params.keptMessages.map((m) => this.sanitizeMessageForPersistence(m))
      : params.keptMessages;
    const node: SessionCompactionNode = {
      type: "compaction",
      id: shortId(),
      parentId: this.headId,
      createdAt: new Date().toISOString(),
      summary,
      compactedCount: params.compactedCount,
      keptMessages,
    };
    this.indexNode(node);
    this.headId = node.id;
    this.writeRecord(node);
    return node;
  }

  /**
   * 更新会话标题（append-only 追加一条 session_meta 记录）
   */
  setTitle(title: string): void {
    const clean = title.trim();
    if (!clean) return;
    this.title = clean;
    this.writeRecord({
      type: "session_meta",
      sessionId: this.sessionId,
      createdAt: this.createdAt,
      cwd: this.cwd,
      title: clean,
    });
  }

  /**
   * 更新当前会话专属的大脑/小脑模型覆盖（append-only 追加一条 session_meta 记录）
   * 传 null 表示清除覆盖，回退全局/项目配置。
   */
  setModelOverrides(patch: {
    model?: string | null;
    fastModel?: string | null;
  }): void {
    const record: SessionMetaRecord = {
      type: "session_meta",
      sessionId: this.sessionId,
      createdAt: this.createdAt,
      cwd: this.cwd,
    };
    let changed = false;
    if (patch.model !== undefined) {
      const next =
        typeof patch.model === "string" && patch.model.trim()
          ? patch.model.trim()
          : undefined;
      if (next !== this.modelOverride) {
        this.modelOverride = next;
        record.model = next ?? null;
        changed = true;
      }
    }
    if (patch.fastModel !== undefined) {
      const next =
        typeof patch.fastModel === "string" && patch.fastModel.trim()
          ? patch.fastModel.trim()
          : undefined;
      if (next !== this.fastModelOverride) {
        this.fastModelOverride = next;
        record.fastModel = next ?? null;
        changed = true;
      }
    }
    if (changed) {
      this.writeRecord(record);
    }
  }

  /**
   * 更新当前会话专属的 Prompt 预设覆盖（append-only 落盘）
   */
  setPromptOverride(prompt: string | null): void {
    const next =
      typeof prompt === "string" && prompt.trim() ? prompt.trim() : undefined;
    if (next === this.promptOverride) return;
    this.promptOverride = next;
    this.writeRecord({
      type: "session_meta",
      sessionId: this.sessionId,
      createdAt: this.createdAt,
      cwd: this.cwd,
      prompt: next ?? null,
    });
  }

  /**
   * 更新当前会话专属的意图门禁覆盖（append-only 落盘）
   */
  setGateOverride(gate: "auto" | "off" | "strict" | null): void {
    const next =
      gate === "auto" || gate === "off" || gate === "strict" ? gate : undefined;
    if (next === this.gateOverride) return;
    this.gateOverride = next;
    this.writeRecord({
      type: "session_meta",
      sessionId: this.sessionId,
      createdAt: this.createdAt,
      cwd: this.cwd,
      gate: next ?? null,
    });
  }

  /**
   * 更新当前会话专属的思考级别覆盖（按模型 ID 映射，append-only 落盘）
   */
  setReasoningOverride(modelId: string, level: string | null): void {
    const key = modelId.trim();
    if (!key) return;
    const next =
      typeof level === "string" && level.trim() ? level.trim() : undefined;
    if (next === this.reasoningOverrides[key]) return;
    if (next) {
      this.reasoningOverrides[key] = next;
    } else {
      delete this.reasoningOverrides[key];
    }
    this.writeRecord({
      type: "session_meta",
      sessionId: this.sessionId,
      createdAt: this.createdAt,
      cwd: this.cwd,
      reasoning: { [key]: next ?? null },
    });
  }

  /**
   * 给某个节点贴分叉/书签标签
   */
  addLabel(nodeId: string, label: string): void {
    const clean = label.trim();
    if (!clean || !this.nodes.has(nodeId)) return;
    this.indexLabel(nodeId, clean);
    this.writeRecord({
      type: "branch_label",
      nodeId,
      label: clean,
      createdAt: new Date().toISOString(),
    });
  }

  /**
   * 核心分叉操作：将 HEAD 切到目标分叉点（默认当前 HEAD），并可选打上分支标签。
   * 之后继续对话就会从该节点长出一条全新分支，原分支完整保留！
   */
  fork(target?: string, label?: string): { node: SessionTreeNode | null; label?: string } {
    let baseNode: SessionTreeNode | null = null;
    if (target) {
      baseNode = this.resolveNode(target);
      if (this.headId !== baseNode.id) {
        this.headId = baseNode.id;
        this.writeRecord({
          type: "head_update",
          headId: baseNode.id,
          createdAt: new Date().toISOString(),
        });
      }
    } else if (this.headId) {
      baseNode = this.nodes.get(this.headId) ?? null;
    }

    if (baseNode && label?.trim()) {
      this.addLabel(baseNode.id, label.trim());
    }
    return { node: baseNode, label: label?.trim() || undefined };
  }

  /**
   * 切换到任意历史节点（支持短 ID 前缀、标签名，或 "root" 回到空根）
   */
  checkout(target: string): SessionTreeNode | null {
    if (target === "root" || target === "/") {
      if (this.headId !== null) {
        this.headId = null;
        this.writeRecord({
          type: "head_update",
          headId: null,
          createdAt: new Date().toISOString(),
        });
      }
      return null;
    }
    const node = this.resolveNode(target);
    if (this.headId !== node.id) {
      this.headId = node.id;
      this.writeRecord({
        type: "head_update",
        headId: node.id,
        createdAt: new Date().toISOString(),
      });
    }
    return node;
  }

  /**
   * 返回从指定节点沿 parentId 向上直到根的节点 ID 链（含自身，最近在前）
   */
  getAncestorIds(nodeId: string | null): string[] {
    const ids: string[] = [];
    const seen = new Set<string>();
    let cursor = nodeId;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      ids.push(cursor);
      cursor = this.nodes.get(cursor)?.parentId ?? null;
    }
    return ids;
  }

  /**
   * 按 ID 精确匹配 / ID 前缀 / 标签名定位节点
   */
  resolveNode(target: string): SessionTreeNode {
    const exact = this.nodes.get(target);
    if (exact) return exact;

    // 匹配标签名
    for (const [nodeId, tagList] of this.labels.entries()) {
      if (tagList.includes(target)) {
        const found = this.nodes.get(nodeId);
        if (found) return found;
      }
    }

    // 类似 Git 的短哈希前缀匹配
    const prefixMatches = [...this.nodes.values()].filter((n) =>
      n.id.startsWith(target),
    );
    if (prefixMatches.length === 1) return prefixMatches[0]!;
    if (prefixMatches.length > 1) {
      throw new Error(
        `节点前缀 "${target}" 匹配到 ${prefixMatches.length} 个节点，请多输入几位 ID`,
      );
    }

    throw new Error(`找不到节点或分支标签: "${target}"`);
  }

  /**
   * 从当前 HEAD 沿 parentId 回溯到根（或最近的 compaction 边界节点），组装发给 LLM 的线性 Message[]。
   * systemPrompt 始终动态拼在最前，这样热更新 forkagent.yml 后立即生效。
   */
  getActiveMessages(systemPrompt: string): Message[] {
    const afterCompaction: Message[] = [];
    let compactionPrefix: Message[] | null = null;
    const seen = new Set<string>();
    let cursor = this.headId;

    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const node = this.nodes.get(cursor);
      if (!node) break;

      if (node.type === "compaction") {
        compactionPrefix = [
          {
            role: "user",
            content: formatCompactionBoundaryMessage(
              node.summary,
              node.compactedCount,
            ),
          },
          ...node.keptMessages,
        ];
        break;
      }

      afterCompaction.push(node.message);
      cursor = node.parentId;
    }

    afterCompaction.reverse();
    const assembled: Message[] = [
      { role: "system", content: systemPrompt },
      ...(compactionPrefix ?? []),
      ...afterCompaction,
    ];
    repairDanglingToolCalls(assembled, "历史会话中断恢复");
    return assembled;
  }

  /**
   * 按 ID 前缀删除指定会话文件，返回被删除的会话摘要；未命中返回 null
   */
  static deleteSession(
    sessionsDir: string,
    idPrefix: string,
  ): SessionSummary | null {
    const hit = SessionTree.findSession(sessionsDir, idPrefix);
    if (!hit) return null;
    try {
      unlinkSync(hit.filePath);
      return hit;
    } catch {
      return null;
    }
  }

  /**
   * 列出当前会话所有可 checkout / fork 的候选目标（书签标签优先 + 最近节点倒序）
   */
  listCheckoutCandidates(
    limit = 20,
  ): Array<{ value: string; label: string; desc: string }> {
    const out: Array<{ value: string; label: string; desc: string }> = [];
    const seen = new Set<string>();

    // 1. 已贴标签的书签优先展示
    for (const [nodeId, tagList] of this.labels.entries()) {
      const node = this.nodes.get(nodeId);
      const summary = node ? summarizeNode(node) : "";
      for (const tag of tagList) {
        if (seen.has(tag)) continue;
        seen.add(tag);
        out.push({
          value: tag,
          label: `🏷 ${tag}`,
          desc: `-> [${nodeId}] ${summary}`,
        });
      }
    }

    // 2. 最近节点（倒序，方便快速回溯最近几步）
    const allNodes = Array.from(this.nodes.values()).reverse();
    for (const node of allNodes) {
      if (out.length >= limit) break;
      const headTag = node.id === this.headId ? " *HEAD*" : "";
      const tags = this.labels.get(node.id);
      const tagStr = tags && tags.length > 0 ? ` [${tags.join(",")}]` : "";
      out.push({
        value: node.id,
        label: `${node.id}${headTag}`,
        desc: `${summarizeNode(node)}${tagStr}`,
      });
    }
    return out;
  }

  /**
   * 将当前活跃分支导出为可读 Markdown 文档（跳过 system prompt，保留完整问答与工具摘要）
   */
  exportBranchMarkdown(userName = "you"): string {
    const displayUser = userName.trim() || "you";
    const active = this.getActiveMessages("");
    const header = [
      `# ${this.title || `ForkAgent 会话 ${this.sessionId}`}`,
      "",
      `- **Session ID**: \`${this.sessionId}\``,
      `- **HEAD**: \`${this.headId ?? "root"}\``,
      `- **工作目录**: \`${this.cwd}\``,
      `- **导出时间**: ${new Date().toISOString()}`,
      "",
      "---",
      "",
    ];

    const body: string[] = [];
    for (const m of active) {
      if (m.role === "system") continue;
      if (m.role === "user") {
        body.push(`## 👤 ${displayUser}`, "", m.content.trim(), "");
      } else if (m.role === "assistant") {
        body.push("## ✦ ForkAgent", "");
        if (m.content.trim()) {
          body.push(m.content.trim(), "");
        }
        if (m.toolCalls && m.toolCalls.length > 0) {
          const calls = m.toolCalls.map((c) => `\`${c.name}\``).join(", ");
          body.push(`> ⚙ 调用工具: ${calls}`, "");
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

    if (body.length === 0) {
      body.push("*(当前分支暂无对话内容)*", "");
    }
    return [...header, ...body].join("\n");
  }

  getNodeCount(): number {
    return this.nodes.size;
  }

  getLabels(nodeId: string): string[] {
    return this.labels.get(nodeId) ?? [];
  }

  countLeaves(): number {
    if (this.nodes.size === 0) return 0;
    let leaves = 0;
    for (const id of this.nodes.keys()) {
      const kids = this.children.get(id);
      if (!kids || kids.length === 0) leaves++;
    }
    return leaves;
  }

  /**
   * 可视化打印当前会话的完整树形结构（类似 git log --graph --oneline）
   */
  renderTree(): string {
    const roots = this.children.get(null) ?? [];
    if (roots.length === 0) {
      return "(当前会话暂无消息节点)";
    }

    const lines: string[] = [];

    const visit = (nodeId: string, prefix: string, isLast: boolean, isRoot: boolean) => {
      const node = this.nodes.get(nodeId);
      if (!node) return;

      const connector = isRoot ? "" : isLast ? "└─ " : "├─ ";
      const headMark = node.id === this.headId ? " *HEAD*" : "";
      const tagList = this.labels.get(node.id);
      const tagText =
        tagList && tagList.length > 0 ? ` [${tagList.join(", ")}]` : "";
      const summary = summarizeNode(node);

      lines.push(
        `${prefix}${connector}[${node.id}]${headMark}${tagText} ${summary}`,
      );

      const kids = this.children.get(node.id) ?? [];
      const childPrefix = isRoot ? "" : prefix + (isLast ? "   " : "│  ");
      kids.forEach((kidId, idx) => {
        visit(kidId, childPrefix, idx === kids.length - 1, false);
      });
    };

    roots.forEach((rootId, idx) => {
      visit(rootId, "", idx === roots.length - 1, true);
    });

    return lines.join("\n");
  }
}

function summarizeNode(node: SessionTreeNode): string {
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
