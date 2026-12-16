import { completeText } from "../../llm/complete.ts";
import { resolveHealthyFastModel } from "../../llm/health.ts";
import type { Message } from "../../llm/types.ts";
import { runAgentLoop } from "../loop.ts";
import type { AgentPattern, PatternEvent, PatternRunContext } from "./types.ts";

export interface PlanStep {
  id: number;
  title: string;
  objective: string;
}

/**
 * 纯函数：从 Planner 输出中解析结构化步骤清单（支持 JSON 数组与 Markdown 编号列表双兜底）
 */
export function parsePlanSteps(raw: string, maxItems = 8): PlanStep[] {
  const trimmed = raw.trim();
  // 1. 优先尝试提取 JSON 数组
  const jsonMatch = trimmed.match(/\[[\s\S]*\]/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as unknown;
      if (Array.isArray(parsed)) {
        const steps: PlanStep[] = [];
        for (const item of parsed) {
          if (typeof item === "string" && item.trim()) {
            steps.push({
              id: steps.length + 1,
              title: item.trim().slice(0, 60),
              objective: item.trim(),
            });
          } else if (item && typeof item === "object") {
            const obj = item as Record<string, unknown>;
            const title =
              typeof obj.title === "string"
                ? obj.title.trim()
                : typeof obj.step === "string"
                  ? obj.step.trim()
                  : "";
            const objective =
              typeof obj.objective === "string"
                ? obj.objective.trim()
                : typeof obj.detail === "string"
                  ? obj.detail.trim()
                  : title;
            if (title || objective) {
              steps.push({
                id: steps.length + 1,
                title: (title || objective).slice(0, 60),
                objective: objective || title,
              });
            }
          }
          if (steps.length >= maxItems) break;
        }
        if (steps.length > 0) return steps;
      }
    } catch {
      // 回退到行解析
    }
  }

  // 2. 兜底解析 `1. ...` / `- ...` 行列表
  const steps: PlanStep[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const m = line.trim().match(/^(?:\d+[.)、]|[-*])\s+(.+)$/);
    if (!m) continue;
    const text = m[1]!.trim();
    if (!text) continue;
    steps.push({
      id: steps.length + 1,
      title: text.slice(0, 60),
      objective: text,
    });
    if (steps.length >= maxItems) break;
  }
  return steps;
}

const PLAN_STEP_NAV_TAG = "[Plan-and-Execute · 当前执行第 ";

function extractLastUserGoal(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "user" && m.content.trim()) {
      return m.content.trim();
    }
  }
  return "";
}

/**
 * 提取多轮历史关键上下文摘要（不含最后一条当前 user 目标），确保 Planner 知晓前序讨论共识与已确认方案
 */
function buildPriorConversationDigest(messages: Message[]): string {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "user" && messages[i]!.content.trim()) {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx <= 0) return "";
  const prior = messages
    .slice(0, lastUserIdx)
    .filter((m) => (m.role === "user" || m.role === "assistant") && m.content.trim())
    .slice(-6)
    .map((m) => `- [${m.role}]: ${m.content.replace(/\s+/g, " ").slice(0, 220)}`);
  return prior.length > 0 ? `\n前序对话背景：\n${prior.join("\n")}\n` : "";
}

/**
 * 将共享递增执行链中的真实工具调用轨迹（assistant+tool）与最终总结收敛回主会话历史，
 * 过滤掉内部步骤导航 user 消息，保持 SessionTree / /tree / /export 干净且不断裂 tool_call_id 配对。
 */
function commitSharedExecutionMessages(
  targetMessages: Message[],
  addedMessages: Message[],
  finalSummary: string,
): void {
  for (const msg of addedMessages) {
    if (msg.role === "user" && msg.content.startsWith(PLAN_STEP_NAV_TAG)) {
      continue;
    }
    if (msg.role === "assistant" && (!msg.toolCalls || msg.toolCalls.length === 0)) {
      // 中间步骤的纯文本小结统一收敛进末尾 finalSummary，避免连续多条纯文本 assistant 堆叠
      continue;
    }
    targetMessages.push(msg);
  }
  targetMessages.push({ role: "assistant", content: finalSummary });
}

