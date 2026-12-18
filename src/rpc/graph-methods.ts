import { GraphCheckpointStore } from "../agent/graph/checkpoint.ts";
import type { GraphRunSnapshot } from "../agent/graph/types.ts";
import { discoverWorkflows } from "../agent/patterns/workflow.ts";
import { getProjectDataDir } from "../paths.ts";
import type { RpcMethodHandler, RpcMethodHost } from "./engine-methods.ts";

function buildGraphResumeCommand(params: Record<string, unknown>): string {
  const isFork = params.fork === true;
  const runId = typeof params.runId === "string" ? params.runId.trim() : "";
  const checkpointId =
    typeof params.checkpointId === "string" ? params.checkpointId.trim() : "";
  const target = checkpointId || runId;
  if (!target) {
    throw new Error("graph.resume 必须提供 runId 或 checkpointId 参数");
  }
  const parts = [isFork ? "fork" : "resume", target];
  if (typeof params.approved === "boolean") {
    parts.push(`--approve=${params.approved ? "true" : "false"}`);
  }
  if (typeof params.choice === "string" && params.choice.trim()) {
    parts.push(`--choice=${JSON.stringify(params.choice.trim())}`);
  }
  if (typeof params.note === "string" && params.note.trim()) {
    parts.push(`--note=${JSON.stringify(params.note.trim())}`);
  }
  return parts.join(" ");
}

/**
 * 实时编排图（Orchestration Graph）RPC 控制方法集：
 * - graph.list: 返回仓库与内置可用工作流及 DAG 拓扑预览
 * - graph.status: 返回当前/最近一次运行的实时 GraphRunSnapshot
 * - graph.runs: 返回可恢复/分叉的历史 Checkpoint 运行记录
 * - graph.resume: 从指定 runId / checkpointId 恢复或分叉执行（支持 HITL 审批/选择透传）
 */
export function createGraphRpcHandlers(
  host: RpcMethodHost,
): Record<string, RpcMethodHandler> {
  return {
    "graph.list": () => {
      const workflows = discoverWorkflows(host.opts.config.cwd);
      return {
        workflows: workflows.map((wf) => ({
          name: wf.name,
          description: wf.description,
          source: wf.source,
          format: wf.graph.format,
          entryNodes: wf.graph.entryNodes,
          nodes: wf.graph.nodes.map((n) => ({
            id: n.id,
            kind: n.kind,
            model: n.model ?? n.loop?.model,
            isolation: n.isolation ?? n.loop?.isolation,
            mutates: n.mutates,
          })),
          edges: wf.graph.edges.map((e) => ({
            from: e.from,
            to: e.to,
            kind: e.kind ?? "data",
            ...(e.when ? { when: e.when } : {}),
            ...(e.else ? { else: true } : {}),
          })),
        })),
      };
    },

    "graph.status": () => ({
      sessionId: host.getSession().sessionId,
      graph: host.getActiveGraphSnapshot(),
    }),

    "graph.runs": (params) => {
      const limit =
        typeof params.limit === "number" && params.limit > 0
          ? Math.floor(params.limit)
          : 20;
      const store = new GraphCheckpointStore(
        getProjectDataDir(host.opts.config.cwd, "graphs"),
      );
      return {
        runs: store.listRuns(limit),
      };
    },

    "graph.resume": async (params, ctx) => {
      const cmd = buildGraphResumeCommand(params);
      return host.runPrompt(
        {
          prompt: cmd,
          pattern: "workflow",
          ...(typeof params.model === "string" && params.model.trim()
            ? { model: params.model.trim() }
            : {}),
        },
        ctx.onEvent,
        ctx.id,
      );
    },
  };
}

export type { GraphRunSnapshot };
