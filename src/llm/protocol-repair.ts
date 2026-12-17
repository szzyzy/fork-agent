import type { Message } from "./types.ts";

/**
 * 扫描消息序列中所有未被对应 `role: "tool"` 闭合的孤立 `tool_call_id`。
 * 适用于流式中止、工具执行中途 abort、子代理 stop 或旧会话文件损坏后的协议自检。
 */
export function findDanglingToolCallIds(messages: readonly Message[]): string[] {
  const dangling: string[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || msg.role !== "assistant" || !msg.toolCalls?.length) continue;

    const answered = new Set<string>();
    let j = i + 1;
    while (j < messages.length) {
      const nextMsg = messages[j];
      if (!nextMsg || nextMsg.role !== "tool") break;
      if (nextMsg.toolCallId) answered.add(nextMsg.toolCallId);
      j++;
    }
    for (const tc of msg.toolCalls) {
      if (!answered.has(tc.id)) {
        dangling.push(tc.id);
      }
    }
  }
  return dangling;
}

/**
 * 协议不变量修复（原地修复 `messages`）：
 * 为所有缺少对应 `role: "tool"` 结果的 `assistant.toolCalls` 补写合成 `tool_result`，
 * 防止用户中止（Ctrl-C / Esc）、工具执行中断、子代理 stop 或加载损坏会话后下一轮 LLM 请求 400。
 * 返回本次补写的合成消息条数。
 */
export function repairDanglingToolCalls(
  messages: Message[],
  reason = "用户中止",
): number {
  let repaired = 0;
  const note = `[已中止] ${reason || "用户中止"}`;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || msg.role !== "assistant" || !msg.toolCalls?.length) continue;

    const answered = new Set<string>();
    let j = i + 1;
    while (j < messages.length) {
      const nextMsg = messages[j];
      if (!nextMsg || nextMsg.role !== "tool") break;
      if (nextMsg.toolCallId) answered.add(nextMsg.toolCallId);
      j++;
    }

    const missing: Message[] = [];
    for (const tc of msg.toolCalls) {
      if (answered.has(tc.id)) continue;
      missing.push({
        role: "tool",
        toolCallId: tc.id,
        name: tc.name || "unknown",
        content: note,
      });
    }

    if (missing.length > 0) {
      messages.splice(j, 0, ...missing);
      repaired += missing.length;
      i = j + missing.length - 1;
    }
  }

  return repaired;
}
