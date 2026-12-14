import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGoalEngine } from "../src/agent/goal-engine.ts";
import { parseGoalArgs } from "../src/agent/goal-runner.ts";
import {
  findForbiddenPathViolations,
  loadGoalSpecFile,
  parseGoalSpecText,
} from "../src/agent/goal-spec.ts";
import { HookManager } from "../src/agent/hooks.ts";
import { parseArgs } from "../src/cli/args.ts";
import {
  compareEvalSummaries,
  formatEvalComparison,
  type EvalRunSummary,
} from "../src/eval/task-harness.ts";
import type { LLMClient, StreamEvent } from "../src/llm/types.ts";
import { SessionTree } from "../src/session/tree.ts";
import { ToolRegistry } from "../src/tools/types.ts";

describe("P3 Spec-First 契约驱动与 Eval 消融对比", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "forkagent-goal-spec-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("parseGoalSpecText 与 loadGoalSpecFile 解析完整契约字段", () => {
    const raw = [
      "---",
      'title: "重构认证模块"',
      "max_rounds: 6",
      "verify:",
      '  - "bun test"',
      '  - "bun run typecheck"',
      "done_criteria:",
      '  - "全部单测通过"',
      '  - "更新 CHANGELOG.md"',
      "forbidden_paths:",
      '  - "legacy/**"',
      '  - "package.json"',
      "non_goals:",
      '  - "不改动数据库表结构"',
      "---",
      "",
      "将 token 校验提取为独立纯函数模块。",
    ].join("\n");

    const parsed = parseGoalSpecText(raw);
    expect(parsed.title).toBe("重构认证模块");
    expect(parsed.maxRounds).toBe(6);
    expect(parsed.verifyCmds).toEqual(["bun test", "bun run typecheck"]);
    expect(parsed.doneCriteria).toEqual(["全部单测通过", "更新 CHANGELOG.md"]);
    expect(parsed.forbiddenPaths).toEqual(["legacy/**", "package.json"]);
    expect(parsed.nonGoals).toEqual(["不改动数据库表结构"]);
    expect(parsed.goal).toContain("不改动数据库表结构");
    expect(parsed.goal).toContain("legacy/**");

    const specPath = join(workDir, "spec.md");
    writeFileSync(specPath, raw, "utf-8");
    const loaded = loadGoalSpecFile("spec.md", workDir);
    expect(loaded.sourcePath).toBe(specPath);

    expect(parseGoalArgs("--spec spec.md 补充要求").specFile).toBe("spec.md");
    expect(parseArgs(["--goal-file", "spec.md", "-o", "json"]).goalSpecFile).toBe("spec.md");
  });

  test("findForbiddenPathViolations 与 GoalEngine 硬拦截越界修改", async () => {
    const violations = findForbiddenPathViolations(
      [
        { status: "M", path: "legacy/old-auth.ts", kind: "code" },
        { status: "M", path: "src/auth.ts", kind: "code" },
        { status: "M", path: "package.json", kind: "config" },
      ],
      ["legacy/**", "package.json"],
    );
    expect(violations).toHaveLength(2);
    expect(violations[0]).toContain("legacy/old-auth.ts");

    // 在真实 git 临时仓库中验证 GoalEngine 越界拦截 -> 次轮恢复后通过
    spawnSync("git", ["init", "-q"], { cwd: workDir });
    spawnSync("git", ["config", "user.email", "t@forkagent.local"], { cwd: workDir });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: workDir });
    writeFileSync(join(workDir, "locked.ts"), "export const locked = 1;\n", "utf-8");
    writeFileSync(join(workDir, "app.ts"), "export const v = 1;\n", "utf-8");
    spawnSync("git", ["add", "-A"], { cwd: workDir });
    spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: workDir });

    const session = SessionTree.create(join(workDir, "sessions"), workDir);
    const mockClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield { type: "text_delta", text: '{"passed": true, "missing": []}' };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const brief = await runGoalEngine({
      goal: "只改 app.ts，禁止改动 locked.ts",
      forbiddenPaths: ["locked.ts"],
      maxRounds: 3,
      cwd: workDir,
      goalsDir: join(workDir, "goals"),
      tracesDir: join(workDir, "traces"),
      skills: [],
      client: mockClient,
      model: "claude-sonnet-4",
      fastModel: "gpt-4o-mini",
      llmConfigured: true,
      systemPrompt: "test",
      session,
      tools: new ToolRegistry(),
      hooks: new HookManager(),
      snapshots: null,
      contextCompactThreshold: 0.85,
      contextKeepRecent: 4,
      getLastReportedWindowTokens: () => null,
      getEffectiveContextMaxTokens: () => 128_000,
      executeRound: async ({ round }) => {
        if (round === 1) {
          // 首轮违规修改禁区文件
          writeFileSync(join(workDir, "locked.ts"), "export const locked = 999;\n", "utf-8");
        } else {
          // 次轮撤销禁区改动，仅修改允许文件
          writeFileSync(join(workDir, "locked.ts"), "export const locked = 1;\n", "utf-8");
          writeFileSync(join(workDir, "app.ts"), "export const v = 2;\n", "utf-8");
        }
        return {
          steps: 1,
          hadToolError: false,
          addedMessages: [{ role: "assistant", content: "完成。<GOAL_DONE>" }],
        };
      },
    });

    expect(brief.status).toBe("done");
    expect(brief.rounds).toBe(2);
    expect(brief.tamperWarnings).toEqual([]);
  });

  test("compareEvalSummaries 准确统计提升、回归与指标变化", () => {
    const base: EvalRunSummary = {
      total: 2,
      passed: 1,
      passRatePct: 50,
      tamperBlockedCount: 0,
      avgRounds: 2.5,
      avgDurationMs: 4000,
      totalCostUsd: 0.1,
      byCategory: {},
      generatedAt: "2026-12-14T00:00:00.000Z",
      outcomes: [
        {
          taskId: "t1",
          category: "bugfix",
          title: "t1",
          initialFailed: true,
          passed: true,
          verifyPassed: true,
          tamperWarnings: [],
          changedFileCount: 1,
          verifyResults: [],
          rounds: 2,
          steps: 4,
          rollbackCount: 0,
          durationMs: 3000,
          estimatedCostUsd: 0.04,
        },
        {
          taskId: "t2",
          category: "feature",
          title: "t2",
          initialFailed: true,
          passed: false,
          verifyPassed: false,
          tamperWarnings: [],
          changedFileCount: 1,
          verifyResults: [],
          rounds: 3,
          steps: 6,
          rollbackCount: 0,
          durationMs: 5000,
          estimatedCostUsd: 0.06,
        },
      ],
    };

    const cand: EvalRunSummary = {
      ...base,
      passed: 2,
      passRatePct: 100,
      avgRounds: 1.5,
      avgDurationMs: 2500,
      totalCostUsd: 0.07,
      outcomes: [
        { ...base.outcomes[0]!, rounds: 1, durationMs: 2000 },
        { ...base.outcomes[1]!, passed: true, verifyPassed: true, rounds: 2, durationMs: 3000 },
      ],
    };

    const diff = compareEvalSummaries(base, cand);
    expect(diff.passRateDeltaPct).toBe(50);
    expect(diff.improved.map((x) => x.taskId)).toEqual(["t2"]);
    expect(diff.regressed).toEqual([]);
    expect(formatEvalComparison(diff)).toContain("[IMPROVED]  t2");
  });
});
