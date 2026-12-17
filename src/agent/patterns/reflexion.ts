/**
 * Reflexion 自我反思执行范式。
 * 注意：纯模型自我反思 Token 开销高且存在幻觉收敛风险；
 * 涉及代码修改、测试验证或可自动化判定任务，**优先使用 `/goal --verify "<cmd>"` 挂载外部真值校验器**。
 */
import { completeText } from "../../llm/complete.ts";
import { resolveHealthyFastModel } from "../../llm/health.ts";
import type { Message, ToolCall } from "../../llm/types.ts";
import type { ToolRegistry } from "../../tools/types.ts";
import { isToolCallReadOnly, runAgentLoop } from "../loop.ts";
import type { AgentPattern, PatternEvent, PatternRunContext } from "./types.ts";

export interface CriticEvaluation {
  score: number;
  passed: boolean;
  critique: string;
  reflection: string;
}

/**
 * 纯函数：解析 Critic 批判评审 JSON 输出（容错处理代码块与边界值）
 */
export function parseCriticResult(
  raw: string,
  passThreshold = 8,
): CriticEvaluation {
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) {
    return {
      score: passThreshold,
      passed: true,
      critique: "评审输出非结构化，默认放行",
      reflection: "",
    };
  }
  try {
    const parsed = JSON.parse(m[0]) as Record<string, unknown>;
    const rawScore = Number(parsed.score);
    const score = Number.isFinite(rawScore)
      ? Math.max(1, Math.min(10, Math.round(rawScore)))
      : passThreshold;
    const passed =
      typeof parsed.passed === "boolean"
        ? parsed.passed && score >= passThreshold
        : score >= passThreshold;
    const critique =
      typeof parsed.critique === "string" ? parsed.critique.trim() : "";
    const reflection =
      typeof parsed.reflection === "string"
        ? parsed.reflection.trim()
        : critique;
    return { score, passed, critique, reflection };
  } catch {
    return {
      score: passThreshold,
      passed: true,
      critique: "评审 JSON 解析失败，默认放行",
      reflection: "",
    };
  }
}

export function parseReflexionOptions(patternArgs?: string): {
  maxIters: number;
  passThreshold: number;
} {
  let maxIters = 3;
  let passThreshold = 8;
  if (!patternArgs) return { maxIters, passThreshold };
  const iterMatch = patternArgs.match(/--max-iters\s+(\d+)/);
  if (iterMatch) {
    const n = Number(iterMatch[1]);
    if (Number.isFinite(n) && n >= 1 && n <= 8) maxIters = n;
  }
  const scoreMatch = patternArgs.match(/--threshold\s+(\d+)/);
  if (scoreMatch) {
    const n = Number(scoreMatch[1]);
    if (Number.isFinite(n) && n >= 1 && n <= 10) passThreshold = n;
  }
  return { maxIters, passThreshold };
}

const REFLEXION_MEM_TAG = "[Reflexion 反思记忆 · 第 ";

function extractLastUserGoal(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "user" && m.content.trim()) return m.content.trim();
  }
  return "";
}

interface IterationToolEvidence {
  totalCalls: number;
  mutatedWorkspace: boolean;
  modifiedFiles: string[];
  verifyCommands: string[];
  unresolvedErrors: string[];
  summaryText: string;
}

/**
 * 从本轮 Actor 真实工具轨迹中提炼客观执行证据，供 Critic 基于事实而非仅凭口头自述评审，
 * 同时判断本轮是否已修改工作区磁盘文件以决定下一轮走“增量状态连续修复”还是“无副作用干净重写”。
 */
