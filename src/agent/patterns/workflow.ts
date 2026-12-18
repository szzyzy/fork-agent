import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseYaml, type YamlValue } from "../../config/yaml.ts";
import { getBuiltinAssetsRoot } from "../../embedded-assets.ts";
import {
  getActiveSnapshotManager,
  type SnapshotManager,
} from "../../snapshot/manager.ts";
import {
  compileWorkflowYaml,
  createDefaultGraphFnRegistry,
  createDefaultReducerRegistry,
  createGraphNodeExecutor,
  createInitialGraphState,
  evaluateGraphCondition,
  getDefaultGraphsDir,
  GraphCheckpointStore,
  interpolateGraphTemplate,
  runGraphEngine,
  type GraphCheckpointRecord,
  type GraphDef,
  type GraphRunSummary,
  type GraphState,
  type GraphStepResult,
} from "../graph/index.ts";
import type { AgentPattern, PatternEvent, PatternRunContext } from "./types.ts";

export interface WorkflowStepDef {
  id: string;
  type: "tool" | "shell" | "llm" | "gate" | "parallel" | "fn" | "loop" | "fanout" | "verify" | "human";
  when?: string;
  tool?: string;
  args?: Record<string, YamlValue>;
  command?: string;
  prompt?: string;
  model?: "brain" | "fast" | string;
  steps?: WorkflowStepDef[];
  retry?: number;
  retryDelayMs?: number;
  continueOnError?: boolean;
  timeoutMs?: number;
}

export interface WorkflowDef {
  name: string;
  description: string;
  filePath: string;
  source: "project" | "builtin";
  steps: WorkflowStepDef[];
  /** 统一编译后的 Graph 状态机定义（旧版线性 steps[] 与新版 nodes/edges 同构） */
  graph: GraphDef;
}

export type WorkflowStepResult = GraphStepResult;

export interface WorkflowTemplateVars {
  input: string;
  cwd: string;
  steps: Record<string, WorkflowStepResult>;
  customVars?: Record<string, string>;
}

function asObj(v: YamlValue | undefined): Record<string, YamlValue> | undefined {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, YamlValue>)
    : undefined;
}

function varsToCompatState(vars: WorkflowTemplateVars): GraphState {
  const state = createInitialGraphState({
    input: vars.input,
    cwd: vars.cwd,
    customVars: vars.customVars,
  });
  state.steps = vars.steps;
  return state;
}

/**
 * 纯函数：向后兼容模板插值（委托至 Graph 统一表达式引擎）
 */
export function interpolateTemplate(
  template: string,
  vars: WorkflowTemplateVars,
): string {
  return interpolateGraphTemplate(template, varsToCompatState(vars));
}

/**
 * 纯函数：向后兼容条件求值器（委托至 Graph 统一表达式引擎）
 */
export function evaluateCondition(
  expr: string,
  vars: WorkflowTemplateVars,
): boolean {
  return evaluateGraphCondition(expr, varsToCompatState(vars));
}

function parseLegacyStepList(rawSteps: YamlValue[]): WorkflowStepDef[] {
  const steps: WorkflowStepDef[] = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const obj = asObj(rawSteps[i]);
    if (!obj) continue;
    const rawType = typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "";
    const hasSubSteps = Array.isArray(obj.steps) && obj.steps.length > 0;
    const type: WorkflowStepDef["type"] =
      rawType === "tool" ||
      rawType === "shell" ||
      rawType === "llm" ||
      rawType === "gate" ||
      rawType === "parallel" ||
      rawType === "fn" ||
      rawType === "loop" ||
      rawType === "verify" ||
      rawType === "human"
        ? rawType
        : hasSubSteps
          ? "parallel"
          : obj.command
            ? "shell"
            : obj.tool
              ? "tool"
              : "llm";
    const id =
      typeof obj.id === "string" && obj.id.trim()
        ? obj.id.trim()
        : `step_${i + 1}`;
    const retryVal =
      typeof obj.retry === "number" && Number.isInteger(obj.retry) && obj.retry > 0
        ? Math.min(5, obj.retry)
        : undefined;
    const retryDelayVal =
      typeof obj.retry_delay_ms === "number" && obj.retry_delay_ms >= 0
        ? obj.retry_delay_ms
        : typeof obj.retryDelayMs === "number" && obj.retryDelayMs >= 0
          ? obj.retryDelayMs
          : undefined;
    steps.push({
      id,
      type,
      when: typeof obj.when === "string" ? obj.when : undefined,
      tool: typeof obj.tool === "string" ? obj.tool.trim() : undefined,
      args: asObj(obj.args),
      command: typeof obj.command === "string" ? obj.command : undefined,
      prompt: typeof obj.prompt === "string" ? obj.prompt : undefined,
      model: typeof obj.model === "string" ? obj.model.trim() : undefined,
      steps: hasSubSteps ? parseLegacyStepList(obj.steps as YamlValue[]) : undefined,
      retry: retryVal,
      retryDelayMs: retryDelayVal,
      continueOnError: obj.continue_on_error === true || obj.continueOnError === true,
      timeoutMs: typeof obj.timeout_ms === "number" ? obj.timeout_ms : undefined,
    });
  }
  return steps;
}

