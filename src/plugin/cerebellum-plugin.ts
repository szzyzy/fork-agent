import {
  CEREBELLUM_TASKS,
  registerBuiltinCerebellumTasks,
  type CerebellumHub,
  type ToolDistillOutput,
  type WatchdogCoachInput,
  type WatchdogCoachOutput,
} from "../agent/cerebellum/index.ts";
import { createLogger } from "../logger.ts";
import { definePlugin, type ForkPlugin } from "./kernel.ts";

const log = createLogger("cerebellum:plugin");

const DISTILLABLE_TOOLS = new Set([
  "bash",
  "grep",
  "glob",
  "web_fetch",
  "web_search",
  "subagent",
]);

function isDistillableTool(toolName: string): boolean {
  return DISTILLABLE_TOOLS.has(toolName) || toolName.startsWith("mcp_");
}

function extractOverflowPointer(text: string): string | undefined {
  const m = text.match(/完整输出已保存至[:：]\s*([^\s\]]+)/);
  return m?.[1];
}

export interface CreateCerebellumPluginOptions {
  hub: CerebellumHub;
  /** 触发感官降噪的最小输出字符数（默认 4500） */
  distillMinChars?: number;
  /** 触发伴随监工的连续报错阈值（默认 2） */
  watchdogErrorThreshold?: number;
  /** 禁用 Hook 名集合（透传自 config.disabledHooks） */
  disabledHooks?: string[];
}

