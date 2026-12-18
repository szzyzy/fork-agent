import { randomBytes } from "node:crypto";
import { createLogger } from "../../logger.ts";
import type { PatternEvent } from "../patterns/types.ts";
import { createLinkedAbortController, runWithConcurrency } from "./concurrency.ts";
import { evaluateGraphCondition } from "./expr.ts";
import {
  findIdempotentReplay,
  formatIdempotentReplayOutput,
  resolveNodeIdempotencyKey,
} from "./idempotency.ts";
import { cleanupGraphWorktrees } from "./isolation.ts";
import {
  applyGraphUpdates,
  createDefaultGraphFnRegistry,
  createDefaultReducerRegistry,
  type GraphFnRegistry,
  type ReducerRegistry,
} from "./reducers.ts";
import {
  buildGraphRouteIndex,
  evaluateOutgoingRoutes,
  type GraphRouteIndex,
} from "./router.ts";
import { pushSagaEntry, runSagaCompensations } from "./saga.ts";
import { GraphSnapshotTracker } from "./snapshot.ts";
import type {
  GraphCheckpointRecord,
  GraphDef,
  GraphIdempotencyEntry,
  GraphNodeDef,
  GraphNodeExecutionOutcome,
  GraphRunStatus,
  GraphRunSummary,
  GraphSagaEntry,
  GraphState,
  GraphTerminationReason,
} from "./types.ts";
import { validateGraphDef } from "./yaml-compiler.ts";

const log = createLogger("graph-engine");

export interface GraphWaveContext {
  waveIndex: number;
  waveNodeIds: string[];
  waveSize: number;
  waveHasMutatingNode: boolean;
  runId?: string;
  signal?: AbortSignal;
  maxConcurrency?: number;
  /** 本次运行累计的幂等键账本（供执行器在副作用工具调用前二次校验） */
  idempotencyLog?: Readonly<Record<string, GraphIdempotencyEntry>>;
}

export type GraphNodeExecutor = (
  node: GraphNodeDef,
  state: GraphState,
  wave: GraphWaveContext,
  attemptIndex: number,
) => Promise<GraphNodeExecutionOutcome>;

export interface GraphCheckpointHook {
  save(record: GraphCheckpointRecord): Promise<void> | void;
  captureWorkspaceSnapshot?(label: string): Promise<string | undefined> | string | undefined;
}

export interface GraphEngineOptions {
  graph: GraphDef;
  initialState: GraphState;
  executeNode: GraphNodeExecutor;
  reducers?: ReducerRegistry;
  fns?: GraphFnRegistry;
  signal?: AbortSignal;
  runId?: string;
  checkpointHook?: GraphCheckpointHook;
  /** 从历史 Checkpoint 恢复/分叉执行 */
  resumeFrom?: {
    parentCheckpointId: string;
    completedNodeIds: string[];
    nextReadyNodes: string[];
    idempotencyLog?: Record<string, GraphIdempotencyEntry>;
    sagaStack?: GraphSagaEntry[];
    waveIndex?: number;
  };
}

export function createInitialGraphState(params: {
  input: string;
  cwd: string;
  customVars?: Record<string, string>;
  maxSteps?: number;
  usdLimit?: number;
  nodes?: GraphNodeDef[];
}): GraphState {
  const maxNodeVisits: Record<string, number> = {};
  for (const n of params.nodes ?? []) {
    if (n.maxVisits) maxNodeVisits[n.id] = n.maxVisits;
  }
  return {
    phase: "init",
    input: params.input,
    cwd: params.cwd,
    customVars: { ...(params.customVars ?? {}) },
    steps: {},
    data: {},
    evidence: [],
    artifacts: [],
    errors: [],
    budget: {
      maxSteps: params.maxSteps ?? 50,
      usedSteps: 0,
      maxNodeVisits,
      nodeVisits: {},
      usdLimit: params.usdLimit,
      usedUsd: 0,
    },
    lastOk: true,
    human: {},
  };
}

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function runNodeWithRetry(
  node: GraphNodeDef,
  state: GraphState,
  wave: GraphWaveContext,
  executeNode: GraphNodeExecutor,
  signal?: AbortSignal,
): Promise<GraphNodeExecutionOutcome> {
  const maxAttempts = 1 + (node.retry ?? 0);
  const delayMs = node.retryDelayMs ?? 300;
  let lastOutcome: GraphNodeExecutionOutcome | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    lastOutcome = await executeNode(node, state, wave, attempt);
    if (
      lastOutcome.update.stepResult.ok ||
      lastOutcome.update.pauseForHuman ||
      attempt >= maxAttempts ||
      signal?.aborted
    ) {
      return lastOutcome;
    }
    await sleepWithAbort(delayMs, signal);
    if (signal?.aborted) return lastOutcome;
  }
  return lastOutcome!;
}

