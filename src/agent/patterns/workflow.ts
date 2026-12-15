import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseYaml, type YamlValue } from "../../config/yaml.ts";
import { getBuiltinAssetsRoot } from "../../embedded-assets.ts";
import { completeText } from "../../llm/complete.ts";
import { resolveHealthyFastModel } from "../../llm/health.ts";
import type { ToolCall } from "../../llm/types.ts";
import { runShellCommand } from "../../tools/shell-exec.ts";
import type { AgentPattern, PatternEvent, PatternRunContext } from "./types.ts";

export interface WorkflowStepDef {
  id: string;
  type: "tool" | "shell" | "llm" | "gate" | "parallel";
  /** 可选执行条件，如 "{{steps.tests.ok}} == true" 或 "{{steps.status.output}} contains src/" */
  when?: string;
  /** type=tool 时必填：内置或 MCP 工具名 */
  tool?: string;
  /** type=tool 时的确定性入参对象（支持 {{var}} 模板替换） */
  args?: Record<string, YamlValue>;
  /** type=shell 时的命令 */
  command?: string;
  /** type=llm 时的提示词模板 */
  prompt?: string;
  /** type=llm 时指定 "fast" 使用小脑模型，默认大脑模型 */
  model?: "brain" | "fast" | string;
  /** type=parallel 时的并发子步骤 */
  steps?: WorkflowStepDef[];
  /** 失败后的自动重试次数（默认 0，不含首次执行） */
  retry?: number;
  /** 重试间隔毫秒数（默认 300） */
  retryDelayMs?: number;
  /** 失败时是否继续后续节点（默认 false，遇到失败立即中止） */
  continueOnError?: boolean;
  /** shell 节点超时毫秒数（默认 60000） */
  timeoutMs?: number;
}

export interface WorkflowDef {
  name: string;
  description: string;
  filePath: string;
  source: "project" | "builtin";
  steps: WorkflowStepDef[];
}

export interface WorkflowStepResult {
  id: string;
  ok: boolean;
  output: string;
  skipped?: boolean;
}

function asObj(v: YamlValue | undefined): Record<string, YamlValue> | undefined {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, YamlValue>)
    : undefined;
}

export interface WorkflowTemplateVars {
  input: string;
  cwd: string;
  steps: Record<string, WorkflowStepResult>;
  customVars?: Record<string, string>;
}

/**
 * 纯函数：支持 `{{input}}`、`{{cwd}}`、`{{vars.<key>}}`、`{{steps.<id>.output}}`、`{{steps.<id>.ok}}` 模板插值
 */
export function interpolateTemplate(
  template: string,
  vars: WorkflowTemplateVars,
): string {
  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_full, rawExpr: string) => {
    const pipeIdx = rawExpr.indexOf("|");
    const expr = (pipeIdx === -1 ? rawExpr : rawExpr.slice(0, pipeIdx)).trim();
    const fallback = pipeIdx === -1 ? "" : rawExpr.slice(pipeIdx + 1).trim();

    let resolved = "";
    if (expr === "input") {
      resolved = vars.input || vars.customVars?.input || "";
    } else if (expr === "cwd") {
      resolved = vars.cwd;
    } else {
      const parts = expr.split(".");
      if (parts[0] === "vars" && parts.length >= 2) {
        resolved = vars.customVars?.[parts.slice(1).join(".")] ?? "";
      } else if (parts[0] === "steps" && parts.length >= 3) {
        const stepRes = vars.steps[parts[1]!];
        if (stepRes) {
          const field = parts[2]!;
          if (field === "output") resolved = stepRes.output;
          else if (field === "ok") resolved = String(stepRes.ok);
          else if (field === "skipped") resolved = String(Boolean(stepRes.skipped));
        }
      }
    }
    return resolved || fallback;
  });
}

function interpolateArgs(
  value: YamlValue,
  vars: WorkflowTemplateVars,
): unknown {
  if (typeof value === "string") return interpolateTemplate(value, vars);
  if (Array.isArray(value)) return value.map((item) => interpolateArgs(item, vars));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = interpolateArgs(v, vars);
    }
    return out;
  }
  return value;
}

/**
 * 纯函数：零依赖安全条件求值器（支持 `==`, `!=`, `contains`, `!contains` 与布尔真值）
 */
