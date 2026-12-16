import type { YamlValue } from "../../config/yaml.ts";
import type { GraphState } from "./types.ts";

/**
 * 纯函数：按点路径安全读取嵌套对象字段（禁止原型链属性访问）
 */
function readNestedPath(root: unknown, segments: string[]): unknown {
  let cur: unknown = root;
  for (const seg of segments) {
    if (seg === "__proto__" || seg === "constructor" || seg === "prototype") {
      return undefined;
    }
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function stringifyValue(val: unknown): string {
  if (val === undefined || val === null) return "";
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

const STATE_DIRECT_RESOLVERS: Record<string, (state: GraphState) => string> = {
  phase: (s) => s.phase,
  input: (s) => s.input,
  cwd: (s) => s.cwd,
  last_ok: (s) => String(s.lastOk),
  last_node: (s) => s.lastNodeId ?? "",
  "errors.count": (s) => String(s.errors.length),
  "evidence.count": (s) => String(s.evidence.length),
  "artifacts.count": (s) => String(s.artifacts.length),
  "budget.max_steps": (s) => String(s.budget.maxSteps),
  "budget.used_steps": (s) => String(s.budget.usedSteps),
  "budget.remaining_steps": (s) =>
    String(Math.max(0, s.budget.maxSteps - s.budget.usedSteps)),
  "budget.used_usd": (s) => String(Number(s.budget.usedUsd.toFixed(6))),
  "budget.usd_limit": (s) =>
    s.budget.usdLimit !== undefined ? String(s.budget.usdLimit) : "",
  "budget.remaining_usd": (s) =>
    s.budget.usdLimit !== undefined
      ? String(Math.max(0, Number((s.budget.usdLimit - s.budget.usedUsd).toFixed(6))))
      : "999999",
  "human.choice": (s) => s.human.choice ?? "",
  "human.approved": (s) =>
    s.human.approved !== undefined ? String(s.human.approved) : "",
  "human.note": (s) => s.human.note ?? "",
};

function resolveStateExpr(restPath: string, state: GraphState): string {
  const direct = STATE_DIRECT_RESOLVERS[restPath];
  if (direct) return direct(state);

  const parts = restPath.split(".");
  if (parts[0] === "data" && parts.length >= 2) {
    return stringifyValue(readNestedPath(state.data, parts.slice(1)));
  }
  if (parts[0] === "visits" && parts.length >= 2) {
    const nodeId = parts.slice(1).join(".");
    return String(state.budget.nodeVisits[nodeId] ?? 0);
  }
  return "";
}

/**
 * 解析单个模板表达式（不含外层 `{{ }}`），兼容旧版 workflow 与新版 GraphState
 */
export function resolveGraphExpr(expr: string, state: GraphState): string {
  if (expr === "input") {
    return state.input || state.customVars.input || "";
  }
  if (expr === "cwd") {
    return state.cwd;
  }

  const dotIdx = expr.indexOf(".");
  if (dotIdx === -1) return "";
  const root = expr.slice(0, dotIdx);
  const rest = expr.slice(dotIdx + 1);

  if (root === "vars") {
    return state.customVars[rest] ?? "";
  }
  if (root === "state") {
    return resolveStateExpr(rest, state);
  }
  if (root === "steps") {
    const parts = rest.split(".");
    const stepRes = state.steps[parts[0] ?? ""];
    if (!stepRes || parts.length < 2) return "";
    const field = parts[1]!;
    if (field === "output") return stepRes.output;
    if (field === "ok") return String(stepRes.ok);
    if (field === "skipped") return String(Boolean(stepRes.skipped));
    if (field === "data") {
      return stringifyValue(
        parts.length > 2 ? readNestedPath(stepRes.data, parts.slice(2)) : stepRes.data,
      );
    }
  }
  return "";
}

/**
 * 纯函数：模板插值，支持 `{{expr}}` 与 `{{expr | fallback}}`
 */
export function interpolateGraphTemplate(
  template: string,
  state: GraphState,
): string {
  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_full, rawExpr: string) => {
    const pipeIdx = rawExpr.indexOf("|");
    const expr = (pipeIdx === -1 ? rawExpr : rawExpr.slice(0, pipeIdx)).trim();
    const fallback = pipeIdx === -1 ? "" : rawExpr.slice(pipeIdx + 1).trim();
    const resolved = resolveGraphExpr(expr, state);
    return resolved || fallback;
  });
}

/**
 * 递归替换 YAML 参数对象中的模板占位符
 */
export function interpolateGraphArgs(
  value: YamlValue,
  state: GraphState,
): unknown {
  if (typeof value === "string") return interpolateGraphTemplate(value, state);
  if (Array.isArray(value)) {
    return value.map((item) => interpolateGraphArgs(item, state));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = interpolateGraphArgs(v, state);
    }
    return out;
  }
  return value;
}

