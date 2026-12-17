import { runWithConcurrency } from "./concurrency.ts";
import {
  buildCompactSummary,
  formatHandoffBriefPrompt,
  saveGraphRef,
  type HandoffBrief,
  type SubagentDigest,
} from "./contract.ts";
import { extractJsonFromText, validateJsonSchema, type JsonSchemaLite } from "./schema.ts";

export interface DynamicFanoutSpec {
  tasks: HandoffBrief[];
  maxConcurrency?: number;
  maxTasks?: number;
  outputChannel?: string;
  profile?: string;
  readOnly?: boolean;
  outputSchema?: JsonSchemaLite;
}

export interface FanoutDagValidation {
  valid: boolean;
  errors: string[];
  /** 按 Kahn 拓扑排序切分出的执行波次（每波次内任务互无依赖可安全并发） */
  waves: HandoffBrief[][];
}

export const DEFAULT_MAX_FANOUT_TASKS = 12;

/**
 * 动态扇出任务 DAG 的确定性安全与拓扑门禁（Kahn 算法环检测 + 任务上限校验）。
 */
export function validateFanoutDag(
  tasks: HandoffBrief[],
  maxTasks = DEFAULT_MAX_FANOUT_TASKS,
): FanoutDagValidation {
  const errors: string[] = [];
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return { valid: false, errors: ["动态扇出任务列表不能为空"], waves: [] };
  }
  if (tasks.length > maxTasks) {
    errors.push(`动态扇出任务数 ${tasks.length} 超过安全上限 ${maxTasks}`);
  }

  const byId = new Map<string, HandoffBrief>();
  for (const t of tasks) {
    const id = t.taskId?.trim();
    if (!id) {
      errors.push("存在缺少 taskId 的扇出子任务");
      continue;
    }
    if (byId.has(id)) {
      errors.push(`存在重复的扇出 taskId: "${id}"`);
      continue;
    }
    if (!t.goal || !t.goal.trim()) {
      errors.push(`子任务 "${id}" 缺少 goal 描述`);
    }
    byId.set(id, { ...t, taskId: id });
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const id of byId.keys()) {
    inDegree.set(id, 0);
    dependents.set(id, []);
  }

  for (const [id, task] of byId.entries()) {
    for (const dep of task.dependsOn ?? []) {
      if (dep === id) {
        errors.push(`子任务 "${id}" 存在自环依赖`);
        continue;
      }
      if (!byId.has(dep)) {
        errors.push(`子任务 "${id}" 依赖不存在的任务 "${dep}"`);
        continue;
      }
      inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
      dependents.get(dep)!.push(id);
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors, waves: [] };
  }

  // Kahn 算法分层拓扑排序，检测有向环
  const waves: HandoffBrief[][] = [];
  let ready: string[] = [...byId.keys()].filter((id) => (inDegree.get(id) ?? 0) === 0);
  let visited = 0;

  while (ready.length > 0) {
    const currentWave = ready.map((id) => byId.get(id)!);
    waves.push(currentWave);
    visited += currentWave.length;

    const nextReady: string[] = [];
    for (const id of ready) {
      for (const nextId of dependents.get(id) ?? []) {
        const deg = (inDegree.get(nextId) ?? 1) - 1;
        inDegree.set(nextId, deg);
        if (deg === 0) nextReady.push(nextId);
      }
    }
    ready = nextReady;
  }

  if (visited !== byId.size) {
    const cycleNodes = [...byId.keys()].filter((id) => (inDegree.get(id) ?? 0) > 0);
    return {
      valid: false,
      errors: [`动态扇出 DAG 存在循环依赖（环检测拦截）: ${cycleNodes.join(", ")}`],
      waves: [],
    };
  }

  return { valid: true, errors: [], waves };
}

export interface FanoutTaskRunOutput {
  ok: boolean;
  output: string;
  steps?: number;
  usd?: number;
  durationMs?: number;
  citations?: string[];
}

export interface ExecuteFanoutOptions {
  cwd: string;
  runId: string;
  nodeId: string;
  tasks: HandoffBrief[];
  maxConcurrency: number;
  maxTasks?: number;
  defaultSchema?: JsonSchemaLite;
  signal?: AbortSignal;
  /** 每次子任务执行前的预算熔断检查，返回错误消息即中止后续任务 */
  checkBudget?: () => string | undefined;
  /** 实际执行单个子任务的回调（由 executors.ts 注入） */
  runTask: (
    brief: HandoffBrief,
    renderedPrompt: string,
    signal?: AbortSignal,
  ) => Promise<FanoutTaskRunOutput>;
}

export interface ExecuteFanoutResult {
  ok: boolean;
  digests: SubagentDigest[];
  errors: string[];
  usedStepsDelta: number;
  usedUsdDelta: number;
  abortedReason?: string;
}

