import { basename } from "node:path";
import { parseYaml, type YamlValue } from "../../config/yaml.ts";
import type { GraphVerifyAssertion } from "./assertions.ts";
import type { HandoffBrief } from "./contract.ts";
import type { JsonSchemaLite } from "./schema.ts";
import type {
  GraphDef,
  GraphEdgeDef,
  GraphExecutionLimits,
  GraphFanoutNodeConfig,
  GraphHumanNodeConfig,
  GraphLoopNodeConfig,
  GraphNodeDef,
  GraphNodeKind,
  GraphVerifyNodeConfig,
  ReducerSpec,
  WorkspaceIsolationMode,
} from "./types.ts";

function asObj(v: YamlValue | undefined): Record<string, YamlValue> | undefined {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, YamlValue>)
    : undefined;
}

function asStr(v: YamlValue | undefined): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function asRawStr(v: YamlValue | undefined): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function asStringArray(v: YamlValue | undefined): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    .map((x) => x.trim());
}

function asPosInt(v: YamlValue | undefined, maxVal?: number): number | undefined {
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) return undefined;
  return maxVal !== undefined ? Math.min(maxVal, v) : v;
}

function asNonNegNum(v: YamlValue | undefined): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

const VALID_NODE_KINDS = new Set<GraphNodeKind>([
  "fn",
  "tool",
  "shell",
  "llm",
  "gate",
  "loop",
  "fanout",
  "verify",
  "human",
]);

const VALID_ISOLATION_MODES = new Set<WorkspaceIsolationMode>([
  "auto",
  "readonly",
  "worktree",
  "direct",
]);

function inferNodeKind(obj: Record<string, YamlValue>): GraphNodeKind {
  const raw = (asStr(obj.kind) ?? asStr(obj.type) ?? "").toLowerCase();
  if (VALID_NODE_KINDS.has(raw as GraphNodeKind)) {
    return raw as GraphNodeKind;
  }
  if (obj.fanout) return "fanout";
  if (obj.loop) return "loop";
  if (obj.verify) return "verify";
  if (obj.human) return "human";
  if (obj.fn) return "fn";
  if (obj.command) return "shell";
  if (obj.tool) return "tool";
  return "llm";
}

function parseIsolation(v: YamlValue | undefined): WorkspaceIsolationMode | undefined {
  const raw = asStr(v)?.toLowerCase();
  if (raw && VALID_ISOLATION_MODES.has(raw as WorkspaceIsolationMode)) {
    return raw as WorkspaceIsolationMode;
  }
  return undefined;
}

function parseLoopConfig(obj: Record<string, YamlValue>): GraphLoopNodeConfig | undefined {
  const raw = asObj(obj.loop);
  if (!raw) return undefined;
  return {
    profile: asStr(raw.profile),
    prompt: asRawStr(raw.prompt),
    maxSteps: asPosInt(raw.max_steps ?? raw.maxSteps, 50),
    allowedTools: Array.isArray(raw.allowed_tools ?? raw.allowedTools)
      ? asStringArray(raw.allowed_tools ?? raw.allowedTools)
      : undefined,
    isolation: parseIsolation(raw.isolation),
    model: asStr(raw.model),
  };
}

function parseVerifyAssertions(raw: YamlValue | undefined): GraphVerifyAssertion[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: GraphVerifyAssertion[] = [];
  for (const item of raw) {
    const obj = asObj(item);
    if (!obj) continue;
    const name = asStr(obj.name) ?? asStr(obj.builtin) ?? "assertion";
    const builtin = asStr(obj.builtin) as GraphVerifyAssertion["builtin"];
    const expr = asRawStr(obj.expr);
    const params = asObj(obj.params) as Record<string, unknown> | undefined;
    if (builtin || expr) {
      out.push({ name, builtin, expr, params });
    }
  }
  return out.length > 0 ? out : undefined;
}