/**
 * 解析单个 YAML Workflow / Graph 定义文件（同时兼容旧版 `steps[]` 与新版 `nodes[]/edges[]`）
 */
export function loadWorkflowFile(
  filePath: string,
  source: "project" | "builtin" = "project",
): WorkflowDef {
  const raw = readFileSync(filePath, "utf-8");
  const doc = parseYaml(raw);
  const graph = compileWorkflowYaml(raw, filePath, source);
  const rawSteps = Array.isArray(doc.steps) ? doc.steps : [];
  const steps: WorkflowStepDef[] =
    rawSteps.length > 0
      ? parseLegacyStepList(rawSteps)
      : graph.nodes.map((n) => ({
          id: n.id,
          type: n.kind,
          when: n.when,
          tool: n.tool,
          args: n.args,
          command: n.command,
          prompt: n.prompt,
          model: n.model,
          retry: n.retry,
          retryDelayMs: n.retryDelayMs,
          continueOnError: n.continueOnError,
          timeoutMs: n.timeoutMs,
        }));

  return {
    name: graph.name || basename(filePath).replace(/\.ya?ml$/i, ""),
    description: graph.description,
    filePath,
    source,
    steps,
    graph,
  };
}

const READONLY_TOOL_NAMES = new Set([
  "read",
  "batch_read",
  "grep",
  "glob",
  "code_outline",
  "find_symbol",
  "find_references",
  "lsp_definition",
  "lsp_references",
  "lsp_hover",
  "lsp_diagnostics",
]);

/**
 * 判断工作流是否全节点纯只读无写副作用（用于 /goal 内部按写能力分级放行与提示标签）
 */
