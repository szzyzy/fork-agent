import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getDlpService } from "../security/service.ts";
import {
  computeHalfLifeDecay,
  computeTermOverlapScore,
  computeTextSimilarity,
  extractNumericTokens,
  extractTextTerms,
} from "../text/search-primitives.ts";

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
const MEMORY_RECENCY_HALF_LIFE_DAYS = 30;
const NEAR_DUPLICATE_SIMILARITY_THRESHOLD = 0.78;
const NEAR_DUPLICATE_SCAN_LIMIT = 150;

type FtsTokenizerKind = "trigram" | "unicode61" | "none";
const dbFtsTokenizer = new WeakMap<Database, FtsTokenizerKind>();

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

function createFtsTableAndTriggers(db: Database, tokenizer: "trigram" | "unicode61"): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      content,
      tags,
      content='memories',
      content_rowid='id',
      tokenize='${tokenizer}'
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
}

function dropFtsTableAndTriggers(db: Database): void {
  db.exec(`
    DROP TRIGGER IF EXISTS memories_fts_ai;
    DROP TRIGGER IF EXISTS memories_fts_ad;
    DROP TRIGGER IF EXISTS memories_fts_au;
    DROP TABLE IF EXISTS memories_fts;
  `);
}

/**
 * 初始化或平滑升级 FTS5 虚拟表：
 * 优先采用 SQLite 原生 `trigram` 分词器（原生支持中文连续子串 + 英文 BM25 索引），
 * 若旧库使用 `unicode61` 则自动无损重建为 `trigram`；不支持 `trigram` 的环境回退 `unicode61`。
 */
function ensureFts5(db: Database): FtsTokenizerKind {
  const existing = db
    .query<{ name: string; sql: string | null }, []>(
      "SELECT name, sql FROM sqlite_master WHERE type='table' AND name='memories_fts'",
    )
    .get();
  const existingSql = (existing?.sql ?? "").toLowerCase();

  if (existing && existingSql.includes("trigram")) {
    createFtsTableAndTriggers(db, "trigram");
    dbFtsTokenizer.set(db, "trigram");
    return "trigram";
  }

  try {
    if (existing) {
      dropFtsTableAndTriggers(db);
    }
    createFtsTableAndTriggers(db, "trigram");
    db.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
    dbFtsTokenizer.set(db, "trigram");
    return "trigram";
  } catch {
    // 平台 SQLite 未编译 trigram 时安全回退 unicode61
  }

  try {
    if (existing) {
      dropFtsTableAndTriggers(db);
    }
    createFtsTableAndTriggers(db, "unicode61");
    db.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
    dbFtsTokenizer.set(db, "unicode61");
    return "unicode61";
  } catch {
    dbFtsTokenizer.set(db, "none");
    return "none";
  }
}

