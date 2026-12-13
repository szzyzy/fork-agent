import { describe, expect, test } from "bun:test";
import {
  buildSystemPrompt,
  listPromptProfiles,
  renderTemplate,
} from "../src/agent/prompt.ts";

describe("多套 Markdown Prompt 模板系统", () => {
  test("renderTemplate 支持 {{var}} 插值与 {{#if}} 条件块", () => {
    const tpl = "Hello {{name}}!{{#if extra}}\nExtra: {{extra}}{{/if}}";

    expect(renderTemplate(tpl, { name: "ForkAgent" })).toBe(
      "Hello ForkAgent!",
    );
    expect(
      renderTemplate(tpl, { name: "ForkAgent", extra: "use Bun" }),
    ).toBe("Hello ForkAgent!\nExtra: use Bun");
  });

  test("listPromptProfiles 自动发现 prompts/*.md 全部内置预设", () => {
    const profiles = listPromptProfiles(process.cwd());
    const names = profiles.map((p) => p.name);
    expect(names).toContain("coding");
    expect(names).toContain("research");
    expect(names).toContain("review");
  });

  test("不同预设渲染对应角色模板，且静态前缀在不同 cwd 下保持字节一致", () => {
    const p1 = buildSystemPrompt({
      cwd: "/tmp/project-a",
      os: "darwin (arm64)",
      prompt: "coding",
    });
    const p2 = buildSystemPrompt({
      cwd: "/tmp/project-b",
      os: "linux (x64)",
      prompt: "coding",
    });

    const marker = "# 运行环境";
    expect(p1.slice(0, p1.indexOf(marker))).toBe(
      p2.slice(0, p2.indexOf(marker)),
    );
    expect(p1).toContain("禁止重复调工具");

    const reviewPrompt = buildSystemPrompt({
      cwd: "/tmp/project-a",
      prompt: "review",
    });
    expect(reviewPrompt).toContain("代码审查模式");

    const researchPrompt = buildSystemPrompt({
      cwd: "/tmp/project-a",
      prompt: "research",
    });
    expect(researchPrompt).toContain("调研模式");
  });

  test("传入 extraInstructions 时自动渲染附加指令区块", () => {
    const p = buildSystemPrompt({
      cwd: "/tmp/demo",
      extraInstructions: "- 所有注释使用中文",
    });
    expect(p).toContain("# 附加指令");
    expect(p).toContain("- 所有注释使用中文");
  });
});
