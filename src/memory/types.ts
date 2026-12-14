/**
 * 可替换记忆组件统一抽象（MemoryProvider）：
 * 将上层（Prompt 注入、/memory、/profile、afterTurn 自动蒸馏、Subagent）与底层存储解耦，
 * 支持内置 SQLite、外部 MCP（如 shared-memory）、Markdown 或未来向量库自由切换。
 */

export type MemoryScope = "project" | "global";

export type MemoryCategory = "fact" | "preference" | "decision" | "pitfall";

export type MemoryProviderKind = "sqlite" | "mcp";

export interface MemoryConfig {
  /** 记忆后端类型：sqlite（默认零依赖内置）| mcp（对接外部 MCP 记忆服务，如 shared-memory） */
  provider: MemoryProviderKind;
  /** provider=mcp 时对应的 mcp.servers 名称（默认 shared-memory） */
  mcpServer: string;
  /** 全局用户画像 Markdown 路径（默认 ~/.forkagent/USER.md） */
  profilePath?: string;
  /** 是否在 afterTurn 后台异步调用小脑蒸馏用户画像（默认 true） */
  autoDistill: boolean;
  /** 每轮最多注入的长期记忆条数（默认 10） */
  maxInject: number;
}

export interface MemoryEntry {
  id: string;
  scope: MemoryScope;
  category: MemoryCategory;
  content: string;
  tags: string[];
  pinned: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface MemoryQuery {
  query?: string;
  scope?: MemoryScope | "all";
  limit?: number;
}

export interface MemoryWriteInput {
  content: string;
  scope?: MemoryScope;
  category?: MemoryCategory;
  tags?: string[];
  pinned?: boolean;
}

export interface ConsolidationReport {
  summary: string;
  details?: string;
}

export interface MemoryProvider {
  readonly name: string;
  recall(query: MemoryQuery): Promise<MemoryEntry[]>;
  remember(
    input: MemoryWriteInput,
  ): Promise<{ entry: MemoryEntry; deduped: boolean }>;
  forget(id: string, scope?: MemoryScope): Promise<boolean>;
  formatContextBlock(opts?: {
    query?: string;
    limit?: number;
  }): Promise<string | undefined>;
  consolidate?(): Promise<ConsolidationReport>;
  close?(): void;
}