export function formatCerebellumStatusText(hub: CerebellumHub): string {
  const snap = hub.getSnapshot();
  const bpText = snap.backpressureActive
    ? `已激活（至 ${new Date(snap.backpressureUntil).toLocaleTimeString()}，P3 后台自动排队）`
    : "正常（无背压）";
  const lines = [
    "🧠 小脑协作中枢状态 (CerebellumHub)",
    `  背压状态:   ${bpText}`,
    `  已注册任务: ${snap.registeredTasks.length} 个 (${snap.registeredTasks.join(", ") || "无"})`,
    `  累计调用:   ${snap.totalCalls} 次 · 0ms 规则拦截率 ${(snap.ruleHitRate * 100).toFixed(1)}% · 缓存命中率 ${(snap.cacheHitRate * 100).toFixed(1)}%`,
    `  估算省币:   约 ${snap.totalSavedTokens.toLocaleString()} Tokens`,
    `  P3 持久化队列: ${snap.pendingJobs} 条待续跑`,
  ];

  const entries = Object.entries(snap.tasks);
  if (entries.length > 0) {
    lines.push("  分任务明细:");
    for (const [id, m] of entries) {
      const avgMs = m.latencySamples > 0 ? Math.round(m.totalLatencyMs / m.latencySamples) : 0;
      lines.push(
        `    - ${id}: rule=${m.ruleHits} cache=${m.cacheHits} llm=${m.llmCalls} fallback=${m.fallbackCalls} degraded=${m.degraded} queued=${m.queued} avg=${avgMs}ms saved≈${m.estimatedSavedTokens}tok`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * 内置小脑协作中枢插件（Mini-Cordis 标准服务）：
 * 1. 通过 ctx.provide("cerebellum", hub) 向所有内置与第三方插件开放小脑能力扩展；
 * 2. 注册内置任务（preflight.bundle / tool.distill / watchdog.coach）；
 * 3. 注册零侵入 afterTool 感官降噪与异常监工 Hook + afterTurn 错峰消费 P3 队列；
 * 4. 提供 /cerebellum 命令用于实时观测与运维。
 */
export function createCerebellumPlugin(
  options: CreateCerebellumPluginOptions,
): ForkPlugin {
  const { hub } = options;
  const distillMinChars = options.distillMinChars ?? 4_500;
  const watchdogThreshold = options.watchdogErrorThreshold ?? 2;
  const disabledSet = new Set(
    (options.disabledHooks ?? []).map((n) => n.toLowerCase()),
  );

  return definePlugin({
    name: "cerebellum",
    version: "1.0.0",
    description:
      "小脑统一协作中枢：提供 P0~P3 优先级舱壁、429 背压、持久化指标与后台续跑队列、感官降噪与异常监工",

    setup(ctx) {
      const cfgDistill =
        typeof ctx.config.distill_min_chars === "number" &&
        Number.isFinite(ctx.config.distill_min_chars) &&
        ctx.config.distill_min_chars >= 200
          ? Math.floor(ctx.config.distill_min_chars)
          : distillMinChars;
      const cfgWatchdog =
        typeof ctx.config.watchdog_error_threshold === "number" &&
        Number.isFinite(ctx.config.watchdog_error_threshold) &&
        ctx.config.watchdog_error_threshold >= 1
          ? Math.floor(ctx.config.watchdog_error_threshold)
          : watchdogThreshold;
      const taskDisposers = registerBuiltinCerebellumTasks(hub);
      for (const dispose of taskDisposers) {
        ctx.onDispose(dispose);
      }

      ctx.provide("cerebellum", hub);
      ctx.onDispose(() => {
        hub.dispose();
      });

      // 按作用域（cwd）隔离运行态轨迹，防止并发 Subagent / 多工作区会话互相串扰
      interface WatchdogScopeState {
        recentUserGoal: string;
        consecutiveToolErrors: number;
        coachedThisTurn: boolean;
        recentSteps: WatchdogCoachInput["recentSteps"];
      }
      const MAX_SCOPES = 32;
      const scopeStates = new Map<string, WatchdogScopeState>();
      const getScopeState = (scopeKey: string): WatchdogScopeState => {
        const existing = scopeStates.get(scopeKey);
        if (existing) return existing;
        if (scopeStates.size >= MAX_SCOPES) {
          const oldest = scopeStates.keys().next().value;
          if (oldest !== undefined) scopeStates.delete(oldest);
        }
        const created: WatchdogScopeState = {
          recentUserGoal: "",
          consecutiveToolErrors: 0,
          coachedThisTurn: false,
          recentSteps: [],
        };
        scopeStates.set(scopeKey, created);
        return created;
      };

      // Hook 1: 感官降噪（仅处理噪声型工具的超大输出，不触碰 read_file 以保护精确编辑）
      ctx.registerHook({
        name: "cerebellum-distill",
        description: "小脑感官降噪：对超大 bash/grep/web/MCP 输出按目标提纯并保留原文指针",
        source: "builtin",
        enabled: !disabledSet.has("cerebellum-distill"),
        beforeModel(beforeCtx) {
          const st = getScopeState(beforeCtx.cwd);
          for (let i = beforeCtx.messages.length - 1; i >= 0; i--) {
            const msg = beforeCtx.messages[i];
            if (msg?.role === "user" && typeof msg.content === "string" && msg.content.trim()) {
              st.recentUserGoal = msg.content.trim().slice(0, 300);
              break;
            }
          }
        },
        async afterTool(afterCtx) {
          if (!isDistillableTool(afterCtx.call.name)) return;
          const raw = afterCtx.result.output;
          if (!raw || raw.length < cfgDistill) return;
          const st = getScopeState(afterCtx.cwd);

          const res = await hub.run<unknown, ToolDistillOutput>(
            CEREBELLUM_TASKS.TOOL_DISTILL,
            {
              toolName: afterCtx.call.name,
              rawOutput: raw,
              userGoal: st.recentUserGoal || undefined,
              overflowFilePath: extractOverflowPointer(raw),
              minChars: cfgDistill,
            },
          );
          if (!res.ok || !res.value?.compressed) return;
          return {
            result: {
              ...afterCtx.result,
              output: res.value.distilled,
            },
          };
        },
      });

      // Hook 2: 异常触发式伴随监工 + 闲时消费 P3 队列
      ctx.registerHook({
        name: "cerebellum-watchdog",
        description: "小脑伴随监工：连续工具报错时按需注入纠偏建议，并在回合结束后错峰消费 P3 队列",
        source: "builtin",
        enabled: !disabledSet.has("cerebellum-watchdog"),
        async afterTool(afterCtx) {
          const st = getScopeState(afterCtx.cwd);
          const ok = !afterCtx.result.isError;
          st.recentSteps.push({
            toolName: afterCtx.call.name,
            argsPreview: afterCtx.call.arguments.slice(0, 140),
            ok,
            outputPreview: afterCtx.result.output.slice(0, 220),
          });
          if (st.recentSteps.length > 6) st.recentSteps.shift();

          if (ok) {
            st.consecutiveToolErrors = 0;
            return;
          }

          st.consecutiveToolErrors += 1;
          if (st.coachedThisTurn || st.consecutiveToolErrors < cfgWatchdog) {
            return;
          }

          st.coachedThisTurn = true;
          const res = await hub.run<WatchdogCoachInput, WatchdogCoachOutput>(
            CEREBELLUM_TASKS.WATCHDOG_COACH,
            {
              userGoal: st.recentUserGoal || "完成当前任务",
              signalKind: "repeated_error",
              recentSteps: [...st.recentSteps],
            },
          );
          if (!res.ok || !res.value?.shouldPivot || !res.value.advice) return;
          return {
            result: {
              ...afterCtx.result,
              output: `${afterCtx.result.output}\n\n<cerebellum_coach>\n${res.value.advice}\n</cerebellum_coach>`,
            },
          };
        },
        afterTurn(turnCtx) {
          const st = scopeStates.get(turnCtx.cwd);
          if (st) {
            st.consecutiveToolErrors = 0;
            st.coachedThisTurn = false;
            st.recentSteps.length = 0;
          }
          // 错峰异步消费持久化 P3 后台队列，不阻塞主交互
          void hub.drainPendingJobs(2).catch((err) => {
            log.debug("后台消费小脑 P3 队列异常", {
              error: err instanceof Error ? err.message : String(err),
            });
          });
        },
      });

      // 命令分发（表驱动，无 if/else 链）
      const subHandlers: Record<string, () => Promise<void> | void> = {
        status: () => {
          console.log(formatCerebellumStatusText(hub));
        },
        tasks: () => {
          const list = hub.listTasks();
          if (list.length === 0) {
            console.log("当前未注册任何小脑任务。\n");
            return;
          }
          const rows = list.map(
            (t) =>
              `  - ${t.id} [${t.priority}${t.durable ? "·durable" : ""}] ${t.description ?? ""}`,
          );
          console.log(`已注册小脑任务 (${list.length}):\n${rows.join("\n")}\n`);
        },
        drain: async () => {
          const res = await hub.drainPendingJobs(10);
          console.log(
            `已处理 P3 待办 ${res.processed} 条（成功 ${res.succeeded}，剩余 ${res.remaining}）。\n`,
          );
        },
        flush: () => {
          hub.flush();
          console.log("已将小脑统计与持久化状态同步落盘。\n");
        },
      };

      ctx.registerCommand({
        name: "/cerebellum",
        usage: "/cerebellum [status | tasks | drain | flush]",
        desc: "查看小脑协作中枢运行统计、背压状态、注册任务或手动消费持久化 P3 队列",
        takesArgs: true,
        subcommands: [
          { name: "status", desc: "查看小脑中枢汇总与分任务 ROI 指标（默认）" },
          { name: "tasks", desc: "列出全部已注册的内置与插件小脑任务" },
          { name: "drain", desc: "立即消费持久化 P3 后台待办队列" },
          { name: "flush", desc: "立即将内存指标落盘至 .forkagent/cerebellum" },
        ],
        async execute(args) {
          const sub = (args.trim().split(/\s+/)[0] || "status").toLowerCase();
          const handler = subHandlers[sub];
          if (!handler) {
            console.log("用法: /cerebellum [status | tasks | drain | flush]\n");
            return;
          }
          await handler();
        },
      });
    },
  });
}
