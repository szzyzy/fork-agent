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
  createdAt: string;
  updatedAt: string;
}

export interface WriteMemoryInput {
  scope?: MemoryScope;
  category?: MemoryCategory;
  content: string;
  tags?: string[];
  pinned?: boolean;
}

interface RawRow {
  id: number;
  category: string;
  content: string;
  tags: string;
  pinned: number;
  created_at: string;
  updated_at: string;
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
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(pinned DESC, updated_at DESC);
  `);
  return db;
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

    const existing = db
      .query<RawRow, [string]>("SELECT * FROM memories WHERE content = ? LIMIT 1")
      .get(content);
    if (existing) {
      db.query(
        "UPDATE memories SET category = ?, tags = ?, pinned = MAX(pinned, ?), updated_at = ? WHERE id = ?",
      ).run(category, tagsJson, pinnedInt, now, existing.id);
      const updated = db
        .query<RawRow, [number]>("SELECT * FROM memories WHERE id = ?")
        .get(existing.id)!;
      return { item: rowToItem(updated, scope), deduped: true };
    }

    const res = db
      .query(
        "INSERT INTO memories (category, content, tags, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(category, content, tagsJson, pinnedInt, now, now);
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
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return combined.slice(0, limit);
  }

  forget(id: number, scope: MemoryScope): boolean {
    const db = this.getDb(scope);
    const res = db.query("DELETE FROM memories WHERE id = ?").run(id);
    return res.changes > 0;
  }

  /**
   * 格式化用于注入当前会话的轻量长期记忆块（置顶 + 最近条目）
   */
  formatContextBlock(limit = 10): string | undefined {
    const items = this.search("", { scope: "all", limit });
    if (items.length === 0) return undefined;

    const lines = [
      "<long_term_memory>",
      "以下是跨会话长期记忆（如事实与当前代码冲突，以最新工具查证结果为准）：",
    ];
    for (const m of items) {
      const pin = m.pinned ? "📌" : "";
      lines.push(`- [${m.scope}/${m.category}#${m.id}]${pin} ${m.content}`);
    }
    lines.push("</long_term_memory>");
    return lines.join("\n");
  }

  close(): void {
    this.projectDb.close();
    this.globalDb.close();
  }
}
