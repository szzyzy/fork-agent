import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractInlineSkillMentions,
  formatAssembledSkillsForTurn,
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
      dirPath: `/tmp/skills/skill-${i}`,
      resources: [],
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
        dirPath: "/tmp/skills/git-commit-review",
        resources: [],
        source: "builtin" as const,
      },
      {
        name: "docker-deploy",
        description: "构建 Docker 镜像并发布到生产集群",
        filePath: "/tmp/skills/docker-deploy/SKILL.md",
        dirPath: "/tmp/skills/docker-deploy",
        resources: [],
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
        dirPath: "/tmp/a",
        resources: [],
        source: "builtin",
      },
      {
        name: "sql-tuning",
        description: "慢 SQL 优化",
        filePath: "/tmp/b/SKILL.md",
        dirPath: "/tmp/b",
        resources: [],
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

  test("extractInlineSkillMentions 识别对话中的 $skill-name 快捷触发", () => {
    const skills: SkillMeta[] = [
      {
        name: "git-commit-review",
        description: "提交前自检",
        filePath: "/tmp/a/SKILL.md",
        dirPath: "/tmp/a",
        resources: [],
        source: "builtin",
      },
    ];
    const hit = extractInlineSkillMentions(
      "请用 $git-commit-review 帮我查一下，另外 $not-exist 忽略",
      skills,
    );
    expect(hit.map((s) => s.name)).toEqual(["git-commit-review"]);
  });

  test("disableModelInvocation 技能不参与自动路由，但允许 $skill 显式点名", async () => {
    const skills: SkillMeta[] = [
      {
        name: "handoff",
        description: "生成跨会话交接文档",
        filePath: "/tmp/handoff/SKILL.md",
        dirPath: "/tmp/handoff",
        resources: [],
        disableModelInvocation: true,
        source: "builtin",
      },
      {
        name: "tdd",
        description: "测试驱动开发",
        filePath: "/tmp/tdd/SKILL.md",
        dirPath: "/tmp/tdd",
        resources: [],
        source: "builtin",
      },
    ];

    expect(prefilterSkills(skills, "生成交接文档 handoff", 10).map((s) => s.name)).toEqual([
      "tdd",
    ]);

    const routed = await routeSkillsWithFastModel({
      client: new MockRouterLLM('["handoff", "tdd"]'),
      fastModel: "mock-fast",
      skills,
      userQuery: "帮我生成 handoff 文档",
    });
    expect(routed.selected.map((s) => s.name)).toEqual(["tdd"]);

    // 显式 $handoff 依然允许触发
    const mentioned = extractInlineSkillMentions("请帮我执行 $handoff", skills);
    expect(mentioned.map((s) => s.name)).toEqual(["handoff"]);
  });

  test("formatAssembledSkillsForTurn 注入 skill_dir、附带资源、allowed_tools 并截断超长正文", async () => {
    const dir = await mkdtemp(join(tmpdir(), "forkagent-assemble-"));
    try {
      const skillFile = join(dir, "SKILL.md");
      await writeFile(
        skillFile,
        `---\nname: big-skill\ndescription: demo\n---\n\n${"A".repeat(300)}`,
      );
      const assembled = formatAssembledSkillsForTurn(
        [
          {
            name: "big-skill",
            description: "demo",
            filePath: skillFile,
            dirPath: dir,
            resources: ["scripts/run.sh"],
            allowedTools: ["read", "bash"],
            source: "project",
          },
        ],
        "执行任务",
        { maxBodyCharsPerSkill: 100 },
      );

      expect(assembled).toContain(`skill_dir: ${dir}`);
      expect(assembled).toContain("scripts/run.sh");
      expect(assembled).toContain("allowed_tools");
      expect(assembled).toContain("正文超过 100 字符已截断");
      expect(assembled.endsWith("执行任务")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
