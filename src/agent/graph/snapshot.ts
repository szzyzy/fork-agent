import type {
  GraphDef,
  GraphEdgeSnapshot,
  GraphNodeRuntimeStatus,
  GraphNodeSnapshot,
  GraphRunSnapshot,
  GraphRunStatus,
  GraphState,
  GraphTerminationReason,
} from "./types.ts";

const OUTPUT_PREVIEW_MAX = 240;

function trimPreview(text?: string): string | undefined {
  if (!text) return undefined;
  const compact = text.trim();
  if (!compact) return undefined;
  return compact.length > OUTPUT_PREVIEW_MAX
    ? `${compact.slice(0, OUTPUT_PREVIEW_MAX)}…`
    : compact;
}

/**
 * 运行期实时编排图状态追踪器：
 * 负责维护节点状态、起止耗时、激活边与终态快照，供 CLI / RPC / fork-agent-lead 统一渲染实时 DAG 图。
 */
export class GraphSnapshotTracker {
  private readonly nodeState = new Map<string, GraphNodeSnapshot>();
  private readonly activeEdges = new Set<string>();

  constructor(
    private readonly runId: string,
    private readonly graph: GraphDef,
    completedNodeIds?: Iterable<string>,
  ) {
    const completed = new Set(completedNodeIds ?? []);
    for (const node of graph.nodes) {
      this.nodeState.set(node.id, {
        id: node.id,
        kind: node.kind,
        status: completed.has(node.id) ? "done" : "pending",
        model: node.model ?? node.loop?.model,
        isolation: node.isolation ?? node.loop?.isolation,
        mutates: node.mutates,
      });
    }
  }

  markRunning(nodeId: string, waveIndex: number, attempts?: number): void {
    const cur = this.nodeState.get(nodeId);
    if (!cur) return;
    cur.status = "running";
    cur.waveIndex = waveIndex;
    cur.startedAt = Date.now();
    cur.finishedAt = undefined;
    cur.durationMs = undefined;
    cur.error = undefined;
    if (attempts !== undefined) cur.attempts = attempts;
  }

  markSkipped(nodeId: string, waveIndex: number, detail?: string): void {
    const cur = this.nodeState.get(nodeId);
    if (!cur) return;
    cur.status = "skipped";
    cur.waveIndex = waveIndex;
    cur.outputPreview = trimPreview(detail);
  }

  markFinished(
    nodeId: string,
    status: GraphNodeRuntimeStatus,
    output?: string,
    error?: string,
  ): void {
    const cur = this.nodeState.get(nodeId);
    if (!cur) return;
    const now = Date.now();
    cur.status = status;
    cur.finishedAt = now;
    if (cur.startedAt !== undefined) {
      cur.durationMs = Math.max(0, now - cur.startedAt);
    }
    const preview = trimPreview(output);
    if (preview !== undefined) cur.outputPreview = preview;
    if (error) cur.error = trimPreview(error);
  }

  markEdgeActive(from: string, to: string): void {
    this.activeEdges.add(`${from}->${to}`);
  }

  resetNode(nodeId: string): void {
    const cur = this.nodeState.get(nodeId);
    if (!cur) return;
    cur.status = "pending";
    cur.finishedAt = undefined;
    cur.durationMs = undefined;
    cur.error = undefined;
  }

  markCompensated(nodeIds: string[]): void {
    for (const id of nodeIds) {
      const cur = this.nodeState.get(id);
      if (cur) cur.compensated = true;
    }
  }

  build(params: {
    status: "running" | GraphRunStatus;
    terminationReason?: GraphTerminationReason;
    waveIndex: number;
    executedNodes: number;
    lastCheckpointId?: string;
    state: GraphState;
  }): GraphRunSnapshot {
    const nodes: GraphNodeSnapshot[] = this.graph.nodes.map((n) => ({
      ...(this.nodeState.get(n.id) ?? {
        id: n.id,
        kind: n.kind,
        status: "pending" as const,
      }),
    }));

    const edges: GraphEdgeSnapshot[] = this.graph.edges.map((e) => ({
      from: e.from,
      to: e.to,
      kind: e.kind ?? "data",
      ...(e.when ? { when: e.when } : {}),
      ...(e.else ? { else: true } : {}),
      ...(this.activeEdges.has(`${e.from}->${e.to}`) ? { active: true } : {}),
    }));

    return {
      runId: this.runId,
      graphName: this.graph.name,
      description: this.graph.description,
      format: this.graph.format,
      status: params.status,
      ...(params.terminationReason
        ? { terminationReason: params.terminationReason }
        : {}),
      waveIndex: params.waveIndex,
      executedNodes: params.executedNodes,
      entryNodes: [...this.graph.entryNodes],
      nodes,
      edges,
      ...(params.lastCheckpointId
        ? { lastCheckpointId: params.lastCheckpointId }
        : {}),
      budget: {
        usedSteps: params.state.budget.usedSteps,
        maxSteps: params.state.budget.maxSteps,
        usedUsd: params.state.budget.usedUsd,
        ...(params.state.budget.usdLimit !== undefined
          ? { usdLimit: params.state.budget.usdLimit }
          : {}),
      },
      ...(params.state.human.pendingNodeId || params.state.human.question
        ? { human: { ...params.state.human } }
        : {}),
      evidenceCount: params.state.evidence.length,
      artifactsCount: params.state.artifacts.length,
      errorsCount: params.state.errors.length,
      updatedAt: Date.now(),
    };
  }
}
