import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  learnSkillFromSession,
  normalizeSkillName,
} from "../src/agent/skill-learner.ts";
import { discoverSkills } from "../src/agent/skills.ts";
import type { LLMClient, StreamChatOptions, StreamEvent } from "../src/llm/types.ts";

class SequenceMockLLM implements LLMClient {
  private idx = 0;
  constructor(private readonly replies: string[]) {}

  async *streamChat(_options: StreamChatOptions): AsyncGenerator<StreamEvent> {
    const reply = this.replies[Math.min(this.idx++, this.replies.length - 1)]!;
    yield { type: "text_delta", text: reply };
    yield { type: "done", finishReason: "stop" };
  }
}

describe("Skill 实战学习引擎 (/learn)", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "forkagent-learn-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("normalizeSkillName 将任意字符串规范化为 kebab-case", () => {
    expect(normalizeSkillName("Fix Bun_Test!!")).toBe("fix-bun-test");
    expect(normalizeSkillName("  ---api--debug--- ")).toBe("api-debug");
  });

  test("从会话提炼新 Skill 并立即可被 discoverSkills 发现；同名时增量融合更新", async () => {
    const mockCreate = new SequenceMockLLM([
      JSON.stringify({
        name: "Bun Debug Flow",
        description: "排查 Bun 测试失败时触发",
        allowed_tools: ["read", "bash"],
        body: "# 步骤\n1. 先运行 bun test 定位失败用例。",
      }),
    ]);

    const first = await learnSkillFromSession({
      client: mockCreate,
      fastModel: "mock-fast",
      cwd: workDir,
      scope: "project",
      messages: [
        { role: "user", content: "bun test 挂了帮我查一下" },
        { role: "assistant", content: "已定位并修好" },
      ],
    });

    expect(first.name).toBe("bun-debug-flow");
    expect(first.updated).toBe(false);

    // 验证落盘后立刻可被 discoverSkills 自动发现
    const discovered = discoverSkills(workDir, {
      includeGlobal: false,
      includeBuiltin: false,
    });
    expect(discovered).toHaveLength(1);
    expect(discovered[0]?.name).toBe("bun-debug-flow");
    expect(discovered[0]?.allowedTools).toEqual(["read", "bash"]);

    // 第二次提炼同名 Skill：应触发增量融合（updated: true）
    const mockMerge = new SequenceMockLLM([
      JSON.stringify({
        name: "bun-debug-flow",
        description: "排查 Bun 测试失败时触发",
        body: "新经验：还要检查临时目录清理。",
      }),
      JSON.stringify({
        name: "bun-debug-flow",
        description: "排查 Bun 测试与临时文件泄漏时触发",
        allowed_tools: ["read", "bash"],
        body: "# 步骤\n1. 先运行 bun test 定位失败用例。\n2. 检查临时目录清理。",
      }),
    ]);

    const second = await learnSkillFromSession({
      client: mockMerge,
      fastModel: "mock-fast",
      cwd: workDir,
      scope: "project",
      messages: [
        { role: "user", content: "还有临时目录没删干净" },
        { role: "assistant", content: "已补上 afterEach 清理" },
      ],
      existingSkills: discovered,
    });

    expect(second.updated).toBe(true);
    const content = await Bun.file(second.filePath).text();
    expect(content).toContain("检查临时目录清理");
    expect(content).toContain("先运行 bun test");

    // 第三次：显式 --update (-u) 定向原位更新旧技能并返回变更摘要
    const mockDirectUpdate = new SequenceMockLLM([
      JSON.stringify({
        name: "bun-debug-flow",
        description: "排查 Bun 测试、临时文件泄漏与超时问题时触发",
        allowed_tools: ["read", "bash"],
        body: "# 步骤\n1. 先运行 bun test 定位失败用例。\n2. 检查临时目录清理。\n3. 超时测试加 --timeout 参数。",
        change_summary: "新增第 3 步超时测试排查指引",
      }),
    ]);

    const third = await learnSkillFromSession({
      client: mockDirectUpdate,
      fastModel: "mock-fast",
      cwd: workDir,
      scope: "project",
      targetSkill: "bun-debug-flow",
      topic: "补充超时测试怎么排查",
      messages: [],
      existingSkills: discovered,
    });

    expect(third.updated).toBe(true);
    expect(third.filePath).toBe(first.filePath);
    expect(third.changeSummary).toBe("新增第 3 步超时测试排查指引");
    expect(await Bun.file(third.filePath).text()).toContain("--timeout");
  });
});