/**
 * 按拓扑波次与并发上限执行动态扇出子任务，并统一落盘 Ref 与汇总 SubagentDigest[]。
 */
export async function executeFanoutTasks(
  opts: ExecuteFanoutOptions,
): Promise<ExecuteFanoutResult> {
  const validation = validateFanoutDag(opts.tasks, opts.maxTasks ?? DEFAULT_MAX_FANOUT_TASKS);
  if (!validation.valid) {
    return {
      ok: false,
      digests: [],
      errors: validation.errors,
      usedStepsDelta: 0,
      usedUsdDelta: 0,
    };
  }

  const digestsById = new Map<string, SubagentDigest>();
  const orderedDigests: SubagentDigest[] = [];
  const errors: string[] = [];
  let usedStepsDelta = 0;
  let usedUsdDelta = 0;
  let abortedReason: string | undefined;

  for (const wave of validation.waves) {
    if (opts.signal?.aborted) {
      abortedReason = String(opts.signal.reason ?? "aborted");
      errors.push(`动态扇出被中止: ${abortedReason}`);
      break;
    }
    const budgetErr = opts.checkBudget?.();
    if (budgetErr) {
      abortedReason = "budget_exceeded";
      errors.push(budgetErr);
      break;
    }

    const waveResults = await runWithConcurrency(
      wave,
      opts.maxConcurrency,
      async (brief): Promise<SubagentDigest> => {
        const upstreamDigests = (brief.dependsOn ?? [])
          .map((depId) => digestsById.get(depId))
          .filter((d): d is SubagentDigest => Boolean(d))
          .map((d) => ({ refId: d.refId, source: d.source, summary: d.summary }));

        const effectiveBrief: HandoffBrief = {
          ...brief,
          expectedSchema: brief.expectedSchema ?? opts.defaultSchema,
          upstreamDigests:
            upstreamDigests.length > 0
              ? [...(brief.upstreamDigests ?? []), ...upstreamDigests]
              : brief.upstreamDigests,
        };

        const renderedPrompt = formatHandoffBriefPrompt(effectiveBrief);
        const t0 = performance.now();
        const runRes = await opts.runTask(effectiveBrief, renderedPrompt, opts.signal);
        const durationMs = runRes.durationMs ?? Math.round(performance.now() - t0);

        let structuredData: Record<string, unknown> | undefined;
        let schemaValid: boolean | undefined;
        let schemaErrors: string[] | undefined;
        let ok = runRes.ok;

        if (effectiveBrief.expectedSchema && ok) {
          const parsed = extractJsonFromText(runRes.output);
          if (!parsed.ok) {
            schemaValid = false;
            schemaErrors = [parsed.error];
            ok = false;
          } else {
            const v = validateJsonSchema(parsed.value, effectiveBrief.expectedSchema);
            schemaValid = v.valid;
            if (!v.valid) {
              schemaErrors = v.errors;
              ok = false;
            } else if (typeof parsed.value === "object" && parsed.value !== null && !Array.isArray(parsed.value)) {
              structuredData = parsed.value as Record<string, unknown>;
            } else {
              structuredData = { value: parsed.value };
            }
          }
        }

        const source = `${opts.nodeId}:${brief.taskId}`;
        const summary = buildCompactSummary(
          schemaErrors && schemaErrors.length > 0
            ? `Schema 校验失败: ${schemaErrors.join("; ")}`
            : runRes.output || "(无输出)",
        );
        const refId = saveGraphRef(opts.cwd, opts.runId, {
          source,
          ok,
          summary,
          fullOutput: runRes.output,
          structuredData,
          schemaValid,
          schemaErrors,
          metadata: {
            taskId: brief.taskId,
            profile: brief.profile,
            readOnly: brief.readOnly ?? true,
            durationMs,
          },
        });

        return {
          refId,
          source,
          ok,
          summary,
          structuredData,
          schemaValid,
          citations: runRes.citations,
          usage: {
            steps: runRes.steps ?? 1,
            usd: runRes.usd ?? 0,
            durationMs,
          },
        };
      },
      opts.signal,
    );

    for (const digest of waveResults) {
      if (!digest) continue;
      const taskId = digest.source.slice(opts.nodeId.length + 1);
      digestsById.set(taskId, digest);
      orderedDigests.push(digest);
      usedStepsDelta += digest.usage?.steps ?? 1;
      usedUsdDelta += digest.usage?.usd ?? 0;
      if (!digest.ok) {
        errors.push(`[${digest.source}] ${digest.summary}`);
      }
    }
  }

  return {
    ok: !abortedReason && errors.length === 0 && orderedDigests.length === opts.tasks.length,
    digests: orderedDigests,
    errors,
    usedStepsDelta,
    usedUsdDelta,
    abortedReason,
  };
}