const MAX_CHECKPOINT_STEP_OUTPUT_CHARS = 32_768;

/**
 * 为 Checkpoint 持久化构造有界状态副本：
 * 对超长单步 output（>32KB）做头尾保真裁剪，防止长工作流每波次重复落盘数十 MB 冗余日志导致 SSD 写入放大。
 */
function cloneStateForCheckpoint(state: GraphState): GraphState {
  const cloned = structuredClone(state);
  for (const step of Object.values(cloned.steps)) {
    if (step.output.length > MAX_CHECKPOINT_STEP_OUTPUT_CHARS) {
      const head = step.output.slice(0, 16_384);
      const tail = step.output.slice(-12_288);
      const omitted = step.output.length - head.length - tail.length;
      step.output = `${head}\n... [checkpoint 省略 ${omitted} 字符以抑制写盘放大] ...\n${tail}`;
    }
  }
  return cloned;
}

function collectDownstreamDataNodes(
  routeIndex: GraphRouteIndex,
  startNodeId: string,
): Set<string> {
  const visited = new Set<string>([startNodeId]);
  const queue: string[] = [startNodeId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const outEdges = routeIndex.outEdgesByNode.get(cur) ?? [];
    for (const e of outEdges) {
      if (e.kind === "feedback" || e.to === "__end__") continue;
      if (visited.has(e.to)) continue;
      visited.add(e.to);
      queue.push(e.to);
    }
  }
  return visited;
}

/**
 * 核心 Graph 状态机调度器：
 * - 基于真实 data 边依赖分波次（Wave）并发执行就绪节点
 * - 每波次按确定性节点 ID 顺序经 Reducer 合并状态更新
 * - 支持条件 Router 与受预算保护的 feedback 环回边
 * - 每波次完成自动落盘 Checkpoint（支持断点续跑、HITL 恢复与时间旅行分叉）
 */
