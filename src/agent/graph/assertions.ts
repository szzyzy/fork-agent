import { evaluateGraphCondition } from "./expr.ts";
import type { GraphState } from "./types.ts";

export type BuiltinAssertionName =
  | "all_upstream_ok"
  | "min_evidence"
  | "all_schemas_valid"
  | "patches_clean";

export interface GraphVerifyAssertion {
  /** 断言名称（用于报告与审计） */
  name: string;
  /** 基于 GraphState 的确定性条件表达式（复用 expr.ts） */
  expr?: string;
  /** 内置强语义断言 */
  builtin?: BuiltinAssertionName;
  params?: Record<string, unknown>;
}

export interface AssertionOutcome {
  name: string;
  ok: boolean;
  detail: string;
}

type BuiltinAssertionFn = (
  state: GraphState,
  params: Record<string, unknown>,
) => { ok: boolean; detail: string };

const BUILTIN_ASSERTION_EVALUATORS: Record<BuiltinAssertionName, BuiltinAssertionFn> = {
  all_upstream_ok: (state) => {
    const entries = Object.values(state.steps);
    const failed = entries.filter((s) => !s.ok && !s.skipped).map((s) => s.id);
    return failed.length === 0
      ? { ok: true, detail: `全部 ${entries.length} 个上游节点均成功` }
      : { ok: false, detail: `存在失败节点: ${failed.join(", ")}` };
  },
  min_evidence: (state, params) => {
    const minCount = typeof params.min === "number" && params.min >= 0 ? params.min : 1;
    const onlyOk = params.onlyOk !== false;
    const count = onlyOk
      ? state.evidence.filter((e) => e.ok).length
      : state.evidence.length;
    return count >= minCount
      ? { ok: true, detail: `证据条数 ${count} >= ${minCount}` }
      : { ok: false, detail: `证据条数 ${count} < 期望下限 ${minCount}` };
  },
  all_schemas_valid: (state) => {
    const checked = state.evidence.filter((e) => e.schemaValid !== undefined);
    const invalid = checked.filter((e) => e.schemaValid === false).map((e) => e.source);
    return invalid.length === 0
      ? { ok: true, detail: `已校验的 ${checked.length} 项结构化输出全部符合 Schema` }
      : { ok: false, detail: `以下节点 Schema 校验失败: ${invalid.join(", ")}` };
  },
  patches_clean: (state) => {
    const patches = state.artifacts.filter((a) => a.kind === "patch");
    const conflicted = patches
      .filter((a) => a.meta?.conflict === true || a.meta?.error)
      .map((a) => a.id);
    return conflicted.length === 0
      ? { ok: true, detail: `${patches.length} 个补丁产物均无冲突` }
      : { ok: false, detail: `存在冲突补丁: ${conflicted.join(", ")}` };
  },
};

/**
 * 确定性数据断言门禁求值器（无需起 Shell 或调用 LLM，纯代码判定是否放行）
 */
export function evaluateGraphAssertions(
  assertions: GraphVerifyAssertion[],
  state: GraphState,
): { ok: boolean; results: AssertionOutcome[] } {
  const results: AssertionOutcome[] = [];
  for (const item of assertions) {
    if (item.builtin) {
      const fn = BUILTIN_ASSERTION_EVALUATORS[item.builtin];
      if (!fn) {
        results.push({
          name: item.name,
          ok: false,
          detail: `未知内置断言: ${item.builtin}`,
        });
        continue;
      }
      const res = fn(state, item.params ?? {});
      results.push({ name: item.name, ok: res.ok, detail: res.detail });
      continue;
    }

    if (item.expr) {
      const passed = evaluateGraphCondition(item.expr, state);
      results.push({
        name: item.name,
        ok: passed,
        detail: passed ? `表达式成立: ${item.expr}` : `表达式不成立: ${item.expr}`,
      });
      continue;
    }

    results.push({
      name: item.name,
      ok: false,
      detail: "断言缺少 builtin 或 expr 配置",
    });
  }
  return {
    ok: results.every((r) => r.ok),
    results,
  };
}
