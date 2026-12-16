import { applyWorktreePatchesToMain } from "./isolation.ts";
import type {
  GraphArtifactItem,
  GraphEvidenceItem,
  GraphNodeUpdate,
  GraphState,
  ReducerSpec,
} from "./types.ts";

export type ReducerFn = (
  current: unknown,
  incoming: unknown,
  spec?: ReducerSpec,
) => unknown;

function asArray(val: unknown): unknown[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

function dedupeByKey(items: unknown[], keyFn: (item: unknown) => string): unknown[] {
  const seen = new Map<string, unknown>();
  for (const item of items) {
    seen.set(keyFn(item), item);
  }
  return [...seen.values()];
}

function stableStringKey(item: unknown): string {
  if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
    return String(item);
  }
  try {
    return JSON.stringify(item);
  } catch {
    return String(item);
  }
}

/**
 * 表驱动内置 Reducer 注册表（纯代码确定性合并并行分支更新）
 */
const BUILTIN_REDUCERS: Record<string, ReducerFn> = {
  replace: (_cur, inc) => inc,
  append: (cur, inc) => [...asArray(cur), ...asArray(inc)],
  unique: (cur, inc) =>
    dedupeByKey([...asArray(cur), ...asArray(inc)], stableStringKey),
  unique_by_source: (cur, inc) =>
    dedupeByKey([...asArray(cur), ...asArray(inc)], (item) => {
      if (item && typeof item === "object" && "source" in item) {
        return String((item as { source: unknown }).source);
      }
      return stableStringKey(item);
    }),
  unique_by_id: (cur, inc) =>
    dedupeByKey([...asArray(cur), ...asArray(inc)], (item) => {
      if (item && typeof item === "object" && "id" in item) {
        return String((item as { id: unknown }).id);
      }
      return stableStringKey(item);
    }),
  merge: (cur, inc) => {
    const a = cur && typeof cur === "object" && !Array.isArray(cur)
      ? (cur as Record<string, unknown>)
      : {};
    const b = inc && typeof inc === "object" && !Array.isArray(inc)
      ? (inc as Record<string, unknown>)
      : {};
    return { ...a, ...b };
  },
  sort_by: (cur, inc, spec) => {
    const field = spec?.field ?? "id";
    const merged = [...asArray(cur), ...asArray(inc)];
    return merged.sort((x, y) => {
      const vx =
        x && typeof x === "object"
          ? String((x as Record<string, unknown>)[field] ?? "")
          : String(x ?? "");
      const vy =
        y && typeof y === "object"
          ? String((y as Record<string, unknown>)[field] ?? "")
          : String(y ?? "");
      return vx.localeCompare(vy);
    });
  },
  max: (cur, inc) => {
    const a = Number(cur);
    const b = Number(inc);
    if (!Number.isFinite(a)) return Number.isFinite(b) ? b : inc;
    if (!Number.isFinite(b)) return a;
    return Math.max(a, b);
  },
  min: (cur, inc) => {
    const a = Number(cur);
    const b = Number(inc);
    if (!Number.isFinite(a)) return Number.isFinite(b) ? b : inc;
    if (!Number.isFinite(b)) return a;
    return Math.min(a, b);
  },
  sum: (cur, inc) => {
    const a = Number(cur);
    const b = Number(inc);
    return (Number.isFinite(a) ? a : 0) + (Number.isFinite(b) ? b : 0);
  },
};

export class ReducerRegistry {
  private readonly custom = new Map<string, ReducerFn>();

  register(name: string, fn: ReducerFn): void {
    this.custom.set(name.trim(), fn);
  }

  resolve(name: string): ReducerFn {
    return (
      this.custom.get(name) ??
      BUILTIN_REDUCERS[name] ??
      BUILTIN_REDUCERS.replace!
    );
  }

  listNames(): string[] {
    return [
      ...new Set([...Object.keys(BUILTIN_REDUCERS), ...this.custom.keys()]),
    ];
  }
}

export function createDefaultReducerRegistry(): ReducerRegistry {
  return new ReducerRegistry();
}

/**
 * 确定性地将同一波次内多个节点的增量更新合并进 GraphState：
 * 按节点 ID 字典序归并，避免并发 Promise 完成先后顺序导致状态漂移。
 */
