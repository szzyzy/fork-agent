import { stdin as input, stdout as output } from "node:process";
import {
  analyzeContextBudget,
  estimateTokens,
  renderBudgetBar,
} from "../agent/context.ts";
import { defineHook, type ContextHook } from "../agent/hooks.ts";
import type { Message } from "../llm/types.ts";
import { getActiveTheme } from "./theme.ts";

export type DebugAction = "next" | "inspect" | "skip" | "abort";

/**
 * 格式化即将发给 LLM 的上下文快照（标注 [NEW] 新增消息与每条估算 Token）
 */
export function formatMessagesSnapshot(
  messages: Message[],
  prevCount: number,
  maxTokens: number,
): string {
  const { colors: c } = getActiveTheme();
  const budget = analyzeContextBudget(messages);
  const bar = renderBudgetBar(budget.totalTokens, maxTokens, 16);

  const lines = [
    `${c.warning}╭─ 🐞 [Debug · 上下文快照]${c.reset} ${c.muted}messages=${messages.length} | ~${budget.totalTokens}/${maxTokens} tokens ${bar}${c.reset}`,
  ];

  messages.forEach((m, idx) => {
    const isNew = idx >= prevCount;
    const newBadge = isNew ? `${c.success}[NEW] ${c.reset}` : "      ";
    const tok = estimateTokens(m.content);
    let label: string = m.role;
    let preview = m.content.replace(/\s+/g, " ").trim().slice(0, 72);

    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      label = `assistant(calls:${m.toolCalls.map((tc) => tc.name).join(",")})`;
      if (!preview) preview = m.toolCalls[0]!.arguments.slice(0, 72);
    } else if (m.role === "tool") {
      label = `tool(${m.name})`;
    }

    lines.push(
      `${c.warning}│${c.reset} ${newBadge}${c.primary}[${idx}] ${label}${c.reset} ${c.muted}(~${tok} tok): ${preview}${c.reset}`,
    );
  });

  lines.push(`${c.warning}╰${"─".repeat(52)}${c.reset}`);
  return lines.join("\n");
}

/**
 * 等待用户单键调试指令（Enter/Space/n=下一步，m=展开完整内容，c=放行本轮，q/Ctrl+C=中止）
 */
async function waitForDebugKey(promptText: string): Promise<DebugAction> {
  if (!input.isTTY || !output.isTTY) {
    return "next";
  }

  output.write(promptText);
  return new Promise<DebugAction>((resolve) => {
    const finish = (action: DebugAction, echo: string) => {
      output.write(`${echo}\n`);
      input.off("data", onData);
      if (input.isTTY) input.setRawMode(false);
      input.pause();
      resolve(action);
    };

    const keyActionMap: Record<string, [DebugAction, string]> = {
      "\r": ["next", "→ 下一步"],
      "\n": ["next", "→ 下一步"],
      " ": ["next", "→ 下一步"],
      n: ["next", "→ 下一步"],
      N: ["next", "→ 下一步"],
      m: ["inspect", "→ 展开详情"],
      M: ["inspect", "→ 展开详情"],
      c: ["skip", "→ 放行本轮剩余断点"],
      C: ["skip", "→ 放行本轮剩余断点"],
      q: ["abort", "→ 中止本轮"],
      Q: ["abort", "→ 中止本轮"],
      "\x03": ["abort", "→ 中止本轮"],
      "\x1b": ["abort", "→ 中止本轮"],
    };

    const onData = (chunk: Buffer | string) => {
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
      const hit = keyActionMap[s];
      if (hit) finish(hit[0], hit[1]);
    };

    input.setRawMode(true);
    input.resume();
    input.on("data", onData);
  });
}

function printFullMessagesDump(messages: Message[]): void {
  const { colors: c } = getActiveTheme();
  console.log(`\n${c.primary}════ 完整 messages 详情 (${messages.length} 条) ════${c.reset}`);
  messages.forEach((m, idx) => {
    console.log(`${c.warning}--- [${idx}] role=${m.role} ---${c.reset}`);
    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      console.log(`tool_calls: ${JSON.stringify(m.toolCalls, null, 2)}`);
    }
    const content =
      m.content.length > 1800
        ? `${m.content.slice(0, 1800)}\n... [展开视图已截断，总长 ${m.content.length} 字符]`
        : m.content;
    console.log(content || "(空)");
  });
  console.log(`${c.primary}════════════════════════════════════${c.reset}`);
}

