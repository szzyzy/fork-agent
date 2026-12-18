import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { getProjectDataDir } from "../paths.ts";
import { FsSnapshotStore } from "./fs-store.ts";
import { GitSnapshotStore } from "./git-store.ts";
import {
  DEFAULT_SENSITIVE_EXCLUDES,
  ALWAYS_EXCLUDED,
} from "./hash.ts";
import type {
  DiffResult,
  RestoreResult,
  SnapshotEntry,
  SnapshotRef,
  SnapshotStore,
  SnapshotTrigger,
} from "./types.ts";

export const DEFAULT_MAX_ENTRIES = 200;
export const DEFAULT_RETENTION_DAYS = 7;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const INDEX_FILE = "index.jsonl";
const HEAD_FILE = "head";

export interface SnapshotManagerOptions {
  cwd: string;
  /** 快照目录（默认 <cwd>/.forkagent/snapshots） */
  dir?: string;
  enabled?: boolean;
  maxEntries?: number;
  retentionDays?: number;
  /** 追加的排除 glob（在默认敏感文件排除之外） */
  exclude?: string[];
  sessionId?: string;
  /** 动态获取当前会话 HEAD 节点 ID（写进快照 trigger 便于溯源） */
  nodeId?: () => string | null;
}

export interface UndoOutcome {
  target: SnapshotEntry | null;
  requested: number;
  applied: number;
  result: RestoreResult | null;
}

let activeManager: SnapshotManager | null = null;

/** 由装配层（index.ts / REPL）注入全局共享实例，供内置 Hook 使用（避免反向依赖） */
export function setActiveSnapshotManager(m: SnapshotManager | null): void {
  activeManager = m;
}

export function getActiveSnapshotManager(): SnapshotManager | null {
  return activeManager;
}

function newId(): string {
  const rand = Math.random().toString(36).slice(2, 6);
  return `snap-${Date.now().toString(36)}-${rand}`;
}

/**
 * 工作区快照管理器（Workspace Time-Travel 核心）。
 *
 * - 惰性捕获：`captureIfChanged` 只有在工作区真的变化时才落盘（tree 哈希去重）
 * - 逻辑树：每条快照记录 parentId；`undo` 只移动 head 指针，历史快照永不自动删除（可 /restore 救回）
 * - 双后端：git 仓内用隐藏 ref（零拷贝），非 git 目录回退文件副本
 */
export class SnapshotManager {
  readonly cwd: string;
  readonly dir: string;
  readonly store: SnapshotStore;

  private entries: SnapshotEntry[] = [];
  private headId: string | null = null;
  private loaded = false;
  private enabledFlag: boolean;
  private sessionId: string;
  private nodeId: () => string | null;
  private lastError: string | null = null;

  constructor(private readonly opts: SnapshotManagerOptions) {
    this.cwd = resolve(opts.cwd);
    this.dir = opts.dir ?? getProjectDataDir(this.cwd, "snapshots");
    this.enabledFlag = opts.enabled !== false;
    this.sessionId = opts.sessionId ?? "";
    this.nodeId = opts.nodeId ?? (() => null);
    this.store = SnapshotManager.createStore(
      this.cwd,
      this.dir,
      opts.exclude ?? [],
    );
  }

  private static createStore(
    cwd: string,
    dir: string,
    extraExcludes: string[],
  ): SnapshotStore {
    const excludes = [
      ...ALWAYS_EXCLUDED,
      ...DEFAULT_SENSITIVE_EXCLUDES,
      ...extraExcludes,
    ];
    const gitRoot = GitSnapshotStore.detect(cwd);
    if (gitRoot) {
      mkdirSync(dir, { recursive: true });
      return new GitSnapshotStore(gitRoot, dir, excludes);
    }
    return new FsSnapshotStore(cwd, dir, excludes);
  }

  get backend(): "git" | "fs" {
    return this.store.backend;
  }

  get workRoot(): string {
    return this.store.root;
  }

  get disabled(): boolean {
    return !this.enabledFlag;
  }