function parseFanoutConfig(obj: Record<string, YamlValue>): GraphFanoutNodeConfig | undefined {
  const raw = asObj(obj.fanout);
  if (!raw) return undefined;
  const rawTasks = Array.isArray(raw.tasks)
    ? (raw.tasks as unknown as HandoffBrief[])
    : undefined;
  return {
    sourceExpr: asStr(raw.source_expr ?? raw.sourceExpr),
    tasks: rawTasks,
    maxConcurrency: asPosInt(raw.max_concurrency ?? raw.maxConcurrency, 16),
    maxTasks: asPosInt(raw.max_tasks ?? raw.maxTasks, 32),
    profile: asStr(raw.profile),
    readOnly: raw.read_only !== false && raw.readOnly !== false,
    outputChannel: asStr(raw.output_channel ?? raw.outputChannel),
    outputSchema: asObj(raw.output_schema ?? raw.outputSchema) as JsonSchemaLite | undefined,
  };
}

function parseLimits(doc: Record<string, YamlValue>): GraphExecutionLimits | undefined {
  const stateObj = asObj(doc.state);
  const raw = asObj(doc.limits) ?? asObj(stateObj?.limits);
  if (!raw) return undefined;
  const maxConcurrency = asPosInt(raw.max_concurrency ?? raw.maxConcurrency, 32);
  const globalTimeoutMs = asPosInt(raw.global_timeout_ms ?? raw.globalTimeoutMs);
  const hardRaw = raw.hard_budget_circuit_breaker ?? raw.hardBudgetCircuitBreaker;
  const hardBudgetCircuitBreaker = typeof hardRaw === "boolean" ? hardRaw : undefined;
  if (
    maxConcurrency === undefined &&
    globalTimeoutMs === undefined &&
    hardBudgetCircuitBreaker === undefined
  ) {
    return undefined;
  }
  return { maxConcurrency, globalTimeoutMs, hardBudgetCircuitBreaker };
}

function parseVerifyConfig(obj: Record<string, YamlValue>): GraphVerifyNodeConfig | undefined {
  const raw = asObj(obj.verify);
  if (!raw) return undefined;
  const commands = asStringArray(raw.commands);
  const singleCmd = asStr(raw.command);
  if (singleCmd && commands.length === 0) commands.push(singleCmd);
  return {
    commands,
    assertions: parseVerifyAssertions(raw.assertions),
    detectTampering:
      raw.detect_tampering === false || raw.detectTampering === false
        ? false
        : true,
    timeoutMs: asPosInt(raw.timeout_ms ?? raw.timeoutMs),
  };
}

function parseHumanConfig(obj: Record<string, YamlValue>): GraphHumanNodeConfig | undefined {
  const raw = asObj(obj.human);
  if (!raw) return undefined;
  const options = asStringArray(raw.options);
  return {
    question: asRawStr(raw.question) ?? asRawStr(obj.prompt) ?? "请确认是否继续",
    options: options.length > 0 ? options : undefined,
    allowCustom: raw.allow_custom !== false && raw.allowCustom !== false,
    pauseOnHeadless:
      raw.pause_on_headless !== false && raw.pauseOnHeadless !== false,
    defaultApproved:
      raw.default_approved === true || raw.defaultApproved === true,
  };
}

