import type { YamlValue } from "../../config/yaml.ts";
import type { PatternEvent } from "../patterns/types.ts";

/**
 * Graph 节点类型：涵盖纯函数、工具、Shell、单次 LLM、门禁、局部 Loop、确定性验证器、人工介入
 */
export type GraphNodeKind =
  | "fn"
  | "tool"
  | "shell"
  | "llm"
  | "gate"
  | "loop"
  | "verify"
  | "human";

/**
 * 工作区并发隔离策略：
 * - auto: 由调度器按“写能力 × 同波次并发度”自动决策（只读→readonly，并行写→worktree，串行写→direct）
 * - readonly: 只读共享视图
 * - worktree: 独立 git worktree 分支隔离
 * - direct: 直接操作主工作区（配合 SnapshotManager 快照保护）
 */
export type WorkspaceIsolationMode = "auto" | "readonly" | "worktree" | "direct";

export type BuiltinReducerKind =
  | "replace"
  | "append"
  | "unique"
  | "unique_by_source"
  | "unique_by_id"
  | "merge"
  | "sort_by"
  | "max"
  | "min"
  | "sum";

export interface ReducerSpec {
  kind: BuiltinReducerKind | string;
  /** sort_by 时按该字段名排序 */
  field?: string;
}

export interface GraphStepResult {
  id: string;
  ok: boolean;
  output: string;
  skipped?: boolean;
  data?: unknown;
}

export interface GraphEvidenceItem {
  source: string;
  ok: boolean;
  summary: string;
  data?: unknown;
}

export interface GraphArtifactItem {
  id: string;
  kind: "file" | "branch" | "patch" | "report" | "data";
  value: string;
  meta?: Record<string, unknown>;
}

export interface GraphErrorItem {
  nodeId: string;
  attempt: number;
  message: string;
  recoverable: boolean;
}

export interface GraphHumanState {
  pendingNodeId?: string;
  question?: string;
  options?: string[];
  choice?: string;
  approved?: boolean;
  note?: string;
}

export interface GraphBudgetState {
  maxSteps: number;
  usedSteps: number;
  maxNodeVisits: Record<string, number>;
  nodeVisits: Record<string, number>;
  usdLimit?: number;
  usedUsd: number;
}

/**
 * Graph 结构化共享状态（Control Object）：
 * 与聊天记录解耦，显式保存阶段、通道数据、客观证据、产物、错误、预算与人工决策状态。
 */
export interface GraphState {
  phase: string;
  input: string;
  cwd: string;
  customVars: Record<string, string>;
  /** 各节点最新输出（兼容旧版 `{{steps.<id>.output|ok|skipped}}`） */
  steps: Record<string, GraphStepResult>;
  /** 通道化业务状态（并行更新经 Reducer 确定性合并） */
  data: Record<string, unknown>;
  /** 客观证据槽（测试结果、diff 统计、调研发现） */
  evidence: GraphEvidenceItem[];
  /** 产物槽（文件、worktree 分支、patch、报告） */
  artifacts: GraphArtifactItem[];
  /** 错误栈（供失败边与 Human Interrupt 审计） */
  errors: GraphErrorItem[];
  /** 预算账本（驱动 Router 判定回环还是人工介入） */
  budget: GraphBudgetState;
  /** 最近一次完成节点的状态与 ID */
  lastOk: boolean;
  lastNodeId?: string;
  /** 最近一次人工交互结果 */
  human: GraphHumanState;
}

export interface GraphLoopNodeConfig {
  /** 可选内置或自定义 Subagent 角色名（如 researcher / coder / reviewer） */
  profile?: string;
  /** 局部 Loop 提示词模板（默认复用节点 prompt 或全局 input） */
  prompt?: string;
  /** 局部最大步数（默认 8） */
  maxSteps?: number;
  /** 工具白名单（可选） */
  allowedTools?: string[];
  /** 显式覆盖隔离策略（默认 auto） */
  isolation?: WorkspaceIsolationMode;
  /** 指定大脑或小脑模型（"brain" | "fast" | 具体模型名） */
  model?: string;
}

export interface GraphVerifyNodeConfig {
  /** 待运行的确定性校验命令列表（如 ["bun test"]） */
  commands: string[];
  /** 是否启用测试防作弊扫描（默认 true） */
  detectTampering?: boolean;
  /** 单命令超时毫秒数（默认 120000） */
  timeoutMs?: number;
}

export interface GraphHumanNodeConfig {
  /** 向人类提出的问题模板 */
  question: string;
  /** 可选选项列表；若省略则退化为 confirm 是/否确认 */
  options?: string[];
  /** 允许人类自由输入自定义答复（默认 true） */
  allowCustom?: boolean;
  /** 在 headless / CI 模式下是否暂停并落盘 Checkpoint 等待后续 resume（默认 true） */
  pauseOnHeadless?: boolean;
  /** confirm 场景默认值（仅 pauseOnHeadless=false 时生效） */
  defaultApproved?: boolean;
}

