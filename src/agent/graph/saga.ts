import type { PatternEvent } from "../patterns/types.ts";
import type { GraphNodeExecutor, GraphWaveContext } from "./engine.ts";
import {
  findIdempotentReplay,
  formatIdempotentReplayOutput,
  resolveNodeIdempotencyKey,
} from "./idempotency.ts";
import { applyGraphUpdates, type ReducerRegistry } from "./reducers.ts";
import type {
  GraphIdempotencyEntry,
  GraphNodeDef,
  GraphSagaEntry,
  GraphState,
  ReducerSpec,
} from "./types.ts";

/**
 * 记录成功执行的带补偿声明节点（按完成顺序入栈，失败时严格按 LIFO 逆序执行补偿）
 */
export function pushSagaEntry(
  stack: GraphSagaEntry[],
  node: GraphNodeDef,
): void {
  if (!node.compensate) return;
  const existingIdx = stack.findIndex((s) => s.nodeId === node.id);
  if (existingIdx >= 0) {
    stack.splice(existingIdx, 1);
  }
  stack.push({
    nodeId: node.id,
    compensateNodeId: node.compensate,
  });
}

export interface RunSagaCompensationOptions {
  stack: readonly GraphSagaEntry[];
  nodeById: ReadonlyMap<string, GraphNodeDef>;
  state: GraphState;
  runId: string;
  waveIndex: number;
  idempotencyLog: Record<string, GraphIdempotencyEntry>;
  executeNode: GraphNodeExecutor;
  graphReducers: Record<string, ReducerSpec>;
  reducers: ReducerRegistry;
}

/**
 * Saga 逆序补偿执行器（LIFO）：
 * 当多步写工作流在后续节点失败/超时/预算熔断时，按已完成写节点的严格逆序执行预置 `compensate` 节点，
 * 并结合幂等键账本防止补偿本身被重复触发。
 */
export async function* runSagaCompensations(
  options: RunSagaCompensationOptions,
): AsyncGenerator<PatternEvent, string[]> {
  const {
    stack,
    nodeById,
    state,
    runId,
    idempotencyLog,
    executeNode,
    graphReducers,
    reducers,
  } = options;
  if (stack.length === 0) return [];

  const compensated: string[] = [];
  const reversed = [...stack].reverse();
  let compWaveIdx = options.waveIndex;

  for (const entry of reversed) {
    const compNode = nodeById.get(entry.compensateNodeId);
    if (!compNode) continue;

    compWaveIdx++;
    const compKey = resolveNodeIdempotencyKey(
      compNode,
      state,
      runId,
      compWaveIdx,
    );
    const cached = findIdempotentReplay(idempotencyLog, compKey);
    if (cached) {
      yield {
        type: "pattern_phase",
        pattern: "workflow",
        phase: `⏭ Saga 补偿幂等跳过 [${compNode.id}]`,
        detail: `已回滚 ${entry.nodeId} (key=${compKey})`,
      };
      applyGraphUpdates(
        state,
        [
          {
            nodeId: compNode.id,
            update: {
              phase: compNode.id,
              stepResult: {
                ...structuredClone(cached.stepResult),
                id: compNode.id,
                ok: true,
                skipped: true,
                output: formatIdempotentReplayOutput(cached),
              },
            },
          },
        ],
        graphReducers,
        reducers,
      );
      compensated.push(compNode.id);
      continue;
    }

    yield {
      type: "pattern_phase",
      pattern: "workflow",
      phase: `↺ Saga 补偿 [${compNode.id}]`,
      detail: `逆序回滚节点 [${entry.nodeId}]`,
    };

    const compWave: GraphWaveContext = {
      waveIndex: compWaveIdx,
      waveNodeIds: [compNode.id],
      waveSize: 1,
      waveHasMutatingNode: Boolean(compNode.mutates),
      runId,
      idempotencyLog,
    };

    const outcome = await executeNode(compNode, state, compWave, 1);
    applyGraphUpdates(
      state,
      [{ nodeId: compNode.id, update: outcome.update }],
      graphReducers,
      reducers,
    );
    for (const ev of outcome.events) {
      yield ev;
    }
    if (outcome.update.stepResult.ok) {
      idempotencyLog[compKey] = {
        key: compKey,
        nodeId: compNode.id,
        waveIndex: compWaveIdx,
        stepResult: structuredClone(outcome.update.stepResult),
        createdAt: new Date().toISOString(),
      };
      compensated.push(compNode.id);
    }
  }

  return compensated;
}
