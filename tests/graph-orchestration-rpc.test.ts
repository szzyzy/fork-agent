import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createInitialGraphState,
  runGraphEngine,
} from "../src/agent/graph/engine.ts";
import type { GraphDef, GraphRunSnapshot } from "../src/agent/graph/types.ts";
import { HookManager } from "../src/agent/hooks.ts";
import type { PatternEvent } from "../src/agent/patterns/types.ts";
import { loadConfig } from "../src/config.ts";
import type { LLMClient } from "../src/llm/types.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { RpcEngine } from "../src/rpc/engine.ts";
import { ToolRegistry } from "../src/tools/types.ts";

describe("Graph Orchestration Snapshot & RPC Protocol", () => {
  test("runGraphEngine emits structured graph_snapshot across parallel waves", async () => {
    const graph: GraphDef = {
      name: "parallel-demo",
      description: "并行扇出汇聚演示图",
      filePath: "demo.yml",
      source: "project",
      format: "graph",
      entryNodes: ["plan"],
      reducers: {},
      nodes: [
        { id: "plan", kind: "fn" },
        { id: "scan_a", kind: "fn" },
        { id: "scan_b", kind: "fn" },
        { id: "merge", kind: "fn" },
      ],
      edges: [
        { from: "plan", to: "scan_a", kind: "data" },
        { from: "plan", to: "scan_b", kind: "data" },
        { from: "scan_a", to: "merge", kind: "data" },
        { from: "scan_b", to: "merge", kind: "data" },
      ],
    };

    const snapshots: GraphRunSnapshot[] = [];
    const gen = runGraphEngine({
      graph,
      initialState: createInitialGraphState({
        input: "audit",
        cwd: process.cwd(),
        nodes: graph.nodes,
      }),
      executeNode: async (node) => ({
        nodeId: node.id,
        update: {
          stepResult: { id: node.id, ok: true, output: `done:${node.id}` },
          usedStepsDelta: 1,
        },
        events: [],
      }),
    });

    while (true) {
      const next = await gen.next();
      if (next.done) break;
      if (next.value.type === "graph_snapshot") {
        snapshots.push(next.value.snapshot);
      }
    }

    expect(snapshots.length).toBeGreaterThanOrEqual(4);
    const initial = snapshots[0]!;
    expect(initial.status).toBe("running");
    expect(initial.nodes.every((n) => n.status === "pending")).toBe(true);

    // 应捕获到 scan_a 与 scan_b 并行运行中的波次快照
    const parallelRunning = snapshots.find(
      (s) =>
        s.nodes.find((n) => n.id === "scan_a")?.status === "running" &&
        s.nodes.find((n) => n.id === "scan_b")?.status === "running",
    );
    expect(parallelRunning).toBeDefined();

    const finalSnap = snapshots[snapshots.length - 1]!;
    expect(finalSnap.status).toBe("completed");
    expect(finalSnap.nodes.every((n) => n.status === "done")).toBe(true);
    expect(finalSnap.edges.every((e) => e.active === true)).toBe(true);
    expect(finalSnap.executedNodes).toBe(4);
  });

  test("RpcEngine exposes graph.list, graph.status, graph.runs and broadcasts graph.updated", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "forkagent-graph-rpc-"));
    try {
      const config = loadConfig({ cwd: tmpDir });
      config.model = "mock-model";
      const mockClient: LLMClient = {
        async *streamChat() {
          yield { type: "text_delta", text: "ok" };
          yield { type: "done", finishReason: "stop" };
        },
      };
      const tools = new ToolRegistry();
      const hooks = new HookManager();
      const engine = new RpcEngine({
        client: mockClient,
        config,
        tools,
        hooks,
        plugins: new PluginKernel({ tools, hooks, cwd: tmpDir }),
        sessionsDir: join(tmpDir, "sessions"),
      });

      const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
      const unsub = engine.onNotification((ev) => notifications.push(ev));

      // 1. graph.list 应返回内置工作流及其 DAG 拓扑
      const listRes = await engine.dispatch({ id: 1, method: "graph.list" });
      expect("result" in listRes).toBe(true);
      if ("result" in listRes) {
        const workflows = (listRes.result as { workflows: Array<{ name: string; nodes: unknown[] }> }).workflows;
        expect(Array.isArray(workflows)).toBe(true);
        expect(workflows.some((w) => w.name === "graph-delivery" && w.nodes.length > 0)).toBe(true);
      }

      // 2. graph.status 初始为 null
      const statusBefore = await engine.dispatch({ id: 2, method: "graph.status" });
      if ("result" in statusBefore) {
        expect((statusBefore.result as { graph: unknown }).graph).toBeNull();
      }

      // 3. graph.runs 正常返回数组
      const runsRes = await engine.dispatch({ id: 3, method: "graph.runs" });
      expect("result" in runsRes).toBe(true);
      if ("result" in runsRes) {
        expect(Array.isArray((runsRes.result as { runs: unknown[] }).runs)).toBe(true);
      }

      // 4. 运行自定义 pattern 发出 graph_snapshot 时，应触发 graph.updated 推送并更新 graph.status
      const sampleSnap: GraphRunSnapshot = {
        runId: "run_test_1",
        graphName: "demo-graph",
        format: "graph",
        status: "running",
        waveIndex: 1,
        executedNodes: 1,
        entryNodes: ["a"],
        nodes: [{ id: "a", kind: "fn", status: "running" }],
        edges: [],
        budget: { usedSteps: 1, maxSteps: 10, usedUsd: 0 },
        evidenceCount: 0,
        artifactsCount: 0,
        errorsCount: 0,
        updatedAt: Date.now(),
      };
      engine["patterns"].register({
        name: "mock-graph",
        label: "MockGraph",
        icon: "◈",
        description: "mock graph pattern",
        async *run(): AsyncGenerator<PatternEvent> {
          yield { type: "graph_snapshot", snapshot: sampleSnap };
          yield { type: "text_delta", text: "graph done" };
          yield { type: "done", steps: 1, finishReason: "stop", hitMaxSteps: false };
        },
      });

      const promptRes = await engine.dispatch({
        id: 4,
        method: "agent.prompt",
        params: { prompt: "run", pattern: "mock-graph" },
      });
      expect("result" in promptRes).toBe(true);

      const graphNotifs = notifications.filter((n) => n.method === "graph.updated");
      expect(graphNotifs.length).toBe(1);
      expect((graphNotifs[0]!.params.graph as GraphRunSnapshot).runId).toBe("run_test_1");

      const statusAfter = await engine.dispatch({ id: 5, method: "graph.status" });
      if ("result" in statusAfter) {
        expect((statusAfter.result as { graph: GraphRunSnapshot }).graph.runId).toBe("run_test_1");
      }

      unsub();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
