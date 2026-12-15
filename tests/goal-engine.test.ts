import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SnapshotManager } from "../src/snapshot/manager.ts";
import {
  formatGoalDeliveryBriefMarkdown,
  formatGoalDeliveryBriefText,
  runGoalEngine,
  type GoalEngineEvent,
} from "../src/agent/goal-engine.ts";
import {
  evaluateGoalDoneCriteria,
  parseGoalArgs,
} from "../src/agent/goal-runner.ts";
import {
  detectVerifyTampering,
  parseGitPorcelainStatus,
  parseTestCountsFromOutput,
  runGoalVerifySuite,
} from "../src/agent/goal-verifier.ts";
import { HookManager } from "../src/agent/hooks.ts";
import { parseArgs } from "../src/cli/args.ts";
import type { LLMClient, StreamEvent } from "../src/llm/types.ts";
import { SessionTree } from "../src/session/tree.ts";
import { ToolRegistry } from "../src/tools/types.ts";

describe("P0 证据驱动验收器与 GoalEngine 内核", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "forkagent-goal-engine-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("parseGoalArgs 与 CLI parseArgs 支持多条 --verify 与 --goal 无头参数", () => {
    const parsed = parseGoalArgs(
      '--verify "bun test" --verify "bun run typecheck" --max-rounds 6 重构验收器',
    );
    expect(parsed.verifyCmd).toBe("bun test");
    expect(parsed.verifyCmds).toEqual(["bun test", "bun run typecheck"]);
    expect(parsed.maxRounds).toBe(6);
    expect(parsed.goal).toBe("重构验收器");

    const cli = parseArgs([
      "--goal",
      "完成 P0 改造",
      "--verify",
      "bun test",
      "--verify",
      "bun run typecheck",
      "--max-rounds",
      "10",
      "-o",
      "json",
    ]);
    expect(cli.goalPrompt).toBe("完成 P0 改造");
    expect(cli.verifyCmds).toEqual(["bun test", "bun run typecheck"]);
    expect(cli.maxRounds).toBe(10);
    expect(cli.outputFormat).toBe("json");
  });

  test("detectVerifyTampering 准确检出删测试文件、新增 skip 与净删断言", () => {
    const changedFiles = parseGitPorcelainStatus(
      " D tests/old.test.ts\n M tests/core.test.ts\n M src/agent/loop.ts",
    );
    const testDiffText = [
      "--- a/tests/core.test.ts",
      "+++ b/tests/core.test.ts",
      "+  test.skip('flaky', () => {});",
      "-  expect(a).toBe(1);",
      "-  expect(b).toBe(2);",
      "-  expect(c).toBe(3);",
    ].join("\n");

    const warnings = detectVerifyTampering({ changedFiles, testDiffText });
    expect(warnings.length).toBe(3);
    expect(warnings.some((w) => w.includes("删除测试文件"))).toBe(true);
    expect(warnings.some((w) => w.includes("skip"))).toBe(true);
    expect(warnings.some((w) => w.includes("expect()"))).toBe(true);
  });

  test("runGoalVerifySuite 顺序执行多门禁并提取测试通过计数", async () => {
    const counts = parseTestCountsFromOutput(" 128 pass\n 0 fail\n 2 skip\n");
    expect(counts).toEqual({ passed: 128, failed: 0, skipped: 2 });

    const suite = await runGoalVerifySuite({
      commands: ["bun test", "bun run typecheck"],
      cwd: workDir,
      runner: async (cmd) => {
        if (cmd === "bun test") {
          return { ok: true, exitCode: 0, output: " 42 pass\n 0 fail" };
        }
        return { ok: false, exitCode: 2, output: "TS2304: Cannot find name foo" };
      },
    });
    expect(suite.ok).toBe(false);
    expect(suite.results).toHaveLength(2);
    expect(suite.results[0]?.testCounts?.passed).toBe(42);
    expect(suite.failedCommands).toHaveLength(1);
    expect(suite.combinedFailureOutput).toContain("bun run typecheck");
  });

  test("evaluateGoalDoneCriteria 注入客观证据并在小脑异常时标记 degraded", async () => {
    let capturedPrompt = "";
    const inspectClient: LLMClient = {
      async *streamChat(req): AsyncGenerator<StreamEvent> {
        capturedPrompt = req.messages.map((m) => m.content).join("\n");
        yield {
          type: "text_delta",
          text: '{"passed": false, "missing": ["防作弊告警未解释"]}',
        };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const res = await evaluateGoalDoneCriteria({
      client: inspectClient,
      fastModel: "fast",
      goal: "补齐测试",
      doneCriteria: ["测试真实通过且无跳过用例"],
      finalReply: "已全部完成 <GOAL_DONE>",
      toolCallCount: 4,
      evidence: {
        isGitRepo: true,
        changedFiles: [{ status: "M", path: "tests/a.test.ts", kind: "test" }],
        diffStat: " tests/a.test.ts | 5 ++---",
        tamperWarnings: ["检测到测试代码中新增 1 处 skip/禁用用例标记"],
        collectedAt: new Date().toISOString(),
      },
    });
    expect(res.passed).toBe(false);
    expect(capturedPrompt).toContain("客观执行证据");
    expect(capturedPrompt).toContain("防作弊扫描告警");

    const brokenClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        throw new Error("timeout");
      },
    };
    const degradedRes = await evaluateGoalDoneCriteria({
      client: brokenClient,
      fastModel: "fast",
      goal: "补齐测试",
      doneCriteria: ["更新文档"],
      finalReply: "完成 <GOAL_DONE>",
    });
    expect(degradedRes.passed).toBe(true);
    expect(degradedRes.degraded).toBe(true);
    expect(degradedRes.warning).toContain("降级放行");
  });

  test("runGoalEngine 完整闭环：首轮硬验收驳回 -> 次轮通过 -> 生成并落盘交付卡", async () => {
    const sessionsDir = join(workDir, "sessions");
    const goalsDir = join(workDir, "goals");
    const tracesDir = join(workDir, "traces");
    const session = SessionTree.create(sessionsDir, workDir);
    const tools = new ToolRegistry();
    const hooks = new HookManager();

    const mockClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield { type: "text_delta", text: '{"passed": true, "missing": []}' };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const events: GoalEngineEvent["type"][] = [];
    let verifyAttempt = 0;

    const brief = await runGoalEngine({
      goal: "实现证据驱动验收器",
      verifyCmds: ["bun test"],
      maxRounds: 4,
      cwd: workDir,
      goalsDir,
      tracesDir,
      skills: [],
      client: mockClient,
      model: "claude-sonnet-4",
      fastModel: "gpt-4o-mini",
      llmConfigured: true,
      systemPrompt: "test",
      session,
      tools,
      hooks,
      contextCompactThreshold: 0.85,
      contextKeepRecent: 4,
      getLastReportedWindowTokens: () => null,
      getEffectiveContextMaxTokens: () => 128_000,
      onEvent: (ev) => events.push(ev.type),
      verifyRunner: async () => {
        verifyAttempt++;
        if (verifyAttempt === 1) {
          return { ok: false, exitCode: 1, output: "1 fail: expected true" };
        }
        return { ok: true, exitCode: 0, output: "10 pass\n0 fail" };
      },
      executeRound: async ({ round }) => ({
        steps: 2,
        hadToolError: false,
        usage: {
          promptTokens: 1000,
          completionTokens: 200,
          totalTokens: 1200,
        },
        addedMessages: [
          {
            role: "assistant",
            content:
              round === 1
                ? "第一轮已实现初版。<GOAL_DONE>"
                : "已修复失败用例并通过全部测试。<GOAL_DONE>",
          },
        ],
      }),
    });

    expect(brief.status).toBe("done");
    expect(brief.stopReason).toBe("completed");
    expect(brief.rounds).toBe(2);
    expect(brief.totalSteps).toBe(4);
    expect(brief.usage.totalTokens).toBe(2400);
    expect(brief.verifyResults).toHaveLength(1);
    expect(brief.verifyResults[0]?.ok).toBe(true);
    expect(events).toContain("verify_fail");
    expect(events).toContain("verify_pass");

    const textBrief = formatGoalDeliveryBriefText(brief);
    expect(textBrief).toContain("Goal 交付卡");
    expect(textBrief).toContain("bun test");

    const mdBrief = formatGoalDeliveryBriefMarkdown(brief);
    expect(mdBrief).toContain("## 交付摘要 (Delivery Brief)");

    const saved = readFileSync(brief.recordFilePath, "utf-8");
    expect(saved).toContain("status: done");
    expect(saved).toContain("## 交付摘要 (Delivery Brief)");
  });

  test("同错升维真 Checkpoint 回滚：连续 2 次同类硬验收失败自动还原工作区至干净快照", async () => {
    const targetFile = join(workDir, "app.ts");
    writeFileSync(targetFile, "export const v = 'clean';\n", "utf-8");

    const snapshots = new SnapshotManager({ cwd: workDir });
    const sessionsDir = join(workDir, "sessions");
    const goalsDir = join(workDir, "goals");
    const tracesDir = join(workDir, "traces");
    const session = SessionTree.create(sessionsDir, workDir);
    const tools = new ToolRegistry();
    const hooks = new HookManager();

    const mockClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield { type: "text_delta", text: '{"passed": true, "missing": []}' };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const events: GoalEngineEvent["type"][] = [];
    let observedBeforeRound3 = "";

    const brief = await runGoalEngine({
      goal: "修复 app.ts 并通过测试",
      verifyCmds: ["bun test"],
      maxRounds: 4,
      cwd: workDir,
      goalsDir,
      tracesDir,
      skills: [],
      client: mockClient,
      model: "claude-sonnet-4",
      fastModel: "gpt-4o-mini",
      llmConfigured: true,
      systemPrompt: "test",
      session,
      tools,
      hooks,
      snapshots,
      contextCompactThreshold: 0.85,
      contextKeepRecent: 4,
      getLastReportedWindowTokens: () => null,
      getEffectiveContextMaxTokens: () => 128_000,
      onEvent: (ev) => events.push(ev.type),
      verifyRunner: async () => {
        const cur = readFileSync(targetFile, "utf-8");
        if (cur.includes("fixed")) {
          return { ok: true, exitCode: 0, output: "1 pass\n0 fail" };
        }
        return { ok: false, exitCode: 1, output: "AssertionError: expected fixed" };
      },
      executeRound: async ({ round }) => {
        if (round === 1) {
          writeFileSync(targetFile, "export const v = 'bad-patch-1';\n", "utf-8");
        } else if (round === 2) {
          writeFileSync(targetFile, "export const v = 'bad-patch-2';\n", "utf-8");
        } else if (round === 3) {
          // 第 2 轮同错触发自动回滚后，第 3 轮开始前文件应已回到 'clean'
          observedBeforeRound3 = readFileSync(targetFile, "utf-8");
          writeFileSync(targetFile, "export const v = 'fixed';\n", "utf-8");
        }
        return {
          steps: 1,
          hadToolError: false,
          addedMessages: [
            { role: "assistant", content: `第 ${round} 轮尝试完成。<GOAL_DONE>` },
          ],
        };
      },
    });

    expect(brief.status).toBe("done");
    expect(brief.rounds).toBe(3);
    expect(brief.rollbacks).toHaveLength(1);
    expect(brief.rollbacks[0]?.round).toBe(2);
    expect(brief.rollbacks[0]?.restoredCount).toBeGreaterThan(0);
    expect(events).toContain("checkpoint_rollback");
    expect(observedBeforeRound3).toContain("'clean'");
    expect(readFileSync(targetFile, "utf-8")).toContain("'fixed'");
    expect(formatGoalDeliveryBriefText(brief)).toContain("同错自动回滚");
  });

  test("回归：BudgetGuard 返回 exhausted 时立即触发 budget_blocked 熔断", async () => {
    const sessionsDir = join(workDir, "sessions");
    const goalsDir = join(workDir, "goals");
    const tracesDir = join(workDir, "traces");
    const session = SessionTree.create(sessionsDir, workDir);
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    let executedRounds = 0;
    const mockClient: LLMClient = {
      async *streamChat() {
        yield { type: "done", finishReason: "stop" };
      },
    };
    const brief = await runGoalEngine({
      goal: "测试日预算熔断",
      maxRounds: 3,
      cwd: workDir,
      goalsDir,
      tracesDir,
      skills: [],
      client: mockClient,
      model: "claude-sonnet-4",
      fastModel: "gpt-4o-mini",
      llmConfigured: true,
      systemPrompt: "test",
      session,
      tools,
      hooks,
      contextCompactThreshold: 0.85,
      contextKeepRecent: 4,
      getLastReportedWindowTokens: () => null,
      getEffectiveContextMaxTokens: () => 128_000,
      evaluateBudget: () => ({
        status: "exhausted",
        spentUsd: 1.5,
        dailyLimitUsd: 1.0,
      }),
      executeRound: async () => {
        executedRounds++;
        return { steps: 1, hadToolError: false, addedMessages: [] };
      },
    });
    expect(executedRounds).toBe(0);
    expect(brief.stopReason).toBe("budget_blocked");
    expect(brief.status).toBe("stopped");
  });
});
