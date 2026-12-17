export interface AsyncTaskCompletion {
  id: string;
  kind: "bash" | "subagent";
  label: string;
  status: "done" | "failed" | "aborted";
  summary: string;
  completedAt: string;
}

const MAX_INBOX_SIZE = 32;
const inbox: AsyncTaskCompletion[] = [];

/**
 * 推入一条后台异步任务（bash 后台命令或后台 Subagent）完成通知，
 * 由主 AgentLoop 在下一轮推理前自动拉取并追加至上下文尾部（Append-Only，不破坏 Prompt Cache）。
 */
export function pushAsyncCompletion(item: AsyncTaskCompletion): void {
  inbox.push(item);
  if (inbox.length > MAX_INBOX_SIZE) {
    inbox.shift();
  }
}

/** 原子取出并清空当前全部已完成的后台任务通知 */
export function drainAsyncCompletions(): AsyncTaskCompletion[] {
  if (inbox.length === 0) return [];
  return inbox.splice(0, inbox.length);
}

/** 供后台子代理 `onDone` 直接复用的便捷上报器 */
export function notifyBackgroundSubagentDone(rec: {
  runId: string;
  agent: string;
  task: string;
  status: string;
  error?: string;
  result?: { output?: string };
}): void {
  const status: AsyncTaskCompletion["status"] =
    rec.status === "done"
      ? "done"
      : rec.status === "aborted"
        ? "aborted"
        : "failed";
  const rawSummary = rec.result?.output || rec.error || "(无输出)";
  pushAsyncCompletion({
    id: rec.runId,
    kind: "subagent",
    label: `${rec.agent}: ${rec.task.slice(0, 60)}`,
    status,
    summary: rawSummary.slice(0, 600),
    completedAt: new Date().toISOString(),
  });
}

/** 格式化为 Append-Only 上下文块（不修改 System Prompt，保护缓存前缀） */
export function formatAsyncCompletionsBlock(
  items: readonly AsyncTaskCompletion[],
): string {
  const sections = items.map((item) => {
    const icon = item.status === "done" ? "✓" : item.status === "aborted" ? "⊘" : "✗";
    return [
      `[${icon} ${item.kind}:${item.id}] (${item.status}) ${item.label}`,
      item.summary,
    ].join("\n");
  });
  return `<background_tasks_completed>\n以下后台任务已完成，请结合结果继续推进或合并产物：\n\n${sections.join("\n\n---\n\n")}\n</background_tasks_completed>`;
}