export function isWorkflowReadOnly(wf: WorkflowDef): boolean {
  for (const node of wf.graph.nodes) {
    if (node.mutates === true) return false;
    if (node.kind === "loop" && node.mutates !== false) return false;
    if (
      node.kind === "tool" &&
      node.tool &&
      !READONLY_TOOL_NAMES.has(node.tool)
    ) {
      return false;
    }
  }
  return true;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 声明式触发匹配（零硬编码）：按已发现工作流的 `name`（词边界）或自声明 `triggers`（子串）匹配用户输入
 */
export function matchWorkflowTrigger(
  userQuery: string,
  cwd: string,
): WorkflowDef | undefined {
  const q = userQuery.trim().toLowerCase();
  if (!q) return undefined;
  const workflows = discoverWorkflows(cwd);
  for (const wf of workflows) {
    const nameLower = wf.name.toLowerCase();
    if (
      nameLower.length >= 3 &&
      new RegExp(`(?:^|[\\s/'"\`.,:;!?()\\[\\]])${escapeRegExp(nameLower)}(?:$|[\\s/'"\`.,:;!?()\\[\\]])`, "i").test(q)
    ) {
      return wf;
    }
    for (const trig of wf.graph.triggers ?? []) {
      const t = trig.trim().toLowerCase();
      if (t && q.includes(t)) return wf;
    }
  }
  return undefined;
}

/**
 * 自动发现项目 `.forkagent/workflows/*.yml` 与内置 `workflows/*.yml`（同名项目优先）
 */
export function discoverWorkflows(cwd: string): WorkflowDef[] {
  const byName = new Map<string, WorkflowDef>();
  const dirs: Array<{ dir: string; source: "builtin" | "project" }> = [
    { dir: join(getBuiltinAssetsRoot(), "workflows"), source: "builtin" },
    { dir: join(cwd, "workflows"), source: "project" },
    { dir: join(cwd, ".forkagent", "workflows"), source: "project" },
  ];

  for (const { dir, source } of dirs) {
    if (!existsSync(dir)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of entries.sort()) {
      if (!/\.ya?ml$/i.test(file)) continue;
      const fullPath = join(dir, file);
      try {
        const wf = loadWorkflowFile(fullPath, source);
        if (wf.graph.nodes.length > 0) {
          byName.set(wf.name, wf);
        }
      } catch {
        // 忽略非法 YAML
      }
    }
  }
  return Array.from(byName.values());
}

function parseWorkflowInvocation(rawSpec: string): {
  wfName: string;
  wfInput: string;
  customVars: Record<string, string>;
} {
  const trimmed = rawSpec.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as {
        name?: string;
        vars?: Record<string, string>;
      };
      if (typeof parsed.name === "string") {
        const inner = parsed.name.trim();
        const sp = inner.indexOf(" ");
        return {
          wfName: (sp === -1 ? inner : inner.slice(0, sp)).trim(),
          wfInput: (sp === -1 ? "" : inner.slice(sp + 1)).trim(),
          customVars: parsed.vars ?? {},
        };
      }
    } catch {
      // 回退纯文本解析
    }
  }
  const firstSpace = trimmed.indexOf(" ");
  return {
    wfName: (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)).trim(),
    wfInput: (firstSpace === -1 ? "" : trimmed.slice(firstSpace + 1)).trim(),
    customVars: {},
  };
}

function parseFlagValue(text: string, flag: string): { value?: string; rest: string } {
  const re = new RegExp(
    `(?:^|\\s)${flag}(?:=|\\s+)(?:"([^"]*)"|'([^']*)'|(\\S+))`,
  );
  const m = text.match(re);
  if (!m) return { rest: text };
  const value = m[1] ?? m[2] ?? m[3] ?? "";
  const rest = text.replace(m[0], " ").trim();
  return { value, rest };
}

function resolveWorkflowByName(
  wfName: string,
  cwd: string,
  workflows: WorkflowDef[],
): WorkflowDef | undefined {
  const found = workflows.find((w) => w.name === wfName);
  if (found) return found;
  if (!wfName) return undefined;
  const directPath = resolve(cwd, wfName);
  if (existsSync(directPath) && statSync(directPath).isFile()) {
    return loadWorkflowFile(directPath, "project");
  }
  return undefined;
}

function formatSummaryReport(
  wf: WorkflowDef,
  summary: GraphRunSummary,
): string {
  const lines: string[] = [
    `### Workflow \`${wf.name}\` 执行报告 (${summary.status} · run=${summary.runId})`,
  ];
  const displayNodes =
    wf.graph.format === "linear"
      ? wf.steps.map((s) => ({ id: s.id, labelType: s.type }))
      : wf.graph.nodes.map((n) => ({
          id: n.id,
          labelType: n.parallelChildrenIds ? "parallel" : n.kind,
        }));

  for (const item of displayNodes) {
    const res = summary.state.steps[item.id];
    if (!res) continue;
    if (res.skipped) {
      lines.push(`- ⏭ **${item.id}** (${item.labelType}): 已跳过`);
    } else {
      lines.push(
        `- ${res.ok ? "✓" : "✗"} **${item.id}** (${item.labelType}): ${res.ok ? "成功" : "失败"}`,
      );
    }
  }
  if (summary.lastCheckpointId) {
    lines.push(
      `\n> Checkpoint: \`${summary.lastCheckpointId}\`（可用 \`/pattern workflow inspect ${summary.runId}\` 查看或 \`resume\` / \`fork\`）`,
    );
  }
  return lines.join("\n");
}

