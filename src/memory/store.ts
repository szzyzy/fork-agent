import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type MemoryScope = "project" | "global";
export type MemoryCategory = "fact" | "preference" | "decision" | "pitfall";

export interface MemoryItem {
  id: number;
  scope: MemoryScope;
  category: MemoryCategory;
  content: string;
  tags: string[];
  pinned: boolean;
  confidence: number;
  verified: boolean;
  hitCount: number;
  failCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface WriteMemoryInput {
  scope?: MemoryScope;
  category?: MemoryCategory;
  content: string;
  tags?: string[];
  pinned?: boolean;
  verified?: boolean;
  confidence?: number;
}

interface RawRow {
  id: number;
  category: string;
  content: string;
  tags: string;
  pinned: number;
  confidence?: number;
  verified?: number;
  hit_count?: number;
  fail_count?: number;
  created_at: string;
  updated_at: string;
}

export const DEFAULT_MIN_INJECT_CONFIDENCE = 0.35;

const MIGRATION_COLUMNS: Array<{ name: string; ddl: string }> = [
  { name: "confidence", ddl: "REAL NOT NULL DEFAULT 1.0" },
  { name: "verified", ddl: "INTEGER NOT NULL DEFAULT 0" },
  { name: "hit_count", ddl: "INTEGER NOT NULL DEFAULT 0" },
  { name: "fail_count", ddl: "INTEGER NOT NULL DEFAULT 0" },
];

function ensureQualityColumns(db: Database): void {
  const existing = new Set(
    db
      .query<{ name: string }, []>("PRAGMA table_info(memories)")
      .all()
      .map((c) => c.name),
  );
  for (const col of MIGRATION_COLUMNS) {
    if (!existing.has(col.name)) {
      db.exec(`ALTER TABLE memories ADD COLUMN ${col.name} ${col.ddl}`);
    }
  }
}

function ensureFts5(db: Database): boolean {
  try {
    const existed = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='memories_fts'",
      )
      .get();
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        content,
        tags,
        content='memories',
        content_rowid='id',
        tokenize='unicode61'
      );
      CREATE TRIGGER IF NOT EXISTS memories_fts_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, content, tags) VALUES (new.id, new.content, new.tags);
      END;
      CREATE TRIGGER IF NOT EXISTS memories_fts_ad AFTER DELETE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, content, tags) VALUES ('delete', old.id, old.content, old.tags);
      END;
      CREATE TRIGGER IF NOT EXISTS memories_fts_au AFTER UPDATE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, content, tags) VALUES ('delete', old.id, old.content, old.tags);
        INSERT INTO memories_fts(rowid, content, tags) VALUES (new.id, new.content, new.tags);
      END;
    `);
    if (!existed) {
      db.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
    }
    return true;
  } catch {
    return false;
  }
}

/** 将自然语言 query 规整为安全的 FTS5 MATCH 表达式（英文支持前缀匹配，剥离保留符号） */
export function buildFts5Query(raw: string): string {
  const tokens = raw
    .replace(/["'`*():^~+\-\\]/g, " ")
    .split(/[\s,，。！？；;、/|]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .slice(0, 8);
  if (tokens.length === 0) return "";
  return tokens
    .map((tok) => {
      const safe = tok.replace(/"/g, "");
      if (/^[a-zA-Z0-9_.-]+$/.test(safe)) return `"${safe}"*`;
      return `"${safe}"`;
    })
    .join(" OR ");
}

function extractSearchTerms(raw: string): string[] {
  const parts = raw
    .split(/[\s,，。！？；;、/|]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  return parts.length > 0 ? parts.slice(0, 6) : [raw.trim()].filter(Boolean);
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

function openMemoryDb(dbPath: string): Database {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  // 开启 WAL 与 busy_timeout，避免多终端/并发子代理同时读写 memory.db 时触发 SQLITE_BUSY
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  } catch {
    // 内存库或只读文件系统忽略 WAL 设置
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL DEFAULT 'fact',
      content TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '[]',
      pinned INTEGER NOT NULL DEFAULT 0,
      confidence REAL NOT NULL DEFAULT 1.0,
      verified INTEGER NOT NULL DEFAULT 0,
      hit_count INTEGER NOT NULL DEFAULT 0,
      fail_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(pinned DESC, updated_at DESC);
  `);
  ensureQualityColumns(db);
  ensureFts5(db);
  return db;
}

function clampConfidence(val: number): number {
  return Number(Math.max(0.1, Math.min(2.0, val)).toFixed(2));
}

function rowToItem(row: RawRow, scope: MemoryScope): MemoryItem {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(row.tags);
    if (Array.isArray(parsed)) {
      tags = parsed.filter((x): x is string => typeof x === "string");
    }
  } catch {
    tags = [];
  }
  const cat = row.category as MemoryCategory;
  return {
    id: row.id,
    scope,
    category: ["fact", "preference", "decision", "pitfall"].includes(cat)
      ? cat
      : "fact",
    content: row.content,
    tags,
    pinned: row.pinned === 1,
    confidence:
      typeof row.confidence === "number" && Number.isFinite(row.confidence)
        ? clampConfidence(row.confidence)
        : 1.0,
    verified: row.verified === 1,
    hitCount: typeof row.hit_count === "number" ? row.hit_count : 0,
    failCount: typeof row.fail_count === "number" ? row.fail_count : 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 零第三方依赖的 L3 长期记忆存储引擎（基于 Bun 原生 bun:sqlite）：
 * - project 库：<cwd>/.forkagent/memory.db（项目专属架构、决策、坑点）
 * - global  库：~/.forkagent/memory.db（跨项目个人偏好、本机环境事实）
 */
export class MemoryStore {
  private readonly projectDb: Database;
  private readonly globalDb: Database;
  private closed = false;
  public readonly projectDbPath: string;
  public readonly globalDbPath: string;

  constructor(options: {
    cwd: string;
    projectDbPath?: string;
    globalDbPath?: string;
  }) {
    this.projectDbPath =
      options.projectDbPath ?? join(resolve(options.cwd), ".forkagent", "memory.db");
    this.globalDbPath =
      options.globalDbPath ?? join(homedir(), ".forkagent", "memory.db");

    this.projectDb = openMemoryDb(this.projectDbPath);
    this.globalDb = openMemoryDb(this.globalDbPath);
  }

  private getDb(scope: MemoryScope): Database {
    return scope === "global" ? this.globalDb : this.projectDb;
  }

  /**
   * 写入一条长期记忆（若同库已有完全一致内容则去重刷新时间戳）
   */
  write(input: WriteMemoryInput): { item: MemoryItem; deduped: boolean } {
    const scope: MemoryScope = input.scope ?? "project";
    const category: MemoryCategory = input.category ?? "fact";
    const content = input.content.trim();
    if (!content) {
      throw new Error("记忆内容不能为空");
    }

    const db = this.getDb(scope);
    const now = new Date().toISOString();
    const tagsJson = JSON.stringify(input.tags ?? []);
    const pinnedInt = input.pinned ? 1 : 0;
    const verifiedInt = input.verified ? 1 : 0;
    const initConfidence = clampConfidence(
      input.confidence ?? (input.verified ? 1.2 : 1.0),
    );

    const existing = db
      .query<RawRow, [string]>("SELECT * FROM memories WHERE content = ? LIMIT 1")
      .get(content);
    if (existing) {
      db.query(
        "UPDATE memories SET category = ?, tags = ?, pinned = MAX(pinned, ?), verified = MAX(verified, ?), confidence = MAX(confidence, ?), updated_at = ? WHERE id = ?",
      ).run(
        category,
        tagsJson,
        pinnedInt,
        verifiedInt,
        initConfidence,
        now,
        existing.id,
      );
      const updated = db
        .query<RawRow, [number]>("SELECT * FROM memories WHERE id = ?")
        .get(existing.id)!;
      return { item: rowToItem(updated, scope), deduped: true };
    }

    const res = db
      .query(
        "INSERT INTO memories (category, content, tags, pinned, confidence, verified, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        category,
        content,
        tagsJson,
        pinnedInt,
        initConfidence,
        verifiedInt,
        now,
        now,
      );
    const id = Number(res.lastInsertRowid);
    const created = db
      .query<RawRow, [number]>("SELECT * FROM memories WHERE id = ?")
      .get(id)!;
    return { item: rowToItem(created, scope), deduped: false };
  }

  /**
   * 按关键词检索记忆（空 query 返回置顶与最新条目）
   */
  search(
    query: string,
    options?: { scope?: MemoryScope | "all"; limit?: number },
  ): MemoryItem[] {
    const scope = options?.scope ?? "all";
    const limit = Math.max(1, Math.min(50, options?.limit ?? 12));
    const trimmed = query.trim();

    const queryOne = (s: MemoryScope): Array<{ item: MemoryItem; relevance: number }> => {
      const db = this.getDb(s);
      if (!trimmed) {
        const rows = db
          .query<RawRow, [number]>(
            "SELECT * FROM memories ORDER BY pinned DESC, updated_at DESC LIMIT ?",
          )
          .all(limit);
        return rows.map((r) => ({ item: rowToItem(r, s), relevance: 0 }));
      }

      // 1) 优先走 SQLite FTS5 BM25 全文检索（英文词干/前缀精准排序）
      const seenIds = new Set<number>();
      const collected: Array<{ item: MemoryItem; relevance: number }> = [];
      const ftsExpr = buildFts5Query(trimmed);
      if (ftsExpr) {
        try {
          const ftsRows = db
            .query<RawRow & { bm25_score?: number }, [string, number]>(
              `SELECT m.*, bm25(memories_fts) AS bm25_score
               FROM memories_fts f
               JOIN memories m ON m.id = f.rowid
               WHERE memories_fts MATCH ?
               ORDER BY bm25_score ASC, m.pinned DESC, m.updated_at DESC
               LIMIT ?`,
            )
            .all(ftsExpr, limit);
          for (const r of ftsRows) {
            seenIds.add(r.id);
            // bm25 为负数，越接近负无穷越相关，转为正向加成
            const rel = typeof r.bm25_score === "number" ? Math.min(2.0, Math.abs(r.bm25_score) * 0.1 + 0.5) : 0.5;
            collected.push({ item: rowToItem(r, s), relevance: rel });
          }
        } catch {
          // FTS5 不可用或表达式异常时安全回退 LIKE
        }
      }

      // 2) 补充多词 LIKE 召回（兼容中文连续子串与特殊符号，转义 %/_/\ 防通配符注入）
      if (collected.length < limit) {
        const terms = extractSearchTerms(trimmed);
        const clauses = terms
          .map(() => "(content LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')")
          .join(" OR ");
        const params: Array<string | number> = [];
        for (const t of terms) {
          const like = `%${escapeLikePattern(t)}%`;
          params.push(like, like);
        }
        params.push(limit);
        const likeRows = db
          .query<RawRow, Array<string | number>>(
            `SELECT * FROM memories WHERE ${clauses} ORDER BY pinned DESC, updated_at DESC LIMIT ?`,
          )
          .all(...params);
        for (const r of likeRows) {
          if (seenIds.has(r.id)) continue;
          seenIds.add(r.id);
          collected.push({ item: rowToItem(r, s), relevance: 0.25 });
        }
      }

      return collected;
    };

    const combined: Array<{ item: MemoryItem; relevance: number }> = [];
    if (scope === "all" || scope === "project") {
      combined.push(...queryOne("project"));
    }
    if (scope === "all" || scope === "global") {
      combined.push(...queryOne("global"));
    }

    combined.sort((a, b) => {
      if (a.item.pinned !== b.item.pinned) return a.item.pinned ? -1 : 1;
      const scoreA = a.relevance + a.item.confidence + (a.item.verified ? 0.2 : 0);
      const scoreB = b.relevance + b.item.confidence + (b.item.verified ? 0.2 : 0);
      if (Math.abs(scoreA - scoreB) > 0.001) return scoreB - scoreA;
      return b.item.updatedAt.localeCompare(a.item.updatedAt);
    });
    return combined.slice(0, limit).map((x) => x.item);
  }

  /**
   * 正负反馈闭环：
   * - positive：提升置信度（+0.15，上限 2.0），累加 hitCount 并标记 verified=true
   * - negative：触发证伪衰减（-0.30，下限 0.1），累加 failCount，低于阈值时自动移出默认上下文注入
   */
  recordFeedback(
    id: number,
    outcome: "positive" | "negative",
    scope: MemoryScope = "project",
  ): MemoryItem | null {
    const db = this.getDb(scope);
    const row = db
      .query<RawRow, [number]>("SELECT * FROM memories WHERE id = ?")
      .get(id);
    if (!row) return null;
    const item = rowToItem(row, scope);
    const nextConfidence = clampConfidence(
      outcome === "positive" ? item.confidence + 0.15 : item.confidence - 0.3,
    );
    const nextVerified = outcome === "positive" ? 1 : item.verified ? 1 : 0;
    const nextHits = item.hitCount + (outcome === "positive" ? 1 : 0);
    const nextFails = item.failCount + (outcome === "negative" ? 1 : 0);
    const now = new Date().toISOString();
    db.query(
      "UPDATE memories SET confidence = ?, verified = ?, hit_count = ?, fail_count = ?, updated_at = ? WHERE id = ?",
    ).run(nextConfidence, nextVerified, nextHits, nextFails, now, id);
    const updated = db
      .query<RawRow, [number]>("SELECT * FROM memories WHERE id = ?")
      .get(id)!;
    return rowToItem(updated, scope);
  }

  /**
   * 清理反复被证伪且未置顶的低置信度脏记忆（掐断负向增强回路）
   */
  pruneLowConfidence(options?: {
    minConfidence?: number;
    minFails?: number;
    scope?: MemoryScope | "all";
  }): number {
    const minConfidence = options?.minConfidence ?? DEFAULT_MIN_INJECT_CONFIDENCE;
    const minFails = options?.minFails ?? 2;
    const scope = options?.scope ?? "all";
    let removed = 0;
    const scopes: MemoryScope[] =
      scope === "all" ? ["project", "global"] : [scope];
    for (const s of scopes) {
      const db = this.getDb(s);
      // 先统计待删行数，避免 FTS5 AFTER DELETE 触发器导致 sqlite res.changes 被放大
      const countRow = db
        .query<{ cnt: number }, [number, number]>(
          "SELECT COUNT(*) AS cnt FROM memories WHERE pinned = 0 AND confidence < ? AND fail_count >= ?",
        )
        .get(minConfidence, minFails);
      const count = countRow?.cnt ?? 0;
      if (count > 0) {
        db.query(
          "DELETE FROM memories WHERE pinned = 0 AND confidence < ? AND fail_count >= ?",
        ).run(minConfidence, minFails);
        removed += count;
      }
    }
    return removed;
  }

  forget(id: number, scope: MemoryScope): boolean {
    const db = this.getDb(scope);
    const res = db.query("DELETE FROM memories WHERE id = ?").run(id);
    return res.changes > 0;
  }

  /**
   * 格式化用于注入当前会话的轻量长期记忆块（置顶 + 高置信度条目，支持按当前 query 优先召回相关记忆）
   */
  formatContextBlock(
    limit = 10,
    minConfidence: number = DEFAULT_MIN_INJECT_CONFIDENCE,
    query?: string,
  ): string | undefined {
    const trimmedQuery = query?.trim() ?? "";
    const fetchLimit = Math.min(50, limit * 2);
    const seen = new Set<string>();
    const picked: MemoryItem[] = [];

    const pushEligible = (list: MemoryItem[]) => {
      for (const m of list) {
        if (picked.length >= limit) break;
        if (!m.pinned && m.confidence < minConfidence) continue;
        const key = `${m.scope}:${m.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        picked.push(m);
      }
    };

    if (trimmedQuery) {
      pushEligible(this.search(trimmedQuery, { scope: "all", limit: fetchLimit }));
    }
    if (picked.length < limit) {
      pushEligible(this.search("", { scope: "all", limit: fetchLimit }));
    }
    if (picked.length === 0) return undefined;

    const lines = [
      "<long_term_memory>",
      "以下是跨会话长期记忆（如事实与当前代码冲突，以最新工具查证结果为准）：",
    ];
    for (const m of picked) {
      const pin = m.pinned ? "📌" : "";
      const verifiedMark = m.verified ? "✓" : "";
      lines.push(`- [${m.scope}/${m.category}#${m.id}]${pin}${verifiedMark} ${m.content}`);
    }
    lines.push("</long_term_memory>");
    return lines.join("\n");
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.projectDb.close();
    this.globalDb.close();
  }
}
