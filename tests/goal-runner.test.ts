import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanAllGoals,
  createGoalRecord,
  evaluateGoalDoneCriteria,
  hasGoalDoneSignal,
  listGoalRecords,
  loadGoalRecord,
  parseGoalArgs,
  pruneExpiredGoals,
  runGoalVerifyCommand,
  updateGoalRecord,
} from "../src/agent/goal-runner.ts";
import { discoverSkills } from "../src/agent/skills.ts";
import type { LLMClient, StreamEvent } from "../src/llm/types.ts";
import { computeSlashCompletions } from "../src/cli/commands.ts";

describe("持久自治目标引擎 (/goal /task)", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "forkagent-goal-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("parseGoalArgs 正确解析 --verify、--max-rounds、子命令与目标正文", () => {
    expect(parseGoalArgs("")).toEqual({
      subcommand: "list",
      goal: "",
      maxRounds: 8,
    });
    expect(parseGoalArgs("clean").subcommand).toBe("clean");

    const parsed = parseGoalArgs(
      '--verify "bun test" --max-rounds 12 彻底重构快照模块',
    );
    expect(parsed.verifyCmd).toBe("bun test");
    expect(parsed.maxRounds).toBe(12);
    expect(parsed.goal).toBe("彻底重构快照模块");

    const reversed = parseGoalArgs("--max-rounds 5 --verify 'echo ok' 修完所有 bug");
    expect(reversed.verifyCmd).toBe("echo ok");
    expect(reversed.maxRounds).toBe(5);
    expect(reversed.goal).toBe("修完所有 bug");
  });

  test("hasGoalDoneSignal 与 runGoalVerifyCommand 真实执行门禁校验", async () => {
    expect(hasGoalDoneSignal("全部做完了。\n<GOAL_DONE>")).toBe(true);
    expect(hasGoalDoneSignal("还在做第 1 步")).toBe(false);

    const okRes = await runGoalVerifyCommand("echo verify-pass", workDir);
    expect(okRes.ok).toBe(true);
    expect(okRes.exitCode).toBe(0);
    expect(okRes.output).toContain("verify-pass");

    const failRes = await runGoalVerifyCommand("echo err-detail >&2; exit 2", workDir);
    expect(failRes.ok).toBe(false);
    expect(failRes.exitCode).toBe(2);
    expect(failRes.output).toContain("err-detail");
  });

  test("Goal 台账持久化、状态更新与 12h(done) / 3d(stopped) 自动过期清理", async () => {
    const goalsDir = join(workDir, "goals");
    const created = createGoalRecord(goalsDir, {
      sessionId: "sess-1",
      goal: "补齐全部单测",
      verifyCmd: "bun test",
      maxRounds: 10,
    });
    updateGoalRecord(created.filePath, {
      status: "done",
      goal: "补齐全部单测",
      verifyCmd: "bun test",
      rounds: 3,
      maxRounds: 10,
      createdAt: created.createdAt,
    });
    const rec = loadGoalRecord(created.filePath);
    expect(rec?.status).toBe("done");
    expect(rec?.rounds).toBe(3);

    // 模拟 13 小时前完成的 done 记录与 4 天前中止的 stopped 记录 -> 自动清理
    const nowMs = Date.parse("2026-12-13T18:00:00.000Z");
    const oldDone = join(goalsDir, "goal-old-done.md");
    const oldStopped = join(goalsDir, "goal-old-stopped.md");
    const d13h = new Date(nowMs - 13 * 3600 * 1000).toISOString();
    const d4d = new Date(nowMs - 4 * 24 * 3600 * 1000).toISOString();
    await writeFile(
      oldDone,
      `---\nstatus: done\nrounds: 2\nmax_rounds: 8\ncreated_at: "${d13h}"\nupdated_at: "${d13h}"\n---\n\n# 旧完成\n`,
    );
    await writeFile(
      oldStopped,
      `---\nstatus: stopped\nrounds: 1\nmax_rounds: 8\ncreated_at: "${d4d}"\nupdated_at: "${d4d}"\n---\n\n# 旧中止\n`,
    );

    const removed = pruneExpiredGoals(goalsDir, nowMs);
    expect(removed).toBe(2);
    expect(existsSync(oldDone)).toBe(false);
    expect(existsSync(oldStopped)).toBe(false);
    expect(listGoalRecords(goalsDir, nowMs)).toHaveLength(1);
    expect(cleanAllGoals(goalsDir)).toBe(1);
  });

  test("/goal 与 /task 命令自动补全", () => {
    const ctx = {
      getPromptProfiles: () => [],
      getSkills: () => [],
      getCachedModels: () => [],
    };
    const r1 = computeSlashCompletions("/goa", ctx);
    expect(r1.completions).toEqual(["/goal "]);
    const r2 = computeSlashCompletions("/goal --v", ctx);
    expect(r2.completions[0]).toContain("--verify");
    const r3 = computeSlashCompletions("/task li", ctx);
    expect(r3.completions).toEqual(["list"]);
  });

  test("Goal = Skill + Loop：自动解析内置 feature-delivery 技能契约 + 小脑 DoD 软验收门禁", async () => {
    const skills = discoverSkills(process.cwd(), { includeGlobal: false });
    const fd = skills.find((s) => s.name === "feature-delivery");
    expect(fd).toBeDefined();
    expect(fd?.verify).toBe("bun test");
    expect(fd?.maxRounds).toBe(12);
    expect(fd?.doneCriteria && fd.doneCriteria.length).toBeGreaterThanOrEqual(3);

    const mockFailClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield {
          type: "text_delta",
          text: '{"passed": false, "missing": ["未更新 CHANGELOG.md"]}',
        };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const failEval = await evaluateGoalDoneCriteria({
      client: mockFailClient,
      fastModel: "fast",
      goal: "实现新功能",
      doneCriteria: fd!.doneCriteria!,
      finalReply: "代码写完了，测试也过了。<GOAL_DONE>",
    });
    expect(failEval.passed).toBe(false);
    expect(failEval.missing).toContain("未更新 CHANGELOG.md");

    const mockPassClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield { type: "text_delta", text: '{"passed": true, "missing": []}' };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const passEval = await evaluateGoalDoneCriteria({
      client: mockPassClient,
      fastModel: "fast",
      goal: "实现新功能",
      doneCriteria: fd!.doneCriteria!,
      finalReply: "代码已接入主程序，测试全绿，CHANGELOG.md 已更新。<GOAL_DONE>",
    });
    expect(passEval.passed).toBe(true);
  });
});
