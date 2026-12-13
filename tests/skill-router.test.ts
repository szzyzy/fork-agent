import { describe, expect, test } from "bun:test";
import {
  prefilterSkills,
  routeSkillsWithFastModel,
  shouldUseSkillRouter,
} from "../src/agent/skill-router.ts";
import type { SkillMeta } from "../src/agent/skills.ts";
import type { LLMClient, StreamChatOptions, StreamEvent } from "../src/llm/types.ts";

function makeMockSkills(count: number): SkillMeta[] {
  const list: SkillMeta[] = [];
  for (let i = 0; i < count; i++) {
    list.push({
      name: `skill-${i}`,
      description: `无关技能编号 ${i}，用于测试大规模技能池`,
      filePath: `/tmp/skills/skill-${i}/SKILL.md`,
      source: "project",
    });
  }
  return list;
}

class MockRouterLLM implements LLMClient {
  constructor(private readonly reply: string) {}

  async *streamChat(_options: StreamChatOptions): AsyncGenerator<StreamEvent> {
    yield { type: "text_delta", text: this.reply };
    yield { type: "done", finishReason: "stop" };
  }
}

describe("Skill Router (本地粗筛 + 小脑精准装配)", () => {
  test("shouldUseSkillRouter 按 auto / always / off 正确决策", () => {
    expect(shouldUseSkillRouter(0, "always", 15)).toBe(false);
    expect(shouldUseSkillRouter(5, "auto", 15)).toBe(false);
    expect(shouldUseSkillRouter(16, "auto", 15)).toBe(true);
    expect(shouldUseSkillRouter(1, "always", 15)).toBe(true);
    expect(shouldUseSkillRouter(100, "off", 15)).toBe(false);
  });

  test("prefilterSkills 从 40 个技能中把中英文高相关技能排进 Top-5", () => {
    const skills = [
      ...makeMockSkills(38),
      {
        name: "git-commit-review",
        description: "检查 git diff、测试与中文 commit 提交前自检",
        filePath: "/tmp/skills/git-commit-review/SKILL.md",
        source: "builtin" as const,
      },
      {
        name: "docker-deploy",
        description: "构建 Docker 镜像并发布到生产集群",
        filePath: "/tmp/skills/docker-deploy/SKILL.md",
        source: "project" as const,
      },
    ];

    const top5 = prefilterSkills(skills, "帮我做提交前自检并检查 git diff", 5);
    expect(top5).toHaveLength(5);
    expect(top5[0]?.name).toBe("git-commit-review");
  });

  test("routeSkillsWithFastModel 容错解析代码块 JSON 并过滤无效技能名", async () => {
    const skills: SkillMeta[] = [
      {
        name: "git-commit-review",
        description: "提交前自检",
        filePath: "/tmp/a/SKILL.md",
        source: "builtin",
      },
      {
        name: "sql-tuning",
        description: "慢 SQL 优化",
        filePath: "/tmp/b/SKILL.md",
        source: "project",
      },
    ];

    const client = new MockRouterLLM(
      '```json\n["git-commit-review", "hallucinated-skill"]\n```',
    );
    const res = await routeSkillsWithFastModel({
      client,
      fastModel: "mock-fast",
      skills,
      userQuery: "帮我检查提交",
    });

    expect(res.selected.map((s) => s.name)).toEqual(["git-commit-review"]);
    expect(res.usedFastModel).toBe(true);
  });
});