  setEnabled(enabled: boolean): void {
    this.enabledFlag = enabled;
  }

  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }

  /** 动态绑定当前会话 HEAD 节点回调，供每次快照自动关联会话节点 */
  setNodeIdProvider(provider: () => string | null): void {
    this.nodeId = provider;
  }

  /**
   * 将本轮工具执行期间（sinceMs 之后）产生的非基线快照回填绑定到本轮落盘后的会话节点 ID。
   * 解决工具执行时本轮消息尚未落盘导致 nodeId 错位到上一轮的问题。
   */
  rebindTurnSnapshots(
    sinceMs: number,
    nodeId: string | null,
    sessionId?: string,
  ): number {
    if (!nodeId) return 0;
    this.ensureLoaded();
    const targetSid = sessionId ?? this.sessionId;
    let updated = 0;
    for (const entry of this.entries) {
      if (entry.createdAt < sinceMs) continue;
      if (entry.trigger.tool === "baseline") continue;
      if (targetSid && entry.trigger.sessionId && entry.trigger.sessionId !== targetSid) {
        continue;
      }
      if (entry.trigger.nodeId !== nodeId) {
        entry.trigger.nodeId = nodeId;
        updated++;
      }
    }
    if (updated > 0) this.persist();
    return updated;
  }

  /**
   * 按节点祖先链（从目标节点到根）查找最近一条关联的工作区快照。
   * 若提供 sessionId，则仅在同会话快照中匹配，避免跨会话串台。
   */
  findForNodeChain(
    nodeIds: string[],
    sessionId?: string,
  ): SnapshotEntry | null {
    this.ensureLoaded();
    if (nodeIds.length === 0) return null;
    const targetSid = sessionId ?? this.sessionId;
    const byNode = new Map<string, SnapshotEntry>();
    for (const entry of this.entries) {
      if (targetSid && entry.trigger.sessionId && entry.trigger.sessionId !== targetSid) {
        continue;
      }
      const nid = entry.trigger.nodeId;
      if (!nid) continue;
      const prev = byNode.get(nid);
      if (!prev || entry.createdAt >= prev.createdAt) {
        byNode.set(nid, entry);
      }
    }
    for (const nid of nodeIds) {
      const hit = byNode.get(nid);
      if (hit) return hit;
    }
    return null;
  }

  /** 查找指定会话最早的一条基线快照（用于 /rewind root 还原初始状态） */
  findEarliestForSession(sessionId?: string): SnapshotEntry | null {
    this.ensureLoaded();
    const targetSid = sessionId ?? this.sessionId;
    let earliest: SnapshotEntry | null = null;
    for (const entry of this.entries) {
      if (targetSid && entry.trigger.sessionId && entry.trigger.sessionId !== targetSid) {
        continue;
      }
      if (!earliest || entry.createdAt < earliest.createdAt) {
        earliest = entry;
      }
    }
    return earliest;
  }

  /** 检测当前实时工作区相对 head 快照是否存在未归档的手工改动 */
  async hasUncommittedDrift(): Promise<boolean> {
    this.ensureLoaded();
    const head = this.head();
    if (!head) return false;
    try {
      const d = await this.diff(head.id, null);
      return d.totalFiles > 0;
    } catch {
      return false;
    }
  }

  /** 最近一次异常（供 /snapshots 诊断展示，绝不影响主循环） */
  get error(): string | null {
    return this.lastError;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const indexPath = join(this.dir, INDEX_FILE);
      if (existsSync(indexPath)) {
        for (const line of readFileSync(indexPath, "utf-8").split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const entry = JSON.parse(trimmed) as SnapshotEntry;
            if (entry?.id) this.entries.push(entry);
          } catch {
            // 跳过损坏行
          }
        }
      }
      const headPath = join(this.dir, HEAD_FILE);
      if (existsSync(headPath)) {
        const raw = readFileSync(headPath, "utf-8").trim();
        if (raw && this.entries.some((e) => e.id === raw)) this.headId = raw;
      }
      if (!this.headId && this.entries.length > 0) {
        this.headId = this.entries[this.entries.length - 1]!.id;
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  private persist(): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
      const indexPath = join(this.dir, INDEX_FILE);
      const tmpIndex = `${indexPath}.${suffix}`;
      const body = this.entries.map((e) => JSON.stringify(e)).join("\n");
      writeFileSync(tmpIndex, body ? `${body}\n` : "", "utf-8");
      renameSync(tmpIndex, indexPath);
      const headPath = join(this.dir, HEAD_FILE);
      const tmpHead = `${headPath}.${suffix}`;
      writeFileSync(tmpHead, `${this.headId ?? ""}\n`, "utf-8");
      renameSync(tmpHead, headPath);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  list(): SnapshotEntry[] {
    this.ensureLoaded();
    return [...this.entries].sort((a, b) => a.createdAt - b.createdAt);
  }

  head(): SnapshotEntry | null {
    this.ensureLoaded();
    if (!this.headId) return null;
    return this.entries.find((e) => e.id === this.headId) ?? null;
  }

  get(id: string): SnapshotEntry | null {
    this.ensureLoaded();
    const exact = this.entries.find((e) => e.id === id);
    if (exact) return exact;
    // 支持短 ID 前缀匹配（/undo 与 /restore 手输更省事）
    const prefixed = this.entries.filter((e) => e.id.startsWith(id));
    return prefixed.length === 1 ? prefixed[0]! : null;
  }

  private refOf(entry: SnapshotEntry | null): SnapshotRef | null {
    if (!entry) return null;
    return {
      treeRef: entry.treeRef,
      dirPath: entry.dirPath,
      manifestHash: entry.manifestHash,
    };
  }

  /**
   * 惰性捕获：工具执行后调用，工作区无变化直接返回 null（零负担）。
   * 任何异常都被吞掉并记录到 error，绝不拖垮 Agent 主循环。
   */
  async captureIfChanged(
    trigger: Omit<SnapshotTrigger, "sessionId" | "nodeId"> & {
      sessionId?: string;
      nodeId?: string | null;
    },
  ): Promise<SnapshotEntry | null> {
    if (!this.enabledFlag) return null;
    this.ensureLoaded();
    try {
      const head = this.head();
      const id = newId();
      const captured = await this.store.capture(id, this.refOf(head));
      if (!captured) return null;

      const entry: SnapshotEntry = {
        id,
        parentId: head?.id ?? null,
        treeRef: captured.treeRef,
        dirPath: captured.dirPath,
        manifestHash: captured.manifestHash,
        trigger: {
          tool: trigger.tool,
          step: trigger.step,
          sessionId: trigger.sessionId ?? this.sessionId,
          nodeId: trigger.nodeId ?? this.nodeId(),
          label: trigger.label,
        },
        stats: captured.stats,
        createdAt: Date.now(),
        fileCount: captured.fileCount,
      };
      this.entries.push(entry);
      this.headId = entry.id;
      this.persist();
      this.trimToMax();
      this.lastError = null;
      return entry;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return null;
    }
  }

  /** 比较两个快照点（null 表示当前实时工作区） */
  async diff(
    fromId: string | null,
    toId: string | null,
  ): Promise<DiffResult> {
    this.ensureLoaded();
    const from = fromId ? this.get(fromId) : null;
    const to = toId ? this.get(toId) : null;
    if (fromId && !from) throw new Error(`未找到快照 ${fromId}`);
    if (toId && !to) throw new Error(`未找到快照 ${toId}`);
    return this.store.diff(this.refOf(from), this.refOf(to));
  }

  /** 把工作区还原到指定快照点（不删除任何历史快照） */
  async restore(id: string): Promise<RestoreResult> {
    this.ensureLoaded();
    const target = this.get(id);
    if (!target) throw new Error(`未找到快照 ${id}`);
    const result = await this.store.restore(this.refOf(target)!);
    this.headId = target.id;
    this.persist();
    return result;
  }

  /**
   * 逐级回退：沿 parentId 链向上走 n 步并还原到该点。
   * 回退后 head 指向目标点，被跳过的快照仍保留在列表里，可用 /restore <id> 救回。
   */
  async undo(n = 1): Promise<UndoOutcome> {
    this.ensureLoaded();
    const steps = Math.max(1, Math.floor(n));
    const head = this.head();
    if (!head) {
      return { target: null, requested: steps, applied: 0, result: null };
    }
    let cursor: SnapshotEntry = head;
    let applied = 0;
    for (let i = 0; i < steps; i++) {
      const parent: SnapshotEntry | null = cursor.parentId
        ? this.get(cursor.parentId)
        : null;
      if (!parent) break;
      cursor = parent;
      applied++;
    }
    if (applied === 0) {
      return { target: cursor, requested: steps, applied: 0, result: null };
    }
    const result = await this.restore(cursor.id);
    return { target: cursor, requested: steps, applied, result };
  }

  /** 超过容量上限时按时间顺序淘汰最旧的快照（连同物理存储） */
  private trimToMax(): void {
    const max = Math.max(1, this.opts.maxEntries ?? DEFAULT_MAX_ENTRIES);
    if (this.entries.length <= max) return;
    const sorted = [...this.entries].sort((a, b) => a.createdAt - b.createdAt);
    const removeCount = this.entries.length - max;
    const removed = sorted.slice(0, removeCount);
    const removeSet = new Set(removed.map((e) => e.id));
    for (const entry of removed) {
      try {
        this.store.dispose(entry, { skipGc: true });
      } catch {
        // 物理清理失败不影响索引
      }
    }
    this.store.gcUnreferencedObjects?.();
    const removedMap = new Map(removed.map((e) => [e.id, e]));
    this.entries = this.entries.filter((e) => !removeSet.has(e.id));
    for (const entry of this.entries) {
      let pid = entry.parentId;
      while (pid && removeSet.has(pid)) {
        pid = removedMap.get(pid)?.parentId ?? null;
      }
      entry.parentId = pid;
    }
    if (this.headId && removeSet.has(this.headId)) {
      this.headId = this.entries.length > 0 ? this.entries[this.entries.length - 1]!.id : null;
    }
    this.persist();
  }

  /** 清理超过保留天数的历史快照（当前 head 始终保留） */
  pruneExpired(nowMs: number = Date.now()): number {
    this.ensureLoaded();
    const days = Math.max(1, this.opts.retentionDays ?? DEFAULT_RETENTION_DAYS);
    const ttl = days * 24 * 60 * 60 * 1000;
    const head = this.head();
    const expired = this.entries.filter(
      (e) => e.id !== head?.id && nowMs - e.createdAt > ttl,
    );
    if (expired.length === 0) return 0;
    const removeSet = new Set(expired.map((e) => e.id));
    for (const entry of expired) {
      try {
        this.store.dispose(entry, { skipGc: true });
      } catch {
        // 忽略
      }
    }
    this.store.gcUnreferencedObjects?.();
    const expiredMap = new Map(expired.map((e) => [e.id, e]));
    this.entries = this.entries.filter((e) => !removeSet.has(e.id));
    // 修复被清理节点的子节点 parentId（沿链上溯至首个存活祖先或 null，避免连续多节点过期后指向已删除节点）
    for (const entry of this.entries) {
      let pid = entry.parentId;
      while (pid && removeSet.has(pid)) {
        pid = expiredMap.get(pid)?.parentId ?? null;
      }
      entry.parentId = pid;
    }
    this.persist();
    return expired.length;
  }

  /** 清空全部快照（索引 + 物理存储） */
  clearAll(): number {
    this.ensureLoaded();
    const count = this.entries.length;
    for (const entry of this.entries) {
      try {
        this.store.dispose(entry, { skipGc: true });
      } catch {
        // 忽略
      }
    }
    this.store.gcUnreferencedObjects?.();
    this.entries = [];
    this.headId = null;
    try {
      rmSync(join(this.dir, INDEX_FILE), { force: true });
      rmSync(join(this.dir, HEAD_FILE), { force: true });
    } catch {
      // 忽略
    }
    this.persist();
    return count;
  }

  /** 后台定时清理器（unref 不阻塞进程退出） */
  startCleanupTimer(intervalMs: number = CLEANUP_INTERVAL_MS): void {
    if (!this.enabledFlag) return;
    const timer = setInterval(() => {
      try {
        this.pruneExpired();
      } catch {
        // 定时任务异常静默
      }
    }, intervalMs);
    (timer as { unref?: () => void }).unref?.();
  }
}
