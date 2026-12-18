import type { HookManager } from "../agent/hooks.ts";
import type { ModelPricing } from "../llm/pricing.ts";
import type { LLMClient } from "../llm/types.ts";
import {
  formatSubagentResult,
  SubagentManager,
} from "../subagent/runner.ts";
import {
  probeCliCommand,
  scanLocalCliAgents,
  type SubagentStoreScope,
} from "../subagent/store.ts";
import type { SubagentConfigEntry } from "../subagent/types.ts";
import type { ToolRegistry } from "../tools/types.ts";
import { notifyBackgroundSubagentDone } from "../tools/async-inbox.ts";
import { definePlugin, type ForkPlugin } from "./kernel.ts";

export interface SubagentPluginOptions {
  client: LLMClient;
  model: string;
  fastModel: string;
  tools: ToolRegistry;
  hooks?: HookManager;
  customProfiles?: Record<string, SubagentConfigEntry>;
  tracesDir?: string;
  pricing?: Record<string, ModelPricing>;
  projectStorePath?: string;
  globalStorePath?: string;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function splitShellWords(input: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

/**
 * Stage 6 标准插件：Subagent 多代理编排 + AI 自助对接 + CLI 全生命周期管理
 *
 * 挂载后自动提供：
 * - 服务：ctx.provide("subagent", manager)
 * - 工具：
 *   1. delegate_subagent（单任务委派，支持前台与后台）
 *   2. parallel_subagents（多子代理混合并发扇出）
 *   3. manage_subagent（供 AI 自动扫描本机 CLI、probe --help、持久化新增/启停/删除并试跑验证）
 * - 命令：/subagent（list / scan / show / add / enable / disable / remove / run [--bg] / jobs / logs / stop / worktrees / clean）
 */
export function createSubagentPlugin(options: SubagentPluginOptions): ForkPlugin {
  return definePlugin({
    name: "subagent",
    version: "0.6.1",
    description:
      "多代理协作与生命周期管理（原生 Subagent + 外部 CLI 自动对接 + 后台任务 + git worktree 隔离）",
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
        tracesDir: options.tracesDir,
        pricing: options.pricing,
        projectStorePath: options.projectStorePath,
        globalStorePath: options.globalStorePath,
      });

      ctx.provide("subagent", manager);
      ctx.onDispose(() => manager.disposeAll());

      const availableNames = manager
        .listStatuses()
        .filter((s) => s.available)
        .map((s) => s.profile.name)
        .join("/");

      // 1. 单任务委派工具（精简 Schema 降低首轮 Token 开销）
      ctx.registerTool({
        definition: {
          name: "delegate_subagent",
          description: `委派单个子任务给子代理（可用: ${availableNames}）。写代码建议 worktree:true。`,
          parameters: {
            type: "object",
            properties: {
              agent: { type: "string", description: "角色名" },
              task: { type: "string", description: "子任务指令" },
              model: {
                type: "string",
                description: "可选指定本次子代理使用的模型（main / fast / 具体模型ID或 <provider>/<model>）",
              },
              context: { type: "string", description: "补充上下文" },
              worktree: { type: "boolean", description: "git worktree 隔离" },
              background: { type: "boolean", description: "后台运行" },
            },
            required: ["agent", "task"],
          },
        },
        async execute(args, toolCtx) {
          const agent = typeof args.agent === "string" ? args.agent.trim() : "";
          const task = typeof args.task === "string" ? args.task.trim() : "";
          const model = typeof args.model === "string" && args.model.trim() ? args.model.trim() : undefined;
          if (!agent || !task) {
            return {
              output: "Error: delegate_subagent 必须提供非空的 agent 和 task 参数。",
              isError: true,
            };
          }

          if (args.background === true) {
            const job = manager.startBackground(
              { agent, task, model, context: typeof args.context === "string" ? args.context : undefined, worktree: typeof args.worktree === "boolean" ? args.worktree : undefined, cwd: toolCtx.cwd },
              notifyBackgroundSubagentDone,
            );
            return {
              output: `已后台启动子代理 [${job.agent}]，runId=${job.runId}（完成后将自动推送通知至主对话，也可用 manage_subagent 查询/终止）。`,
              isError: false,
            };
          }

          const res = await manager.run({
            agent, task, model,
            context: typeof args.context === "string" ? args.context : undefined,
            worktree: typeof args.worktree === "boolean" ? args.worktree : undefined,
            cwd: toolCtx.cwd, signal: toolCtx.signal,
            onProgress: (info) => toolCtx.onProgress?.({
              type: "tool_progress", elapsedMs: info.elapsedMs, idleMs: 0,
              lastLine: `${agent} S${info.step}/${info.maxSteps}${info.tool ? `:${info.tool}` : ""}`,
              lanes: [{ id: agent, label: agent, status: "running", step: info.step, maxSteps: info.maxSteps, tool: info.tool, elapsedMs: info.elapsedMs }],
            }),
          });
          toolCtx.onProgress?.({
            type: "tool_progress", elapsedMs: res.durationMs, idleMs: 0,
            lanes: [{ id: agent, label: agent, status: res.ok ? "done" : "failed", step: res.steps, elapsedMs: res.durationMs, costUsd: res.estimatedCostUsd, worktreeBranch: res.worktreeBranch, detail: res.ok ? res.output.split("\n")[0]?.slice(0, 60) : res.error?.slice(0, 60) }],
          });
          return { output: formatSubagentResult(res), isError: !res.ok };
        },
      });

      // 2. 多子代理并发扇出工具
      ctx.registerTool({
        definition: {
          name: "parallel_subagents",
          description: "并发执行多个独立子代理任务（写代码分别设 worktree:true）。",
          parameters: {
            type: "object",
            properties: {
              tasks: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    agent: { type: "string" },
                    task: { type: "string" },
                    model: { type: "string", description: "可选指定该子任务使用的模型（main/fast/具体模型ID）" },
                    context: { type: "string" },
                    worktree: { type: "boolean" },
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
          const lanes: import("../tools/types.ts").ToolProgressLane[] = rawTasks.map((item, idx) => {
            const obj = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : {};
            const id = `${(typeof obj.agent === "string" ? obj.agent.trim() : "") || "sub"}#${idx + 1}`;
            return { id, label: id, status: "pending" };
          });
          const requests = rawTasks.map((item, idx) => {
            const obj = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : {};
            return {
              agent: typeof obj.agent === "string" ? obj.agent.trim() : "", task: typeof obj.task === "string" ? obj.task.trim() : "",
              model: typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : undefined,
              context: typeof obj.context === "string" ? obj.context : undefined, worktree: typeof obj.worktree === "boolean" ? obj.worktree : undefined,
              cwd: toolCtx.cwd, signal: toolCtx.signal,
              onProgress: (info: { step: number; maxSteps: number; tool?: string; elapsedMs: number }) => {
                lanes[idx] = { ...lanes[idx]!, status: "running", step: info.step, maxSteps: info.maxSteps, tool: info.tool, elapsedMs: info.elapsedMs };
                toolCtx.onProgress?.({ type: "tool_progress", elapsedMs: info.elapsedMs, idleMs: 0, lastLine: lanes.filter((l) => l.status !== "pending").map((l) => `${l.label} S${l.step ?? 0}/${l.maxSteps ?? 0}`).join(" | "), lanes: lanes.map((l) => ({ ...l })) });
              },
            };
          });
          const results = await manager.runParallel(requests, { signal: toolCtx.signal });
          toolCtx.onProgress?.({
            type: "tool_progress", elapsedMs: Math.max(0, ...results.map((r) => r.durationMs)), idleMs: 0,
            lanes: results.map((r, idx) => ({ id: lanes[idx]?.id ?? `${r.agent}#${idx + 1}`, label: lanes[idx]?.label ?? r.agent, status: r.ok ? "done" : "failed", step: r.steps, elapsedMs: r.durationMs, costUsd: r.estimatedCostUsd, worktreeBranch: r.worktreeBranch, detail: r.ok ? r.output.split("\n")[0]?.slice(0, 56) : r.error?.slice(0, 56) })),
          });
          const okCount = results.filter((r) => r.ok).length;
          const header = `并行 Subagent 执行完成 (${okCount}/${results.length} 成功):\n`;
          const body = results.map(formatSubagentResult).join("\n\n---\n\n");
          return {
            output: `${header}\n${body}`,
            isError: okCount === 0,
          };
        },
      });

      // 3. AI 自助对接 & 运行时管理工具（精简 Schema 减少常驻 Token）
      ctx.registerTool({
        definition: {
          name: "manage_subagent",
          description:
            "管理/自动对接 Subagent：scan/probe 探测外部 CLI，upsert 写入配置并热生效，test 自检，jobs/logs/stop 管理后台任务。",
          parameters: {
            type: "object",
            properties: {
              action: {
                type: "string",
                enum: [
                  "list",
                  "scan",
                  "probe",
                  "upsert",
                  "remove",
                  "enable",
                  "disable",
                  "test",
                  "jobs",
                  "logs",
                  "stop",
                ],
              },
              name: { type: "string" },
              scope: { type: "string", enum: ["project", "global"] },
              backend: { type: "string", enum: ["native", "cli"] },
              description: { type: "string" },
              command: { type: "string" },
              args: { type: "array", items: { type: "string" } },
              input_mode: { type: "string", enum: ["arg", "stdin"] },
              output_mode: { type: "string", enum: ["text", "json"] },
              env: { type: "object" },
              prompt: { type: "string" },
              system_prompt: { type: "string" },
              model: { type: "string" },
              tools: { type: "array", items: { type: "string" } },
              max_steps: { type: "number" },
              worktree: { type: "boolean" },
              timeout_ms: { type: "number" },
              run_id: { type: "string" },
            },
            required: ["action"],
          },
        },
        async execute(args, toolCtx) {
          const action = typeof args.action === "string" ? args.action : "";
          const scope: SubagentStoreScope =
            args.scope === "global" ? "global" : "project";

          if (action === "list") {
            const statuses = manager.listStatuses();
            const lines = statuses.map((s) => {
              const mark = s.available ? "✓" : s.profile.disabled ? "⏸" : "✗";
              const p = s.profile;
              const info =
                p.backend === "cli"
                  ? `cmd=${p.command} ${(p.args ?? []).join(" ")}`
                  : `model=${p.model ?? "main"}, prompt=${p.promptProfile ?? "custom"}, tools=${p.tools?.join(",") ?? "all"}`;
              return `- ${mark} ${p.name} [${p.backend}/${p.source}] ${p.description} (${info})${s.unavailableReason ? ` — ${s.unavailableReason}` : ""}`;
            });
            return { output: lines.join("\n"), isError: false };
          }

          if (action === "scan") {
            const found = scanLocalCliAgents();
            if (found.length === 0) {
              return {
                output: "未在 PATH 中检测到常见外部 AI CLI（claude/codex/gemini/opencode/aider/goose/qwen/cursor-agent）。",
                isError: false,
              };
            }
            const lines = found.map((c) => {
              const existing = manager.get(c.name);
              const tag = existing ? `已配置[${existing.source}]` : "未接入";
              return `- ${c.name} (${c.path}) [${tag}] — ${c.description} | 推荐参数: ${JSON.stringify(c.suggestedArgs)}`;
            });
            return {
              output: `本机扫描到 ${found.length} 个外部 CLI:\n${lines.join("\n")}`,
              isError: false,
            };
          }

          if (action === "probe") {
            const cmd = typeof args.command === "string" ? args.command.trim() : "";
            if (!cmd) {
              return { output: "Error: probe 必须提供 command 参数。", isError: true };
            }
            const info = await probeCliCommand(cmd);
            if (!info.found) {
              return { output: `未找到外部 CLI "${cmd}": ${info.error}`, isError: true };
            }
            const parts = [
              `命令: ${info.command}`,
              `路径: ${info.resolvedPath}`,
              info.version ? `版本: ${info.version}` : "",
              info.helpSnippet ? `\n--- --help 摘要 ---\n${info.helpSnippet}` : "(未获取到 --help 输出)",
            ].filter(Boolean);
            return { output: parts.join("\n"), isError: false };
          }

          if (action === "upsert") {
            const name = typeof args.name === "string" ? args.name.trim() : "";
            if (!name) {
              return { output: "Error: upsert 必须提供 name 参数。", isError: true };
            }
            const entry: SubagentConfigEntry = {};
            if (args.backend === "native" || args.backend === "cli") {
              entry.backend = args.backend;
            }
            if (typeof args.description === "string") entry.description = args.description;
            if (typeof args.command === "string") entry.command = args.command;
            if (Array.isArray(args.args)) {
              entry.args = args.args.filter((x): x is string => typeof x === "string");
            }
            if (args.input_mode === "arg" || args.input_mode === "stdin") {
              entry.inputMode = args.input_mode;
            }
            if (args.output_mode === "text" || args.output_mode === "json") {
              entry.outputMode = args.output_mode;
            }
            if (
              typeof args.env === "object" &&
              args.env !== null &&
              !Array.isArray(args.env)
            ) {
              const envRec: Record<string, string> = {};
              for (const [k, v] of Object.entries(args.env)) {
                if (typeof v === "string") envRec[k] = v;
              }
              entry.env = envRec;
            }
            if (typeof args.prompt === "string") entry.promptProfile = args.prompt;
            if (typeof args.system_prompt === "string") entry.systemPrompt = args.system_prompt;
            if (typeof args.model === "string") entry.model = args.model;
            if (Array.isArray(args.tools)) {
              entry.tools = args.tools.filter((x): x is string => typeof x === "string");
            }
            if (typeof args.max_steps === "number") entry.maxSteps = args.max_steps;
            if (typeof args.worktree === "boolean") entry.worktree = args.worktree;
            if (typeof args.timeout_ms === "number") entry.timeoutMs = args.timeout_ms;

            const { profile, storePath } = manager.upsertProfile(name, entry, scope);
            return {
              output: `已保存并热生效子代理 [${profile.name}] (backend=${profile.backend}, scope=${scope}, 文件=${storePath})。建议随后调用 manage_subagent(action="test", name="${profile.name}") 验证连通性。`,
              isError: false,
            };
          }

          if (action === "remove") {
            const name = typeof args.name === "string" ? args.name.trim() : "";
            if (!name) return { output: "Error: remove 必须提供 name。", isError: true };
            const res = manager.removeProfile(name, args.scope ? scope : undefined);
            if (res.removedFrom.length === 0) {
              return {
                output: `未在项目或全局托管配置中找到 "${name}"（若是内置角色可使用 action="disable" 禁用）。`,
                isError: true,
              };
            }
            return {
              output: `已从 ${res.removedFrom.join(", ")} 移除 "${name}"${res.restoredBuiltin ? "（已恢复为内置默认配置）" : ""}。`,
              isError: false,
            };
          }

          if (action === "enable" || action === "disable") {
            const name = typeof args.name === "string" ? args.name.trim() : "";
            if (!name) return { output: `Error: ${action} 必须提供 name。`, isError: true };
            manager.setEnabled(name, action === "enable", scope);
            return {
              output: `已${action === "enable" ? "启用" : "禁用"}子代理 [${name}] (scope=${scope})。`,
              isError: false,
            };
          }

          if (action === "test") {
            const name = typeof args.name === "string" ? args.name.trim() : "";
            if (!name) return { output: "Error: test 必须提供 name。", isError: true };
            const res = await manager.run({
              agent: name,
              task: "连通性自检：请直接简短回复 OK。",
              cwd: toolCtx.cwd,
              worktree: false,
              timeoutMs: 30_000,
              signal: toolCtx.signal,
            });
            return {
              output: formatSubagentResult(res),
              isError: !res.ok,
            };
          }

          if (action === "jobs") {
            const jobs = manager.listJobs();
            if (jobs.length === 0) {
              return { output: "当前会话暂无子代理运行记录。", isError: false };
            }
            const lines = jobs.map((j) => {
              const dur = formatDuration((j.endedAt ?? Date.now()) - j.startedAt);
              const bg = j.background ? "bg" : "fg";
              return `- ${j.runId} [${j.status}/${bg}] ${j.agent}(${j.backend}) ${dur} — ${j.task.slice(0, 60)}`;
            });
            return { output: lines.join("\n"), isError: false };
          }

          if (action === "logs") {
            const runId = typeof args.run_id === "string" ? args.run_id.trim() : "";
            const job = manager.getJob(runId);
            if (!job) {
              return { output: `Error: 未找到任务 runId="${runId}"。`, isError: true };
            }
            if (job.status === "running") {
              return {
                output: `任务 ${job.runId} [${job.agent}] 仍在运行中（已耗时 ${formatDuration(Date.now() - job.startedAt)}）。`,
                isError: false,
              };
            }
            return {
              output: job.result
                ? formatSubagentResult(job.result)
                : `任务 ${job.runId} 状态: ${job.status}`,
              isError: job.status === "failed",
            };
          }

          if (action === "stop") {
            const runId = typeof args.run_id === "string" ? args.run_id.trim() : "";
            const stopped = manager.stopJob(runId);
            return {
              output: stopped
                ? `已发送中止信号给任务 ${runId}。`
                : `未能中止 ${runId}（任务不存在或已结束）。`,
              isError: !stopped,
            };
          }

          return { output: `Error: 不支持的 action "${action}"。`, isError: true };
        },
      });

      // 4. 完整 CLI 管理命令 /subagent（自包含声明多级 subcommands / args / options，二开零耦合 cli/commands.ts）
      const buildAgentCandidates = (withSpace: boolean) =>
        manager.listStatuses().map((s) => {
          const mark = s.profile.disabled ? "⏸" : s.available ? "✓" : "✗";
          return {
            value: withSpace ? `${s.profile.name} ` : s.profile.name,
            label: s.profile.name,
            desc: `[${s.profile.backend} ${mark}] ${s.profile.description}`,
            submitOnEnter: !withSpace,
          };
        });

      ctx.registerCommand({
        name: "/subagent",
        desc: "Subagent 全生命周期管理（<角色> <任务> / list / scan / show / add / enable / disable / remove / jobs / logs / stop / worktrees / clean）",
        usage:
          "/subagent [<角色名> <任务>|list|scan|show|add|enable|disable|remove|run|jobs|logs|stop|worktrees|clean]",
        takesArgs: true,
        complete: () => buildAgentCandidates(true),
        subcommands: [
          { name: "list", desc: "查看全部原生 & 外部 CLI 子代理状态" },
          {
            name: "scan",
            desc: "一键扫描本机 PATH 中已安装的外部 AI CLI（claude/codex/gemini/opencode/aider 等）",
          },
          {
            name: "run",
            usage: "run <名> [--bg] [--worktree] <任务>",
            desc: "前台或后台(--bg)运行指定子代理",
            takesArgs: true,
            args: [
              {
                name: "角色名",
                desc: "要执行的子代理名称",
                required: true,
                complete: () => buildAgentCandidates(true),
              },
              { name: "任务", desc: "要委派给子代理的具体任务描述", required: true },
            ],
            options: [
              { flag: "--bg", desc: "后台异步运行，立刻返回主对话（用 jobs/logs 查看）" },
              { flag: "--worktree", desc: "在独立 git worktree 隔离分支运行，避免改乱当前工作区" },
              { flag: "--model", valueHint: "<模型ID>", desc: "指定本次子代理使用的模型（main / fast / <provider>/<model>）" },
            ],
          },
          { name: "jobs", desc: "查看当前运行中与历史子代理任务台账（runId / 状态 / 耗时）" },
          {
            name: "logs",
            usage: "logs <runId>",
            desc: "查看指定子代理任务的完整输出与 diff",
            takesArgs: true,
            args: [{ name: "runId", desc: "任务运行 ID", required: true }],
          },
          {
            name: "stop",
            usage: "stop <runId>",
            desc: "立即中止正在运行的后台子代理",
            takesArgs: true,
            args: [{ name: "runId", desc: "任务运行 ID", required: true }],
          },
          {
            name: "add",
            usage: "add <名> --cli|--native ...",
            desc: "新增外部 CLI 或原生子代理（--global 写全局）",
            takesArgs: true,
            args: [{ name: "名称", desc: "新子代理的唯一名称", required: true }],
            options: [
              { flag: "--cli", valueHint: "<命令>", desc: "注册外部 CLI 子代理（如 claude / codex）" },
              { flag: "--native", desc: "注册内置原生 ForkAgent 子代理" },
              { flag: "--global", desc: "写入全局 ~/.forkagent/subagents.yml" },
              { flag: "--desc", valueHint: "<说明>", desc: "子代理职责说明" },
              { flag: "--model", valueHint: "<main|fast|模型ID>", desc: "原生子代理使用的模型" },
            ],
          },
          {
            name: "show",
            usage: "show <名>",
            desc: "查看指定子代理的完整 JSON 配置",
            takesArgs: true,
            args: [
              {
                name: "角色名",
                desc: "子代理名称",
                required: true,
                complete: () => buildAgentCandidates(false),
              },
            ],
          },
          {
            name: "enable",
            usage: "enable <名>",
            desc: "启用指定子代理",
            takesArgs: true,
            args: [
              {
                name: "角色名",
                desc: "子代理名称",
                required: true,
                complete: () => buildAgentCandidates(false),
              },
            ],
          },
          {
            name: "disable",
            usage: "disable <名>",
            desc: "禁用指定子代理",
            takesArgs: true,
            args: [
              {
                name: "角色名",
                desc: "子代理名称",
                required: true,
                complete: () => buildAgentCandidates(false),
              },
            ],
          },
          {
            name: "remove",
            usage: "remove <名>",
            desc: "移除自定义/覆盖子代理配置",
            takesArgs: true,
            args: [
              {
                name: "角色名",
                desc: "子代理名称",
                required: true,
                complete: () => buildAgentCandidates(false),
              },
            ],
          },
          { name: "worktrees", desc: "查看保留的 subagent git worktree 隔离分支" },
          { name: "clean", desc: "一键清理全部临时 subagent worktree 及分支" },
        ],
        async execute(arg) {
          const trimmed = arg.trim();
          const [sub = "list", ...restTokens] = trimmed ? splitShellWords(trimmed) : [];

          if (!trimmed || sub === "list") {
            const statuses = manager.listStatuses();
            console.log(`\nSubagent 角色清单 (${statuses.length}):`);
            for (const s of statuses) {
              const p = s.profile;
              const mark = p.disabled ? "⏸" : s.available ? "✓" : "✗";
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
              "\n常用子命令: /subagent scan | show <名> | add <名> ... | run <名> [--bg] [--worktree] <任务> | jobs | logs <id> | stop <id>\n",
            );
            return;
          }

          if (sub === "scan") {
            const found = scanLocalCliAgents();
            if (found.length === 0) {
              console.log(
                "\n未在 PATH 中扫描到常见外部 AI CLI（claude/codex/gemini/opencode/aider/goose/qwen/cursor-agent）。\n" +
                  "你也可以直接对 AI 说：「帮我把 <你的命令> 接进来当 subagent」。\n",
              );
              return;
            }
            console.log(`\n本机已安装的外部 AI CLI (${found.length}):`);
            for (const c of found) {
              const existing = manager.get(c.name);
              const status = existing
                ? existing.disabled
                  ? "已配置(已禁用)"
                  : `已接入[${existing.source}]`
                : "未接入";
              console.log(`  ✓ ${c.name} [${status}] — ${c.description}`);
              console.log(`      路径: ${c.path}`);
              if (!existing) {
                const argsHint = c.suggestedArgs.map((a) => JSON.stringify(a)).join(" ");
                console.log(
                  `      快速接入: /subagent add ${c.name} --cli ${c.command} ${argsHint} --global`,
                );
              }
            }
            console.log(
              "\n提示: 也可直接用自然语言让 AI 自动探测参数并接入，例如：「帮我把 opencode 接进来当全局 subagent」。\n",
            );
            return;
          }

          if (sub === "show") {
            const name = restTokens[0];
            if (!name) {
              console.log("用法: /subagent show <name>");
              return;
            }
            const p = manager.get(name);
            if (!p) {
              console.log(`未找到子代理 "${name}"。`);
              return;
            }
            console.log(`\nSubagent 详情 [${p.name}]:`);
            console.log(JSON.stringify(p, null, 2));
            console.log("");
            return;
          }

          if (sub === "add") {
            const name = restTokens[0];
            if (!name) {
              console.log(
                "用法:\n" +
                  "  接入外部 CLI: /subagent add <名> --cli <命令> [参数...] [--json] [--stdin] [--worktree] [--global]\n" +
                  "  新建原生角色: /subagent add <名> --native [--prompt coding|research|review] [--model main|fast] [--tools read,bash] [--global]",
              );
              return;
            }
            let scope: SubagentStoreScope = "project";
            const entry: SubagentConfigEntry = {};
            const cliArgs: string[] = [];
            let collectingCliArgs = false;

            const flagHandlers: Record<string, (idx: number) => number> = {
              "--global": (idx) => {
                scope = "global";
                collectingCliArgs = false;
                return idx;
              },
              "-g": (idx) => {
                scope = "global";
                collectingCliArgs = false;
                return idx;
              },
              "--json": (idx) => {
                entry.outputMode = "json";
                collectingCliArgs = false;
                return idx;
              },
              "--stdin": (idx) => {
                entry.inputMode = "stdin";
                collectingCliArgs = false;
                return idx;
              },
              "--worktree": (idx) => {
                entry.worktree = true;
                collectingCliArgs = false;
                return idx;
              },
              "--cli": (idx) => {
                entry.backend = "cli";
                entry.command = restTokens[idx + 1];
                collectingCliArgs = true;
                return idx + 1;
              },
              "--native": (idx) => {
                entry.backend = "native";
                collectingCliArgs = false;
                return idx;
              },
              "--prompt": (idx) => {
                entry.promptProfile = restTokens[idx + 1];
                collectingCliArgs = false;
                return idx + 1;
              },
              "--model": (idx) => {
                entry.model = restTokens[idx + 1];
                collectingCliArgs = false;
                return idx + 1;
              },
              "--tools": (idx) => {
                entry.tools = (restTokens[idx + 1] ?? "")
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean);
                collectingCliArgs = false;
                return idx + 1;
              },
              "--desc": (idx) => {
                entry.description = restTokens[idx + 1];
                collectingCliArgs = false;
                return idx + 1;
              },
            };

            for (let i = 1; i < restTokens.length; i++) {
              const tok = restTokens[i]!;
              const handler = flagHandlers[tok];
              if (handler) {
                i = handler(i);
              } else if (collectingCliArgs) {
                cliArgs.push(tok);
              }
            }
            if (cliArgs.length > 0) entry.args = cliArgs;

            try {
              const { profile, storePath } = manager.upsertProfile(name, entry, scope);
              console.log(
                `\n✓ 已添加并热生效子代理 [${profile.name}] (${profile.backend}, 已保存至 ${storePath})\n`,
              );
            } catch (err) {
              console.log(`添加失败: ${err instanceof Error ? err.message : String(err)}`);
            }
            return;
          }

          if (sub === "enable" || sub === "disable") {
            const name = restTokens[0];
            if (!name) {
              console.log(`用法: /subagent ${sub} <name> [--global]`);
              return;
            }
            const scope: SubagentStoreScope = restTokens.includes("--global")
              ? "global"
              : "project";
            try {
              manager.setEnabled(name, sub === "enable", scope);
              console.log(
                `\n✓ 已${sub === "enable" ? "启用" : "禁用"}子代理 [${name}] (${scope})\n`,
              );
            } catch (err) {
              console.log(`操作失败: ${err instanceof Error ? err.message : String(err)}`);
            }
            return;
          }

          if (sub === "remove" || sub === "rm") {
            const name = restTokens[0];
            if (!name) {
              console.log("用法: /subagent remove <name> [--global]");
              return;
            }
            const scope = restTokens.includes("--global")
              ? "global"
              : restTokens.includes("--project")
                ? "project"
                : undefined;
            const res = manager.removeProfile(name, scope);
            if (res.removedFrom.length === 0) {
              console.log(
                `\n未在托管配置中找到 "${name}"（若为内置预设，可用 /subagent disable ${name} 禁用）。\n`,
              );
            } else {
              console.log(
                `\n✓ 已移除 "${name}"${res.restoredBuiltin ? "（已恢复为内置默认配置）" : ""}。\n`,
              );
            }
            return;
          }

          if (sub === "jobs" || sub === "ps") {
            const jobs = manager.listJobs();
            if (jobs.length === 0) {
              console.log("\n当前会话暂无子代理运行任务。\n");
              return;
            }
            console.log(`\nSubagent 运行任务台账 (${jobs.length}):`);
            for (const j of jobs) {
              const dur = formatDuration((j.endedAt ?? Date.now()) - j.startedAt);
              const mode = j.background ? "bg" : "fg";
              const icon =
                j.status === "running"
                  ? "⏳"
                  : j.status === "done"
                    ? "✓"
                    : j.status === "aborted"
                      ? "⏹"
                      : "✗";
              console.log(
                `  ${icon} ${j.runId}  [${j.status}/${mode}]  ${j.agent} (${j.backend})  ${dur}`,
              );
              console.log(`      任务: ${j.task.slice(0, 80)}`);
            }
            console.log(
              "\n提示: /subagent logs <runId> 查看完整输出 | /subagent stop <runId> 中止运行中任务\n",
            );
            return;
          }

          if (sub === "logs") {
            const runId = restTokens[0];
            if (!runId) {
              console.log("用法: /subagent logs <runId>");
              return;
            }
            const job = manager.getJob(runId);
            if (!job) {
              console.log(`未找到任务 "${runId}"（用 /subagent jobs 查看列表）。`);
              return;
            }
            if (job.status === "running") {
              console.log(
                `\n⏳ 任务 ${job.runId} [${job.agent}] 仍在运行中（已耗时 ${formatDuration(Date.now() - job.startedAt)}）。\n`,
              );
              return;
            }
            console.log(
              `\n${job.result ? formatSubagentResult(job.result) : `任务 ${job.runId} 状态: ${job.status}`}\n`,
            );
            return;
          }

          if (sub === "stop") {
            const runId = restTokens[0];
            if (!runId) {
              console.log("用法: /subagent stop <runId>");
              return;
            }
            const ok = manager.stopJob(runId);
            console.log(
              ok
                ? `\n⏹ 已发送中止信号给任务 ${runId}。\n`
                : `\n未能中止 ${runId}（不存在或已结束）。\n`,
            );
            return;
          }

          if (sub === "worktrees") {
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

          if (sub === "clean") {
            const count = await manager.cleanWorktrees();
            console.log(`\n已清理 ${count} 个 subagent git worktree 及临时分支。\n`);
            return;
          }

          const executeRunShorthand = async (
            agent: string,
            rawTask: string,
          ): Promise<void> => {
            let task = rawTask.trim();
            if (!task) {
              console.log(
                `用法: /subagent ${agent} [--bg] [--worktree] <任务描述>`,
              );
              return;
            }
            let worktree: boolean | undefined;
            let background = false;
            let model: string | undefined;

            while (
              task.startsWith("--bg ") ||
              task.startsWith("--worktree ") ||
              task.startsWith("--model ")
            ) {
              if (task.startsWith("--bg ")) {
                background = true;
                task = task.slice("--bg ".length).trim();
              } else if (task.startsWith("--worktree ")) {
                worktree = true;
                task = task.slice("--worktree ".length).trim();
              } else if (task.startsWith("--model ")) {
                const afterFlag = task.slice("--model ".length).trim();
                const sp = afterFlag.indexOf(" ");
                if (sp > 0) {
                  model = afterFlag.slice(0, sp).trim();
                  task = afterFlag.slice(sp + 1).trim();
                } else {
                  break;
                }
              }
            }

            if (background) {
              const job = manager.startBackground(
                { agent, task, model, worktree },
                (doneJob) => {
                  const dur = formatDuration(
                    (doneJob.endedAt ?? Date.now()) - doneJob.startedAt,
                  );
                  const icon = doneJob.status === "done" ? "✓" : "✗";
                  console.log(
                    `\n${icon} [后台 Subagent 完成] ${doneJob.runId} (${doneJob.agent}, ${dur}) — 输入 /subagent logs ${doneJob.runId} 查看完整输出`,
                  );
                },
              );
              console.log(
                `\n🚀 已后台启动子代理 [${agent}]${model ? ` (model=${model})` : ""} (runId=${job.runId})，可用 /subagent jobs / logs ${job.runId} / stop ${job.runId} 管理。\n`,
              );
              return;
            }

            console.log(
              `\n🚀 正在调度子代理 [${agent}]${model ? ` (model=${model})` : ""}${worktree ? " (git worktree 隔离)" : ""}...`,
            );
            const res = await manager.run({ agent, task, model, worktree });
            console.log(`\n${formatSubagentResult(res)}\n`);
          };

          if (sub === "run") {
            const rawAfterRun = trimmed.replace(/^run\s+/, "").trim();
            const firstSpace = rawAfterRun.indexOf(" ");
            if (firstSpace < 0) {
              console.log("用法: /subagent run <name> [--bg] [--worktree] <任务描述>");
              return;
            }
            const agent = rawAfterRun.slice(0, firstSpace).trim();
            const rawTask = rawAfterRun.slice(firstSpace + 1).trim();
            await executeRunShorthand(agent, rawTask);
            return;
          }

          // 快捷直达：/subagent <角色名> [--bg] [--worktree] <任务描述>（免输 run）
          if (manager.get(sub)) {
            const rawTask = trimmed.slice(sub.length).trim();
            await executeRunShorthand(sub, rawTask);
            return;
          }

          console.log(
            "用法: /subagent <角色名> [--bg] [--worktree] <任务> | /subagent [list|scan|show|add|enable|disable|remove|run|jobs|logs|stop|worktrees|clean]",
          );
        },
      });
    },
  });
}
