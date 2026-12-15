import { MemoryStore, type MemoryItem } from "./store.ts";
import type {
  ConsolidationReport,
  MemoryEntry,
  MemoryFeedbackOutcome,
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
    confidence: item.confidence,
    verified: item.verified,
    hitCount: item.hitCount,
    failCount: item.failCount,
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
      verified: input.verified,
      confidence: input.confidence,
    });
    return { entry: toMemoryEntry(res.item), deduped: res.deduped };
  }

  async recordFeedback(
    id: string,
    outcome: MemoryFeedbackOutcome,
    scope: MemoryScope = "project",
  ): Promise<MemoryEntry | null> {
    const numId = Number.parseInt(id, 10);
    if (!Number.isFinite(numId) || numId <= 0) return null;
    const updated = this.store.recordFeedback(numId, outcome, scope);
    return updated ? toMemoryEntry(updated) : null;
  }

  async consolidate(): Promise<ConsolidationReport> {
    const pruned = this.store.pruneLowConfidence();
    return {
      summary:
        pruned > 0
          ? `已清理 ${pruned} 条被反复证伪的低置信度记忆`
          : "本地 SQLite 记忆库健康，无需清理低置信度条目",
    };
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
    return this.store.formatContextBlock(opts?.limit ?? 10, undefined, opts?.query);
  }

  close(): void {
    this.store.close();
  }
}
