import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseYaml, type YamlValue } from "../../config/yaml.ts";
import { getBuiltinAssetsRoot } from "../../embedded-assets.ts";
import { completeText } from "../../llm/complete.ts";
import type { ToolCall } from "../../llm/types.ts";
import type { AgentPattern, PatternEvent, PatternRunContext } from "./types.ts";

export interface WorkflowStepDef {
  id: string;
  type: "tool" | "shell" | "llm" | "gate";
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

/**
 * 纯函数：支持 `{{input}}`、`{{cwd}}`、`{{steps.<id>.output}}`、`{{steps.<id>.ok}}` 模板插值
 */
export function interpolateTemplate(
  template: string,
  vars: {
    input: string;
    cwd: string;
    steps: Record<string, WorkflowStepResult>;
  },
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_full, expr: string) => {
    if (expr === "input") return vars.input;
    if (expr === "cwd") return vars.cwd;
    const parts = expr.split(".");
    if (parts[0] === "steps" && parts.length >= 3) {
      const stepRes = vars.steps[parts[1]!];
      if (!stepRes) return "";
      const field = parts[2]!;
      if (field === "output") return stepRes.output;
      if (field === "ok") return String(stepRes.ok);
      if (field === "skipped") return String(Boolean(stepRes.skipped));
    }
    return "";
  });
}