export function applyGraphUpdates(
  state: GraphState,
  updates: Array<{ nodeId: string; update: GraphNodeUpdate }>,
  channelReducers: Record<string, ReducerSpec> = {},
  registry: ReducerRegistry = createDefaultReducerRegistry(),
): GraphState {
  const ordered = [...updates].sort((a, b) => a.nodeId.localeCompare(b.nodeId));
  const evidenceSpec = channelReducers.evidence ?? { kind: "unique_by_source" };
  const artifactsSpec = channelReducers.artifacts ?? { kind: "unique_by_id" };
  const errorsSpec = channelReducers.errors ?? { kind: "append" };

  for (const { nodeId, update } of ordered) {
    state.steps[update.stepResult.id] = update.stepResult;
    state.lastNodeId = nodeId;
    state.lastOk = update.stepResult.ok;
    if (update.phase) {
      state.phase = update.phase;
    }

    if (update.data) {
      for (const [key, val] of Object.entries(update.data)) {
        const spec = channelReducers[key] ?? { kind: "replace" };
        const fn = registry.resolve(spec.kind);
        state.data[key] = fn(state.data[key], val, spec);
      }
    }

    if (update.evidence && update.evidence.length > 0) {
      const fn = registry.resolve(evidenceSpec.kind);
      state.evidence = fn(
        state.evidence,
        update.evidence,
        evidenceSpec,
      ) as GraphEvidenceItem[];
    }

    if (update.artifacts && update.artifacts.length > 0) {
      const fn = registry.resolve(artifactsSpec.kind);
      state.artifacts = fn(
        state.artifacts,
        update.artifacts,
        artifactsSpec,
      ) as GraphArtifactItem[];
    }

    if (update.errors && update.errors.length > 0) {
      const fn = registry.resolve(errorsSpec.kind);
      state.errors = fn(state.errors, update.errors, errorsSpec) as GraphState["errors"];
    }

    if (update.human) {
      state.human = { ...state.human, ...update.human };
    }

    if (update.usedStepsDelta) {
      state.budget.usedSteps += update.usedStepsDelta;
    }
    if (update.usedUsdDelta) {
      state.budget.usedUsd += update.usedUsdDelta;
    }
  }

  return state;
}

/**
 * 纯代码内置函数节点注册表（供 kind="fn" 节点零 LLM 开销执行确定性合并/去重/排序）
 */
export type GraphFnHandler = (
  state: GraphState,
  args: Record<string, unknown>,
) => Promise<Partial<GraphNodeUpdate> & { ok?: boolean; output: string }> | (Partial<GraphNodeUpdate> & { ok?: boolean; output: string });

const BUILTIN_FN_HANDLERS: Record<string, GraphFnHandler> = {
  "builtin:merge_evidence_and_artifacts": async (state) => {
    const dedupedEvidence = dedupeByKey(state.evidence, (e) =>
      String((e as GraphEvidenceItem).source ?? ""),
    ) as GraphEvidenceItem[];
    dedupedEvidence.sort((a, b) => a.source.localeCompare(b.source));

    const dedupedArtifacts = dedupeByKey(state.artifacts, (a) =>
      String((a as GraphArtifactItem).id ?? ""),
    ) as GraphArtifactItem[];
    dedupedArtifacts.sort((a, b) => a.id.localeCompare(b.id));

    state.evidence = dedupedEvidence;
    state.artifacts = dedupedArtifacts;

    // 确定性将隔离 worktree 产出的 patch 3-way 合并回主工作区，确保下游 verify 测到真实改动
    const mergeRes = await applyWorktreePatchesToMain(state.cwd, state.artifacts);

    const lines = [
      `已归并 ${dedupedEvidence.length} 条客观证据、${dedupedArtifacts.length} 项产物：`,
      ...(mergeRes.appliedIds.length > 0
        ? [`- ✓ 已合并隔离分支补丁至主工作区: ${mergeRes.appliedIds.join(", ")}`]
        : []),
      ...mergeRes.conflicts.map(
        (c) => `- ✗ 补丁合并冲突 [${c.artifactId}]: ${c.reason}`,
      ),
      ...dedupedEvidence.map(
        (e) => `- [${e.ok ? "ok" : "fail"}] ${e.source}: ${e.summary.slice(0, 160)}`,
      ),
      ...dedupedArtifacts.map(
        (a) => `- (${a.kind}) ${a.id}: ${a.kind === "patch" ? `${a.value.length}B` : a.value}`,
      ),
    ];
    return {
      ok: mergeRes.ok,
      output: lines.join("\n"),
      data: {
        reduced_evidence_count: dedupedEvidence.length,
        reduced_artifact_count: dedupedArtifacts.length,
        applied_patches: mergeRes.appliedIds,
      },
      errors:
        mergeRes.conflicts.length > 0
          ? mergeRes.conflicts.map((c) => ({
              nodeId: "reduce",
              attempt: 1,
              message: `补丁合并冲突 [${c.artifactId}]: ${c.reason}`,
              recoverable: true,
            }))
          : undefined,
    };
  },

  "builtin:aggregate_parallel": (state, args) => {
    const childIds = Array.isArray(args.childIds)
      ? (args.childIds as string[])
      : [];
    const continueOnErrorIds = new Set(
      Array.isArray(args.continueOnErrorIds)
        ? (args.continueOnErrorIds as string[])
        : [],
    );
    const combinedOut: string[] = [];
    let allOk = true;
    for (const cid of childIds) {
      const res = state.steps[cid];
      if (!res) continue;
      if (!res.ok && !continueOnErrorIds.has(cid)) {
        allOk = false;
      }
      combinedOut.push(`[${res.id}] ${res.ok ? "ok" : "fail"}: ${res.output}`);
    }
    return {
      ok: allOk,
      output: combinedOut.join("\n"),
    };
  },
};

export class GraphFnRegistry {
  private readonly handlers = new Map<string, GraphFnHandler>();

  register(name: string, handler: GraphFnHandler): void {
    this.handlers.set(name.trim(), handler);
  }

  get(name: string): GraphFnHandler | undefined {
    return this.handlers.get(name) ?? BUILTIN_FN_HANDLERS[name];
  }
}

export function createDefaultGraphFnRegistry(): GraphFnRegistry {
  return new GraphFnRegistry();
}
