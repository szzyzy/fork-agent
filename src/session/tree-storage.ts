import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import {
  getOrLoadSessionSummary,
  type SessionRecord,
  type SessionSearchHit,
  type SessionSummary,
} from "./tree-types.ts";

/**
 * 会话持久化仓储接口（Repository Pattern）
 * 将 SessionTree 内存 DAG 状态机与底层存储介质解耦，支持 JSONL、内存或后续 SQLite/远端实现。
 */
export interface SessionStorage {
  /** 唯一存储定位符（磁盘路径或自定义 URI，如 memory://<id>） */
  readonly locator: string;
  /** 追加写入单条事件记录 */
  append(record: SessionRecord): void;
  /** 读取全部历史事件记录（用于重放构建对话树） */
  readAll(): SessionRecord[];
  /** 可选删除底层存储（供空会话自动清理使用） */
  remove?(): boolean;
}

/**
 * 默认磁盘 JSONL Append-Only 仓储实现（带崩溃残缺行容错）
 */
export class JsonlSessionStorage implements SessionStorage {
  constructor(public readonly locator: string) {}

  static createInDir(sessionsDir: string, sessionId: string): JsonlSessionStorage {
    mkdirSync(sessionsDir, { recursive: true });
    return new JsonlSessionStorage(join(sessionsDir, `${sessionId}.jsonl`));
  }

  append(record: SessionRecord): void {
    appendFileSync(this.locator, `${JSON.stringify(record)}\n`, "utf-8");
  }

  readAll(): SessionRecord[] {
    if (!existsSync(this.locator)) {
      throw new Error(`会话文件不存在: ${this.locator}`);
    }
    const raw = readFileSync(this.locator, "utf-8");
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const records: SessionRecord[] = [];
    for (const line of lines) {
      let rec: SessionRecord;
      try {
        rec = JSON.parse(line) as SessionRecord;
      } catch {
        // 崩溃容错：跳过异常中断导致的残缺 JSONL 行，确保其余对话历史可完整恢复
        continue;
      }
      if (rec && typeof rec === "object") {
        records.push(rec);
      }
    }
    return records;
  }

  remove(): boolean {
    try {
      if (existsSync(this.locator)) {
        unlinkSync(this.locator);
        return true;
      }
    } catch {
      // 忽略并发删除或权限异常
    }
    return false;
  }
}

/**
 * 纯内存会话仓储实现（零磁盘 I/O，适用于临时子代理、沙箱嵌入式运行与单元测试）
 */
export class InMemorySessionStorage implements SessionStorage {
  private readonly records: SessionRecord[] = [];

  constructor(public readonly locator = "memory://session") {}

  append(record: SessionRecord): void {
    this.records.push(structuredClone(record));
  }

  readAll(): SessionRecord[] {
    return this.records.map((r) => structuredClone(r));
  }

  remove(): boolean {
    if (this.records.length === 0) return false;
    this.records.length = 0;
    return true;
  }
}

export function listSessionsInDir(sessionsDir: string): SessionSummary[] {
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

export function pruneExpiredSessionsInDir(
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

export function searchSessionsInDir(
  sessionsDir: string,
  query: string,
  limit = 15,
): SessionSearchHit[] {
  const q = query.trim().toLowerCase();
  if (!q || !existsSync(sessionsDir)) return [];
  const files = readdirSync(sessionsDir).filter((f) => f.endsWith(".jsonl"));
  const hits: SessionSearchHit[] = [];

  const MAX_SEARCH_FILE_BYTES = 16 * 1024 * 1024;
  for (const file of files) {
    const filePath = join(sessionsDir, file);
    let st: ReturnType<typeof statSync>;
    let raw: string;
    try {
      st = statSync(filePath);
      if (st.size > MAX_SEARCH_FILE_BYTES) continue;
      raw = readFileSync(filePath, "utf-8");
    } catch {
      continue;
    }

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