function interpolateArgs(
  value: YamlValue,
  vars: {
    input: string;
    cwd: string;
    steps: Record<string, WorkflowStepResult>;
  },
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
  vars: {
    input: string;
    cwd: string;
    steps: Record<string, WorkflowStepResult>;
  },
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
  const steps: WorkflowStepDef[] = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const obj = asObj(rawSteps[i]);
    if (!obj) continue;
    const rawType = typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "";
    const type: WorkflowStepDef["type"] =
      rawType === "tool" ||
      rawType === "shell" ||
      rawType === "llm" ||
      rawType === "gate"
        ? rawType
        : obj.command
          ? "shell"
          : obj.tool
            ? "tool"
            : "llm";
    const id =
      typeof obj.id === "string" && obj.id.trim()
        ? obj.id.trim()
        : `step_${i + 1}`;
    steps.push({
      id,
      type,
      when: typeof obj.when === "string" ? obj.when : undefined,
      tool: typeof obj.tool === "string" ? obj.tool.trim() : undefined,
      args: asObj(obj.args),
      command: typeof obj.command === "string" ? obj.command : undefined,
      prompt: typeof obj.prompt === "string" ? obj.prompt : undefined,
      model: typeof obj.model === "string" ? obj.model.trim() : undefined,
      continueOnError: obj.continue_on_error === true || obj.continueOnError === true,
      timeoutMs: typeof obj.timeout_ms === "number" ? obj.timeout_ms : undefined,
    });
  }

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
  const proc = Bun.spawn(["bash", "-lc", command], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }, timeoutMs);
  const onAbort = () => {
    try {
      proc.kill();
    } catch {
      // ignore
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
    const clipped =
      combined.length > 4000
        ? `${combined.slice(0, 1800)}\n...[已截断]...\n${combined.slice(-1800)}`
        : combined || "(无输出)";
    return {
      ok: !timedOut && exitCode === 0,
      output: timedOut ? `[超时 ${timeoutMs}ms]\n${clipped}` : clipped,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Workflow / Deterministic Tool Use（确定性编排工作流）执行范式：
 * 读取 `.forkagent/workflows/*.yml` 或内置 `workflows/*.yml`，按声明式 DAG/流水线
 * 顺序执行 tool / shell / gate / llm 节点——tool 与 shell 节点完全不经过 LLM，零幻觉、可复现。
 */
export const workflowPattern: AgentPattern = {
  name: "workflow",
  label: "Workflow",
  icon: "⛓",
  description: "YAML 确定性流水线（tool / shell / gate 零幻觉直调 + 可选 llm 汇总节点）",
  source: "builtin",
  async *run(ctx: PatternRunContext): AsyncGenerator<PatternEvent> {
    const lastUser =
      [...ctx.messages].reverse().find((m) => m.role === "user")?.content.trim() ?? "";
    const rawSpec = (ctx.patternArgs?.trim() || lastUser).trim();
    const firstSpace = rawSpec.indexOf(" ");
    const wfName = (firstSpace === -1 ? rawSpec : rawSpec.slice(0, firstSpace)).trim();
    const wfInput = (firstSpace === -1 ? "" : rawSpec.slice(firstSpace + 1)).trim();

    const workflows = discoverWorkflows(ctx.cwd);
    const wf =
      workflows.find((w) => w.name === wfName) ??
      (wfName && existsSync(join(ctx.cwd, wfName))
        ? loadWorkflowFile(join(ctx.cwd, wfName), "project")
        : undefined);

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
    const vars = { input: wfInput, cwd: ctx.cwd, steps: stepResults };
    let executedCount = 0;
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

      if (node.type === "tool") {
        if (!node.tool) {
          stepResults[node.id] = { id: node.id, ok: false, output: "缺少 tool 字段" };
        } else {
          const renderedArgs = node.args ? interpolateArgs(node.args, vars) : {};
          const call: ToolCall = {
            id: `wf_${node.id}_${i}`,
            name: node.tool,
            arguments: JSON.stringify(renderedArgs),
          };
          yield { type: "tool_call_start", call };
          const t0 = performance.now();
          const result = await ctx.tools.execute(call.name, call.arguments, {
            cwd: ctx.cwd,
            signal: ctx.signal,
          });
          const durationMs = Math.round(performance.now() - t0);
          yield { type: "tool_call_end", call, result, durationMs };
          stepResults[node.id] = {
            id: node.id,
            ok: !result.isError,
            output: result.output,
          };
        }
      } else if (node.type === "shell") {
        const cmd = interpolateTemplate(node.command ?? "", vars);
        const call: ToolCall = {
          id: `wf_${node.id}_${i}`,
          name: "workflow:shell",
          arguments: JSON.stringify({ command: cmd }),
        };
        yield { type: "tool_call_start", call };
        const t0 = performance.now();
        const res = await runShellNode(cmd, ctx.cwd, ctx.signal, node.timeoutMs);
        const durationMs = Math.round(performance.now() - t0);
        yield {
          type: "tool_call_end",
          call,
          result: { output: res.output, isError: !res.ok },
          durationMs,
        };
        stepResults[node.id] = { id: node.id, ok: res.ok, output: res.output };
      } else if (node.type === "gate") {
        const passed = node.prompt ? evaluateCondition(node.prompt, vars) : true;
        stepResults[node.id] = {
          id: node.id,
          ok: passed,
          output: passed ? "门禁通过" : `门禁未通过: ${node.prompt ?? ""}`,
        };
      } else if (node.type === "llm") {
        const renderedPrompt = interpolateTemplate(node.prompt ?? "", vars);
        const targetModel =
          node.model === "fast"
            ? (ctx.fastModel ?? ctx.model)
            : node.model && node.model !== "brain"
              ? node.model
              : ctx.model;
        const llmRes = await completeText({
          client: ctx.client,
          model: targetModel,
          prompt: renderedPrompt,
          temperature: 0.2,
          signal: ctx.signal,
        });
        if (llmRes.usage) yield { type: "usage", usage: llmRes.usage };
        stepResults[node.id] = { id: node.id, ok: true, output: llmRes.text };
        yield { type: "text_delta", text: `${llmRes.text}\n` };
      }

      const cur = stepResults[node.id]!;
      summaryLines.push(
        `- ${cur.ok ? "✓" : "✗"} **${node.id}** (${node.type}): ${cur.ok ? "成功" : "失败"}`,
      );
      if (!cur.ok && !node.continueOnError) {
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
      finishReason: ctx.signal?.aborted ? "aborted" : "stop",
      hitMaxSteps: false,
    };
  },
};
