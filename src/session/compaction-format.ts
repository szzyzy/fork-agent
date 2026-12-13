/**
 * 格式化注入上下文的压缩摘要边界消息（放在 session 层以保持严格无环分层）
 */
export function formatCompactionBoundaryMessage(
  summary: string,
  compactedCount: number,
): string {
  return [
    `<context_compaction compacted_messages="${compactedCount}">`,
    "以下是更早历史对话的压缩摘要（原始完整历史仍保留在会话树中）：",
    "",
    summary.trim(),
    "</context_compaction>",
  ].join("\n");
}
