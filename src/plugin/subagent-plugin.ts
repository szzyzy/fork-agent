import type { HookManager } from "../agent/hooks.ts";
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
import { definePlugin, type ForkPlugin } from "./kernel.ts";

export interface SubagentPluginOptions {
  client: LLMClient;
  model: string;
  fastModel: string;
  tools: ToolRegistry;
  hooks?: HookManager;
  customProfiles?: Record<string, SubagentConfigEntry>;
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
        projectStorePath: options.projectStorePath,
        globalStorePath: options.globalStorePath,
      });

      ctx.provide("subagent", manager);
      ctx.onDispose(() => manager.disposeAll());

      const availableSummary = manager
        .listStatuses()
        .map((s) => {
          const mark = s.available ? "可用" : "不可用";
          return `${s.profile.name}[${s.profile.backend},${mark}]`;
        })
        .join(", ");

      // 1. 单任务委派工具
      ctx.registerTool({
        definition: {
          name: "delegate_subagent",
          description:
            `将独立子任务委派给指定子代理（支持原生 ForkAgent 引擎与外部 CLI Agent）。` +
            `需要修改代码且避免污染主工作区时可传 worktree: true；耗时任务可传 background: true 后台运行并通过 manage_subagent(action="jobs"/"logs") 查看。` +
            `初始角色: ${availableSummary}（最新清单可用 manage_subagent action="list" 查询）`,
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
              background: {
                type: "boolean",
                description:
                  "是否后台异步执行（true 时立即返回 runId，可用 manage_subagent 查看进度/日志或中止）",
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

          if (args.background === true) {
            const job = manager.startBackground({
              agent,
              task,
              context: typeof args.context === "string" ? args.context : undefined,
              worktree: typeof args.worktree === "boolean" ? args.worktree : undefined,
              cwd: toolCtx.cwd,
            });
            return {
              output: `已后台启动子代理 [${job.agent}]，runId=${job.runId}。可用 manage_subagent(action="logs", run_id="${job.runId}") 查看结果，或 action="stop" 中止。`,
              isError: false,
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

      // 2. 多子代理并发扇出工具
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

      // 3. AI 自助对接 & 运行时管理工具
      ctx.registerTool({
        definition: {
          name: "manage_subagent",
          description:
            "管理与自助对接 Subagent：当用户要求「帮我把某个外部 CLI 接进来当 subagent」或「帮我建一个新子代理」时使用本工具。" +
            "推荐对接流程：1) scan 或 probe(command) 读取目标 CLI 的 --help 参数格式；2) upsert 持久化写入项目或全局 subagents.yml（立刻热生效）；3) test 验证连通性。" +
            "也可用于查看后台任务 jobs / logs / stop 或启停、删除角色。",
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
                description: "要执行的管理动作",
              },
              name: {
                type: "string",
                description: "子代理名称（upsert / remove / enable / disable / test 时必填）",
              },
              scope: {
                type: "string",
                enum: ["project", "global"],
                description:
                  "持久化作用域：project（.forkagent/subagents.yml，默认）或 global（~/.forkagent/subagents.yml，跨项目生效）",
              },
              backend: {
                type: "string",
                enum: ["native", "cli"],
                description: "后端类型（upsert 时可选，传 command 时默认推断为 cli）",
              },
              description: { type: "string", description: "角色职责描述" },
              command: {
                type: "string",
                description: "外部 CLI 可执行文件名或路径（probe / upsert cli 时使用）",
              },
              args: {
                type: "array",
                items: { type: "string" },
                description: "外部 CLI 参数模板（支持 {{task}} / {{prompt}} / {{cwd}}）",
              },
              input_mode: {
                type: "string",
                enum: ["arg", "stdin"],
                description: "外部 CLI 任务传参方式（默认含 {{task}} 走 arg，否则 stdin）",
              },
              output_mode: {
                type: "string",
                enum: ["text", "json"],
                description: "外部 CLI 输出解析方式",
              },
              env: {
                type: "object",
                description: "外部 CLI 附加环境变量键值对象（支持 ${ENV_VAR}）",
              },
              prompt: {
                type: "string",
                description: "native 子代理复用的 prompts/<name>.md 预设名",
              },
              system_prompt: {
                type: "string",
                description: "native 子代理自定义内联 System Prompt",
              },
              model: {
                type: "string",
                description: "native 子代理模型（main / fast / 具体模型 ID）",
              },
              tools: {
                type: "array",
                items: { type: "string" },
                description: "native 子代理工具白名单（如 [\"read\", \"bash\"]）",
              },
              max_steps: { type: "number", description: "native 子代理最大步数" },
              worktree: { type: "boolean", description: "是否默认开启 git worktree 隔离" },
              timeout_ms: { type: "number", description: "执行超时（毫秒）" },
              run_id: {
                type: "string",
                description: "任务 ID（logs / stop 时必填，如 r1）",
              },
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

      // 4. 完整 CLI 管理命令 /subagent
      ctx.registerCommand({
        name: "/subagent",
        desc: "Subagent 全生命周期管理（<角色> <任务> / list / scan / show / add / enable / disable / remove / jobs / logs / stop / worktrees / clean）",
        usage:
          "/subagent [<角色名> <任务>|list|scan|show|add|enable|disable|remove|run|jobs|logs|stop|worktrees|clean]",
        takesArgs: true,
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

            for (let i = 1; i < restTokens.length; i++) {
              const tok = restTokens[i]!;
              if (tok === "--global" || tok === "-g") {
                scope = "global";
                collectingCliArgs = false;
              } else if (tok === "--json") {
                entry.outputMode = "json";
                collectingCliArgs = false;
              } else if (tok === "--stdin") {
                entry.inputMode = "stdin";
                collectingCliArgs = false;
              } else if (tok === "--worktree") {
                entry.worktree = true;
                collectingCliArgs = false;
              } else if (tok === "--cli") {
                entry.backend = "cli";
                entry.command = restTokens[++i];
                collectingCliArgs = true;
              } else if (tok === "--native") {
                entry.backend = "native";
                collectingCliArgs = false;
              } else if (tok === "--prompt") {
                entry.promptProfile = restTokens[++i];
                collectingCliArgs = false;
              } else if (tok === "--model") {
                entry.model = restTokens[++i];
                collectingCliArgs = false;
              } else if (tok === "--tools") {
                entry.tools = (restTokens[++i] ?? "")
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean);
                collectingCliArgs = false;
              } else if (tok === "--desc") {
                entry.description = restTokens[++i];
                collectingCliArgs = false;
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

            while (task.startsWith("--bg ") || task.startsWith("--worktree ")) {
              if (task.startsWith("--bg ")) {
                background = true;
                task = task.slice("--bg ".length).trim();
              } else if (task.startsWith("--worktree ")) {
                worktree = true;
                task = task.slice("--worktree ".length).trim();
              }
            }

            if (background) {
              const job = manager.startBackground(
                { agent, task, worktree },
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
                `\n🚀 已后台启动子代理 [${agent}] (runId=${job.runId})，可用 /subagent jobs / logs ${job.runId} / stop ${job.runId} 管理。\n`,
              );
              return;
            }

            console.log(
              `\n🚀 正在调度子代理 [${agent}]${worktree ? " (git worktree 隔离)" : ""}...`,
            );
            const res = await manager.run({ agent, task, worktree });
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
