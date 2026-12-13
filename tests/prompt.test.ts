import { describe, expect, test } from "bun:test";
import { buildSystemPrompt, renderTemplate } from "../src/agent/prompt.ts";

describe("Markdown Prompt Template 渲染", () => {
  test("renderTemplate 支持 {{var}} 插值与 {{#if}} 条件块", () => {
    const tpl = "Hello {{name}}!{{#if extra}}\nExtra: {{extra}}{{/if}}";

    expect(renderTemplate(tpl, { name: "ForkAgent" })).toBe(
      "Hello ForkAgent!",
    );
    expect(
      renderTemplate(tpl, { name: "ForkAgent", extra: "use Bun" }),
    ).toBe("Hello ForkAgent!\nExtra: use Bun");
  });

  test("从 prompts/system.md 渲染时，静态前缀在不同 cwd 下保持字节一致（利于 Prompt Cache）", () => {
    const p1 = buildSystemPrompt({ cwd: "/tmp/project-a", os: "darwin (arm64)" });
    const p2 = buildSystemPrompt({ cwd: "/tmp/project-b", os: "linux (x64)" });

    const marker = "# 运行环境";
    const prefix1 = p1.slice(0, p1.indexOf(marker));
    const prefix2 = p2.slice(0, p2.indexOf(marker));
    expect(prefix1.length).toBeGreaterThan(50);
    expect(prefix1).toBe(prefix2);

    expect(p1).toContain("禁止重复调工具");
    expect(p1).toContain("/tmp/project-a");
    expect(p2).toContain("/tmp/project-b");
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
