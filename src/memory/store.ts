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

function openMemoryDb(dbPath: string): Database {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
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

    const queryOne = (s: MemoryScope): MemoryItem[] => {
      const db = this.getDb(s);
      if (!trimmed) {
        const rows = db
          .query<RawRow, [number]>(
            "SELECT * FROM memories ORDER BY pinned DESC, updated_at DESC LIMIT ?",
          )
          .all(limit);
        return rows.map((r) => rowToItem(r, s));
      }

      // 拆词做多关键词模糊匹配（支持中英文）
      const like = `%${trimmed}%`;
      const rows = db
        .query<RawRow, [string, string, number]>(
          "SELECT * FROM memories WHERE content LIKE ? OR tags LIKE ? ORDER BY pinned DESC, updated_at DESC LIMIT ?",
        )
        .all(like, like, limit);
      return rows.map((r) => rowToItem(r, s));
    };

    const combined: MemoryItem[] = [];
    if (scope === "all" || scope === "project") {
      combined.push(...queryOne("project"));
    }
    if (scope === "all" || scope === "global") {
      combined.push(...queryOne("global"));
    }

    combined.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const scoreA = a.confidence + (a.verified ? 0.2 : 0);
      const scoreB = b.confidence + (b.verified ? 0.2 : 0);
      if (Math.abs(scoreA - scoreB) > 0.001) return scoreB - scoreA;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return combined.slice(0, limit);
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
      const res = this.getDb(s)
        .query(
          "DELETE FROM memories WHERE pinned = 0 AND confidence < ? AND fail_count >= ?",
        )
        .run(minConfidence, minFails);
      removed += res.changes;
    }
    return removed;
  }

  forget(id: number, scope: MemoryScope): boolean {
    const db = this.getDb(scope);
    const res = db.query("DELETE FROM memories WHERE id = ?").run(id);
    return res.changes > 0;
  }

  /**
   * 格式化用于注入当前会话的轻量长期记忆块（置顶 + 高置信度条目，自动过滤已被证伪的低置信脏记忆）
   */
  formatContextBlock(
    limit = 10,
    minConfidence: number = DEFAULT_MIN_INJECT_CONFIDENCE,
  ): string | undefined {
    const candidates = this.search("", { scope: "all", limit: Math.min(50, limit * 2) });
    const items = candidates
      .filter((m) => m.pinned || m.confidence >= minConfidence)
      .slice(0, limit);
    if (items.length === 0) return undefined;

    const lines = [
      "<long_term_memory>",
      "以下是跨会话长期记忆（如事实与当前代码冲突，以最新工具查证结果为准）：",
    ];
    for (const m of items) {
      const pin = m.pinned ? "📌" : "";
      const verifiedMark = m.verified ? "✓" : "";
      lines.push(`- [${m.scope}/${m.category}#${m.id}]${pin}${verifiedMark} ${m.content}`);
    }
    lines.push("</long_term_memory>");
    return lines.join("\n");
  }

  close(): void {
    this.projectDb.close();
    this.globalDb.close();
  }
}
