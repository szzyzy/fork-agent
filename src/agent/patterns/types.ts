import type { SnapshotManager } from "../../snapshot/manager.ts";
import type { GraphRunSnapshot } from "../graph/types.ts";
import type { InteractionPort } from "../interaction.ts";
import type { AgentEvent, AgentLoopOptions } from "../loop.ts";

/**
 * 执行范式对外发射的统一事件流：
 * 完全兼容底层 ReAct AgentEvent，并扩展 `pattern_phase` 与 `graph_snapshot` 结构化事件，
 * 使终端 REPL、RPC、Web UI、Lead 控制面都能以同一套消费逻辑渲染任意工作模式与实时编排图。
 */
export type PatternEvent =
  | AgentEvent
  | {
      type: "pattern_phase";
      pattern: string;
      phase: string;
      detail?: string;
    }
  | {
      type: "graph_snapshot";
      snapshot: GraphRunSnapshot;
    };

export interface PatternRunContext extends AgentLoopOptions {
  /** 小脑模型名（供 Plan-Execute 重规划、Reflexion Critic 批判、Workflow 轻量节点使用） */
  fastModel?: string;
  /** 可选范式参数（如 workflow 名称、reflexion 的 --max-iters 等） */
  patternArgs?: string;
  /** 可选跨端人工交互通道（供 Graph human 节点在 CLI/RPC/Headless 下统一执行 HITL） */
  interaction?: InteractionPort;
  /** 可选工作区快照管理器（供 Graph Checkpoint 绑定磁盘状态实现时间旅行回滚） */
  snapshotManager?: SnapshotManager | null;
  /** 可选 Graph Checkpoint 持久化目录（默认 <cwd>/.forkagent/graphs） */
  graphsDir?: string;
}

export interface AgentPattern {
  /** 唯一标识（如 "react" | "plan-execute" | "reflexion" | "workflow"） */
  readonly name: string;
  /** 状态栏/标题短标签 */
  readonly label: string;
  /** 终端图标 */
  readonly icon: string;
  /** 一句话中文简介（用于 /pattern 列表与 Tab 补全） */
  readonly description: string;
  /** 来源标记 */
  readonly source?: "builtin" | "plugin";
  /** 核心执行生成器 */
  run(ctx: PatternRunContext): AsyncGenerator<PatternEvent>;
}
