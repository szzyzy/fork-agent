import type { HookManager } from "../agent/hooks.ts";
import type { LLMClient } from "../llm/types.ts";
import {
  formatSubagentResult,
  SubagentManager,
} from "../subagent/runner.ts";
import type { SubagentConfigEntry } from "../subagent/types.ts";
import type { ToolRegistry } from "../tools/types.ts";
import { definePlugin, type ForkPlugin } from "./kernel.ts";

export interface SubagentPluginOptions {
  client: LLMClient;
  model: string;
  fastModel: string;
  tools: ToolRegistry;
  hooks?: HookManager;
  customProfiles?: Record<string, SubagentConfigEntry>;
}

/**
 * Stage 6 标准插件：Subagent 多代理编排（支持内置 ForkAgent 引擎 + 外部 CLI Agent + git worktree 隔离）
 *
 * 挂载后自动提供：
 * - 服务：ctx.provide("subagent", manager)（供其他插件复用）
 * - 工具：delegate_subagent（单任务委派）、parallel_subagents（多子代理并发扇出）
 * - 命令：/subagent（查看内置与外部 CLI 子代理状态、手动运行、查看/清理 worktree）
 */
export function createSubagentPlugin(options: SubagentPluginOptions): ForkPlugin {
  return definePlugin({
    name: "subagent",
    version: "0.6.0",
    description:
      "多代理协作引擎（原生 Subagent + 外部 CLI Agent 统一接入 + git worktree 并行隔离）",
    source: "builtin",
    setup(ctx) {
      const manager = new SubagentManager({
        cwd: ctx.cwd,
        client: options.client,
        model: options.model,
        fastModel: options.fastModel,
        tools: options.tools,
        hooks: options.hooks,
        customProfiles: options.customProfiles,
      });

      ctx.provide("subagent", manager);

      const availableSummary = manager
        .listStatuses()
        .map((s) => {
          const mark = s.available ? "可用" : "未安装";
          return `${s.profile.name}[${s.profile.backend},${mark}]: ${s.profile.description}`;
        })
        .join("; ");

      ctx.registerTool({
        definition: {
          name: "delegate_subagent",
          description:
            `将独立子任务委派给指定子代理（支持原生 ForkAgent 引擎与外部 CLI Agent）。` +
            `需要修改代码且避免污染主工作区时可传 worktree: true。当前已配置角色: ${availableSummary}`,
          parameters: {
            type: "object",
            properties: {
              agent: {
                type: "string",
                description:
                  "子代理角色名（如 researcher / coder / reviewer / claude / codex / gemini 或自定义名称）",
              },
              task: {
                type: "string",
                description: "清晰、自包含的子任务指令",
              },
              context: {
                type: "string",
                description: "可选补充上下文（关键文件路径、约束或已知背景）",
              },
              worktree: {
                type: "boolean",
                description:
                  "是否开启 git worktree 独立分支隔离（写代码或并行修改文件时推荐设为 true）",
              },
            },
            required: ["agent", "task"],
          },
        },
        async execute(args, toolCtx) {
          const agent = typeof args.agent === "string" ? args.agent.trim() : "";
          const task = typeof args.task === "string" ? args.task.trim() : "";
          if (!agent || !task) {
            return {
              output: "Error: delegate_subagent 必须提供非空的 agent 和 task 参数。",
              isError: true,
            };
          }
          const res = await manager.run({
            agent,
            task,
            context: typeof args.context === "string" ? args.context : undefined,
            worktree: typeof args.worktree === "boolean" ? args.worktree : undefined,
            cwd: toolCtx.cwd,
            signal: toolCtx.signal,
          });
          return {
            output: formatSubagentResult(res),
            isError: !res.ok,
          };
        },
      });

      ctx.registerTool({
        definition: {
          name: "parallel_subagents",
          description:
            "并发扇出执行多个相互独立的子代理任务（可混排原生角色与外部 CLI Agent，写代码任务请分别开启 worktree: true 防冲突）。",
          parameters: {
            type: "object",
            properties: {
              tasks: {
                type: "array",
                description: "并行执行的子任务数组（建议 2~6 个）",
                items: {
                  type: "object",
                  properties: {
                    agent: { type: "string", description: "子代理角色名" },
                    task: { type: "string", description: "子任务指令" },
                    context: { type: "string", description: "可选补充上下文" },
                    worktree: {
                      type: "boolean",
                      description: "是否为该任务开启独立 git worktree",
                    },
                  },
                  required: ["agent", "task"],
                },
              },
            },
            required: ["tasks"],
          },
        },
        async execute(args, toolCtx) {
          const rawTasks = Array.isArray(args.tasks) ? args.tasks : [];
          if (rawTasks.length === 0) {
            return {
              output: "Error: parallel_subagents 需要非空的 tasks 数组。",
              isError: true,
            };
          }
          const requests = rawTasks.map((item) => {
            const obj =
              typeof item === "object" && item !== null
                ? (item as Record<string, unknown>)
                : {};
            return {
              agent: typeof obj.agent === "string" ? obj.agent.trim() : "",
              task: typeof obj.task === "string" ? obj.task.trim() : "",
              context:
                typeof obj.context === "string" ? obj.context : undefined,
              worktree:
                typeof obj.worktree === "boolean" ? obj.worktree : undefined,
              cwd: toolCtx.cwd,
              signal: toolCtx.signal,
            };
          });

          const results = await manager.runParallel(requests);
          const okCount = results.filter((r) => r.ok).length;
          const header = `并行 Subagent 执行完成 (${okCount}/${results.length} 成功):\n`;
          const body = results.map(formatSubagentResult).join("\n\n---\n\n");
          return {
            output: `${header}\n${body}`,
            isError: okCount === 0,
          };
        },
      });

      ctx.registerCommand({
        name: "/subagent",
        description:
          "查看/手动调用子代理或清理隔离 worktree（/subagent [run <name> [--worktree] <task> | worktrees | clean]）",
        usage: "/subagent [run <name> [--worktree] <task> | worktrees | clean]",
        async handler(arg) {
          const trimmed = arg.trim();

          if (!trimmed || trimmed === "list") {
            const statuses = manager.listStatuses();
            console.log(`\nSubagent 角色清单 (${statuses.length}):`);
            for (const s of statuses) {
              const mark = s.available ? "✓" : "✗";
              const p = s.profile;
              const detail =
                p.backend === "cli"
                  ? `cli: ${p.command} ${(p.args ?? []).join(" ")}`
                  : `native: model=${p.model ?? "main"}, prompt=${p.promptProfile ?? "custom"}, tools=${p.tools?.join(",") ?? "all"}`;
              const reason = s.unavailableReason ? ` (${s.unavailableReason})` : "";
              console.log(
                `  ${mark} ${p.name} [${p.backend}/${p.source}] — ${p.description}`,
              );
              console.log(`      ${detail}${reason}`);
            }
            console.log(
              "\n用法: /subagent run <name> [--worktree] <任务描述> | /subagent worktrees | /subagent clean\n",
            );
            return;
          }

          if (trimmed === "worktrees") {
            const wts = await manager.listWorktrees();
            if (wts.length === 0) {
              console.log("\n当前无残留的 subagent git worktree。\n");
              return;
            }
            console.log(`\n已保留的 Subagent Worktrees (${wts.length}):`);
            for (const wt of wts) {
              console.log(`  - ${wt.branch ?? "(detached)"}  ${wt.path}`);
            }
            console.log("  使用 /subagent clean 可一键清理全部临时 worktree。\n");
            return;
          }

          if (trimmed === "clean") {
            const count = await manager.cleanWorktrees();
            console.log(`\n已清理 ${count} 个 subagent git worktree 及临时分支。\n`);
            return;
          }

          if (trimmed.startsWith("run ")) {
            const rest = trimmed.slice(4).trim();
            const firstSpace = rest.indexOf(" ");
            if (firstSpace < 0) {
              console.log("用法: /subagent run <name> [--worktree] <任务描述>");
              return;
            }
            const agent = rest.slice(0, firstSpace).trim();
            let task = rest.slice(firstSpace + 1).trim();
            let worktree: boolean | undefined;
            if (task.startsWith("--worktree ")) {
              worktree = true;
              task = task.slice("--worktree ".length).trim();
            }
            console.log(
              `\n🚀 正在调度子代理 [${agent}]${worktree ? " (git worktree 隔离)" : ""}...`,
            );
            const res = await manager.run({ agent, task, worktree });
            console.log(`\n${formatSubagentResult(res)}\n`);
            return;
          }

          console.log(
            "用法: /subagent | /subagent run <name> [--worktree] <任务> | /subagent worktrees | /subagent clean",
          );
        },
      });
    },
  });
}
