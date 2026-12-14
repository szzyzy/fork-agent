import { MemoryStore, type MemoryItem } from "./store.ts";
import type {
  MemoryEntry,
  MemoryProvider,
  MemoryQuery,
  MemoryScope,
  MemoryWriteInput,
} from "./types.ts";

function toMemoryEntry(item: MemoryItem): MemoryEntry {
  return {
    id: String(item.id),
    scope: item.scope,
    category: item.category,
    content: item.content,
    tags: item.tags,
    pinned: item.pinned,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

/**
 * 内置零依赖 SQLite 记忆提供者（封装现有 MemoryStore，100% 向后兼容已有 memory.db）
 */
export class SqliteMemoryProvider implements MemoryProvider {
  public readonly name = "sqlite";
  public readonly store: MemoryStore;

  constructor(options: {
    cwd: string;
    projectDbPath?: string;
    globalDbPath?: string;
  }) {
    this.store = new MemoryStore(options);
  }

  async recall(query: MemoryQuery): Promise<MemoryEntry[]> {
    const items = this.store.search(query.query ?? "", {
      scope: query.scope ?? "all",
      limit: query.limit ?? 10,
    });
    return items.map(toMemoryEntry);
  }

  async remember(
    input: MemoryWriteInput,
  ): Promise<{ entry: MemoryEntry; deduped: boolean }> {
    const res = this.store.write({
      content: input.content,
      scope: input.scope,
      category: input.category,
      tags: input.tags,
      pinned: input.pinned,
    });
    return { entry: toMemoryEntry(res.item), deduped: res.deduped };
  }

  async forget(id: string, scope: MemoryScope = "project"): Promise<boolean> {
    const numId = Number.parseInt(id, 10);
    if (!Number.isFinite(numId) || numId <= 0) return false;
    return this.store.forget(numId, scope);
  }

  async formatContextBlock(opts?: {
    query?: string;
    limit?: number;
  }): Promise<string | undefined> {
    return this.store.formatContextBlock(opts?.limit ?? 10);
  }

  close(): void {
    this.store.close();
  }
}
