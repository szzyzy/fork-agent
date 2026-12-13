import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverSkills,
  formatSkillsIndex,
  parseSkillFrontmatter,
} from "../src/agent/skills.ts";

describe("Skills 渐进式披露系统", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "forkagent-skills-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("parseSkillFrontmatter 复用手写 YAML 解析器提取 name 与 description", () => {
    const raw = `---
name: release-check
description: 发布前检查清单
---

# 详细步骤
这里是很长的正文内容，不应该直接塞进初始索引。`;

    const parsed = parseSkillFrontmatter(raw);
    expect(parsed.name).toBe("release-check");
    expect(parsed.description).toBe("发布前检查清单");
    expect(parsed.body).toContain("# 详细步骤");
  });

  test("discoverSkills 自动扫描项目 skills/ 且渐进式索引不含正文", async () => {
    const skillDir = join(workDir, "skills", "deploy-app");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      `---
name: deploy-app
description: 部署应用到测试环境
---

SECRET_LONG_BODY_ONLY_ON_DEMAND`,
    );

    const skills = discoverSkills(workDir, {
      includeGlobal: false,
      includeBuiltin: true,
    });

    const names = skills.map((s) => s.name);
    expect(names).toContain("git-commit-review");
    expect(names).toContain("deploy-app");

    const index = formatSkillsIndex(skills)!;
    expect(index).toContain("deploy-app");
    expect(index).toContain("部署应用到测试环境");
    // 渐进式披露验证：索引里绝不包含正文，节省上下文 token
    expect(index).not.toContain("SECRET_LONG_BODY_ONLY_ON_DEMAND");
  });
});