function parseSingleNode(
  obj: Record<string, YamlValue>,
  fallbackId: string,
): GraphNodeDef {
  const kind = inferNodeKind(obj);
  const id = asStr(obj.id) ?? fallbackId;
  const loop = parseLoopConfig(obj);
  const fanout = parseFanoutConfig(obj);
  const verify = parseVerifyConfig(obj);
  const human = parseHumanConfig(obj);
  const outputSchema = asObj(obj.output_schema ?? obj.outputSchema) as JsonSchemaLite | undefined;
  const schemaRetries = asNonNegNum(obj.schema_retries ?? obj.schemaRetries);
  const rawMutates = obj.mutates;
  const inferredMutates =
    typeof rawMutates === "boolean"
      ? rawMutates
      : kind === "loop" && loop?.profile
        ? loop.profile !== "researcher" && loop.profile !== "reviewer"
        : undefined;

  return {
    id,
    kind,
    when: asRawStr(obj.when),
    tool: asStr(obj.tool),
    args: asObj(obj.args),
    command: asRawStr(obj.command),
    prompt: asRawStr(obj.prompt),
    model: asStr(obj.model),
    fn: asStr(obj.fn),
    fnArgs: asObj(obj.fn_args ?? obj.fnArgs) as Record<string, unknown> | undefined,
    loop,
    fanout,
    verify,
    human,
    outputSchema,
    schemaRetries,
    mutates: inferredMutates,
    isolation: parseIsolation(obj.isolation) ?? loop?.isolation,
    maxVisits: asPosInt(obj.max_visits ?? obj.maxVisits, 20),
    retry: asPosInt(obj.retry, 5),
    retryDelayMs: asNonNegNum(obj.retry_delay_ms ?? obj.retryDelayMs),
    continueOnError:
      obj.continue_on_error === true || obj.continueOnError === true,
    timeoutMs: asPosInt(obj.timeout_ms ?? obj.timeoutMs),
    idempotencyKey: asRawStr(
      obj.idempotency_key ?? obj.idempotencyKey ?? obj.idempotency,
    ),
    compensate: asStr(
      obj.compensate ?? obj.compensate_node ?? obj.compensateNode,
    ),
  };
}

function parseReducers(doc: Record<string, YamlValue>): Record<string, ReducerSpec> {
  const stateObj = asObj(doc.state);
  const rawReducers = asObj(stateObj?.reducers) ?? asObj(doc.reducers);
  const out: Record<string, ReducerSpec> = {};
  if (!rawReducers) return out;
  for (const [channel, val] of Object.entries(rawReducers)) {
    if (typeof val === "string" && val.trim()) {
      out[channel] = { kind: val.trim() };
      continue;
    }
    const specObj = asObj(val);
    if (specObj && asStr(specObj.kind)) {
      out[channel] = {
        kind: asStr(specObj.kind)!,
        field: asStr(specObj.field),
      };
    }
  }
  return out;
}

function parseBudget(doc: Record<string, YamlValue>): GraphDef["budget"] {
  const stateObj = asObj(doc.state);
  const raw = asObj(stateObj?.budget) ?? asObj(doc.budget);
  if (!raw) return undefined;
  const maxSteps = asPosInt(raw.max_steps ?? raw.maxSteps);
  const usdLimit = asNonNegNum(raw.usd_limit ?? raw.usdLimit);
  if (maxSteps === undefined && usdLimit === undefined) return undefined;
  return { maxSteps, usdLimit };
}

function deriveEntryNodes(nodes: GraphNodeDef[], edges: GraphEdgeDef[]): string[] {
  const hasDataIncoming = new Set<string>();
  const compensateOnlyIds = new Set<string>();
  for (const n of nodes) {
    if (n.compensate) compensateOnlyIds.add(n.compensate);
  }
  for (const e of edges) {
    if (e.kind === "feedback" || e.to === "__end__") continue;
    hasDataIncoming.add(e.to);
  }
  const entries = nodes
    .filter((n) => !hasDataIncoming.has(n.id) && !compensateOnlyIds.has(n.id))
    .map((n) => n.id);
  return entries.length > 0 ? entries : nodes.length > 0 ? [nodes[0]!.id] : [];
}

/**
 * 将旧版线性 `steps[]` YAML（含嵌套 `type: parallel`）无损编译为真 DAG `GraphDef`
 */