function buildFinalWorkflowOutput(
  wf: WorkflowDef,
  summary: GraphRunSummary,
): { text: string; alreadyStreamed: boolean } {
  const lastNode = wf.graph.nodes[wf.graph.nodes.length - 1];
  const lastRes = lastNode ? summary.state.steps[lastNode.id] : undefined;
  const hasLlmFinal =
    summary.status === "completed" &&
    lastNode?.kind === "llm" &&
    Boolean(lastRes?.output);
  if (hasLlmFinal && lastRes) {
    return { text: lastRes.output, alreadyStreamed: true };
  }
  return { text: formatSummaryReport(wf, summary), alreadyStreamed: false };
}

function formatRunsList(store: GraphCheckpointStore): string {
  const runs = store.listRuns(20);
  if (runs.length === 0) {
    return "暂无 Graph/Workflow 检查点记录（运行任意工作流后将自动落盘至 `~/.forkagent/projects/<id>/graphs/`）。";
  }
  const lines = [
    `最近 Graph/Workflow 运行记录 (${runs.length}):`,
    ...runs.map(
      (r) =>
        `- **${r.runId}** [${r.graphName}] · 状态: \`${r.status}\` · 检查点: ${r.checkpointCount} (最新 \`${r.lastCheckpointId}\`)${r.hasWorkspaceSnapshot ? " · 含磁盘快照" : ""}`,
    ),
    `\n用法: \`/pattern workflow inspect <runId>\` · \`/pattern workflow resume <runId>\` · \`/pattern workflow fork <runId> <checkpointId>\``,
  ];
  return lines.join("\n");
}

function formatRunInspection(
  store: GraphCheckpointStore,
  runId: string,
): string {
  const records = store.loadRun(runId);
  if (records.length === 0) {
    return `未找到运行记录 \`${runId}\`。可用 \`/pattern workflow runs\` 查看最近运行列表。`;
  }
  const latest = records[records.length - 1]!;
  const lines = [
    `### Graph Run \`${latest.runId}\` (${latest.graphName})`,
    `- 状态: \`${latest.status}\` · 检查点数: ${records.length}`,
    `- 步数预算: ${latest.state.budget.usedSteps}/${latest.state.budget.maxSteps} · 证据: ${latest.state.evidence.length} · 产物: ${latest.state.artifacts.length} · 错误: ${latest.state.errors.length}`,
    `- 待执行节点: ${latest.nextReadyNodes.length > 0 ? latest.nextReadyNodes.join(", ") : "(无)"}`,
    ...(latest.state.human.pendingNodeId
      ? [`- 等待人工介入 [${latest.state.human.pendingNodeId}]: ${latest.state.human.question ?? ""}`]
      : []),
    `\n检查点时间线:`,
    ...records.map(
      (r, idx) =>
        `  ${idx + 1}. \`${r.checkpointId}\` (${r.status}) 完成=[${r.completedNodeIds.join(",")}] 下一步=[${r.nextReadyNodes.join(",")}]${r.workspaceSnapshotId ? ` snap=${r.workspaceSnapshotId}` : ""}`,
    ),
  ];
  return lines.join("\n");
}

async function restoreSnapshotIfRequested(
  cp: GraphCheckpointRecord,
  restoreFlag: boolean,
  snapshotManager: SnapshotManager | null,
): Promise<string | undefined> {
  if (!restoreFlag || !cp.workspaceSnapshotId || !snapshotManager) return undefined;
  const res = await snapshotManager.restore(cp.workspaceSnapshotId);
  return `已同步恢复工作区快照 ${cp.workspaceSnapshotId}（还原 ${res.restored} 个文件，删除 ${res.deleted} 个文件）`;
}

/**
 * Workflow / Graph Engineering（确定性编排与状态机引擎）执行范式：
 * - 100% 兼容旧版线性 `steps[]` YAML，并原生支持新版 `nodes/edges` DAG、局部 Loop、Verify、Human、Reducer 与 Checkpoint；
 * - 支持 `runs` / `inspect` / `resume` / `fork` 检查点时间旅行与人工介入恢复。
 */