export function summarizeIterationToolEvidence(
  deltaMessages: Message[],
  tools: ToolRegistry,
): IterationToolEvidence {
  const callById = new Map<string, ToolCall>();
  let totalCalls = 0;
  let mutatedWorkspace = false;
  const modifiedFiles = new Set<string>();
  const verifyCommands: string[] = [];
  const latestErrorByTool = new Map<string, string>();

  for (const m of deltaMessages) {
    if (m.role === "assistant" && m.toolCalls) {
      for (const tc of m.toolCalls) {
        totalCalls++;
        callById.set(tc.id, tc);
        if (!isToolCallReadOnly(tc, tools)) {
          mutatedWorkspace = true;
        }
        try {
          const parsed = JSON.parse(tc.arguments || "{}") as Record<string, unknown>;
          if ((tc.name === "write" || tc.name === "edit") && typeof parsed.path === "string") {
            modifiedFiles.add(parsed.path.trim());
          }
          if (tc.name === "bash" && typeof parsed.command === "string") {
            verifyCommands.push(parsed.command.trim().slice(0, 80));
          }
        } catch {
          // 忽略非 JSON 参数
        }
      }
      continue;
    }
    if (m.role === "tool" && m.toolCallId) {
      const tc = callById.get(m.toolCallId);
      const toolName = tc?.name ?? m.name ?? "tool";
      const trimmed = m.content.trim();
      const isErr =
        trimmed.startsWith("Error:") ||
        trimmed.startsWith("错误:") ||
        trimmed.startsWith("⛔") ||
        /^exit_code=(?!0\b)\d+/.test(trimmed);
      if (isErr) {
        latestErrorByTool.set(
          toolName,
          `${toolName}: ${trimmed.replace(/\s+/g, " ").slice(0, 180)}`,
        );
      } else {
        // 同名工具后续成功执行视为已自纠恢复
        latestErrorByTool.delete(toolName);
      }
    }
  }

  const unresolvedErrors = [...latestErrorByTool.values()];
  const lines: string[] = [`- 工具调用总数: ${totalCalls}`];
  if (modifiedFiles.size > 0) {
    lines.push(`- 已修改文件: ${[...modifiedFiles].slice(0, 10).join(", ")}`);
  }
  if (verifyCommands.length > 0) {
    lines.push(`- 已执行命令: ${verifyCommands.slice(-4).join(" | ")}`);
  }
  if (unresolvedErrors.length > 0) {
    lines.push(`- 未消除的工具报错 (${unresolvedErrors.length}): ${unresolvedErrors.join(" ; ")}`);
  }

  return {
    totalCalls,
    mutatedWorkspace,
    modifiedFiles: [...modifiedFiles],
    verifyCommands,
    unresolvedErrors,
    summaryText: lines.join("\n"),
  };
}

function commitReflexionMessages(
  targetMessages: Message[],
  deltaMessages: Message[],
  fallbackReply: string,
): void {
  const withoutSynthetic = deltaMessages.filter(
    (msg) => !(msg.role === "user" && msg.content.startsWith(REFLEXION_MEM_TAG)),
  );
  const cleaned: Message[] = [];
  for (let i = 0; i < withoutSynthetic.length; i++) {
    const msg = withoutSynthetic[i]!;
    const isLast = i === withoutSynthetic.length - 1;
    if (
      !isLast &&
      msg.role === "assistant" &&
      (!msg.toolCalls || msg.toolCalls.length === 0)
    ) {
      continue;
    }
    cleaned.push(msg);
  }
  if (cleaned.length > 0) {
    for (const m of cleaned) targetMessages.push(m);
    if (cleaned[cleaned.length - 1]!.role !== "assistant") {
      targetMessages.push({
        role: "assistant",
        content: fallbackReply || "(已中止)",
      });
    }
  } else if (fallbackReply) {
    targetMessages.push({ role: "assistant", content: fallbackReply });
  }
}

/**
 * Reflection / Reflexion（执行 → 批判打分 → 提炼反思记忆 → 迭代改进）执行范式：
 * 每一轮 Actor 产出后，由 Critic 独立挑刺打分（1~10），未达阈值时将根因浓缩为
 * Episodic Reflection Memory 注入下一轮 Actor，避免在同一处反复犯错。
 */
