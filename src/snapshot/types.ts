/**
 * 工作区快照（Workspace Time-Travel）核心类型定义。
 *
 * 设计目标：任意一次写操作后都能被审阅（/diff）与逐级回滚（/undo /restore），
 * 且绝不触碰用户仓库的 HEAD / 真实 index（git 模式走独立临时 index + 隐藏 ref）。
 */

export type SnapshotBackend = "git" | "fs";

/** 触发一次快照的上下文（哪个工具、第几步、属于哪个会话节点） */
export interface SnapshotTrigger {
  /** 触发工具名，如 write / edit / bash，或用户侧命令 /undo */
  tool: string;
  /** 当前 Agent Loop 的步号，0 表示用户手动触发 */
  step: number;
  sessionId: string;
  nodeId?: string | null;
  /** 可选人类可读标签（如「创建 README.md」） */
  label?: string;
}

export interface SnapshotStats {
  added: number;
  modified: number;
  deleted: number;
}

/**
 * 一条快照记录（持久化到 .forkagent/snapshots/index.jsonl，一行一条 append-only）。
 * parentId 形成逻辑链：capture 时挂到当前 head 下；restore 只改 head 指针，不删历史。
 */
export interface SnapshotEntry {
  id: string;
  parentId: string | null;
  /** git 后端：隐藏 ref 指向的 commit sha（refs/forkagent/snap/<id>） */
  treeRef?: string;
  /** fs 后端：文件副本目录（相对工作区根的路径） */
  dirPath?: string;
  /** 工作区指纹（git: tree sha；fs: manifest 内容哈希），用于惰性去重 */
  manifestHash: string;
  trigger: SnapshotTrigger;
  stats: SnapshotStats;
  createdAt: number;
  /** 该快照点工作区内受跟踪文件总数 */
  fileCount: number;
}

export type FileChangeStatus = "A" | "M" | "D";

export interface DiffFile {
  path: string;
  status: FileChangeStatus;
}

export interface DiffResult {
  files: DiffFile[];
  /** 统一 diff 文本（无颜色转义，由 CLI 层上色） */
  patch: string;
  totalFiles: number;
  /** patch 是否因过长被截断 */
  truncated: boolean;
}

export interface RestoreResult {
  /** 被写回/新建的文件数 */
  restored: number;
  /** 被删除的文件数 */
  deleted: number;
  paths: string[];
}

/** 指向某个快照点物理存储的引用（null 表示"当前实时工作区"） */
export interface SnapshotRef {
  treeRef?: string;
  dirPath?: string;
  manifestHash: string;
}

export interface CaptureResult {
  treeRef?: string;
  dirPath?: string;
  manifestHash: string;
  stats: SnapshotStats;
  fileCount: number;
}

/** 单个快照后端统一接口（git 优先，非 git 目录回退文件副本） */
export interface SnapshotStore {
  readonly backend: SnapshotBackend;
  /** 工作区根（git 仓库根 / 普通目录根），所有相对路径基于它 */
  readonly root: string;
  /** 计算当前工作区 tree/manifest 指纹（不落任何东西） */
  currentManifest(): Promise<string>;
  /**
   * 捕获当前工作区为一个快照点。
   * @param id 快照 ID（同时作为 git 隐藏 ref 名与副本目录名）
   * @param parent 上一个快照点引用（用于计算 stats 与判断是否有变化）
   * @returns null 表示工作区与 parent 相比毫无变化（自动去重）
   */
  capture(id: string, parent: SnapshotRef | null): Promise<CaptureResult | null>;
  /** 比较两个快照点（null 表示当前实时工作区） */
  diff(from: SnapshotRef | null, to: SnapshotRef | null): Promise<DiffResult>;
  /** 把工作区还原为指定快照点 */
  restore(target: SnapshotRef): Promise<RestoreResult>;
  /** 删除一个快照点对应的物理存储（ref / 副本目录），批量清理可传 skipGc: true 后统一调用 gcUnreferencedObjects */
  dispose(entry: SnapshotEntry, opts?: { skipGc?: boolean }): void;
  /** 可选：回收不再被任何现存快照引用的 CAS 孤立对象 */
  gcUnreferencedObjects?(): number;
}

/** git 空树常量（无父快照时的比对基准） */
export const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