export async function* runGraphEngine(
  options: GraphEngineOptions,
): AsyncGenerator<PatternEvent, GraphRunSummary> {
  const { graph, initialState, executeNode, signal, checkpointHook } = options;
  const reducers = options.reducers ?? createDefaultReducerRegistry();
  const runId = options.runId ?? newId("run");
  const maxConcurrency = Math.max(1, graph.limits?.maxConcurrency ?? 3);
  const hardBudgetBreaker = graph.limits?.hardBudgetCircuitBreaker === true;
  const linkedAbort = createLinkedAbortController(signal, graph.limits?.globalTimeoutMs);
  const effectiveSignal = linkedAbort.signal;

  const checkBudgetExceeded = (): string | undefined => {
    if (!hardBudgetBreaker) return undefined;
    if (initialState.budget.usedSteps >= initialState.budget.maxSteps) {
      return `步数预算耗尽 (${initialState.budget.usedSteps}/${initialState.budget.maxSteps})`;
    }
    if (
      initialState.budget.usdLimit !== undefined &&
      initialState.budget.usedUsd >= initialState.budget.usdLimit
    ) {
      return `费用预算耗尽 ($${initialState.budget.usedUsd.toFixed(4)}/$${initialState.budget.usdLimit.toFixed(4)})`;
    }
    return undefined;
  };

  const validation = validateGraphDef(graph);
  if (!validation.valid) {
    const errMsg = `Graph 拓扑校验失败:\n${validation.errors.map((e) => `- ${e}`).join("\n")}`;
    yield {
      type: "pattern_phase",
      pattern: "workflow",
      phase: `✗ Graph [${graph.name}] 校验失败`,
      detail: validation.errors.join("; "),
    };
    return {
      runId,
      graphName: graph.name,
      status: "failed",
      executedNodes: 0,
      state: initialState,
      finalOutput: errMsg,
    };
  }

  const routeIndex = buildGraphRouteIndex(graph);
  const nodeById = routeIndex.nodeById;
  // 计算每个节点的所有 data 边上游集合
  const dataDeps = new Map<string, Set<string>>();
  for (const n of graph.nodes) dataDeps.set(n.id, new Set());
  for (const e of graph.edges) {
    if (e.kind === "feedback" || e.to === "__end__") continue;
    dataDeps.get(e.to)?.add(e.from);
  }

  const completedNodes = new Set<string>(options.resumeFrom?.completedNodeIds ?? []);
  const idempotencyLog: Record<string, GraphIdempotencyEntry> = options.resumeFrom
    ?.idempotencyLog
    ? structuredClone(options.resumeFrom.idempotencyLog)
    : {};
  const sagaStack: GraphSagaEntry[] = options.resumeFrom?.sagaStack
    ? structuredClone(options.resumeFrom.sagaStack)
    : [];
  const pendingQueue: string[] = options.resumeFrom
    ? [...options.resumeFrom.nextReadyNodes]
    : [...graph.entryNodes];
  let parentCheckpointId: string | null = options.resumeFrom?.parentCheckpointId ?? null;
  let lastCheckpointId: string | undefined = parentCheckpointId ?? undefined;

  // 记录本轮已收到的激活信号（用于 fan-in 汇聚：必须所有可达上游都已完成或至少有上游激活且无未完成的前置依赖）
  const activatedUpstream = new Map<string, Set<string>>();
  let waveIndex = options.resumeFrom?.waveIndex ?? 0;
  let executedNodes = 0;
  let finalStatus: GraphRunStatus = "completed";
  let terminationReason: GraphTerminationReason = "completed";
  let lastTextOutput = "";

  const snapshotTracker = new GraphSnapshotTracker(runId, graph, completedNodes);
  const makeSnapshotEvent = (
    status: "running" | GraphRunStatus,
    reason?: GraphTerminationReason,
  ): PatternEvent => ({
    type: "graph_snapshot",
    snapshot: snapshotTracker.build({
      status,
      terminationReason: reason,
      waveIndex,
      executedNodes,
      lastCheckpointId,
      state: initialState,
    }),
  });
  yield makeSnapshotEvent("running");

  const persistCheckpoint = async (
    status: "running" | GraphRunStatus,
    nextReady: string[],
    snapshotLabel?: string,
  ): Promise<void> => {
    if (!checkpointHook) return;
    const cpId = newId("cp");
    let snapshotId: string | undefined;
    if (snapshotLabel && checkpointHook.captureWorkspaceSnapshot) {
      try {
        snapshotId = await checkpointHook.captureWorkspaceSnapshot(snapshotLabel);
      } catch (err) {
        log.warn("工作区快照捕获失败，继续保存状态检查点", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const record: GraphCheckpointRecord = {
      type: "checkpoint",
      checkpointId: cpId,
      parentCheckpointId,
      runId,
      graphName: graph.name,
      graphFilePath: graph.filePath,
      completedNodeIds: [...completedNodes],
      nextReadyNodes: [...nextReady],
      status,
      state: cloneStateForCheckpoint(initialState),
      workspaceSnapshotId: snapshotId,
      idempotencyLog:
        Object.keys(idempotencyLog).length > 0
          ? structuredClone(idempotencyLog)
          : undefined,
      sagaStack: sagaStack.length > 0 ? structuredClone(sagaStack) : undefined,
      waveIndex: status === "failed" ? Math.max(0, waveIndex - 1) : waveIndex,
      createdAt: new Date().toISOString(),
    };
    await checkpointHook.save(record);
    parentCheckpointId = cpId;
    lastCheckpointId = cpId;
  };

  try {
  while (pendingQueue.length > 0) {
    if (effectiveSignal.aborted) {
      const reason = linkedAbort.getReason();
      finalStatus = reason === "global_timeout" ? "failed" : "aborted";
      terminationReason = reason === "global_timeout" ? "global_timeout" : "aborted";
      if (reason === "global_timeout") {
        lastTextOutput = `Graph 全局超时熔断 (${graph.limits?.globalTimeoutMs}ms)`;
        yield {
          type: "pattern_phase",
          pattern: "workflow",
          phase: `⏱ Graph [${graph.name}] 全局超时熔断`,
          detail: lastTextOutput,
        };
      }
      await persistCheckpoint(finalStatus, pendingQueue);
      break;
    }

    const preBudgetErr = checkBudgetExceeded();
    if (preBudgetErr) {
      linkedAbort.abortWithReason("budget_exceeded");
      finalStatus = "failed";
      terminationReason = "budget_exceeded";
      lastTextOutput = `Graph 预算硬熔断: ${preBudgetErr}`;
      yield {
        type: "pattern_phase",
        pattern: "workflow",
        phase: `⊘ Graph [${graph.name}] 预算硬熔断`,
        detail: preBudgetErr,
      };
      await persistCheckpoint("failed", pendingQueue);
      break;
    }

    // 去重并按定义顺序抽出当前波次所有就绪节点
    const waveIds = [...new Set(pendingQueue)];
    pendingQueue.length = 0;
    waveIndex++;

    const waveNodes = waveIds
      .map((id) => nodeById.get(id))
      .filter((n): n is GraphNodeDef => Boolean(n));
    if (waveNodes.length === 0) break;

    const waveCtx: GraphWaveContext = {
      waveIndex,
      waveNodeIds: waveNodes.map((n) => n.id),
      waveSize: waveNodes.length,
      waveHasMutatingNode: waveNodes.some((n) => Boolean(n.mutates)),
      runId,
      signal: effectiveSignal,
      maxConcurrency,
      idempotencyLog,
    };

    // 1. 拆分被 `when` 跳过、幂等命中复用与需要实际执行的节点
    const runnableNodes: GraphNodeDef[] = [];
    const runnableIdempotencyKeys = new Map<string, string>();
    const waveOutcomes: GraphNodeExecutionOutcome[] = [];

    for (const node of waveNodes) {
      if (node.when && !evaluateGraphCondition(node.when, initialState)) {
        snapshotTracker.markSkipped(node.id, waveIndex, `条件未满足: ${node.when}`);
        yield {
          type: "pattern_phase",
          pattern: "workflow",
          phase: `⏭ 跳过节点 [${node.id}] (${node.kind})`,
          detail: `条件未满足: ${node.when}`,
        };
        waveOutcomes.push({
          nodeId: node.id,
          update: {
            stepResult: { id: node.id, ok: true, output: "", skipped: true },
          },
          events: [],
        });
        continue;
      }

      const idempKey = resolveNodeIdempotencyKey(node, initialState, runId, waveIndex);
      const cachedReplay = findIdempotentReplay(idempotencyLog, idempKey);
      if (cachedReplay) {
        const replayOutput = formatIdempotentReplayOutput(cachedReplay);
        snapshotTracker.markSkipped(node.id, waveIndex, `幂等命中: ${idempKey}`);
        yield {
          type: "pattern_phase",
          pattern: "workflow",
          phase: `⏭ 幂等命中跳过节点 [${node.id}] (${node.kind})`,
          detail: `key=${idempKey}`,
        };
        waveOutcomes.push({
          nodeId: node.id,
          update: {
            phase: node.id,
            stepResult: {
              ...structuredClone(cachedReplay.stepResult),
              id: node.id,
              ok: true,
              skipped: true,
              output: replayOutput,
            },
          },
          events: [],
        });
        continue;
      }

      runnableIdempotencyKeys.set(node.id, idempKey);
      initialState.budget.nodeVisits[node.id] =
        (initialState.budget.nodeVisits[node.id] ?? 0) + 1;
      executedNodes++;
      snapshotTracker.markRunning(
        node.id,
        waveIndex,
        initialState.budget.nodeVisits[node.id],
      );
      yield {
        type: "pattern_phase",
        pattern: "workflow",
        phase: `节点 [${node.id}] (${node.kind})${waveNodes.length > 1 ? ` · 并行波次 #${waveIndex}` : ""}`,
      };
      runnableNodes.push(node);
    }

    yield makeSnapshotEvent("running");

    // 2. 有界并发执行本波次所有就绪节点（多节点并发波次使用只读快照隔离；单节点波次免多余深拷贝）
    if (runnableNodes.length > 0) {
      const stateView =
        runnableNodes.length > 1 ? structuredClone(initialState) : initialState;
      const settled = await runWithConcurrency(
        runnableNodes,
        maxConcurrency,
        (node) => runNodeWithRetry(node, stateView, waveCtx, executeNode, effectiveSignal),
        effectiveSignal,
      );
      waveOutcomes.push(...settled.filter((o): o is GraphNodeExecutionOutcome => Boolean(o)));
    }

    // 3. 确定性 Reducer 合并状态更新并输出事件流
    applyGraphUpdates(
      initialState,
      waveOutcomes.map((o) => ({ nodeId: o.nodeId, update: o.update })),
      graph.reducers,
      reducers,
    );

    for (const outcome of waveOutcomes) {
      for (const ev of outcome.events) yield ev;
      if (outcome.update.stepResult.output) {
        lastTextOutput = outcome.update.stepResult.output;
      }
      const nodeStatus = outcome.update.pauseForHuman
        ? "waiting_human"
        : outcome.update.stepResult.skipped
          ? "skipped"
          : outcome.update.stepResult.ok
            ? "done"
            : "failed";
      const errMsg = outcome.update.errors?.[0]?.message;
      snapshotTracker.markFinished(
        outcome.nodeId,
        nodeStatus,
        outcome.update.stepResult.output,
        errMsg ?? (!outcome.update.stepResult.ok ? outcome.update.stepResult.output : undefined),
      );
      const executedKey = runnableIdempotencyKeys.get(outcome.nodeId);
      if (
        executedKey &&
        outcome.update.stepResult.ok &&
        !outcome.update.stepResult.skipped &&
        !outcome.update.pauseForHuman
      ) {
        idempotencyLog[executedKey] = {
          key: executedKey,
          nodeId: outcome.nodeId,
          waveIndex,
          stepResult: structuredClone(outcome.update.stepResult),
          createdAt: new Date().toISOString(),
        };
        const executedNodeDef = nodeById.get(outcome.nodeId);
        if (executedNodeDef) {
          pushSagaEntry(sagaStack, executedNodeDef);
        }
      }
      completedNodes.add(outcome.nodeId);
    }

    // 3.5 波次执行期间触发全局超时或外部中止时，立即按真实中止原因收敛（避免被误归类为普通节点失败）
    if (effectiveSignal.aborted) {
      const reason = linkedAbort.getReason();
      finalStatus = reason === "global_timeout" ? "failed" : "aborted";
      terminationReason = reason === "global_timeout" ? "global_timeout" : "aborted";
      if (reason === "global_timeout") {
        lastTextOutput = `Graph 全局超时熔断 (${graph.limits?.globalTimeoutMs}ms)`;
        yield {
          type: "pattern_phase",
          pattern: "workflow",
          phase: `⏱ Graph [${graph.name}] 全局超时熔断`,
          detail: lastTextOutput,
        };
      }
      await persistCheckpoint(finalStatus, []);
      break;
    }

    // 4. 检查 HITL 人工暂停信号
    const pausedOutcome = waveOutcomes.find((o) => o.update.pauseForHuman);
    if (pausedOutcome) {
      finalStatus = "paused_for_human";
      terminationReason = "paused_for_human";
      // 恢复时从该 human 节点重新进入（用户传入决策后继续后续路由）
      await persistCheckpoint(
        "paused_for_human",
        [pausedOutcome.nodeId],
        `graph:${graph.name}:pause:${pausedOutcome.nodeId}`,
      );
      yield {
        type: "pattern_phase",
        pattern: "workflow",
        phase: `⏸ 等待人工介入 [${pausedOutcome.nodeId}]`,
        detail: lastCheckpointId
          ? `已落盘检查点 ${lastCheckpointId}，可用 /workflow resume ${runId} 继续`
          : undefined,
      };
      break;
    }

    // 5. 路由计算：判定下一波次就绪节点或失败中止
    let hardFailedNode: GraphNodeDef | undefined;
    let reachedExplicitEnd = false;
    const nextWaveCandidates: string[] = [];

    for (const outcome of waveOutcomes) {
      const node = nodeById.get(outcome.nodeId)!;
      const route = evaluateOutgoingRoutes(
        graph,
        node,
        outcome.update.stepResult.ok,
        initialState,
        routeIndex,
      );

      for (const blocked of route.blockedFeedbacks) {
        yield {
          type: "pattern_phase",
          pattern: "workflow",
          phase: `⊘ 环回边拦截 [${blocked.edge.from} → ${blocked.edge.to}]`,
          detail: blocked.reason,
        };
      }

      if (route.reachedEnd) {
        reachedExplicitEnd = true;
      }

      const failedWithoutRoute =
        !outcome.update.stepResult.ok &&
        !node.continueOnError &&
        route.activatedTargets.length === 0 &&
        !route.reachedEnd;

      if (failedWithoutRoute) {
        hardFailedNode = node;
        break;
      }

      for (const targetId of route.activatedTargets) {
        snapshotTracker.markEdgeActive(node.id, targetId);
        const isFeedbackEdge = routeIndex.feedbackEdgeKeys.has(
          `${node.id}->${targetId}`,
        );
        if (isFeedbackEdge) {
          // 环回边精确复位 targetId 及所有 data 边可达下游节点，保留未受影响的并行只读支路完成态
          const toReset = collectDownstreamDataNodes(routeIndex, targetId);
          for (const resetId of toReset) {
            completedNodes.delete(resetId);
            activatedUpstream.delete(resetId);
            snapshotTracker.resetNode(resetId);
          }
          nextWaveCandidates.push(targetId);
          continue;
        }
        if (!activatedUpstream.has(targetId)) {
          activatedUpstream.set(targetId, new Set());
        }
        activatedUpstream.get(targetId)!.add(node.id);
        const deps = dataDeps.get(targetId) ?? new Set();
        const allDepsDone = [...deps].every((depId) => completedNodes.has(depId));
        if (allDepsDone) {
          nextWaveCandidates.push(targetId);
        }
      }
    }

    if (hardFailedNode) {
      finalStatus = "failed";
      terminationReason = "failed";
      const cur = initialState.steps[hardFailedNode.id];
      yield {
        type: "pattern_phase",
        pattern: "workflow",
        phase: `✗ 工作流在节点 [${hardFailedNode.id}] 处终止`,
        detail: cur?.output.slice(0, 200),
      };
      await persistCheckpoint("failed", [hardFailedNode.id]);
      break;
    }

    if (reachedExplicitEnd) {
      await persistCheckpoint("completed", []);
      break;
    }

    pendingQueue.push(...nextWaveCandidates);
    await persistCheckpoint(
      pendingQueue.length > 0 ? "running" : "completed",
      pendingQueue,
      waveCtx.waveHasMutatingNode
        ? `graph:${graph.name}:wave-${waveIndex}`
        : undefined,
    );
    yield makeSnapshotEvent(pendingQueue.length > 0 ? "running" : "completed");
  }
  } finally {
    linkedAbort.dispose();
  }

  // 失败/超时/预算熔断终态下，按 LIFO 逆序自动执行已注册的 Saga 补偿节点
  let sagaCompensatedNodes: string[] | undefined;
  if (
    (finalStatus === "failed" || finalStatus === "aborted") &&
    sagaStack.length > 0
  ) {
    const sagaGen = runSagaCompensations({
      stack: sagaStack,
      nodeById,
      state: initialState,
      runId,
      waveIndex,
      idempotencyLog,
      executeNode,
      graphReducers: graph.reducers,
      reducers,
    });
    while (true) {
      const next = await sagaGen.next();
      if (next.done) {
        if (next.value.length > 0) {
          sagaCompensatedNodes = next.value;
          snapshotTracker.markCompensated(next.value);
        }
        break;
      }
      yield next.value;
    }
    await persistCheckpoint(finalStatus, []);
  }

  // 非人工暂停终态下自动回收所有残留临时 worktree，防分支泄漏
  if (finalStatus !== "paused_for_human") {
    await cleanupGraphWorktrees(initialState.artifacts);
  }

  yield makeSnapshotEvent(finalStatus, terminationReason);

  return {
    runId,
    graphName: graph.name,
    status: finalStatus,
    terminationReason,
    executedNodes,
    ...(sagaCompensatedNodes ? { sagaCompensatedNodes } : {}),
    lastCheckpointId,
    state: initialState,
    finalOutput: lastTextOutput,
  };
}
