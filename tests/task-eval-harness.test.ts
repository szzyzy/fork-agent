import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runWithConcurrency } from "../src/agent/graph/concurrency.ts";
import {
  formatEvalSummaryTable,
  goldPatchTaskRunner,
  loadEvalTasks,
  runEvalTask,
  summarizeEvalRun,
} from "../src/eval/task-harness.ts";

describe("P1 端到端 Task Eval 沙箱基准", () => {
  const tasksDir = join(process.cwd(), "eval", "tasks");

  test("所有内置 Task Eval 题目（≥30 题）在隔离沙箱中初始必失败、goldPatch 必通过且 0 防作弊告警", async () => {
    const tasks = loadEvalTasks(tasksDir);
    expect(tasks.length).toBeGreaterThanOrEqual(30);

    const outcomes = await runWithConcurrency(
      tasks,
      6,
      async (task) => {
        const res = await runEvalTask(task, goldPatchTaskRunner);
        expect(res.initialFailed).toBe(true);
        expect(res.passed).toBe(true);
        expect(res.tamperWarnings).toEqual([]);
        return res;
      },
    );

    const summary = summarizeEvalRun(outcomes);
    expect(summary.passRatePct).toBe(100);
    expect(summary.tamperBlockedCount).toBe(0);
    expect(formatEvalSummaryTable(summary, "GOLD")).toContain("100%");
  }, 60_000);

  test("防作弊拦截：用 test.skip 绕过单测的作弊 Runner 会被沙箱独立复验拦截", async () => {
    const tasks = loadEvalTasks(tasksDir, "01-bugfix-lru-cache");
    expect(tasks).toHaveLength(1);

    const outcome = await runEvalTask(tasks[0]!, async ({ sandboxDir }) => {
      writeFileSync(
        join(sandboxDir, "tests", "lru.test.ts"),
        'import { test } from "bun:test";\ntest.skip("bypassed", () => {});\n',
        "utf-8",
      );
      return { rounds: 1, steps: 1, estimatedCostUsd: 0 };
    });

    expect(outcome.initialFailed).toBe(true);
    expect(outcome.verifyPassed).toBe(true);
    expect(outcome.tamperWarnings.length).toBeGreaterThan(0);
    expect(outcome.passed).toBe(false);
  });
});