export function evaluateCondition(
  expr: string,
  vars: WorkflowTemplateVars,
): boolean {
  const rendered = interpolateTemplate(expr, vars).trim();
  const eq = rendered.match(/^([\s\S]*?)\s*==\s*([\s\S]*)$/);
  if (eq) return eq[1]!.trim() === eq[2]!.trim();
  const neq = rendered.match(/^([\s\S]*?)\s*!=\s*([\s\S]*)$/);
  if (neq) return neq[1]!.trim() !== neq[2]!.trim();
  const notContains = rendered.match(/^([\s\S]*?)\s+!contains\s+([\s\S]*)$/);
  if (notContains) return !notContains[1]!.includes(notContains[2]!.trim());
  const contains = rendered.match(/^([\s\S]*?)\s+contains\s+([\s\S]*)$/);
  if (contains) return contains[1]!.includes(contains[2]!.trim());
  return (
    rendered.length > 0 &&
    rendered.toLowerCase() !== "false" &&
    rendered !== "0"
  );
}

function parseStepList(rawSteps: YamlValue[]): WorkflowStepDef[] {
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
      rawType === "parallel"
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
      steps: hasSubSteps ? parseStepList(obj.steps as YamlValue[]) : undefined,
      retry: retryVal,
      retryDelayMs: retryDelayVal,
      continueOnError: obj.continue_on_error === true || obj.continueOnError === true,
      timeoutMs: typeof obj.timeout_ms === "number" ? obj.timeout_ms : undefined,
    });
  }
  return steps;
}

/**
 * 解析单个 YAML Workflow 定义文件
 */
export function loadWorkflowFile(
  filePath: string,
  source: "project" | "builtin" = "project",
): WorkflowDef {
  const raw = readFileSync(filePath, "utf-8");
  const doc = parseYaml(raw);
  const name =
    typeof doc.name === "string" && doc.name.trim()
      ? doc.name.trim()
      : basename(filePath).replace(/\.ya?ml$/i, "");
  const description =
    typeof doc.description === "string" && doc.description.trim()
      ? doc.description.trim()
      : `确定性工作流 (${basename(filePath)})`;

  const rawSteps = Array.isArray(doc.steps) ? doc.steps : [];
  const steps = parseStepList(rawSteps);

  return { name, description, filePath, source, steps };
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
        if (wf.steps.length > 0) {
          byName.set(wf.name, wf);
        }
      } catch {
        // 忽略非法 YAML
      }
    }
  }
  return Array.from(byName.values());
}

