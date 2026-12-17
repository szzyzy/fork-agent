import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compileWorkflowYaml,
  createDefaultGraphFnRegistry,
  createGraphNodeExecutor,
  createInitialGraphState,
  createInspectRefTool,
  evaluateGraphAssertions,
  extractJsonFromText,
  formatHandoffBriefPrompt,
  inspectGraphRef,
  runGraphEngine,
  runWithConcurrency,
  saveGraphRef,
  validateFanoutDag,
  validateJsonSchema,
  type GraphDef,
  type HandoffBrief,
  type JsonSchemaLite,
} from "../src/agent/graph/index.ts";
import type { PatternRunContext } from "../src/agent/patterns/types.ts";
import type { LLMClient, StreamEvent } from "../src/llm/types.ts";
import { ToolRegistry } from "../src/tools/types.ts";

function makeScriptedClient(responses: string[]): LLMClient {
  let idx = 0;
  return {
    async *streamChat(): AsyncGenerator<StreamEvent> {
      const text = responses[Math.min(idx++, responses.length - 1)] ?? "";
      yield { type: "text_delta", text };
      yield {
        type: "usage",
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
      };
      yield { type: "done", finishReason: "stop" };
    },
  };
}

function makePatternCtx(cwd: string, client: LLMClient, tools?: ToolRegistry): PatternRunContext {
  return {
    client,
    model: "gpt-4o-mini",
    fastModel: "gpt-4o-mini",
    cwd,
    tools: tools ?? new ToolRegistry(),
    systemPrompt: "test",
    messages: [],
    maxSteps: 10,
  };
}