function compileLinearSteps(rawSteps: YamlValue[]): {
  nodes: GraphNodeDef[];
  edges: GraphEdgeDef[];
  entryNodes: string[];
} {
  const nodes: GraphNodeDef[] = [];
  const edges: GraphEdgeDef[] = [];
  let prevTailId: string | null = null;
  let entryNodes: string[] = [];

  for (let i = 0; i < rawSteps.length; i++) {
    const obj = asObj(rawSteps[i]);
    if (!obj) continue;
    const rawType = (asStr(obj.type) ?? "").toLowerCase();
    const hasSubSteps = Array.isArray(obj.steps) && obj.steps.length > 0;
    const isParallel = rawType === "parallel" || (!rawType && hasSubSteps);
    const stepId = asStr(obj.id) ?? `step_${i + 1}`;

    if (isParallel && hasSubSteps) {
      const subItems = obj.steps as YamlValue[];
      const childIds: string[] = [];
      const continueOnErrorIds: string[] = [];
      const parentWhen = asRawStr(obj.when);

      for (let j = 0; j < subItems.length; j++) {
        const subObj = asObj(subItems[j]);
        if (!subObj) continue;
        const child = parseSingleNode(subObj, `${stepId}_sub_${j + 1}`);
        if (parentWhen) {
          child.when = child.when ? `${parentWhen} && ${child.when}` : parentWhen;
        }
        // 子步骤在 parallel 内采用兄弟隔离，统一由汇聚节点判定 allOk
        const childContinue = Boolean(child.continueOnError);
        if (childContinue) continueOnErrorIds.push(child.id);
        child.continueOnError = true;
        nodes.push(child);
        childIds.push(child.id);
        if (prevTailId) {
          edges.push({ from: prevTailId, to: child.id, kind: "data" });
        }
      }

      if (entryNodes.length === 0 && childIds.length > 0) {
        entryNodes = [...childIds];
      }

      const joinNode: GraphNodeDef = {
        id: stepId,
        kind: "fn",
        fn: "builtin:aggregate_parallel",
        fnArgs: { childIds, continueOnErrorIds },
        when: parentWhen,
        continueOnError:
          obj.continue_on_error === true || obj.continueOnError === true,
        parallelChildrenIds: childIds,
      };
      nodes.push(joinNode);
      for (const cid of childIds) {
        edges.push({ from: cid, to: joinNode.id, kind: "data" });
      }
      prevTailId = joinNode.id;
      continue;
    }

    const node = parseSingleNode(obj, stepId);
    nodes.push(node);
    if (entryNodes.length === 0) {
      entryNodes = [node.id];
    }
    if (prevTailId) {
      edges.push({ from: prevTailId, to: node.id, kind: "data" });
    }
    prevTailId = node.id;
  }

  return { nodes, edges, entryNodes };
}

/**
 * 将新版显式 `nodes[]` + `edges[]`（及 `depends_on` 语法糖）编译为 `GraphDef`
 */
function compileExplicitGraph(doc: Record<string, YamlValue>): {
  nodes: GraphNodeDef[];
  edges: GraphEdgeDef[];
  entryNodes: string[];
} {
  const rawNodes = Array.isArray(doc.nodes) ? doc.nodes : [];
  const nodes: GraphNodeDef[] = [];
  const edges: GraphEdgeDef[] = [];

  for (let i = 0; i < rawNodes.length; i++) {
    const obj = asObj(rawNodes[i]);
    if (!obj) continue;
    const node = parseSingleNode(obj, `node_${i + 1}`);
    nodes.push(node);
    const deps = asStringArray(obj.depends_on ?? obj.dependsOn);
    for (const dep of deps) {
      edges.push({ from: dep, to: node.id, kind: "data" });
    }
  }

  const rawEdges = Array.isArray(doc.edges) ? doc.edges : [];
  for (const item of rawEdges) {
    const obj = asObj(item);
    if (!obj) continue;
    const from = asStr(obj.from);
    const to = asStr(obj.to);
    if (!from || !to) continue;
    const kind = asStr(obj.kind)?.toLowerCase() === "feedback" ? "feedback" : "data";
    edges.push({
      from,
      to,
      when: asRawStr(obj.when),
      else: obj.else === true,
      kind,
    });
  }

  const explicitEntry = asStringArray(doc.entry_nodes ?? doc.entryNodes);
  const entryNodes =
    explicitEntry.length > 0 ? explicitEntry : deriveEntryNodes(nodes, edges);
  return { nodes, edges, entryNodes };
}