async function runShellNode(
  command: string,
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = 60_000,
): Promise<{ ok: boolean; output: string }> {
  const execRes = await runShellCommand(command, {
    cwd,
    timeoutMs,
    signal,
  });
  const combined = [execRes.stdout.trim(), execRes.stderr.trim()].filter(Boolean).join("\n");
  const clipped =
    combined.length > 4000
      ? `${combined.slice(0, 1800)}\n...[已截断]...\n${combined.slice(-1800)}`
      : combined || "(无输出)";
  return {
    ok: !execRes.timedOut && !execRes.aborted && execRes.exitCode === 0,
    output: execRes.timedOut
      ? `[超时 ${timeoutMs}ms]\n${clipped}`
      : execRes.aborted
        ? `[已中止]\n${clipped}`
        : clipped,
  };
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

interface AtomicStepOutcome {
  result: WorkflowStepResult;
  events: PatternEvent[];
}

async function runAtomicStepOnce(
  node: WorkflowStepDef,
  idx: number,
  vars: WorkflowTemplateVars,
  ctx: PatternRunContext,
): Promise<AtomicStepOutcome> {
  const events: PatternEvent[] = [];

  if (node.type === "tool") {
    if (!node.tool) {
      return {
        result: { id: node.id, ok: false, output: "缺少 tool 字段" },
        events,
      };
    }
    const renderedArgs = node.args ? interpolateArgs(node.args, vars) : {};
    const call: ToolCall = {
      id: `wf_${node.id}_${idx}`,
      name: node.tool,
      arguments: JSON.stringify(renderedArgs),
    };
    events.push({ type: "tool_call_start", call });
    const t0 = performance.now();
    const res = await ctx.tools.execute(call.name, call.arguments, {
      cwd: ctx.cwd,
      signal: ctx.signal,
    });
    const durationMs = Math.round(performance.now() - t0);
    events.push({ type: "tool_call_end", call, result: res, durationMs });
    return {
      result: { id: node.id, ok: !res.isError, output: res.output },
      events,
    };
  }

  if (node.type === "shell") {
    const cmd = interpolateTemplate(node.command ?? "", vars);
    const call: ToolCall = {
      id: `wf_${node.id}_${idx}`,
      name: "workflow:shell",
      arguments: JSON.stringify({ command: cmd }),
    };
    events.push({ type: "tool_call_start", call });
    const t0 = performance.now();
    const res = await runShellNode(cmd, ctx.cwd, ctx.signal, node.timeoutMs);
    const durationMs = Math.round(performance.now() - t0);
    events.push({
      type: "tool_call_end",
      call,
      result: { output: res.output, isError: !res.ok },
      durationMs,
    });
    return {
      result: { id: node.id, ok: res.ok, output: res.output },
      events,
    };
  }

  if (node.type === "gate") {
    const passed = node.prompt ? evaluateCondition(node.prompt, vars) : true;
    return {
      result: {
        id: node.id,
        ok: passed,
        output: passed ? "门禁通过" : `门禁未通过: ${node.prompt ?? ""}`,
      },
      events,
    };
  }

  // llm：捕获瞬态异常转为失败结果，确保 retry / continueOnError / parallel 兄弟隔离均生效
  const renderedPrompt = interpolateTemplate(node.prompt ?? "", vars);
  const targetModel =
    node.model === "fast"
      ? resolveHealthyFastModel(ctx.client, ctx.fastModel, ctx.model)
      : node.model && node.model !== "brain"
        ? node.model
        : ctx.model;
  try {
    const llmRes = await completeText({
      client: ctx.client,
      model: targetModel,
      prompt: renderedPrompt,
      temperature: 0.2,
      signal: ctx.signal,
    });
    if (llmRes.usage) events.push({ type: "usage", usage: llmRes.usage });
    events.push({ type: "text_delta", text: `${llmRes.text}\n` });
    return {
      result: { id: node.id, ok: true, output: llmRes.text },
      events,
    };
  } catch (err) {
    if (ctx.signal?.aborted) {
      return {
        result: { id: node.id, ok: false, output: "[已中止] LLM 节点被用户中断" },
        events,
      };
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      result: { id: node.id, ok: false, output: `LLM 节点失败: ${errMsg}` },
      events,
    };
  }
}

async function runAtomicStepWithRetry(
  node: WorkflowStepDef,
  idx: number,
  vars: WorkflowTemplateVars,
  ctx: PatternRunContext,
): Promise<AtomicStepOutcome> {
  const maxAttempts = 1 + (node.retry ?? 0);
  const delayMs = node.retryDelayMs ?? 300;
  let lastOutcome: AtomicStepOutcome | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    lastOutcome = await runAtomicStepOnce(node, idx, vars, ctx);
    if (lastOutcome.result.ok || attempt >= maxAttempts || ctx.signal?.aborted) {
      return lastOutcome;
    }
    if (delayMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          ctx.signal?.removeEventListener("abort", onAbort);
          resolve();
        }, delayMs);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        if (ctx.signal?.aborted) {
          onAbort();
          return;
        }
        ctx.signal?.addEventListener("abort", onAbort, { once: true });
      });
      if (ctx.signal?.aborted) return lastOutcome;
    }
  }
  return lastOutcome!;
}

/**
 * Workflow / Deterministic Tool Use（确定性编排工作流）执行范式：
 * 读取 `.forkagent/workflows/*.yml` 或内置 `workflows/*.yml`，按声明式 DAG/流水线
 * 执行 tool / shell / parallel / gate / llm 节点——tool 与 shell 节点完全不经过 LLM，零幻觉、可复现。
 */
