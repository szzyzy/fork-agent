import { describe, expect, test } from "bun:test";
import {
  computeSlashCompletions,
  formatHelpText,
  SLASH_COMMANDS,
} from "../src/cli/commands.ts";

const mockCtx = {
  getPromptProfiles: () => [
    { name: "coding", filePath: "/p/coding.md", summary: "Coding 默认模式", source: "builtin" as const },
    { name: "research", filePath: "/p/research.md", summary: "代码调研模式", source: "builtin" as const },
    { name: "review", filePath: "/p/review.md", summary: "代码审查模式", source: "builtin" as const },
  ],
  getSkills: () => [
    {
      name: "git-commit-review",
      description: "提交前自检",
      filePath: "/s/git/SKILL.md",
      dirPath: "/s/git",
      resources: [],
      source: "builtin" as const,
    },
    {
      name: "skill-creator",
      description: "创建或更新 Skill",
      filePath: "/s/creator/SKILL.md",
      dirPath: "/s/creator",
      resources: [],
      source: "builtin" as const,
    },
  ],
  getCachedModels: () => [
    { id: "auto/glm-5.4", label: "GLM-5.4" },
    { id: "auto/deepseek-v4.1-flash", label: "DeepSeek Flash" },
  ],
};

describe("Slash 命令自动补全与 desc 说明", () => {
  test("一级补全：唯一前缀直接补全，多匹配返回带 desc 的候选清单", () => {
    const unique = computeSlashCompletions("/tr", mockCtx);
    expect(unique.completions).toEqual(["/tree "]);
    expect(unique.candidates[0]?.desc).toContain("会话树");

    const multi = computeSlashCompletions("/s", mockCtx);
    const names = multi.candidates.map((c) => c.value.trim());
    expect(names).toContain("/sessions");
    expect(names).toContain("/skills");
    expect(names).toContain("/skill");
    expect(multi.candidates.every((c) => c.desc.length > 0)).toBe(true);
  });

  test("二级参数补全：/prompt、/skill、/learn -u、/model 均返回对应候选与 desc", () => {
    const promptRes = computeSlashCompletions("/prompt re", mockCtx);
    expect(promptRes.completions).toEqual(["research", "review"]);
    expect(promptRes.candidates[0]?.desc).toBe("代码调研模式");

    const skillRes = computeSlashCompletions("/skill g", mockCtx);
    expect(skillRes.completions).toEqual(["git-commit-review"]);
    expect(skillRes.candidates[0]?.desc).toBe("提交前自检");

    const learnUpdateRes = computeSlashCompletions("/learn -u s", mockCtx);
    expect(learnUpdateRes.completions).toEqual(["skill-creator"]);

    const modelRes = computeSlashCompletions("/model auto/g", mockCtx);
    expect(modelRes.completions).toEqual(["auto/glm-5.4"]);
  });

  test("所有命令均具备非空 desc，且 formatHelpText 完整覆盖", () => {
    expect(SLASH_COMMANDS.every((c) => c.desc.trim().length > 0)).toBe(true);
    const help = formatHelpText();
    expect(help).toContain("/tree");
    expect(help).toContain("/learn");
    expect(help).toContain("Tab");
  });
});
