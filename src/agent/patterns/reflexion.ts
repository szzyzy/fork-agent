import { completeText } from "../../llm/complete.ts";
import { resolveHealthyFastModel } from "../../llm/health.ts";
import type { Message } from "../../llm/types.ts";
import { runAgentLoop } from "../loop.ts";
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

function extractLastUserGoal(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "user" && m.content.trim()) return m.content.trim();
  }
  return "";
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
            ? `已携带 ${episodicReflections.length} 条历史反思记忆进行针对性改进`
            : "产出初版方案与改动",
      };

      const iterMessages: Message[] = [...baseMessages];
      if (episodicReflections.length > 0) {
        const memBlock = episodicReflections
          .map((r, i) => `${i + 1}. ${r}`)
          .join("\n");
        iterMessages.push({
          role: "user",
          content:
            `[Reflexion 反思记忆 · 第 ${iter}/${maxIters} 轮改进]\n` +
            `前几轮评审指出的问题与教训如下，请逐项修正并输出更高质量的最终结果：\n${memBlock}`,
        });
      }

      const startIdx = iterMessages.length;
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

      bestReply = iterReply.trim();
      bestMessagesDelta = iterMessages.slice(startIdx);

      // 最后一轮无需再评审
      if (iter >= maxIters || ctx.signal?.aborted) break;

      // ── Critic / Evaluator 独立批判评审 ──
      yield {
        type: "pattern_phase",
        pattern: "reflexion",
        phase: `Critic 批判评审 (阈值 ${passThreshold}/10)`,
        detail: `正在评估第 ${iter} 轮产出质量...`,
      };

      const criticPrompt = [
        "你是一名严格的 Reflexion 批判评审专家（Critic）。请从准确性、完整性、边界情况、工程质量四个维度，对执行者的回复打分（1~10）。",
        `达标阈值：${passThreshold} 分。若低于阈值或存在明显遗漏/工具报错未修复，必须给出具体 critique 与可执行的下一轮反思要点 reflection。`,
        '仅输出合法 JSON（不要 markdown 代码块）：{"score": 8, "passed": true, "critique": "简评", "reflection": "下轮必须修正的具体动作"}',
        "",
        `用户原始需求：${userGoal}`,
        `本轮是否出现工具错误：${iterHadToolError ? "是" : "否"}`,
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

    // 仅将最终最优一轮的消息落回主会话历史，保持上下文干净
    if (bestMessagesDelta.length > 0) {
      for (const m of bestMessagesDelta) ctx.messages.push(m);
    } else if (bestReply) {
      ctx.messages.push({ role: "assistant", content: bestReply });
    }

    yield {
      type: "done",
      steps: totalSteps,
      finishReason: ctx.signal?.aborted ? "aborted" : "stop",
      hitMaxSteps: false,
    };
  },
};