export interface GraphNodeDef {
  id: string;
  kind: GraphNodeKind;
  /** 可选前置条件（不满足时跳过节点并标记 ok=true, skipped=true） */
  when?: string;
  /** kind=tool */
  tool?: string;
  args?: Record<string, YamlValue>;
  /** kind=shell */
  command?: string;
  /** kind=llm | gate | loop */
  prompt?: string;
  model?: "brain" | "fast" | string;
  /** kind=fn：纯代码函数名（内置 builtin:* 或插件注册名） */
  fn?: string;
  /** kind=fn 可选静态参数 */
  fnArgs?: Record<string, unknown>;
  /** kind=loop */
  loop?: GraphLoopNodeConfig;
  /** kind=verify */
  verify?: GraphVerifyNodeConfig;
  /** kind=human */
  human?: GraphHumanNodeConfig;
  /** 该节点是否可能修改工作区文件（用于并发隔离策略自动判定） */
  mutates?: boolean;
  /** 工作区隔离模式（默认 auto） */
  isolation?: WorkspaceIsolationMode;
  /** 节点级最大访问次数（默认 3，用于防止 feedback 环回边死循环） */
  maxVisits?: number;
  /** 节点内瞬态重试次数（默认 0） */
  retry?: number;
  retryDelayMs?: number;
  /** 失败时是否继续后续无条件边（默认 false） */
  continueOnError?: boolean;
  timeoutMs?: number;
  /** 内部聚合标记：由旧版 parallel 语法编译而来 */
  parallelChildrenIds?: string[];
}

export interface GraphEdgeDef {
  from: string;
  to: string | "__end__";
  /** 条件表达式；缺省表示无条件边 */
  when?: string;
  /** 兜底边：仅当同起点的所有显式条件边均未命中时触发 */
  else?: boolean;
  /** data: 正常 DAG 依赖（参与入度计数）；feedback: 显式环回边（不阻塞首次调度） */
  kind?: "data" | "feedback";
}

export interface GraphDef {
  name: string;
  description: string;
  filePath: string;
  source: "project" | "builtin" | "plugin";
  /** 是否源自新版显式 nodes/edges 定义（否则为旧版 steps[] 编译） */
  format: "graph" | "linear";
  nodes: GraphNodeDef[];
  edges: GraphEdgeDef[];
  /** 显式入口节点列表（缺省自动按 data 边入度为 0 推导） */
  entryNodes: string[];
  /** 通道级 Reducer 映射表（覆盖默认合并策略） */
  reducers: Record<string, ReducerSpec>;
  /** 预算默认值 */
  budget?: {
    maxSteps?: number;
    usdLimit?: number;
  };
  /** 声明式触发短语（供路由防误杀与跨状态自动发现，默认隐式包含 name） */
  triggers?: string[];
}

/**
 * 节点执行后返回的增量状态补丁（由引擎按确定性顺序经 Reducer 合并到 GraphState）
 */
export interface GraphNodeUpdate {
  stepResult: GraphStepResult;
  phase?: string;
  data?: Record<string, unknown>;
  evidence?: GraphEvidenceItem[];
  artifacts?: GraphArtifactItem[];
  errors?: GraphErrorItem[];
  human?: Partial<GraphHumanState>;
  usedStepsDelta?: number;
  usedUsdDelta?: number;
  /** 若为 true，暂停整个图并落盘 Checkpoint 等待外部 resume */
  pauseForHuman?: boolean;
}

export interface GraphNodeExecutionOutcome {
  nodeId: string;
  update: GraphNodeUpdate;
  events: PatternEvent[];
}

export type GraphRunStatus =
  | "completed"
  | "failed"
  | "paused_for_human"
  | "aborted";

export interface GraphCheckpointRecord {
  type: "checkpoint";
  checkpointId: string;
  parentCheckpointId: string | null;
  runId: string;
  graphName: string;
  graphFilePath?: string;
  completedNodeIds: string[];
  nextReadyNodes: string[];
  status: "running" | GraphRunStatus;
  state: GraphState;
  /** 关联的工作区快照 ID（由 SnapshotManager 生成，支持状态+磁盘联动回滚） */
  workspaceSnapshotId?: string;
  createdAt: string;
}

export interface GraphRunSummary {
  runId: string;
  graphName: string;
  status: GraphRunStatus;
  executedNodes: number;
  lastCheckpointId?: string;
  state: GraphState;
  finalOutput: string;
}