interface BinaryOpSpec {
  pattern: RegExp;
  eval: (left: string, right: string) => boolean;
}

function compareNumbers(
  left: string,
  right: string,
  fn: (a: number, b: number) => boolean,
): boolean {
  const a = Number(left);
  const b = Number(right);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return fn(a, b);
}

/**
 * 表驱动二元比较运算符（零 eval，按优先级排列）
 */
const BINARY_OP_SPECS: BinaryOpSpec[] = [
  { pattern: /^([\s\S]*?)\s*==\s*([\s\S]*)$/, eval: (l, r) => l === r },
  { pattern: /^([\s\S]*?)\s*!=\s*([\s\S]*)$/, eval: (l, r) => l !== r },
  {
    pattern: /^([\s\S]*?)\s*>=\s*([\s\S]*)$/,
    eval: (l, r) => compareNumbers(l, r, (a, b) => a >= b),
  },
  {
    pattern: /^([\s\S]*?)\s*<=\s*([\s\S]*)$/,
    eval: (l, r) => compareNumbers(l, r, (a, b) => a <= b),
  },
  {
    pattern: /^([\s\S]*?)\s*>\s*([\s\S]*)$/,
    eval: (l, r) => compareNumbers(l, r, (a, b) => a > b),
  },
  {
    pattern: /^([\s\S]*?)\s*<\s*([\s\S]*)$/,
    eval: (l, r) => compareNumbers(l, r, (a, b) => a < b),
  },
  {
    pattern: /^([\s\S]*?)\s+!contains\s+([\s\S]*)$/,
    eval: (l, r) => !l.includes(r),
  },
  {
    pattern: /^([\s\S]*?)\s+contains\s+([\s\S]*)$/,
    eval: (l, r) => l.includes(r),
  },
];

function stripQuotes(s: string): string {
  const t = s.trim();
  if (
    (t.startsWith('"') && t.endsWith('"')) ||
    (t.startsWith("'") && t.endsWith("'"))
  ) {
    return t.slice(1, -1);
  }
  return t;
}

function evaluateAtomicCondition(clause: string, state: GraphState): boolean {
  const rendered = interpolateGraphTemplate(clause, state).trim();
  for (const spec of BINARY_OP_SPECS) {
    const m = rendered.match(spec.pattern);
    if (m) {
      return spec.eval(stripQuotes(m[1]!), stripQuotes(m[2]!));
    }
  }
  return (
    rendered.length > 0 &&
    rendered.toLowerCase() !== "false" &&
    rendered !== "0"
  );
}

/**
 * 纯函数：零依赖安全条件求值器
 * 支持 `||`、`&&` 逻辑组合、`==`、`!=`、`>=`、`<=`、`>`、`<`、`contains`、`!contains` 与布尔真值。
 */
export function evaluateGraphCondition(
  expr: string,
  state: GraphState,
): boolean {
  const orClauses = expr.split("||").map((c) => c.trim()).filter(Boolean);
  if (orClauses.length === 0) return false;
  return orClauses.some((orClause) => {
    const andClauses = orClause.split("&&").map((c) => c.trim()).filter(Boolean);
    return andClauses.every((atom) => evaluateAtomicCondition(atom, state));
  });
}