describe("多代理确定性编排与隔离引擎（Milestone 1-3）", () => {
  test("M1: runWithConcurrency 严格限制最大并发度且保持结果顺序", async () => {
    let inFlight = 0;
    let peak = 0;
    const items = [1, 2, 3, 4, 5, 6];
    const results = await runWithConcurrency(items, 2, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await Bun.sleep(15);
      inFlight--;
      return n * 10;
    });
    expect(peak).toBeLessThanOrEqual(2);
    expect(results).toEqual([10, 20, 30, 40, 50, 60]);
  });

  test("M1: Graph 引擎支持 limits.maxConcurrency、globalTimeoutMs 与 hardBudgetCircuitBreaker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-m1-limits-"));
    try {
      // 1) 硬预算熔断：第 1 波次消耗 2 步达到 maxSteps=2，第 2 波次前立即熔断
      const budgetGraph: GraphDef = {
        name: "budget-breaker",
        description: "test",
        filePath: "budget-breaker.yml",
        source: "project",
        format: "graph",
        nodes: [
          { id: "a", kind: "fn", fn: "noop" },
          { id: "b", kind: "fn", fn: "noop" },
        ],
        edges: [{ from: "a", to: "b", kind: "data" }],
        entryNodes: ["a"],
        reducers: {},
        budget: { maxSteps: 2 },
        limits: { maxConcurrency: 2, hardBudgetCircuitBreaker: true },
      };

      const state = createInitialGraphState({ input: "go", cwd: dir, maxSteps: 2 });
      const gen = runGraphEngine({
        graph: budgetGraph,
        initialState: state,
        executeNode: async (node) => ({
          nodeId: node.id,
          events: [],
          update: {
            stepResult: { id: node.id, ok: true, output: `done:${node.id}` },
            usedStepsDelta: 2,
          },
        }),
      });
      let summary;
      while (true) {
        const next = await gen.next();
        if (next.done) {
          summary = next.value;
          break;
        }
      }
      expect(summary.status).toBe("failed");
      expect(summary.terminationReason).toBe("budget_exceeded");
      expect(summary.executedNodes).toBe(1);

      // 2) 全局超时熔断
      const timeoutGraph: GraphDef = {
        ...budgetGraph,
        name: "timeout-breaker",
        limits: { globalTimeoutMs: 30, hardBudgetCircuitBreaker: false },
      };
      const state2 = createInitialGraphState({ input: "go", cwd: dir, maxSteps: 10 });
      const gen2 = runGraphEngine({
        graph: timeoutGraph,
        initialState: state2,
        executeNode: async (node, _s, wave) => {
          await Bun.sleep(60);
          return {
            nodeId: node.id,
            events: [],
            update: {
              stepResult: { id: node.id, ok: !wave.signal?.aborted, output: "slow" },
            },
          };
        },
      });
      let summary2;
      while (true) {
        const next = await gen2.next();
        if (next.done) {
          summary2 = next.value;
          break;
        }
      }
      expect(summary2.status).toBe("failed");
      expect(summary2.terminationReason).toBe("global_timeout");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("M1: Ref 溯源落盘与 inspect_ref 工具分段回查", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-m1-ref-"));
    try {
      const longOutput = "A".repeat(300) + "MARKER_MIDDLE" + "B".repeat(300);
      const refId = saveGraphRef(dir, "run_demo_1", {
        source: "audit_sec",
        ok: true,
        summary: "精简结论",
        fullOutput: longOutput,
        structuredData: { risk: "low", count: 2 },
        schemaValid: true,
      });

      const part1 = inspectGraphRef(dir, "run_demo_1", refId, { offset: 0, limit: 150 });
      expect(part1.ok).toBe(true);
      expect(part1.content).toContain("offset=150");

      const tool = createInspectRefTool("run_demo_1");
      const toolRes = await tool.execute(
        JSON.stringify({ refId, section: "structuredData" }),
        { cwd: dir },
      );
      expect(toolRes.isError).toBe(false);
      expect(toolRes.output).toContain('"risk": "low"');

      const briefPrompt = formatHandoffBriefPrompt({
        taskId: "t1",
        goal: "审计鉴权模块",
        scopeFiles: ["src/auth.ts"],
        constraints: ["仅只读分析"],
        upstreamDigests: [{ refId, source: "audit_sec", summary: "精简结论" }],
      });
      expect(briefPrompt).toContain("src/auth.ts");
      expect(briefPrompt).toContain(refId);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("M2: 零依赖 JSON Schema 校验器 + Loop 节点校验失败定向修复重试 + 声明式断言门禁", async () => {
    const schema: JsonSchemaLite = {
      type: "object",
      required: ["score", "findings"],
      additionalProperties: false,
      properties: {
        score: { type: "integer", minimum: 0, maximum: 100 },
        findings: { type: "array", minItems: 1, items: { type: "string", minLength: 2 } },
      },
    };

    expect(validateJsonSchema({ score: 90, findings: ["ok"] }, schema).valid).toBe(true);
    const bad = validateJsonSchema({ score: 120, findings: [], extra: 1 }, schema);
    expect(bad.valid).toBe(false);
    expect(bad.errors.length).toBeGreaterThanOrEqual(3);

    const extracted = extractJsonFromText("分析如下:\n```json\n{\"score\": 85, \"findings\": [\"clean\"]}\n```");
    expect(extracted.ok).toBe(true);

    // Loop 节点首次输出缺字段 → 自动定向修复 1 轮后通过校验，并由 verify 断言门禁放行
    const dir = mkdtempSync(join(tmpdir(), "forkagent-m2-schema-"));
    try {
      const client = makeScriptedClient([
        '{"score": 88}', // 缺少必填 findings，触发定向修复
        '```json\n{"score": 88, "findings": ["no critical issues"]}\n```',
      ]);
      const graph: GraphDef = {
        name: "schema-repair-demo",
        description: "test",
        filePath: "schema-repair-demo.yml",
        source: "project",
        format: "graph",
        nodes: [
          {
            id: "audit",
            kind: "loop",
            loop: { profile: "researcher", prompt: "请审计", maxSteps: 2 },
            outputSchema: schema,
            schemaRetries: 1,
          },
          {
            id: "gate",
            kind: "verify",
            verify: {
              commands: [],
              assertions: [
                { name: "all_ok", builtin: "all_upstream_ok" },
                { name: "schema_ok", builtin: "all_schemas_valid" },
                { name: "has_evidence", builtin: "min_evidence", params: { min: 1 } },
              ],
            },
          },
        ],
        edges: [{ from: "audit", to: "gate", kind: "data" }],
        entryNodes: ["audit"],
        reducers: {},
      };

      const executor = createGraphNodeExecutor({
        patternCtx: makePatternCtx(dir, client),
        fns: createDefaultGraphFnRegistry(),
      });
      const state = createInitialGraphState({ input: "audit", cwd: dir });
      const gen = runGraphEngine({ graph, initialState: state, executeNode: executor });
      let summary;
      while (true) {
        const next = await gen.next();
        if (next.done) {
          summary = next.value;
          break;
        }
      }
      expect(summary.status).toBe("completed");
      expect(summary.state.steps.audit?.ok).toBe(true);
      expect(summary.state.steps.gate?.ok).toBe(true);
      const auditEv = summary.state.evidence.find((e) => e.source === "audit");
      expect(auditEv?.schemaValid).toBe(true);
      expect(auditEv?.refId).toBeTruthy();
      expect(auditEv?.structuredData).toEqual({ score: 88, findings: ["no critical issues"] });

      // 断言失败场景验证
      const failEval = evaluateGraphAssertions(
        [{ name: "too_many", builtin: "min_evidence", params: { min: 99 } }],
        summary.state,
      );
      expect(failEval.ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("M3: 动态 DAG Fan-out（Kahn 环检测、任务上限门禁、YAML 编译与依赖波次执行）", async () => {
    // 1) 环检测拦截
    const cyclic: HandoffBrief[] = [
      { taskId: "a", goal: "task a", dependsOn: ["b"] },
      { taskId: "b", goal: "task b", dependsOn: ["a"] },
    ];
    const cyclicRes = validateFanoutDag(cyclic);
    expect(cyclicRes.valid).toBe(false);
    expect(cyclicRes.errors[0]).toContain("循环依赖");

    // 2) 上限拦截
    const tooMany: HandoffBrief[] = Array.from({ length: 5 }, (_, i) => ({
      taskId: `t${i}`,
      goal: `goal ${i}`,
    }));
    expect(validateFanoutDag(tooMany, 3).valid).toBe(false);

    // 3) 完整 YAML 动态扇出闭环：plan(llm输出任务数组) → fanout(按 dependsOn 分波次执行) → verify(断言门禁)
    const dir = mkdtempSync(join(tmpdir(), "forkagent-m3-fanout-"));
    try {
      const yaml = `
name: dynamic-audit
description: 动态多代理审计工作流
limits:
  max_concurrency: 2
  global_timeout_ms: 30000
nodes:
  - id: plan
    kind: llm
    prompt: "拆解审计任务"
  - id: workers
    kind: fanout
    depends_on: [plan]
    fanout:
      source_expr: steps.plan.output
      max_concurrency: 2
      read_only: true
      output_channel: audit_digests
  - id: verify
    kind: verify
    depends_on: [workers]
    verify:
      commands: []
      assertions:
        - name: upstream_ok
          builtin: all_upstream_ok
        - name: enough_evidence
          builtin: min_evidence
          params:
            min: 3
`;
      const graph = compileWorkflowYaml(yaml, "dynamic-audit.yml");
      expect(graph.limits?.maxConcurrency).toBe(2);
      expect(graph.nodes.find((n) => n.id === "workers")?.kind).toBe("fanout");

      const planJson = JSON.stringify({
        tasks: [
          { taskId: "sec", goal: "安全检查" },
          { taskId: "perf", goal: "性能检查" },
          { taskId: "summary_sub", goal: "交叉复核", dependsOn: ["sec", "perf"] },
        ],
      });
      const client = makeScriptedClient([
        planJson,
        "安全检查结论: 无高危漏洞",
        "性能检查结论: 响应时间正常",
        "交叉复核结论: 整体健康",
      ]);

      const executor = createGraphNodeExecutor({
        patternCtx: makePatternCtx(dir, client),
        fns: createDefaultGraphFnRegistry(),
      });
      const state = createInitialGraphState({ input: "全面审计", cwd: dir });
      const gen = runGraphEngine({ graph, initialState: state, executeNode: executor });
      let summary;
      while (true) {
        const next = await gen.next();
        if (next.done) {
          summary = next.value;
          break;
        }
      }
      expect(summary.status).toBe("completed");
      expect(summary.state.steps.workers?.ok).toBe(true);
      expect(summary.state.steps.verify?.ok).toBe(true);
      const digests = summary.state.data.audit_digests as Array<{ refId: string; source: string }>;
      expect(digests).toHaveLength(3);
      expect(digests[2]?.source).toBe("workers:summary_sub");
      expect(digests.every((d) => Boolean(d.refId))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