export const workflowPattern: AgentPattern = {
  name: "workflow",
  label: "Workflow",
  icon: "⇢",
  description:
    "Graph 状态机与确定性流水线（DAG / Loop / Verify / Human / Reducer / Checkpoint 续跑与分叉）",
  source: "builtin",
  async *run(ctx: PatternRunContext): AsyncGenerator<PatternEvent> {
    const lastUser =
      [...ctx.messages].reverse().find((m) => m.role === "user")?.content.trim() ?? "";
    const rawSpec = (ctx.patternArgs?.trim() || lastUser).trim();
    const { wfName, wfInput, customVars } = parseWorkflowInvocation(rawSpec);

    const store = new GraphCheckpointStore(
      ctx.graphsDir ?? getDefaultGraphsDir(ctx.cwd),
    );
    const snapshotManager =
      ctx.snapshotManager !== undefined
        ? ctx.snapshotManager
        : getActiveSnapshotManager();

    // 1. 检查点管理子命令：runs / inspect
    if (wfName === "runs") {
      const msg = formatRunsList(store);
      yield { type: "text_delta", text: `${msg}\n` };
      ctx.messages.push({ role: "assistant", content: msg });
      yield { type: "done", steps: 0, finishReason: "stop", hitMaxSteps: false };
      return;
    }

    if (wfName === "inspect") {
      const targetRunId = wfInput.split(/\s+/)[0]?.trim() ?? "";
      const msg = targetRunId
        ? formatRunInspection(store, targetRunId)
        : "用法: `/pattern workflow inspect <runId>`";
      yield { type: "text_delta", text: `${msg}\n` };
      ctx.messages.push({ role: "assistant", content: msg });
      yield { type: "done", steps: 0, finishReason: "stop", hitMaxSteps: false };
      return;
    }

    // 2. 断点续跑 / 分叉重跑：resume <runId> | fork <runId> <checkpointId>
    const isResume = wfName === "resume";
    const isFork = wfName === "fork";
    const workflows = discoverWorkflows(ctx.cwd);

    let wf: WorkflowDef | undefined;
    let initialState: GraphState;
    let runId: string | undefined;
    let resumeFrom:
      | {
          parentCheckpointId: string;
          completedNodeIds: string[];
          nextReadyNodes: string[];
          idempotencyLog?: GraphCheckpointRecord["idempotencyLog"];
          sagaStack?: GraphCheckpointRecord["sagaStack"];
          waveIndex?: number;
        }
      | undefined;

    if (isResume || isFork) {
      const choiceParsed = parseFlagValue(wfInput, "--choice");
      const noteParsed = parseFlagValue(choiceParsed.rest, "--note");
      const restoreSnap = noteParsed.rest.includes("--restore-snapshot");
      const positional = noteParsed.rest
        .replace(/--restore-snapshot/g, "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const targetRunId = positional[0];
      const targetCpId = isFork ? positional[1] : undefined;

      if (!targetRunId || (isFork && !targetCpId)) {
        const usage = isFork
          ? "用法: `/pattern workflow fork <runId> <checkpointId> [--restore-snapshot] [--choice \"...\"]`"
          : "用法: `/pattern workflow resume <runId> [--choice \"...\"] [--note \"...\"]`";
        yield { type: "text_delta", text: `${usage}\n` };
        ctx.messages.push({ role: "assistant", content: usage });
        yield { type: "done", steps: 0, finishReason: "stop", hitMaxSteps: false };
        return;
      }

      const cp = targetCpId
        ? store.getCheckpoint(targetRunId, targetCpId)
        : store.getLatestCheckpoint(targetRunId);
      if (!cp) {
        const msg = `未找到指定检查点（run=${targetRunId}${targetCpId ? `, cp=${targetCpId}` : ""}）。`;
        yield { type: "text_delta", text: `${msg}\n` };
        ctx.messages.push({ role: "assistant", content: msg });
        yield { type: "done", steps: 0, finishReason: "stop", hitMaxSteps: false };
        return;
      }

      wf =
        resolveWorkflowByName(cp.graphName, ctx.cwd, workflows) ??
        (cp.graphFilePath && existsSync(cp.graphFilePath)
          ? loadWorkflowFile(cp.graphFilePath, "project")
          : undefined);
      if (!wf) {
        const msg = `检查点对应的工作流 \`${cp.graphName}\` 已不存在，无法恢复。`;
        yield { type: "text_delta", text: `${msg}\n` };
        ctx.messages.push({ role: "assistant", content: msg });
        yield { type: "done", steps: 0, finishReason: "stop", hitMaxSteps: false };
        return;
      }

      const snapNote = await restoreSnapshotIfRequested(cp, restoreSnap, snapshotManager);
      if (snapNote) {
        yield {
          type: "pattern_phase",
          pattern: "workflow",
          phase: "↺ 工作区快照已回溯",
          detail: snapNote,
        };
      }

      initialState = structuredClone(cp.state);
      if (choiceParsed.value !== undefined) {
        initialState.human.choice = choiceParsed.value;
        initialState.human.approved = choiceParsed.value !== "rejected";
      }
      if (noteParsed.value !== undefined) {
        initialState.human.note = noteParsed.value;
      }
      // fork 生成新 runId，resume 延续原 runId
      runId = isFork ? undefined : cp.runId;
      resumeFrom = {
        parentCheckpointId: cp.checkpointId,
        completedNodeIds: cp.completedNodeIds,
        nextReadyNodes: cp.nextReadyNodes,
        idempotencyLog: cp.idempotencyLog,
        sagaStack: cp.sagaStack,
        waveIndex: cp.waveIndex,
      };
      yield {
        type: "pattern_phase",
        pattern: "workflow",
        phase: `${isFork ? "⑂ 分叉重跑" : "▶ 恢复运行"} [${wf.name}]`,
        detail: `起点检查点 ${cp.checkpointId} · 待执行: ${cp.nextReadyNodes.join(", ") || "(无)"}`,
      };
    } else {
      wf = resolveWorkflowByName(wfName, ctx.cwd, workflows);
      if (!wf) {
        const available =
          workflows.length > 0
            ? workflows
                .map(
                  (w) =>
                    `- **${w.name}** (${w.source}, ${w.graph.format}): ${w.description}`,
                )
                .join("\n")
            : "（尚未发现任何工作流，可在 `.forkagent/workflows/<name>.yml` 创建）";
        const msg =
          (wfName && wfName !== "list"
            ? `未找到名为 \`${wfName}\` 的工作流。\n\n`
            : "") +
          `可用工作流（用法: \`/pattern workflow <名称> [输入参数]\` · 历史: \`runs\` / \`inspect\` / \`resume\` / \`fork\`）：\n${available}`;
        yield { type: "text_delta", text: msg };
        ctx.messages.push({ role: "assistant", content: msg });
        yield { type: "done", steps: 0, finishReason: "stop", hitMaxSteps: false };
        return;
      }

      initialState = createInitialGraphState({
        input: wfInput,
        cwd: ctx.cwd,
        customVars,
        maxSteps: wf.graph.budget?.maxSteps ?? ctx.maxSteps ?? 50,
        usdLimit: wf.graph.budget?.usdLimit,
        nodes: wf.graph.nodes,
      });

      yield {
        type: "pattern_phase",
        pattern: "workflow",
        phase: `启动${wf.graph.format === "graph" ? " Graph 状态机" : "确定性工作流"} [${wf.name}]`,
        detail: `${wf.graph.nodes.length} 个节点 · ${wf.description}`,
      };
    }

    const fns = createDefaultGraphFnRegistry();
    const reducers = createDefaultReducerRegistry();
    const executeNode = createGraphNodeExecutor({
      patternCtx: ctx,
      fns,
      interaction: ctx.interaction,
    });

    const gen = runGraphEngine({
      graph: wf.graph,
      initialState,
      executeNode,
      reducers,
      fns,
      signal: ctx.signal,
      runId,
      resumeFrom,
      checkpointHook: store.createEngineHook(snapshotManager),
    });

    let summary: GraphRunSummary;
    while (true) {
      const next = await gen.next();
      if (next.done) {
        summary = next.value;
        break;
      }
      yield next.value;
    }

    const finalOut = buildFinalWorkflowOutput(wf, summary);
    if (!finalOut.alreadyStreamed) {
      yield { type: "text_delta", text: `${finalOut.text}\n` };
    }
    ctx.messages.push({ role: "assistant", content: finalOut.text });

    const finishReason =
      summary.status === "aborted"
        ? "aborted"
        : summary.status === "failed"
          ? "workflow_failed"
          : summary.status === "paused_for_human"
            ? "paused_for_human"
            : "stop";

    yield {
      type: "done",
      steps: summary.executedNodes,
      finishReason,
      hitMaxSteps: false,
    };
  },
};
