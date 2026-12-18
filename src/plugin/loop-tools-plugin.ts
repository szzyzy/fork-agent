import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { getProjectDataDir } from "../paths.ts";
import {
  formatGoalDeliveryBriefText,
  isGoalEngineActive,
  runGoalEngine,
} from "../agent/goal-engine.ts";
import { DEFAULT_GOAL_MAX_ROUNDS } from "../agent/goal-runner.ts";
import { discoverGoalSpecs, loadGoalSpecFile } from "../agent/goal-spec.ts";
import { getDefaultGraphsDir, GraphCheckpointStore } from "../agent/graph/checkpoint.ts";
import type { HookManager } from "../agent/hooks.ts";
import { runAgentLoop } from "../agent/loop.ts";
import {
  discoverWorkflows,
  isWorkflowReadOnly,
  workflowPattern,
} from "../agent/patterns/workflow.ts";
import type { SkillMeta } from "../agent/skills.ts";
import type { AppConfig } from "../config.ts";
import {
  captureBadCaseFromSession,
  type BadCaseType,
} from "../eval/bad-case-capture.ts";
import {
  compareEvalSummaries,
  createLiveCliTaskRunner,
  formatEvalComparison,
  formatEvalSummaryTable,
  goldPatchTaskRunner,
  loadEvalTasks,
  runEvalTask,
  summarizeEvalRun,
  type EvalRunSummary,
  type TaskEvalOutcome,
} from "../eval/task-harness.ts";
import type { LLMClient, Message } from "../llm/types.ts";
import { SessionTree } from "../session/tree.ts";
import type { SnapshotManager } from "../snapshot/manager.ts";
import { ToolRegistry } from "../tools/types.ts";
import { definePlugin, type ForkPlugin } from "./kernel.ts";

export interface LoopToolsRuntimePatch {
  client?: LLMClient;
  model?: string;
  fastModel?: string;
  config?: AppConfig;
  getSession?: () => SessionTree | null;
}

export interface LoopToolsService {
  updateRuntime: (patch: LoopToolsRuntimePatch) => void;
  isGoalActive: () => boolean;
}

export interface CreateLoopToolsPluginOptions {
  client: LLMClient;
  config: AppConfig;
  tools: ToolRegistry;
  hooks: HookManager;
  snapshots?: SnapshotManager | null;
  sessionsDir: string;
  /** 可选：解析项目根目录（供 run_eval live 模式定位 src/index.ts，默认使用插件所在仓库根） */
  repoRoot?: string;
}

function toStringArray(raw: unknown): string[] {
  if (typeof raw === "string") {
    const t = raw.trim();
    return t ? [t] : [];
  }
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x): x is string => typeof x === "string")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 构造过滤掉 run_goal 的子工具集（防 Goal 递归套娃；保留 run_workflow 并在其内部按写能力分级放行只读工作流） */
function createNestedGoalTools(source: ToolRegistry): ToolRegistry {
  const nested = new ToolRegistry();
  for (const tool of source.list()) {
    if (tool.definition.name === "run_goal") continue;
    nested.register(tool);
  }
  return nested;
}

/**
 * AI-Native Loop 原生工具插件（loop-tools）：
 * 将 GoalEngine、Spec-First 契约、Task Eval 沙箱基准与 Bad-Case 沉淀暴露为 AI 可自主调用的工具，
 * 与 subagent 插件共同构成“人类可触发 + AI 可自驱动”的完整闭环。
 *
 * 提供服务：ctx.provide("loopTools", service)
 * 提供工具：
 *   1. run_goal         — 启动多轮持久自治目标（支持 spec_file / verify_cmds / forbidden_paths / 自动回滚 / 交付卡）
 *   2. run_eval         — 运行隔离沙箱 Task Eval（gold / live）或对比两份报告（compare）
 *   3. capture_eval_case — 将当前会话脱敏沉淀为可回归的 task 或 routing Eval 样本
 */