/**
 * 创建单步调试标准 ContextHook（挂载进 HookManager）：
 * - beforeModel：展示上下文快照，按 Enter/n 发送给 LLM（m 展开全文 / c 放行本轮 / q 中止）
 * - beforeTool：展示工具名与完整 JSON 入参，按 Enter/n 执行
 * - afterTool：展示新增 Token 与输出预览，按 Enter/n 追加上下文进入下一步
 */
export function createStepDebuggerHook(maxTokens: number): ContextHook {
  let skipRestOfTurn = false;
  let lastSeenMessageCount = 0;

  return defineHook({
    name: "step-debugger",
    description: "单步上下文调试断点（每步发给 LLM 与工具调用前后暂停）",
    source: "runtime",

    async beforeModel({ step, messages, model }) {
      if (skipRestOfTurn) return;
      const { colors: c } = getActiveTheme();
      console.log(
        `\n${formatMessagesSnapshot(messages, lastSeenMessageCount, maxTokens)}`,
      );
      lastSeenMessageCount = messages.length;

      while (true) {
        const action = await waitForDebugKey(
          `${c.warning}⏸ [Step ${step} · 即将调用 ${model}]${c.reset} ${c.muted}Enter/n 下一步 · m 展开上下文 · c 放行本轮 · q 中止 > ${c.reset}`,
        );
        if (action === "inspect") {
          printFullMessagesDump(messages);
          continue;
        }
        if (action === "skip") {
          skipRestOfTurn = true;
          return;
        }
        if (action === "abort") {
          console.log(`${c.warning}[Debug] 已手动中止本轮执行。${c.reset}`);
          return { abort: true, reason: "aborted_by_debugger" };
        }
        return;
      }
    },

    async beforeTool({ step, call }) {
      if (skipRestOfTurn) return;
      const { colors: c } = getActiveTheme();
      // 先重置 ANSI（防止前一段 [思考] 的暗色残留影响调试块）
      output.write(`${c.reset}\n`);
      console.log(
        `${c.warning}🐞 [Step ${step} · 准备执行工具 ${call.name}]${c.reset}\n${c.muted}args: ${call.arguments}${c.reset}`,
      );
      const action = await waitForDebugKey(
        `${c.warning}⏸ [工具断点]${c.reset} ${c.muted}Enter/n 执行工具 · c 放行本轮 · q 中止 > ${c.reset}`,
      );
      if (action === "skip") {
        skipRestOfTurn = true;
        return;
      }
      if (action === "abort") {
        console.log(`${c.warning}[Debug] 已取消工具执行并中止本轮。${c.reset}`);
        return { abort: true, reason: "aborted_by_debugger" };
      }
    },

    async afterTool({ step, call, result, durationMs }) {
      if (skipRestOfTurn) return;
      const { colors: c } = getActiveTheme();
      const addedTokens = estimateTokens(result.output);
      console.log(
        `${c.muted}🐞 [Step ${step} · 工具 ${call.name} 已返回] ${result.isError ? "ERROR" : "OK"} · ${durationMs}ms · 新增 ~${addedTokens} tokens (${result.output.length} 字符)${c.reset}`,
      );

      while (true) {
        const action = await waitForDebugKey(
          `${c.warning}⏸ [结果已写入上下文]${c.reset} ${c.muted}Enter/n 进入下一步 · m 看完整工具输出 · c 放行本轮 · q 中止 > ${c.reset}`,
        );
        if (action === "inspect") {
          console.log(`\n${c.primary}── 工具 [${call.name}] 完整输出 ──${c.reset}`);
          console.log(result.output);
          console.log(`${c.primary}────────────────────────${c.reset}`);
          continue;
        }
        if (action === "skip") {
          skipRestOfTurn = true;
          return;
        }
        if (action === "abort") {
          console.log(`${c.warning}[Debug] 已中止本轮执行。${c.reset}`);
          return { abort: true, reason: "aborted_by_debugger" };
        }
        return;
      }
    },
  });
}