/** 将自然语言 query 规整为安全的 FTS5 MATCH 表达式（按 tokenizer 自动适配 trigram / unicode61） */
export function buildFts5Query(
  raw: string,
  tokenizer: FtsTokenizerKind = "unicode61",
): string {
  const tokens = raw
    .replace(/["'`*():^~+\-\\]/g, " ")
    .split(/[\s,，。！？；;、/|]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= (tokenizer === "trigram" ? 3 : 2))
    .slice(0, 8);

  const usableTokens =
    tokens.length > 0
      ? tokens
      : tokenizer === "trigram"
        ? extractTextTerms(raw, { maxTerms: 6 }).filter((t) => t.length >= 3)
        : [];
  if (usableTokens.length === 0) return "";

  return usableTokens
    .map((tok) => {
      const safe = tok.replace(/"/g, "");
      if (tokenizer === "unicode61" && /^[a-zA-Z0-9_.-]+$/.test(safe)) {
        return `"${safe}"*`;
      }
      return `"${safe}"`;
    })
    .join(" OR ");
}

function extractSearchTerms(raw: string): string[] {
  const splitParts = raw
    .split(/[\s,，。！？；;、/|]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  const terms = new Set<string>();
  for (const p of splitParts) {
    terms.add(p);
    // 仅对连续中文短语补充 bigram 切词，避免把带符号字面量（如 "100%"）剥离符号后误命中 "1000"
    if (/^[\u4e00-\u9fff]{3,}$/.test(p)) {
      for (const tok of extractTextTerms(p, { maxTerms: 6 })) {
        terms.add(tok);
        if (terms.size >= 10) break;
      }
    }
    if (terms.size >= 10) break;
  }
  return terms.size > 0 ? [...terms] : [raw.trim()].filter(Boolean);
}

function sameNumericFingerprint(a: string, b: string): boolean {
  const na = extractNumericTokens(a);
  const nb = extractNumericTokens(b);
  if (na.length !== nb.length) return false;
  for (let i = 0; i < na.length; i++) {
    if (na[i] !== nb[i]) return false;
  }
  return true;
}

function mergeTags(existingRaw: string, incomingTags?: string[]): string {
  const merged = new Set<string>();
  try {
    const parsed = JSON.parse(existingRaw);
    if (Array.isArray(parsed)) {
      for (const t of parsed) {
        if (typeof t === "string" && t.trim()) merged.add(t.trim());
      }
    }
  } catch {
    // 忽略损坏的旧 tags JSON
  }
  for (const t of incomingTags ?? []) {
    if (t.trim()) merged.add(t.trim());
  }
  return JSON.stringify([...merged]);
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

  private findNearDuplicate(db: Database, content: string): RawRow | null {
    const recentRows = db
      .query<RawRow, [number]>(
        "SELECT * FROM memories ORDER BY updated_at DESC LIMIT ?",
      )
      .all(NEAR_DUPLICATE_SCAN_LIMIT);
    let bestRow: RawRow | null = null;
    let bestSim = 0;
    for (const row of recentRows) {
      if (!sameNumericFingerprint(content, row.content)) continue;
      const sim = computeTextSimilarity(content, row.content);
      if (sim >= NEAR_DUPLICATE_SIMILARITY_THRESHOLD && sim > bestSim) {
        bestSim = sim;
        bestRow = row;
      }
    }
    return bestRow;
  }

  /**
   * 写入一条长期记忆（支持精确去重与高相似度近重复合并，防止标点/措辞微调导致记忆冗余）
   */
  write(input: WriteMemoryInput): { item: MemoryItem; deduped: boolean } {
    const scope: MemoryScope = input.scope ?? "project";
    const category: MemoryCategory = input.category ?? "fact";
    const rawContent = input.content.trim();
    if (!rawContent) {
      throw new Error("记忆内容不能为空");
    }
    const dlp = getDlpService();
    const content =
      dlp.isActive() && dlp.getConfig().persistGuard
        ? dlp.redact(rawContent, {
            stage: "memory_persist",
            target: `${scope}:${category}`,
            useVault: false,
          }).text
        : rawContent;

    const db = this.getDb(scope);
    const now = new Date().toISOString();
    const tagsJson = JSON.stringify(input.tags ?? []);
    const pinnedInt = input.pinned ? 1 : 0;
    const verifiedInt = input.verified ? 1 : 0;
    const initConfidence = clampConfidence(
      input.confidence ?? (input.verified ? 1.2 : 1.0),
    );

    const existing =
      db
        .query<RawRow, [string]>("SELECT * FROM memories WHERE content = ? LIMIT 1")
        .get(content) ?? this.findNearDuplicate(db, content);
    if (existing) {
      const mergedContent =
        content.length >= existing.content.length ? content : existing.content;
      const mergedTags = mergeTags(existing.tags, input.tags);
      db.query(
        "UPDATE memories SET content = ?, category = ?, tags = ?, pinned = MAX(pinned, ?), verified = MAX(verified, ?), confidence = MAX(confidence, ?), updated_at = ? WHERE id = ?",
      ).run(
        mergedContent,
        category,
        mergedTags,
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

      // 1) 优先走 SQLite FTS5 BM25 全文检索（trigram 支持中文子串与英文词干精准排序）
      const seenIds = new Set<number>();
      const collected: Array<{ item: MemoryItem; relevance: number }> = [];
      const queryTerms = extractTextTerms(trimmed, { maxTerms: 12, includeWholeCjk: true });
      const tokenizer = dbFtsTokenizer.get(db) ?? "trigram";
      const ftsExpr = tokenizer !== "none" ? buildFts5Query(trimmed, tokenizer) : "";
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
            .all(ftsExpr, Math.min(50, limit * 2));
          for (const r of ftsRows) {
            seenIds.add(r.id);
            // bm25 为负数，越接近负无穷越相关，转为正向加成并叠加中英文词元覆盖度
            const bm25Rel =
              typeof r.bm25_score === "number"
                ? Math.min(1.6, Math.abs(r.bm25_score) * 0.1 + 0.5)
                : 0.5;
            const overlapRel = computeTermOverlapScore(
              queryTerms,
              `${r.content} ${r.tags}`,
            );
            collected.push({
              item: rowToItem(r, s),
              relevance: bm25Rel + overlapRel * 0.85,
            });
          }
        } catch {
          // FTS5 不可用或表达式异常时安全回退 LIKE
        }
      }

      // 2) 补充多词 LIKE 召回（兼容 1~2 字极短中文词与特殊符号如 100%，按词元覆盖度精细打分）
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
        params.push(Math.min(50, limit * 2));
        const likeRows = db
          .query<RawRow, Array<string | number>>(
            `SELECT * FROM memories WHERE ${clauses} ORDER BY pinned DESC, updated_at DESC LIMIT ?`,
          )
          .all(...params);
        for (const r of likeRows) {
          if (seenIds.has(r.id)) continue;
          seenIds.add(r.id);
          const overlapRel = computeTermOverlapScore(
            queryTerms.length > 0 ? queryTerms : terms.map((t) => t.toLowerCase()),
            `${r.content} ${r.tags}`,
          );
          collected.push({
            item: rowToItem(r, s),
            relevance: 0.25 + overlapRel * 0.85,
          });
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

    const nowMs = Date.now();
    combined.sort((a, b) => {
      if (a.item.pinned !== b.item.pinned) return a.item.pinned ? -1 : 1;
      const recencyA =
        computeHalfLifeDecay(Date.parse(a.item.updatedAt), nowMs, MEMORY_RECENCY_HALF_LIFE_DAYS) *
        0.35;
      const recencyB =
        computeHalfLifeDecay(Date.parse(b.item.updatedAt), nowMs, MEMORY_RECENCY_HALF_LIFE_DAYS) *
        0.35;
      const scoreA = a.relevance + a.item.confidence + (a.item.verified ? 0.2 : 0) + recencyA;
      const scoreB = b.relevance + b.item.confidence + (b.item.verified ? 0.2 : 0) + recencyB;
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