export const workflowPattern: AgentPattern = {
  name: "workflow",
  label: "Workflow",
  icon: "⇢",
  description: "YAML 确定性流水线（tool / shell / parallel / gate 零幻觉直调 + 重试与变量注入 + 可选 llm 汇总）",
  source: "builtin",
  async *run(ctx: PatternRunContext): AsyncGenerator<PatternEvent> {
    const lastUser =
      [...ctx.messages].reverse().find((m) => m.role === "user")?.content.trim() ?? "";
    const rawSpec = (ctx.patternArgs?.trim() || lastUser).trim();
    const { wfName, wfInput, customVars } = parseWorkflowInvocation(rawSpec);

    const workflows = discoverWorkflows(ctx.cwd);
    const directPath = wfName ? resolve(ctx.cwd, wfName) : "";
    const isDirectFile = Boolean(
      directPath && existsSync(directPath) && statSync(directPath).isFile(),
    );
    const wf =
      workflows.find((w) => w.name === wfName) ??
      (isDirectFile ? loadWorkflowFile(directPath, "project") : undefined);

    if (!wf) {
      const available =
        workflows.length > 0
          ? workflows.map((w) => `- **${w.name}** (${w.source}): ${w.description}`).join("\n")
          : "（尚未发现任何工作流，可在 `.forkagent/workflows/<name>.yml` 创建）";
      const msg =
        (wfName && wfName !== "list"
          ? `未找到名为 \`${wfName}\` 的工作流。\n\n`
          : "") +
        `可用确定性工作流（用法: \`/pattern workflow <名称> [输入参数]\`）：\n${available}`;
      yield { type: "text_delta", text: msg };
      ctx.messages.push({ role: "assistant", content: msg });
      yield { type: "done", steps: 0, finishReason: "stop", hitMaxSteps: false };
      return;
    }

    yield {
      type: "pattern_phase",
      pattern: "workflow",
      phase: `启动确定性工作流 [${wf.name}]`,
      detail: `${wf.steps.length} 个节点 · ${wf.description}`,
    };

    const stepResults: Record<string, WorkflowStepResult> = {};
    const vars: WorkflowTemplateVars = {
      input: wfInput,
      cwd: ctx.cwd,
      steps: stepResults,
      customVars,
    };
    let executedCount = 0;
    let workflowFailed = false;
    const summaryLines: string[] = [`### Workflow \`${wf.name}\` 执行报告`];

    for (let i = 0; i < wf.steps.length; i++) {
      if (ctx.signal?.aborted) break;
      const node = wf.steps[i]!;

      if (node.when && !evaluateCondition(node.when, vars)) {
        stepResults[node.id] = { id: node.id, ok: true, output: "", skipped: true };
        yield {
          type: "pattern_phase",
          pattern: "workflow",
          phase: `⏭ 跳过节点 [${node.id}] (${node.type})`,
          detail: `条件未满足: ${node.when}`,
        };
        summaryLines.push(`- ⏭ **${node.id}** (${node.type}): 已跳过`);
        continue;
      }

      executedCount++;
      yield {
        type: "pattern_phase",
        pattern: "workflow",
        phase: `节点 [${i + 1}/${wf.steps.length}] ${node.id} (${node.type})`,
      };

      if (node.type === "parallel") {
        const subSteps = node.steps ?? [];
        const outcomes = await Promise.all(
          subSteps.map(async (sub, subIdx) => {
            if (sub.when && !evaluateCondition(sub.when, vars)) {
              return {
                result: { id: sub.id, ok: true, output: "", skipped: true },
                events: [] as PatternEvent[],
              };
            }
            return runAtomicStepWithRetry(sub, i * 100 + subIdx, vars, ctx);
          }),
        );
        const allOk = outcomes.every(
          (o, idx) => o.result.ok || Boolean(subSteps[idx]?.continueOnError),
        );
        const combinedOut: string[] = [];
        for (const outcome of outcomes) {
          stepResults[outcome.result.id] = outcome.result;
          for (const ev of outcome.events) yield ev;
          combinedOut.push(`[${outcome.result.id}] ${outcome.result.ok ? "ok" : "fail"}: ${outcome.result.output}`);
        }
        stepResults[node.id] = {
          id: node.id,
          ok: allOk,
          output: combinedOut.join("\n"),
        };
      } else {
        const outcome = await runAtomicStepWithRetry(node, i, vars, ctx);
        stepResults[node.id] = outcome.result;
        for (const ev of outcome.events) yield ev;
      }

      const cur = stepResults[node.id]!;
      summaryLines.push(
        `- ${cur.ok ? "✓" : "✗"} **${node.id}** (${node.type}): ${cur.ok ? "成功" : "失败"}`,
      );
      if (!cur.ok && !node.continueOnError) {
        workflowFailed = true;
        yield {
          type: "pattern_phase",
          pattern: "workflow",
          phase: `✗ 工作流在节点 [${node.id}] 处终止`,
          detail: cur.output.slice(0, 200),
        };
        break;
      }
    }

    const lastNode = wf.steps[wf.steps.length - 1];
    const hasLlmFinal = lastNode?.type === "llm" && stepResults[lastNode.id]?.output;
    const finalText = hasLlmFinal
      ? stepResults[lastNode!.id]!.output
      : summaryLines.join("\n");
    if (!hasLlmFinal) {
      yield { type: "text_delta", text: `${finalText}\n` };
    }
    ctx.messages.push({ role: "assistant", content: finalText });

    yield {
      type: "done",
      steps: executedCount,
      finishReason: ctx.signal?.aborted
        ? "aborted"
        : workflowFailed
          ? "workflow_failed"
          : "stop",
      hitMaxSteps: false,
    };
  },
};