export const reflexionPattern: AgentPattern = {
  name: "reflexion",
  label: "Reflexion",
  icon: "⟳",
  description: "Actor 执行 → Critic 批判打分 → 提炼反思记忆迭代优化（适合高质量写码/审查/写作）",
  source: "builtin",
  async *run(ctx: PatternRunContext): AsyncGenerator<PatternEvent> {
    const { maxIters, passThreshold } = parseReflexionOptions(ctx.patternArgs);
    const userGoal = extractLastUserGoal(ctx.messages);
    const baseMessages = [...ctx.messages];
    let statefulTrajectory: Message[] | null = null;
    const episodicReflections: string[] = [];

    let totalSteps = 0;
    let bestReply = "";
    let bestMessagesDelta: Message[] = [];

    for (let iter = 1; iter <= maxIters; iter++) {
      if (ctx.signal?.aborted) break;

      yield {
        type: "pattern_phase",
        pattern: "reflexion",
        phase: `Actor 第 ${iter}/${maxIters} 轮执行`,
        detail:
          episodicReflections.length > 0
            ? statefulTrajectory
              ? `基于已修改工作区状态与 ${episodicReflections.length} 条反思记忆增量修复`
              : `已携带 ${episodicReflections.length} 条历史反思记忆进行针对性改进`
            : "产出初版方案与改动",
      };

      // 若前序轮次已修改磁盘文件，则保持完整工具轨迹连续推进，防止“磁盘已改但上下文失忆”；纯文本/只读任务则回退干净重写
      const iterMessages: Message[] = statefulTrajectory
        ? [...statefulTrajectory]
        : [...baseMessages];
      if (episodicReflections.length > 0) {
        const memBlock = episodicReflections
          .map((r, i) => `${i + 1}. ${r}`)
          .join("\n");
        const diskNote = statefulTrajectory
          ? "\n注意：前序轮次已在工作区执行了真实文件变更（见上方工具记录），请直接在当前最新磁盘状态基础上增量修正并验证。"
          : "";
        iterMessages.push({
          role: "user",
          content:
            `${REFLEXION_MEM_TAG}${iter}/${maxIters} 轮改进]\n` +
            `前几轮评审指出的问题与教训如下，请逐项修正并输出更高质量的最终结果：${diskNote}\n${memBlock}`,
        });
      }

      const iterStartIdx = iterMessages.length;
      let iterReply = "";
      let iterHadToolError = false;

      for await (const ev of runAgentLoop({
        ...ctx,
        messages: iterMessages,
        maxSteps: Math.max(4, Math.ceil((ctx.maxSteps ?? 50) / maxIters) + 2),
      })) {
        if (ev.type === "done") {
          totalSteps += ev.steps;
          continue;
        }
        if (ev.type === "text_delta") {
          iterReply += ev.text;
        }
        if (ev.type === "tool_call_end" && ev.result.isError) {
          iterHadToolError = true;
        }
        yield ev;
      }

      const thisRoundDelta = iterMessages.slice(iterStartIdx);
      const evidence = summarizeIterationToolEvidence(thisRoundDelta, ctx.tools);
      if (evidence.mutatedWorkspace || statefulTrajectory !== null) {
        statefulTrajectory = iterMessages;
      }

      if (iterReply.trim()) {
        bestReply = iterReply.trim();
      }
      bestMessagesDelta = statefulTrajectory
        ? statefulTrajectory.slice(baseMessages.length)
        : thisRoundDelta;

      // 最后一轮无需再评审
      if (iter >= maxIters || ctx.signal?.aborted) break;

      // ── Critic / Evaluator 独立证据驱动批判评审 ──
      yield {
        type: "pattern_phase",
        pattern: "reflexion",
        phase: `Critic 批判评审 (阈值 ${passThreshold}/10)`,
        detail: `正在评估第 ${iter} 轮产出质量...`,
      };

      const criticPrompt = [
        "你是一名严格的 Reflexion 批判评审专家（Critic）。请结合客观工具执行证据，从准确性、完整性、边界情况、工程质量四个维度，对执行者的产出打分（1~10）。",
        `达标阈值：${passThreshold} 分。若存在未消除的工具报错、声称已改代码/跑测试却无对应工具证据、或遗漏关键边界，必须打低分并给出具体可执行的下一轮反思要点 reflection。`,
        '仅输出合法 JSON（不要 markdown 代码块）：{"score": 8, "passed": true, "critique": "简评", "reflection": "下轮必须修正的具体动作"}',
        "",
        `用户原始需求：${userGoal}`,
        `本轮是否出现过工具错误：${iterHadToolError ? "是" : "否"}`,
        `客观工具执行证据：\n${evidence.summaryText}`,
        `执行者本轮回复：\n${bestReply.slice(0, 3500)}`,
      ].join("\n");

      try {
        const evalRes = await completeText({
          client: ctx.client,
          model: resolveHealthyFastModel(ctx.client, ctx.fastModel, ctx.model),
          prompt: criticPrompt,
          temperature: 0,
          signal: ctx.signal,
        });
        if (evalRes.usage) yield { type: "usage", usage: evalRes.usage };

        const verdict = parseCriticResult(evalRes.text, passThreshold);
        yield {
          type: "pattern_phase",
          pattern: "reflexion",
          phase: verdict.passed
            ? `✓ 评审通过 (${verdict.score}/10)`
            : `↻ 评审打回 (${verdict.score}/10 < ${passThreshold})`,
          detail: verdict.critique || verdict.reflection,
        };

        if (verdict.passed) break;
        if (verdict.reflection) {
          episodicReflections.push(verdict.reflection);
        }
      } catch {
        // 评审异常时直接放行，不破坏主回复
        break;
      }
    }

    // 将真实工具调用链与最终最优回复落回主会话历史（剥离内部合成反思 user 消息）
    commitReflexionMessages(ctx.messages, bestMessagesDelta, bestReply);

    yield {
      type: "done",
      steps: totalSteps,
      finishReason: ctx.signal?.aborted ? "aborted" : "stop",
      hitMaxSteps: false,
    };
  },
};