export interface GraphValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * 静态拓扑校验：检测重名节点、悬空边、非 feedback 的隐式环路
 */
export function validateGraphDef(graph: GraphDef): GraphValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const nodeIds = new Set<string>();

  for (const n of graph.nodes) {
    if (nodeIds.has(n.id)) {
      errors.push(`存在重复节点 ID: "${n.id}"`);
    }
    nodeIds.add(n.id);
  }
  for (const n of graph.nodes) {
    if (n.compensate && !nodeIds.has(n.compensate)) {
      errors.push(`节点 "${n.id}" 声明的 Saga 补偿节点不存在: "${n.compensate}"`);
    }
  }

  for (const e of graph.edges) {
    if (!nodeIds.has(e.from)) {
      errors.push(`边起点不存在: "${e.from}" -> "${e.to}"`);
    }
    if (e.to !== "__end__" && !nodeIds.has(e.to)) {
      errors.push(`边终点不存在: "${e.from}" -> "${e.to}"`);
    }
  }

  // 检测 data 边（非 feedback）构成的无界环路（Kahn 算法）
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const id of nodeIds) {
    inDegree.set(id, 0);
    adj.set(id, []);
  }
  for (const e of graph.edges) {
    if (e.kind === "feedback" || e.to === "__end__") continue;
    if (!nodeIds.has(e.from) || !nodeIds.has(e.to)) continue;
    adj.get(e.from)!.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    visited++;
    for (const nxt of adj.get(cur) ?? []) {
      const nextDeg = (inDegree.get(nxt) ?? 1) - 1;
      inDegree.set(nxt, nextDeg);
      if (nextDeg === 0) queue.push(nxt);
    }
  }
  if (visited < nodeIds.size) {
    errors.push(
      "检测到非 feedback 的 data 边环路；请将环回边显式声明为 `kind: feedback` 以避免入度死锁",
    );
  }

  for (const e of graph.edges) {
    if (e.kind !== "feedback") continue;
    const targetNode = graph.nodes.find((n) => n.id === e.to);
    if (targetNode && !targetNode.maxVisits && !e.when) {
      warnings.push(
        `环回边 "${e.from}" -> "${e.to}" 未配置条件 when 或目标节点 max_visits，将受默认 maxVisits=3 兜底保护`,
      );
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

/**
 * 统一编译 YAML 文本为标准 GraphDef（自动识别新版 nodes/edges 与旧版线性 steps[]）
 */
export function compileWorkflowYaml(
  rawYaml: string,
  filePath: string,
  source: "project" | "builtin" | "plugin" = "project",
): GraphDef {
  const doc = parseYaml(rawYaml);
  const name =
    asStr(doc.name) ?? basename(filePath).replace(/\.ya?ml$/i, "");
  const description =
    asStr(doc.description) ?? `确定性工作流 (${basename(filePath)})`;

  const isExplicitGraph = Array.isArray(doc.nodes) && doc.nodes.length > 0;
  const compiled = isExplicitGraph
    ? compileExplicitGraph(doc)
    : compileLinearSteps(Array.isArray(doc.steps) ? doc.steps : []);

  const triggers = asStringArray(doc.triggers);

  return {
    name,
    description,
    filePath,
    source,
    format: isExplicitGraph ? "graph" : "linear",
    nodes: compiled.nodes,
    edges: compiled.edges,
    entryNodes: compiled.entryNodes,
    reducers: parseReducers(doc),
    budget: parseBudget(doc),
    limits: parseLimits(doc),
    triggers: triggers.length > 0 ? triggers : undefined,
  };
}
