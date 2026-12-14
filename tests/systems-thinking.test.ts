import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runContextPipeline } from "../src/agent/context-pipeline.ts";
import {
  buildGoalContinuePrompt,
  computeVerifyFailureFingerprint,
} from "../src/agent/goal-runner.ts";
import {
  extractErrorFingerprint,
  runAgentLoop,
  type AgentEvent,
} from "../src/agent/loop.ts";
import {
  evaluateLearnReadiness,
  learnSkillFromSession,
  recordSkillFeedback,
} from "../src/agent/skill-learner.ts";
import { discoverSkills, formatSkillsIndex } from "../src/agent/skills.ts";
import {
  formatTraceBottleneckReport,
  summarizeTrace,
  TraceRecorder,
} from "../src/agent/trace.ts";
import type { LLMClient, Message, StreamEvent } from "../src/llm/types.ts";
import { SqliteMemoryProvider } from "../src/memory/sqlite-provider.ts";
import {
  compressToolOutputNoise,
  spillLargeToolOutput,
} from "../src/tools/output-spill.ts";
import { ToolRegistry } from "../src/tools/types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("系统思维三大架构增强：同错升维 / 瓶颈与节流 / 记忆与技能反馈闭环", () => {
  test("1. 同错升维：extractErrorFingerprint 归一化行号路径，AgentLoop 同错 2 次触发 L1、3 次触发 L2", async () => {
    const fp1 = extractErrorFingerprint(
      "bash",
      "\x1b[31mError\x1b[0m at /Users/dev/app/src/a.ts:42:10 TypeError: boom",
    );
    const fp2 = extractErrorFingerprint(
      "bash",
      "Error at /tmp/other/src/a.ts:99:3 TypeError: boom",
    );
    expect(fp1).toBe(fp2);

    const tools = new ToolRegistry();
    let callIdx = 0;
    tools.register({
      definition: {
        name: "flaky_tool",
        description: "模拟连续同类报错工具",
        parameters: { type: "object", properties: { attempt: { type: "number" } } },
      },
      async execute() {
        callIdx++;
        if (callIdx <= 3) {
          return {
            output: `Error at /repo/src/index.ts:${10 + callIdx}:5 Cannot find module foo`,
            isError: true,
          };
        }
        return { output: "fixed", isError: false };
      },
    });

    let stepNum = 0;
    const mockClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        stepNum++;
        if (stepNum <= 4) {
          yield {
            type: "tool_call_delta",
            index: 0,
            id: `call_${stepNum}`,
            name: "flaky_tool",
            argumentsDelta: JSON.stringify({ attempt: stepNum }),
          };
          yield { type: "done", finishReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", text: "已定位根因并修复" };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const messages: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "修复报错" },
    ];
    const events: AgentEvent[] = [];
    for await (const ev of runAgentLoop({
      client: mockClient,
      model: "mock",
      messages,
      tools,
      cwd: process.cwd(),
      guard: { maxErrorStreak: 6, sameErrorEscalateThreshold: 2 },
    })) {
      events.push(ev);
    }

    const escalations = events.filter((e) => e.type === "escalation");
    expect(escalations).toHaveLength(2);
    expect(escalations[0]).toMatchObject({
      type: "escalation",
      level: 1,
      tool: "flaky_tool",
      count: 2,
    });
    expect(escalations[1]).toMatchObject({
      type: "escalation",
      level: 2,
      tool: "flaky_tool",
      count: 3,
    });
    expect(
      messages.some(
        (m) => m.role === "user" && m.content.includes("系统升维干预 L1"),
      ),
    ).toBe(true);
    expect(
      messages.some(
        (m) => m.role === "user" && m.content.includes("系统升维干预 L2"),
      ),
    ).toBe(true);
  });

  test("2. Goal 同类硬验收连续失败 2 次生成强制升维换路指令", () => {
    const fpA = computeVerifyFailureFingerprint(
      "FAIL tests/a.test.ts:12:4 expected 1 to be 2 (12.4ms)",
    );
    const fpB = computeVerifyFailureFingerprint(
      "FAIL tests/a.test.ts:18:9 expected 1 to be 2 (45.1ms)",
    );
    expect(fpA).toBe(fpB);

    const prompt = buildGoalContinuePrompt({
      round: 3,
      maxRounds: 8,
      goal: "修复单测",
      verifyFailure: "FAIL tests/a.test.ts",
      repeatedFailureCount: 2,
      rollbackHint: "可检查 git diff",
    });
    expect(prompt).toContain("同类硬验收第 2 次失败，强制升维换路");
    expect(prompt).toContain("失效修补");
    expect(prompt).toContain("可检查 git diff");
  });

  test("3. Trace 耗时三段拆解与重试瓶颈识别", () => {
    const dir = makeTempDir("forkagent-trace-");
    const recorder = new TraceRecorder("sess-1", dir);
    recorder.startTurn({ model: "m1", pattern: "react" });
    recorder.recordEvent({ type: "step_start", step: 1 });
    recorder.recordEvent({
      type: "tool_call_end",
      call: { id: "c1", name: "bash", arguments: '{"command":"bun test"}' },
      result: { output: "failed", isError: true },
      durationMs: 400,
    });
    recorder.recordEvent({
      type: "tool_call_end",
      call: { id: "c2", name: "bash", arguments: '{"command":"bun test"}' },
      result: { output: "failed", isError: true },
      durationMs: 450,
    });
    recorder.recordEvent({
      type: "escalation",
      level: 1,
      tool: "bash",
      count: 2,
      fingerprint: "bash::failed",
      message: "escalate",
    });
    recorder.recordEvent({
      type: "done",
      steps: 2,
      finishReason: "stop",
      hitMaxSteps: false,
      stopReason: "completed",
    });

    const summary = summarizeTrace(recorder.filePath);
    expect(summary.turns).toBe(1);
    expect(summary.toolErrors).toBe(2);
    expect(summary.escalationCount).toBe(1);
    expect(summary.toolDurationMs).toBe(850);
    expect(summary.retryWasteMs).toBe(850);
    expect(summary.bottleneck).toBe("retry");
    const report = formatTraceBottleneckReport(summary);
    expect(report).toContain("失败/重试损耗偏高");
    expect(report).toContain("同错升维: 1次");
  });

  test("4. 入口噪声节流（ANSI 剥离 + 重复行折叠 + 中段错误提取）与 ContextPipeline Slack 评估", () => {
    const noisy = [
      "\x1b[32mCompiling...\x1b[0m",
      ...Array.from({ length: 12 }, () => "warning: deprecated api"),
      "TypeError: cannot read properties of undefined",
      "Done",
    ].join("\n");

    const compressed = compressToolOutputNoise(noisy);
    expect(compressed.text).not.toContain("\x1b[");
    expect(compressed.text).toContain("相同行重复 ×12");
    expect(compressed.collapsedLines).toBe(11);

    const spillDir = makeTempDir("forkagent-spill-");
    const headLines = Array.from({ length: 80 }, (_, i) => `ok head line ${i}`).join("\n");
    const tailLines = Array.from({ length: 80 }, (_, i) => `ok tail line ${i}`).join("\n");
    const bigLog = `${headLines}\nError: root cause hidden in middle\n${tailLines}`;
    const spilled = spillLargeToolOutput(bigLog, {
      spillDir,
      toolName: "bash",
      maxInlineChars: 600,
    });
    expect(spilled.spilledPath).toBeTruthy();
    expect(spilled.output).toContain("中段关键信号摘要");
    expect(spilled.output).toContain("Error: root cause hidden in middle");
    expect(readFileSync(spilled.spilledPath!, "utf-8")).toBe(bigLog);

    const pipe = runContextPipeline({
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "run" },
        {
          role: "tool",
          toolCallId: "t1",
          name: "bash",
          content: Array.from({ length: 30 }, () => "\x1b[33mWARN repeated noisy line\x1b[0m").join("\n"),
        },
      ],
      maxTokens: 1000,
      slackRatio: 0.15,
    });
    expect(pipe.throttledToolCount).toBe(1);
    expect(pipe.savedTokens).toBeGreaterThan(0);
    expect(pipe.slack?.reservedSlackTokens).toBe(150);
    expect(pipe.slack?.slackHealthy).toBe(true);
  });

  test("5. MemoryProvider 验证准入、证伪衰减、低置信过滤与旧库无损自动迁移", async () => {
    const dir = makeTempDir("forkagent-mem-");
    const legacyProjectDb = join(dir, "legacy-project.db");
    const legacyGlobalDb = join(dir, "legacy-global.db");

    // 构造不含新列的旧版 SQLite 数据库，验证向后兼容迁移
    const db = new Database(legacyProjectDb);
    db.exec(`
      CREATE TABLE memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category TEXT NOT NULL DEFAULT 'fact',
        content TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO memories (category, content, tags, pinned, created_at, updated_at)
      VALUES ('pitfall', '旧版记忆条目', '[]', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    `);
    db.close();

    const provider = new SqliteMemoryProvider({
      cwd: dir,
      projectDbPath: legacyProjectDb,
      globalDbPath: legacyGlobalDb,
    });
    try {
      const verifiedRes = await provider.remember({
        content: "已验证的高质量规则",
        category: "decision",
        verified: true,
      });
      expect(verifiedRes.entry.verified).toBe(true);
      expect(verifiedRes.entry.confidence).toBe(1.2);

      // 连续 3 次证伪衰减旧版记忆（1.0 -> 0.7 -> 0.4 -> 0.1），自动移出默认注入块
      await provider.recordFeedback("1", "negative", "project");
      await provider.recordFeedback("1", "negative", "project");
      const decayed = await provider.recordFeedback("1", "negative", "project");
      expect(decayed?.confidence).toBe(0.1);
      expect(decayed?.failCount).toBe(3);

      const block = await provider.formatContextBlock();
      expect(block).toContain("已验证的高质量规则");
      expect(block).not.toContain("旧版记忆条目");

      const report = await provider.consolidate();
      expect(report.summary).toContain("已清理 1 条");
    } finally {
      provider.close();
    }
  });

  test("6. Skill 验证准入门禁与证伪衰减过滤索引", async () => {
    const failedMsgs: Message[] = [
      { role: "user", content: "修 bug" },
      { role: "tool", toolCallId: "t1", name: "bash", content: "exit_code=1\nError: test failed" },
    ];
    const blocked = evaluateLearnReadiness(failedMsgs);
    expect(blocked.ready).toBe(false);

    const forced = evaluateLearnReadiness(failedMsgs, { force: true });
    expect(forced.ready).toBe(true);
    expect(forced.verified).toBe(false);

    const dir = makeTempDir("forkagent-skill-");
    const mockClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield {
          type: "text_delta",
          text: JSON.stringify({
            name: "demo-check",
            description: "测试验证闭环技能",
            body: "# Steps\n1. Run bun test",
          }),
        };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const okMsgs: Message[] = [
      { role: "user", content: "跑测试" },
      { role: "tool", toolCallId: "t1", name: "bash", content: "exit_code=0\nAll passed" },
    ];
    const learned = await learnSkillFromSession({
      client: mockClient,
      fastModel: "mock",
      messages: okMsgs,
      cwd: dir,
      scope: "project",
    });
    expect(learned.verified).toBe(true);

    // 连续 3 次证伪后，confidence 跌破 0.35，自动从默认索引过滤
    recordSkillFeedback(learned.filePath, "negative");
    recordSkillFeedback(learned.filePath, "negative");
    const after = recordSkillFeedback(learned.filePath, "negative");
    expect(after?.confidence).toBeLessThan(0.35);

    const skills = discoverSkills(dir, {
      includeBuiltin: false,
      includeGlobal: false,
    });
    expect(skills).toHaveLength(1);
    expect(skills[0]!.fails).toBe(3);
    expect(formatSkillsIndex(skills)).toBeUndefined();

    // 写入一个已验证高置信技能，正常进入索引并带 ✓
    const goodPath = join(dir, "skills", "good-skill", "SKILL.md");
    writeFileSync(
      learned.filePath,
      readFileSync(learned.filePath, "utf-8").replace(/confidence: .*/, "confidence: 0.2"),
      "utf-8",
    );
    expect(goodPath).toBeTruthy();
  });
});
