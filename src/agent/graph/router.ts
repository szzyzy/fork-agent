import { evaluateGraphCondition } from "./expr.ts";
import type { GraphDef, GraphEdgeDef, GraphNodeDef, GraphState } from "./types.ts";

export interface RouteDecision {
  /** 本次命中并激活的下游节点 ID（不含 "__end__"） */
  activatedTargets: string[];
  /** 是否显式路由到终止哨兵 "__end__" */
  reachedEnd: boolean;
  /** 被预算或 maxVisits 门控拦截的环回边说明 */
  blockedFeedbacks: Array<{ edge: GraphEdgeDef; reason: string }>;
}

/** 预编译的图路由邻接表索引（避免每次路由评估重建 nodeById Map 并线性扫描全量 edges） */
export interface GraphRouteIndex {
  nodeById: Map<string, GraphNodeDef>;
  outEdgesByNode: Map<string, GraphEdgeDef[]>;
  feedbackEdgeKeys: Set<string>;
}

export function buildGraphRouteIndex(graph: GraphDef): GraphRouteIndex {
  const nodeById = new Map<string, GraphNodeDef>();
  const outEdgesByNode = new Map<string, GraphEdgeDef[]>();
  const feedbackEdgeKeys = new Set<string>();

  for (const n of graph.nodes) {
    nodeById.set(n.id, n);
    outEdgesByNode.set(n.id, []);
  }
  for (const e of graph.edges) {
    const list = outEdgesByNode.get(e.from);
    if (list) list.push(e);
    else outEdgesByNode.set(e.from, [e]);
    if (e.kind === "feedback") {
      feedbackEdgeKeys.add(`${e.from}->${e.to}`);
    }
  }
  return { nodeById, outEdgesByNode, feedbackEdgeKeys };
}

const DEFAULT_MAX_NODE_VISITS = 3;

function checkFeedbackBudget(
  targetNode: GraphNodeDef | undefined,
  state: GraphState,
): { allowed: boolean; reason?: string } {
  if (!targetNode) {
    return { allowed: false, reason: "目标节点不存在" };
  }
  const maxVisits =
    state.budget.maxNodeVisits[targetNode.id] ??
    targetNode.maxVisits ??
    DEFAULT_MAX_NODE_VISITS;
  const currentVisits = state.budget.nodeVisits[targetNode.id] ?? 0;
  if (currentVisits >= maxVisits) {
    return {
      allowed: false,
      reason: `节点 [${targetNode.id}] 已达最大访问次数 (${currentVisits}/${maxVisits})`,
    };
  }
  if (state.budget.usedSteps >= state.budget.maxSteps) {
    return {
      allowed: false,
      reason: `全局步数预算耗尽 (${state.budget.usedSteps}/${state.budget.maxSteps})`,
    };
  }
  if (
    state.budget.usdLimit !== undefined &&
    state.budget.usdLimit > 0 &&
    state.budget.usedUsd >= state.budget.usdLimit
  ) {
    return {
      allowed: false,
      reason: `费用预算耗尽 ($${state.budget.usedUsd.toFixed(4)}/$${state.budget.usdLimit})`,
    };
  }
  return { allowed: true };
}

/**
 * 确定性 Router：基于当前 GraphState 评估某节点的出边，决定下一跳激活集合。
 * 规则：
 * 1. 无条件边（无 when 且非 else）在节点成功或 continueOnError 时激活；
 * 2. 显式条件边（有 when）按表达式求值结果激活（允许针对失败态路由，如 `state.last_ok == false`）；
 * 3. 兜底边（else: true）仅当同起点的所有显式条件边均未命中时激活；
 * 4. 环回边（kind: "feedback"）强制经过节点 maxVisits 与全局预算门控，防死循环。
 */
export function evaluateOutgoingRoutes(
  graph: GraphDef,
  sourceNode: GraphNodeDef,
  sourceOk: boolean,
  state: GraphState,
  routeIndex?: GraphRouteIndex,
): RouteDecision {
  const outgoing = routeIndex
    ? (routeIndex.outEdgesByNode.get(sourceNode.id) ?? [])
    : graph.edges.filter((e) => e.from === sourceNode.id);
  const nodeById = routeIndex
    ? routeIndex.nodeById
    : new Map(graph.nodes.map((n) => [n.id, n]));
  const activatedTargets: string[] = [];
  const blockedFeedbacks: Array<{ edge: GraphEdgeDef; reason: string }> = [];
  let reachedEnd = false;

  const conditionalEdges = outgoing.filter((e) => Boolean(e.when) && !e.else);
  const elseEdges = outgoing.filter((e) => e.else === true);
  const unconditionalEdges = outgoing.filter((e) => !e.when && !e.else);

  const tryActivate = (edge: GraphEdgeDef): boolean => {
    if (edge.to === "__end__") {
      reachedEnd = true;
      return true;
    }
    if (edge.kind === "feedback") {
      const check = checkFeedbackBudget(nodeById.get(edge.to), state);
      if (!check.allowed) {
        blockedFeedbacks.push({
          edge,
          reason: check.reason ?? "预算门控拦截",
        });
        return false;
      }
    }
    if (!activatedTargets.includes(edge.to)) {
      activatedTargets.push(edge.to);
    }
    return true;
  };

  let anyConditionalMatched = false;
  for (const edge of conditionalEdges) {
    if (evaluateGraphCondition(edge.when!, state)) {
      const activated = tryActivate(edge);
      if (activated) anyConditionalMatched = true;
    }
  }

  if (!anyConditionalMatched) {
    for (const edge of elseEdges) {
      tryActivate(edge);
    }
  }

  if (sourceOk || sourceNode.continueOnError) {
    for (const edge of unconditionalEdges) {
      tryActivate(edge);
    }
  }

  return { activatedTargets, reachedEnd, blockedFeedbacks };
}
