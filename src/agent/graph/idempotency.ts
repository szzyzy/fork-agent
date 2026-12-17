import { interpolateGraphTemplate, resolveGraphExpr } from "./expr.ts";
import type {
  GraphIdempotencyEntry,
  GraphNodeDef,
  GraphState,
} from "./types.ts";

export const IDEMPOTENT_REPLAY_PREFIX = "[skipped: idempotent replay]";

/**
 * 解析 `${...}` 与 `{{...}}` 两种模板语法：
 * - `${state.order_id}` 在直接 state 字段未命中时自动回退查询 `state.data.order_id` 与 `vars.order_id`
 * - 同时兼容既有的 `{{state.data.order_id}}` / `{{vars.order_id}}` 模板
 */
export function renderIdempotencyTemplate(
  template: string,
  state: GraphState,
): string {
  const dollarResolved = template.replace(
    /\$\{\s*([^}]+?)\s*\}/g,
    (_full, rawExpr: string) => {
      const expr = rawExpr.trim();
      const direct = resolveGraphExpr(expr, state);
      if (direct) return direct;
      if (expr.startsWith("state.") && !expr.startsWith("state.data.")) {
        const key = expr.slice("state.".length);
        const fromData = resolveGraphExpr(`state.data.${key}`, state);
        if (fromData) return fromData;
        const fromVars = resolveGraphExpr(`vars.${key}`, state);
        if (fromVars) return fromVars;
      }
      return "";
    },
  );
  return interpolateGraphTemplate(dollarResolved, state).trim();
}

/**
 * 计算节点的幂等键：
 * - 若 YAML 显式声明 `idempotency_key` / `idempotency` 且插值非空，直接使用该键（跨波次/跨重跑全局幂等）
 * - 否则回退默认键 `${runId}:${node.id}:w${waveIndex}`
 */
export function resolveNodeIdempotencyKey(
  node: GraphNodeDef,
  state: GraphState,
  runId: string,
  waveIndex: number,
): string {
  if (node.idempotencyKey) {
    const rendered = renderIdempotencyTemplate(node.idempotencyKey, state);
    if (rendered) return rendered;
  }
  return `${runId}:${node.id}:w${waveIndex}`;
}

/**
 * 查询已成功完成的幂等记录（仅成功且非跳过的记录可复用，避免失败结果被误缓存）
 */
export function findIdempotentReplay(
  log: Readonly<Record<string, GraphIdempotencyEntry>> | undefined,
  key: string,
): GraphIdempotencyEntry | undefined {
  if (!log || !key) return undefined;
  const entry = log[key];
  if (!entry || !entry.stepResult.ok) return undefined;
  return entry;
}

/**
 * 格式化幂等重放输出（附上次执行结果，防重复叠加前缀）
 */
export function formatIdempotentReplayOutput(
  entry: GraphIdempotencyEntry,
): string {
  const prev = entry.stepResult.output ?? "";
  if (prev.startsWith(IDEMPOTENT_REPLAY_PREFIX)) return prev;
  return prev
    ? `${IDEMPOTENT_REPLAY_PREFIX} ${prev}`
    : IDEMPOTENT_REPLAY_PREFIX;
}

export function buildIdempotentReplayStep(
  node: GraphNodeDef,
  state: GraphState,
  runId: string,
  waveIndex: number,
  log: Readonly<Record<string, GraphIdempotencyEntry>> | undefined,
): GraphIdempotencyEntry["stepResult"] | undefined {
  const key = resolveNodeIdempotencyKey(node, state, runId, waveIndex);
  const cached = findIdempotentReplay(log, key);
  if (!cached) return undefined;
  return {
    ...structuredClone(cached.stepResult),
    id: node.id,
    ok: true,
    skipped: true,
    output: formatIdempotentReplayOutput(cached),
  };
}