export function createLoopToolsPlugin(
  options: CreateLoopToolsPluginOptions,
): ForkPlugin {
  return definePlugin({
    name: "loop-tools",
    version: "0.2.0",
    description:
      "AI-Native 自治闭环工具集（run_goal / run_eval / capture_eval_case），打通 AI 自主触发 Spec、验收与回归评测闭环",
    source: "builtin",
    setup(ctx) {
      let currentClient = options.client;
      let currentConfig = options.config;
      let currentModel = options.config.model;
      let currentFastModel = options.config.fastModel;
      let getActiveSession: () => SessionTree | null = () => null;
      let workflowActive = false;
      const repoRoot =
        options.repoRoot ?? resolve(import.meta.dir, "..", "..");

      const service: LoopToolsService = {
        updateRuntime(patch) {
          if (patch.client) currentClient = patch.client;
          if (patch.config) currentConfig = patch.config;
          if (patch.model) currentModel = patch.model;
          if (patch.fastModel) currentFastModel = patch.fastModel;
          if (patch.getSession) getActiveSession = patch.getSession;
        },
        isGoalActive: () => isGoalEngineActive(),
      };

      ctx.provide("loopTools", service);

      // Layer B：插件自声明感知层（Co-location + Prompt Cache 热前缀冻结）
      // - 会话首轮锁定基线 <loop_tools_guidance> 写入 system，保证后续多轮 messages[0] 字节级恒定不破缓存；
      // - 会话中途新创建的 specs/*.md 或 .forkagent/workflows/*.yml 以 delta 仅追加至当轮末尾 user 消息。
      const frozenGuidanceByCwd = new Map<
        string,
        { block: string; specPaths: Set<string>; workflowNames: Set<string> }
      >();

      ctx.registerHook({
        name: "loop-tools-guidance",
        description: "按需注入 Goal/Spec/Graph Workflow/Eval 能力声明与工作区索引（冻结前缀保缓存）",
        source: "builtin",
        beforeModel(hookCtx) {
          if (hookCtx.step !== 1) return;
          if (isGoalEngineActive() || workflowActive) return;
          if (
            hookCtx.toolNames &&
            !hookCtx.toolNames.includes("run_goal") &&
            !hookCtx.toolNames.includes("run_workflow")
          ) {
            return;
          }
          const sysMsg = hookCtx.messages[0];
          if (!sysMsg || sysMsg.role !== "system") return;

          const hasPriorTurns = hookCtx.messages.some(
            (m) => m.role === "assistant" || m.role === "tool",
          );
          const currentSpecs = discoverGoalSpecs(hookCtx.cwd);
          const currentWorkflows = discoverWorkflows(hookCtx.cwd);

          if (!hasPriorTurns || !frozenGuidanceByCwd.has(hookCtx.cwd)) {
            const specLines =
              currentSpecs.length > 0
                ? `\n当前工作区可用 Spec 契约：\n${currentSpecs.map((s) => `- \`${s.relPath}\` — ${s.title} (verify:${s.verifyCount}, forbidden:${s.forbiddenCount})`).join("\n")}`
                : "";
            const wfLines =
              currentWorkflows.length > 0
                ? `\n当前可用 Graph/确定性工作流：\n${currentWorkflows.map((w) => `- \`${w.name}\` [${w.graph.format} · ${isWorkflowReadOnly(w) ? "只读" : "可写"}] — ${w.description}`).join("\n")}`
                : "";
            const block =
              "\n\n<loop_tools_guidance>\n" +
              "工具路由决策矩阵（互斥边界，按需选用、勿滥用）：\n" +
              "1. **普通问答 / 单点修改** → 直接使用基础工具（ReAct），**不要调用** `run_workflow` 或 `run_goal`。\n" +
              "2. **固定可复现流水线 / 并行隔离交付 (`run_workflow`)** → 当任务匹配下方工作流列表，或需要“并行调研+隔离改码+纯代码归并+验证回环+人工检查点”，或恢复/分叉挂起检查点时调用。\n" +
              "3. **开放探索型多轮交付 (`run_goal`)** → 当用户提供 Spec 契约，或要求无固定步骤的多轮迭代+强硬验收+禁改红线时调用。\n" +
              "4. **评测与沉淀 (`run_eval` / `capture_eval_case`)** → 跑隔离沙箱基准用 `run_eval`，沉淀典型坑回归样本用 `capture_eval_case`。" +
              `${specLines}${wfLines}\n</loop_tools_guidance>`;
            frozenGuidanceByCwd.set(hookCtx.cwd, {
              block,
              specPaths: new Set(currentSpecs.map((s) => s.relPath)),
              workflowNames: new Set(currentWorkflows.map((w) => w.name)),
            });
          }

          const baseline = frozenGuidanceByCwd.get(hookCtx.cwd)!;
          if (!sysMsg.content.includes("<loop_tools_guidance>")) {
            sysMsg.content = `${sysMsg.content}${baseline.block}`;
          }

          if (hasPriorTurns) {
            const addedSpecs = currentSpecs.filter(
              (s) => !baseline.specPaths.has(s.relPath),
            );
            const addedWfs = currentWorkflows.filter(
              (w) => !baseline.workflowNames.has(w.name),
            );
            const tailMsg = hookCtx.messages[hookCtx.messages.length - 1];
            if (tailMsg?.role === "user") {
              const deltas: string[] = [];
              if (addedSpecs.length > 0 && !tailMsg.content.includes("<specs_delta>")) {
                const deltaLines = addedSpecs
                  .map(
                    (s) =>
                      `- \`${s.relPath}\` — ${s.title} (verify:${s.verifyCount}, forbidden:${s.forbiddenCount})`,
                  )
                  .join("\n");
                const deltaBlock = `<specs_delta>\n会话中途新发现的 Spec 契约：\n${deltaLines}\n</specs_delta>`;
                if (!hookCtx.messages.some((m) => m.role === "user" && m.content.includes(deltaBlock))) {
                  deltas.push(deltaBlock);
                }
              }
              if (addedWfs.length > 0 && !tailMsg.content.includes("<workflows_delta>")) {
                const wfDeltaLines = addedWfs
                  .map((w) => `- \`${w.name}\` [${w.graph.format}] — ${w.description}`)
                  .join("\n");
                const wfDeltaBlock = `<workflows_delta>\n会话中途新发现的工作流：\n${wfDeltaLines}\n</workflows_delta>`;
                if (!hookCtx.messages.some((m) => m.role === "user" && m.content.includes(wfDeltaBlock))) {
                  deltas.push(wfDeltaBlock);
                }
              }
              if (deltas.length > 0) {
                hookCtx.messages[hookCtx.messages.length - 1] = {
                  ...tailMsg,
                  content: `${tailMsg.content}\n\n${deltas.join("\n\n")}`,
                };
              }
            }
          }

          // Layer C：事件驱动挂起态唤醒（仅当存在 paused_for_human 检查点时挂尾，正常对话零开销、不改 system 保缓存）
          const pausedCp = new GraphCheckpointStore(
            getDefaultGraphsDir(hookCtx.cwd),
          ).findLatestPausedRun();
          const latestTail = hookCtx.messages[hookCtx.messages.length - 1];
          if (
            pausedCp &&
            latestTail?.role === "user" &&
            !latestTail.content.includes("<pending_workflow_checkpoint>")
          ) {
            const optsText = pausedCp.state.human.options?.length
              ? ` | 可选项: ${pausedCp.state.human.options.join(" / ")}`
              : "";
            const pendingBlock =
              `<pending_workflow_checkpoint>\n` +
              `存在等待人工决策的暂停工作流：run_id=\`${pausedCp.runId}\` (${pausedCp.graphName})，节点=\`${pausedCp.state.human.pendingNodeId ?? "human"}\`，问题="${pausedCp.state.human.question ?? ""}"${optsText}。\n` +
              `若用户本轮回复已明确表达对应决策，请直接调用 \`run_workflow(action="resume", run_id="${pausedCp.runId}", choice="...", note="...")\` 恢复执行。\n` +
              `</pending_workflow_checkpoint>`;
            hookCtx.messages[hookCtx.messages.length - 1] = {
              ...latestTail,
              content: `${latestTail.content}\n\n${pendingBlock}`,
            };
          }
        },
      });

      // 1. run_goal：AI 自主发起带硬验收、防作弊、禁改守卫与同错自动回滚的 Spec/Goal 闭环
      ctx.registerTool({
        dangerous: true,
        definition: {
          name: "run_goal",
          description:
            "启动多轮自治目标闭环（支持 Spec-First 契约文件、多条 verify 硬验收、防作弊扫描、forbidden_paths 禁改守卫、同错自动快照回滚与交付卡）。适合需要多轮编写→测试→自修的复杂工程交付。",
          parameters: {
            type: "object",
            properties: {
              goal: {
                type: "string",
                description: "目标描述（若已传 spec_file 可省略或作为补充说明）",
              },
              spec_file: {
                type: "string",
                description: "可选 Spec-First 契约文件路径（Markdown + YAML Frontmatter）",
              },
              verify_cmds: {
                type: "array",
                items: { type: "string" },
                description: "硬验收命令列表（如 [\"bun test\", \"bun run typecheck\"]）",
              },
              max_rounds: {
                type: "number",
                description: "最大自动接力轮次（1–30，默认 8）",
              },
              done_criteria: {
                type: "array",
                items: { type: "string" },
                description: "可选 DoD 完成判定清单（小脑将结合客观证据逐条核验）",
              },
              forbidden_paths: {
                type: "array",
                items: { type: "string" },
                description: "可选禁止修改的路径/Glob（触碰即硬拦截驳回）",
              },
            },
          },
        },
        async execute(args, toolCtx) {
          if (isGoalEngineActive()) {
            return {
              output:
                "错误: 当前已处于 GoalEngine 自治闭环内部，禁止递归调用 run_goal。请直接在当前闭环内完成任务并输出 <GOAL_DONE>。",
              isError: true,
            };
          }
          if (!currentConfig.llmConfigured) {
            return { output: "错误: 尚未配置大模型，无法启动 run_goal。", isError: true };
          }

          const specFile =
            typeof args.spec_file === "string" && args.spec_file.trim()
              ? args.spec_file.trim()
              : undefined;
          let specContract: ReturnType<typeof loadGoalSpecFile> | null = null;
          if (specFile) {
            try {
              specContract = loadGoalSpecFile(specFile, toolCtx.cwd);
            } catch (err) {
              return {
                output: `错误: ${err instanceof Error ? err.message : String(err)}`,
                isError: true,
              };
            }
          }

          const rawGoal = typeof args.goal === "string" ? args.goal.trim() : "";
          const effectiveGoal = specContract
            ? rawGoal
              ? `${specContract.goal}\n\n补充说明：${rawGoal}`
              : specContract.goal
            : rawGoal;
          if (!effectiveGoal) {
            return { output: "错误: 请至少提供 goal 或 spec_file 参数。", isError: true };
          }

          const argVerify = toStringArray(args.verify_cmds);
          const verifyCmds =
            argVerify.length > 0 ? argVerify : (specContract?.verifyCmds ?? []);
          const doneCriteria = Array.from(
            new Set([
              ...toStringArray(args.done_criteria),
              ...(specContract?.doneCriteria ?? []),
            ]),
          );
          const forbiddenPaths = Array.from(
            new Set([
              ...toStringArray(args.forbidden_paths),
              ...(specContract?.forbiddenPaths ?? []),
            ]),
          );
          const rawRounds =
            typeof args.max_rounds === "number" && Number.isInteger(args.max_rounds)
              ? Math.min(30, Math.max(1, args.max_rounds))
              : undefined;
          const maxRounds =
            rawRounds ?? specContract?.maxRounds ?? DEFAULT_GOAL_MAX_ROUNDS;

          const goalSession = SessionTree.create(options.sessionsDir, toolCtx.cwd);
          const nestedTools = createNestedGoalTools(options.tools);
          const effectiveMaxTokens = currentConfig.contextMaxTokens || 128_000;
          let lastWindowTokens: number | null = null;

          const brief = await runGoalEngine({
            goal: effectiveGoal,
            verifyCmds,
            doneCriteria,
            forbiddenPaths,
            maxRounds,
            hasExplicitMaxRounds:
              rawRounds !== undefined || specContract?.maxRounds !== undefined,
            cwd: toolCtx.cwd,
            goalsDir: getProjectDataDir(toolCtx.cwd, "goals"),
            tracesDir: getProjectDataDir(toolCtx.cwd, "traces"),
            skills: currentConfig.skills as SkillMeta[],
            client: currentClient,
            model: currentModel,
            fastModel: currentFastModel,
            llmConfigured: currentConfig.llmConfigured,
            systemPrompt: currentConfig.systemPrompt,
            session: goalSession,
            tools: nestedTools,
            hooks: options.hooks,
            pricing: currentConfig.pricing,
            snapshots: options.snapshots,
            contextCompactThreshold: currentConfig.contextCompactThreshold,
            contextKeepRecent: currentConfig.contextKeepRecent,
            getLastReportedWindowTokens: () => lastWindowTokens,
            getEffectiveContextMaxTokens: () => effectiveMaxTokens,
            signal: toolCtx.signal,
            executeRound: async ({ messages, tracer, signal }) => {
              const prevLen = messages.length;
              let steps = 0;
              let hadToolError = false;
              const usage = {
                promptTokens: 0,
                completionTokens: 0,
                cachedInputTokens: 0,
                totalTokens: 0,
              };
              let roundWindowTokens: number | undefined;

              for await (const ev of runAgentLoop({
                client: currentClient,
                model: currentModel,
                messages,
                tools: nestedTools,
                hooks: options.hooks,
                cwd: toolCtx.cwd,
                maxSteps: currentConfig.maxSteps,
                maxTurnTokens: currentConfig.budget.maxTokensPerTurn,
                signal,
              })) {
                tracer.recordEvent(ev);
                if (ev.type === "step_start") {
                  steps = ev.step;
                  continue;
                }
                if (ev.type === "tool_call_end" && ev.result.isError) {
                  hadToolError = true;
                  continue;
                }
                if (ev.type === "usage") {
                  usage.promptTokens += ev.usage.promptTokens;
                  usage.completionTokens += ev.usage.completionTokens;
                  usage.cachedInputTokens += ev.usage.cachedInputTokens ?? 0;
                  usage.totalTokens += ev.usage.totalTokens;
                  roundWindowTokens = ev.usage.promptTokens;
                }
              }

              if (typeof roundWindowTokens === "number") {
                lastWindowTokens = roundWindowTokens;
              }

              return {
                steps,
                hadToolError,
                lastWindowTokens: roundWindowTokens,
                usage,
                addedMessages: messages.slice(prevLen),
              };
            },
          });

          return {
            output: `${formatGoalDeliveryBriefText(brief)}\n\n交付摘要 JSON:\n${JSON.stringify(
              {
                status: brief.status,
                stopReason: brief.stopReason,
                rounds: brief.rounds,
                totalSteps: brief.totalSteps,
                estimatedCostUsd: brief.estimatedCostUsd,
                rollbacks: brief.rollbacks.length,
                tamperWarnings: brief.tamperWarnings,
                risks: brief.risks,
                recordFilePath: brief.recordFilePath,
                ...(brief.diagnosis ? { diagnosis: brief.diagnosis } : {}),
              },
              null,
              2,
            )}`,
            isError: brief.status !== "done",
          };
        },
      });

      // 2. run_eval：AI 自主运行隔离沙箱 Task Eval（gold / live）或对比两份报告（compare）
      ctx.registerTool({
        definition: {
          name: "run_eval",
          description:
            "运行端到端 Task Eval 隔离沙箱基准或对比两份 Eval 报告。支持 action=gold（0-token 校验题目有效性）、action=live（实跑真实 CLI 闭环，建议传 filter 与 max_cost）、action=compare（对比两份报告的回归与提升）。",
          parameters: {
            type: "object",
            properties: {
              action: {
                type: "string",
                enum: ["gold", "live", "compare"],
                description: "执行动作：gold | live | compare",
              },
              filter: {
                type: "string",
                description: "可选题目关键字/分类过滤（如 lru / bugfix）",
              },
              save: {
                type: "boolean",
                description: "是否将报告落盘至 .forkagent/eval-reports/",
              },
              model: {
                type: "string",
                description: "live 模式下可选指定模型",
              },
              max_cost: {
                type: "number",
                description: "live 模式下单任务预算上限（美元，默认 0.30）",
              },
              baseline_report: {
                type: "string",
                description: "compare 模式下的基线报告 JSON 路径",
              },
              candidate_report: {
                type: "string",
                description: "compare 模式下的候选报告 JSON 路径",
              },
            },
            required: ["action"],
          },
        },
        async execute(args, toolCtx) {
          const action = typeof args.action === "string" ? args.action.trim() : "";

          if (action === "compare") {
            const baseRaw =
              typeof args.baseline_report === "string"
                ? args.baseline_report.trim()
                : "";
            const candRaw =
              typeof args.candidate_report === "string"
                ? args.candidate_report.trim()
                : "";
            if (!baseRaw || !candRaw) {
              return {
                output: "错误: compare 模式必须同时提供 baseline_report 与 candidate_report 路径。",
                isError: true,
              };
            }
            const basePath = isAbsolute(baseRaw) ? baseRaw : resolve(toolCtx.cwd, baseRaw);
            const candPath = isAbsolute(candRaw) ? candRaw : resolve(toolCtx.cwd, candRaw);
            const base = JSON.parse(readFileSync(basePath, "utf-8")) as EvalRunSummary;
            const cand = JSON.parse(readFileSync(candPath, "utf-8")) as EvalRunSummary;
            return { output: formatEvalComparison(compareEvalSummaries(base, cand)) };
          }

          if (action !== "gold" && action !== "live") {
            return { output: "错误: action 仅支持 gold / live / compare。", isError: true };
          }

          const tasksDir = join(toolCtx.cwd, "eval", "tasks");
          const filter =
            typeof args.filter === "string" && args.filter.trim()
              ? args.filter.trim()
              : undefined;
          const tasks = loadEvalTasks(tasksDir, filter);
          if (tasks.length === 0) {
            return {
              output: `未找到匹配的 Task Eval 题目（目录: ${tasksDir}${filter ? `，filter=${filter}` : ""}）。`,
              isError: true,
            };
          }

          const isGold = action === "gold";
          const runner = isGold
            ? goldPatchTaskRunner
            : createLiveCliTaskRunner({
                repoRoot,
                model:
                  typeof args.model === "string" && args.model.trim()
                    ? args.model.trim()
                    : currentModel,
                maxCostUsd:
                  typeof args.max_cost === "number" && args.max_cost > 0
                    ? args.max_cost
                    : 0.3,
              });

          const outcomes: TaskEvalOutcome[] = [];
          for (const task of tasks) {
            outcomes.push(await runEvalTask(task, runner));
          }
          const summary = summarizeEvalRun(outcomes);
          const table = formatEvalSummaryTable(
            summary,
            isGold ? "GOLD 离线校验" : "LIVE 真实闭环",
          );

          if (args.save === true) {
            const reportsDir = getProjectDataDir(toolCtx.cwd, "eval-reports");
            mkdirSync(reportsDir, { recursive: true });
            const stamp = new Date().toISOString().replace(/[:.]/g, "-");
            const reportPath = join(
              reportsDir,
              `task-eval-${action}-${stamp}.json`,
            );
            writeFileSync(reportPath, JSON.stringify(summary, null, 2), "utf-8");
            return { output: `${table}\n\n已保存报告: ${reportPath}` };
          }
          return { output: table };
        },
      });

      // 3. capture_eval_case：AI 主动将当前纠偏/踩坑会话脱敏沉淀为 Eval 回归样本
      ctx.registerTool({
        definition: {
          name: "capture_eval_case",
          description:
            "将当前会话的失败、误判或用户纠偏场景一键脱敏沉淀为可回归 Eval 样本（支持 task 沙箱用例与 routing 路由用例），自动剥离 API Key 与本机路径。",
          parameters: {
            type: "object",
            properties: {
              type: {
                type: "string",
                enum: ["task", "routing"],
                description: "样本类型：task（默认，编码沙箱用例）或 routing（路由样本）",
              },
              note: {
                type: "string",
                description: "简短问题说明或复现要点",
              },
              verify_cmds: {
                type: "array",
                items: { type: "string" },
                description: "task 类型的硬验收命令（默认 [\"bun test\"]）",
              },
              tier: {
                type: "string",
                enum: ["simple", "complex"],
                description: "routing 类型的预期难度分级",
              },
              readonly: {
                type: "boolean",
                description: "routing 类型是否为只读查询",
              },
              save_repo: {
                type: "boolean",
                description: "是否直接写入仓库 eval/ 目录（默认 false，写 .forkagent/eval-captured/）",
              },
            },
          },
        },
        async execute(args, toolCtx) {
          const type: BadCaseType = args.type === "routing" ? "routing" : "task";
          const tier: "simple" | "complex" =
            args.tier === "simple" ? "simple" : "complex";
          const session = getActiveSession();
          const messages = session
            ? session.getActiveMessages(currentConfig.systemPrompt)
            : [];
          try {
            const res = captureBadCaseFromSession({
              cwd: toolCtx.cwd,
              messages,
              parsed: {
                type,
                tier,
                readonly: args.readonly === true,
                verifyCmds: toStringArray(args.verify_cmds),
                saveRepo: args.save_repo === true,
                note: typeof args.note === "string" ? args.note.trim() : "",
              },
            });
            return {
              output: `✓ 已脱敏沉淀 Bad-Case 回归样本 (type=${res.type}, id=${res.id})\n文件: ${res.filePath}\n工作区变更文件数: ${res.changedFileCount}`,
            };
          } catch (err) {
            return {
              output: `错误: ${err instanceof Error ? err.message : String(err)}`,
              isError: true,
            };
          }
        },
      });

      // 4. run_workflow：AI 自主按需触发 Graph 状态机 / 确定性 YAML 工作流及检查点续跑/分叉
      ctx.registerTool({
        dangerous: true,
        definition: {
          name: "run_workflow",
          description:
            "按需执行 Graph 状态机或确定性 YAML 工作流（支持 DAG 并行 fan-out、隔离 worktree 写码自动 3-way 合并、verify 门禁与预算感知环回、Checkpoint 续跑/分叉与 HITL 人工决策恢复）。普通问答或简单小改动请勿滥用。",
          parameters: {
            type: "object",
            properties: {
              action: {
                type: "string",
                enum: ["run", "list", "runs", "inspect", "resume", "fork"],
                description:
                  "操作类型：run（默认，运行指定工作流）、list（列出可用工作流）、runs（列出历史运行）、inspect（查看检查点时间线）、resume（续跑或提交人工决策）、fork（从历史检查点分叉重跑）",
              },
              name: {
                type: "string",
                description: "action=run 时必填：工作流名称（如 repo-check / pr-review / graph-delivery）或 YAML 路径",
              },
              input: {
                type: "string",
                description: "传给工作流的任务目标或附加参数",
              },
              vars: {
                type: "object",
                description: "可选自定义模板变量键值对（供 {{vars.<k>}} 插值）",
              },
              run_id: {
                type: "string",
                description: "action=inspect/resume/fork 时的目标运行 ID",
              },
              checkpoint_id: {
                type: "string",
                description: "action=fork 时的目标检查点 ID",
              },
              choice: {
                type: "string",
                description: "action=resume/fork 时注入的人工选项决策（用于恢复 paused_for_human）",
              },
              note: {
                type: "string",
                description: "action=resume/fork 时注入的人工补充说明",
              },
              restore_snapshot: {
                type: "boolean",
                description: "action=fork 时是否同步回溯对应工作区快照（默认 false）",
              },
            },
          },
        },
        async execute(args, toolCtx) {
          if (workflowActive) {
            return {
              output: "错误: 当前已在 Workflow/Graph 执行中，禁止递归嵌套调用 run_workflow。",
              isError: true,
            };
          }
          const action =
            typeof args.action === "string" ? args.action.trim().toLowerCase() : "run";

          // 在 Goal 自治闭环内按写能力分级放行：允许只读查询与纯只读确定性工作流，禁止写型 Graph 防双状态机写冲突
          if (isGoalEngineActive()) {
            const isQueryAction =
              action === "list" || action === "runs" || action === "inspect";
            if (!isQueryAction) {
              if (action !== "run") {
                return {
                  output:
                    "错误: 当前处于 Goal 自治闭环内，禁止执行会修改状态的 resume/fork，仅允许只读查询或纯只读工作流。",
                  isError: true,
                };
              }
              const targetName = typeof args.name === "string" ? args.name.trim() : "";
              const targetWf = discoverWorkflows(toolCtx.cwd).find(
                (w) => w.name === targetName,
              );
              if (!targetWf || !isWorkflowReadOnly(targetWf)) {
                return {
                  output:
                    `错误: 当前处于 Goal 自治闭环内，为避免双状态机写冲突，仅允许调用纯只读确定性工作流（"${targetName || "(未指定)"}" 非只读或未发现）。`,
                  isError: true,
                };
              }
            }
          }

          const buildPatternArgs = (): string | null => {
            if (action === "list") return "list";
            if (action === "runs") return "runs";
            if (action === "inspect") {
              const rid = typeof args.run_id === "string" ? args.run_id.trim() : "";
              return rid ? `inspect ${rid}` : null;
            }
            if (action === "resume" || action === "fork") {
              const rid = typeof args.run_id === "string" ? args.run_id.trim() : "";
              const cpId =
                typeof args.checkpoint_id === "string" ? args.checkpoint_id.trim() : "";
              if (!rid || (action === "fork" && !cpId)) return null;
              const parts = [action, rid, ...(action === "fork" ? [cpId] : [])];
              if (typeof args.choice === "string" && args.choice.trim()) {
                parts.push(`--choice ${JSON.stringify(args.choice.trim())}`);
              }
              if (typeof args.note === "string" && args.note.trim()) {
                parts.push(`--note ${JSON.stringify(args.note.trim())}`);
              }
              if (args.restore_snapshot === true) {
                parts.push("--restore-snapshot");
              }
              return parts.join(" ");
            }
            const name = typeof args.name === "string" ? args.name.trim() : "";
            if (!name) return null;
            const input = typeof args.input === "string" ? args.input.trim() : "";
            const fullSpec = input ? `${name} ${input}` : name;
            if (args.vars && typeof args.vars === "object" && !Array.isArray(args.vars)) {
              const cleanVars: Record<string, string> = {};
              for (const [k, v] of Object.entries(args.vars as Record<string, unknown>)) {
                cleanVars[k] = String(v ?? "");
              }
              return JSON.stringify({ name: fullSpec, vars: cleanVars });
            }
            return fullSpec;
          };

          const patternArgs = buildPatternArgs();
          if (!patternArgs) {
            return {
              output:
                "错误: 缺少必填参数（run 需 name；inspect/resume 需 run_id；fork 需 run_id 与 checkpoint_id）。",
              isError: true,
            };
          }

          workflowActive = true;
          try {
            const nestedTools = createNestedGoalTools(options.tools);
            const wfMessages: Message[] = [{ role: "user", content: patternArgs }];
            let finishReason = "stop";
            let steps = 0;
            for await (const ev of workflowPattern.run({
              client: currentClient,
              model: currentModel,
              fastModel: currentFastModel,
              messages: wfMessages,
              tools: nestedTools,
              hooks: options.hooks,
              cwd: toolCtx.cwd,
              maxSteps: currentConfig.maxSteps,
              signal: toolCtx.signal,
              patternArgs,
              snapshotManager: options.snapshots ?? null,
            })) {
              if (ev.type === "done") {
                finishReason = ev.finishReason ?? "stop";
                steps = ev.steps;
              }
            }
            const reply =
              [...wfMessages]
                .reverse()
                .find((m) => m.role === "assistant")
                ?.content.trim() ?? "(工作流已结束，无文本输出)";
            const pausedHint =
              finishReason === "paused_for_human"
                ? "\n\n[提示] 工作流已暂停等待人工决策。请向用户确认选项后，使用 `run_workflow(action=\"resume\", run_id=\"...\", choice=\"...\")` 恢复执行。"
                : "";
            return {
              output: `[workflow:${finishReason} · steps=${steps}]\n${reply}${pausedHint}`,
              isError: finishReason === "workflow_failed",
            };
          } finally {
            workflowActive = false;
          }
        },
      });
    },
  });
}
