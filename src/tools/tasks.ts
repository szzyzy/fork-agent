import type { Tool } from "./types.ts";

export type TaskStatus = "pending" | "in_progress" | "done" | "failed" | "skipped";

export interface ManagedTaskItem {
  title: string;
  status: TaskStatus;
  detail?: string;
}

const VALID_STATUSES = new Set<TaskStatus>([
  "pending",
  "in_progress",
  "done",
  "failed",
  "skipped",
]);
const MAX_TASKS = 12;

let currentTasks: ManagedTaskItem[] = [];
const listeners = new Set<(tasks: ManagedTaskItem[]) => void>();

export function getActiveTasks(): ManagedTaskItem[] {
  return currentTasks.map((t) => ({ ...t }));
}

export function setActiveTasks(tasks: ManagedTaskItem[]): void {
  currentTasks = tasks.slice(0, MAX_TASKS).map((t) => ({ ...t }));
  const snap = getActiveTasks();
  for (const fn of listeners) {
    try {
      fn(snap);
    } catch {
      // 忽略单个订阅者异常
    }
  }
}

export function clearActiveTasks(): void {
  setActiveTasks([]);
}

export function subscribeActiveTasks(fn: (tasks: ManagedTaskItem[]) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * 零依赖轻量任务进度清单工具（readOnly: true，不产生磁盘副作用，不破坏 Prompt Cache）：
 * - 模型在多阶段开发、/proceed 或 /goal 过程中维护 3~8 条结构化进度，CLI 自动渲染 74 列任务进度卡并同步到底栏。
 */
export function createUpdateTasksTool(): Tool {
  return {
    readOnly: true,
    definition: {
      name: "update_tasks",
      description:
        "更新当前会话的结构化任务进度清单（3~12 项），供终端实时展示进度条与当前步骤。仅用于多步骤复杂任务，每次传入完整有序列表。",
      parameters: {
        type: "object",
        properties: {
          tasks: {
            type: "array",
            description: "完整有序任务列表（最多 12 项）",
            items: {
              type: "object",
              properties: {
                title: { type: "string", description: "简短祈使句标题（4~24 字）" },
                status: {
                  type: "string",
                  enum: ["pending", "in_progress", "done", "failed", "skipped"],
                  description: "任务状态",
                },
                detail: { type: "string", description: "可选补充说明（如耗时或产物）" },
              },
              required: ["title", "status"],
            },
          },
        },
        required: ["tasks"],
      },
    },
    async execute(args) {
      const raw = Array.isArray(args.tasks) ? args.tasks : [];
      if (raw.length === 0) {
        clearActiveTasks();
        return { output: "已清空当前任务进度清单。" };
      }
      const next: ManagedTaskItem[] = [];
      for (const entry of raw.slice(0, MAX_TASKS)) {
        if (!entry || typeof entry !== "object") continue;
        const obj = entry as Record<string, unknown>;
        const title = typeof obj.title === "string" ? obj.title.trim() : "";
        const rawStatus = typeof obj.status === "string" ? obj.status.trim().toLowerCase() : "pending";
        const status = VALID_STATUSES.has(rawStatus as TaskStatus)
          ? (rawStatus as TaskStatus)
          : "pending";
        const detail = typeof obj.detail === "string" && obj.detail.trim() ? obj.detail.trim() : undefined;
        if (title) next.push({ title, status, ...(detail ? { detail } : {}) });
      }
      if (next.length === 0) {
        return { output: "Error: tasks 数组中未包含有效的 title 项。", isError: true };
      }
      setActiveTasks(next);
      const doneCount = next.filter((t) => t.status === "done" || t.status === "skipped").length;
      return {
        output: `任务清单已更新：${doneCount}/${next.length} 已完成。`,
      };
    },
  };
}