/**
 * Plan-and-Execute（规划 → 逐步执行 → 异常重规划 → 汇总）执行范式：
 * 先由 Planner 将复杂目标拆解为清晰的步骤清单，再由 Executor 逐项推进；
 * 任一步遇到工具错误时触发一次 Re-plan 动态修正剩余计划，避免盲目试错。
 */
export const planExecutePattern: AgentPattern = {
  name: "plan-execute",
  label: "Plan-Execute",
  icon: "☑",
  description: "先规划结构化步骤清单，再逐项执行并在遇阻时自动 Re-plan 重规划",
  source: "builtin",
  async *run(ctx: PatternRunContext): AsyncGenerator<PatternEvent> {
    const userGoal = extractLastUserGoal(ctx.messages);
    const priorDigest = buildPriorConversationDigest(ctx.messages);
    const totalBudget = ctx.maxSteps ?? 50;
    let totalSteps = 0;

    // ── Phase 1: Planner 生成结构化步骤清单 ──
    yield {
      type: "pattern_phase",
      pattern: "plan-execute",
      phase: "Planner 拆解计划",
      detail: "正在将目标拆解为可执行的有序步骤...",
    };

    const planPrompt = [
      "你是严谨的任务规划器（Planner）。请把用户目标拆解为 2~6 个顺序清晰、粒度适中的可执行步骤。",
      '仅输出合法 JSON 数组（不要 markdown 代码块或多余文字）：[{"title":"步骤简述","objective":"具体要做的检查/修改/验证"}]',
      "",
      `工作目录：${ctx.cwd}`,
      ...(priorDigest ? [priorDigest.trim()] : []),
      `用户目标：${userGoal}`,
    ].join("\n");

    const planRes = await completeText({
      client: ctx.client,
      model: ctx.model,
      prompt: planPrompt,
      temperature: 0.1,
      signal: ctx.signal,
    });
    if (planRes.usage) {
      yield { type: "usage", usage: planRes.usage };
    }

    let steps = parsePlanSteps(planRes.text, 6);
    if (steps.length === 0) {
      // 若模型未输出有效步骤，优雅降级为单步 ReAct
      yield {
        type: "pattern_phase",
        pattern: "plan-execute",
        phase: "单步直达",
        detail: "目标无需拆步，直接进入执行",
      };
      yield* runAgentLoop(ctx);
      return;
    }

    const planSummaryLines = steps
      .map((s, idx) => `  ${idx + 1}. ${s.title}`)
      .join("\n");
    yield {
      type: "pattern_phase",
      pattern: "plan-execute",
      phase: `已生成 ${steps.length} 步执行计划`,
      detail: `\n${planSummaryLines}`,
    };

    // ── Phase 2: Executor 共享递增上下文逐项执行（保前序已读源码 + 复用 Prompt Cache 前缀）+ 证据感知 Re-plan ──
    const workMessages: Message[] = [...ctx.messages];
    const initialWorkLen = workMessages.length;
    const completedNotes: string[] = [];
    let lastStepReply = "";
    let replanned = false;
    let idx = 0;

    while (idx < steps.length) {
      if (ctx.signal?.aborted) break;
      const step = steps[idx]!;
      const stepNo = idx + 1;
      yield {
        type: "pattern_phase",
        pattern: "plan-execute",
        phase: `Executor [${stepNo}/${steps.length}] ${step.title}`,
        detail: step.objective !== step.title ? step.objective : undefined,
      };

      const perStepMax = Math.max(
        3,
        Math.min(8, Math.ceil((totalBudget - totalSteps) / Math.max(1, steps.length - idx)) + 1),
      );
      workMessages.push({
        role: "user",
        content:
          `${PLAN_STEP_NAV_TAG}${stepNo}/${steps.length} 步]\n` +
          `总目标：${userGoal}\n` +
          `本步任务：${step.title}\n` +
          `执行要求：${step.objective}\n` +
          `请直接复用上方已获取的历史上下文与工具读取结果推进本步（切勿重复读取已读文件），完成后简明汇报本步结果。`,
      });

      let stepHadError = false;
      const stepErrors: string[] = [];
      let stepReply = "";

      for await (const ev of runAgentLoop({
        ...ctx,
        messages: workMessages,
        maxSteps: perStepMax,
      })) {
        if (ev.type === "done") {
          totalSteps += ev.steps;
          continue;
        }
        if (ev.type === "tool_call_end" && ev.result.isError) {
          stepHadError = true;
          stepErrors.push(
            `${ev.call.name}: ${ev.result.output.replace(/\s+/g, " ").slice(0, 180)}`,
          );
        }
        if (ev.type === "text_delta") {
          stepReply += ev.text;
        }
        yield ev;
      }

      if (stepReply.trim()) lastStepReply = stepReply.trim();
      const clippedReply = stepReply.trim().slice(0, 400) || "(已完成)";
      completedNotes.push(`- [第${stepNo}步 ${stepHadError ? "⚠含异常" : "✓"}] ${step.title}: ${clippedReply}`);

      // 若本步出现工具错误且还有剩余步骤且尚未重规划，携带真实报错证据触发一次轻量 Re-planner
      if (stepHadError && !replanned && idx < steps.length - 1 && !ctx.signal?.aborted) {
        replanned = true;
        yield {
          type: "pattern_phase",
          pattern: "plan-execute",
          phase: "Re-planner 动态修订剩余计划",
          detail: `第 ${stepNo} 步遇到工具异常，正在重新评估剩余 ${steps.length - stepNo} 步...`,
        };
        const remaining = steps.slice(idx + 1);
        try {
          const replanRes = await completeText({
            client: ctx.client,
            model: resolveHealthyFastModel(ctx.client, ctx.fastModel, ctx.model),
            prompt: [
              "你是任务重规划器（Re-planner）。刚才的步骤出现工具异常，请结合真实报错证据与已完成进度修订剩余步骤。",
              '仅输出修订后的剩余步骤 JSON 数组：[{"title":"...","objective":"..."}]',
              `总目标：${userGoal}`,
              `已完成进度：\n${completedNotes.join("\n")}`,
              ...(stepErrors.length > 0
                ? [`本步工具报错证据：\n${stepErrors.slice(0, 4).map((e) => `- ${e}`).join("\n")}`]
                : []),
              `原剩余步骤：${JSON.stringify(remaining)}`,
            ].join("\n"),
            temperature: 0.1,
            signal: ctx.signal,
          });
          if (replanRes.usage) yield { type: "usage", usage: replanRes.usage };
          const revised = parsePlanSteps(replanRes.text, 5);
          if (revised.length > 0) {
            steps = [...steps.slice(0, idx + 1), ...revised];
            yield {
              type: "pattern_phase",
              pattern: "plan-execute",
              phase: `计划已修订（剩余 ${revised.length} 步）`,
              detail: revised.map((s, i) => `${i + 1}. ${s.title}`).join(" → "),
            };
          }
        } catch {
          // 重规划失败则继续原计划
        }
      }

      idx++;
    }

    // ── Phase 3: 保留完整真实工具轨迹并写入汇总 assistant 消息到会话历史 ──
    const finalSummary = [
      ...(lastStepReply ? [lastStepReply, ""] : []),
      `已完成 Plan-and-Execute（共 ${completedNotes.length} 步）：`,
      ...completedNotes,
    ].join("\n");
    commitSharedExecutionMessages(
      ctx.messages,
      workMessages.slice(initialWorkLen),
      finalSummary,
    );

    yield {
      type: "done",
      steps: totalSteps,
      finishReason: ctx.signal?.aborted ? "aborted" : "stop",
      hitMaxSteps: false,
    };
  },
};
