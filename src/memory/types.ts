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
  /** 置信度权重（默认 1.0，范围 0.1~2.0；正向命中提升、证伪纠偏衰减） */
  confidence?: number;
  /** 是否经过验证准入（true 表示已通过验收或正向反馈确认） */
  verified?: boolean;
  /** 正向命中助力成功次数 */
  hitCount?: number;
  /** 被证伪/纠偏次数 */
  failCount?: number;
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
  /** 是否经过验证准入（verified=true 初始赋予更高置信度） */
  verified?: boolean;
  confidence?: number;
}

export type MemoryFeedbackOutcome = "positive" | "negative";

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
  /** 正负反馈闭环：positive 提升置信度并标记 verified；negative 触发证伪衰减 */
  recordFeedback?(
    id: string,
    outcome: MemoryFeedbackOutcome,
    scope?: MemoryScope,
  ): Promise<MemoryEntry | null>;
  formatContextBlock(opts?: {
    query?: string;
    limit?: number;
  }): Promise<string | undefined>;
  consolidate?(): Promise<ConsolidationReport>;
  close?(): void;
}
