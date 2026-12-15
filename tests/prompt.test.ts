import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverAgentsMdFiles,
  formatAgentsMdBlock,
} from "../src/agent/agents-md.ts";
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

describe("AGENTS.md 自动发现与注入", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "forkagent-agents-md-"));
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  test("按 仓库根 -> 子目录 顺序发现 AGENTS.md 与 AGENTS.MD，并在 .git 边界停止", async () => {
    const repoDir = join(rootDir, "repo");
    const subDir = join(repoDir, "packages", "core");
    await mkdir(join(repoDir, ".git"), { recursive: true });
    await mkdir(subDir, { recursive: true });

    // 仓库外层的 AGENTS.md 不应被越界扫描
    await writeFile(join(rootDir, "AGENTS.md"), "外层无关规范");
    await writeFile(join(repoDir, "AGENTS.md"), "仓库根规范");
    await writeFile(join(subDir, "AGENTS.MD"), "子目录局部规范");

    const found = discoverAgentsMdFiles(subDir, { includeGlobal: false });
    expect(found.map((f) => f.content)).toEqual([
      "仓库根规范",
      "子目录局部规范",
    ]);

    const prompt = buildSystemPrompt({
      cwd: subDir,
      agentsMd: formatAgentsMdBlock(found),
    });
    expect(prompt).toContain("# 项目规范（AGENTS.md）");
    expect(prompt).toContain("仓库根规范");
    expect(prompt).toContain("子目录局部规范");
    expect(prompt).not.toContain("外层无关规范");
  });

  test("非 Git 目录不向上越界扫描父目录 AGENTS.md，且 SKILL.md 兼容 UTF-8 BOM", async () => {
    const outerDir = join(rootDir, "non-git-outer");
    const innerDir = join(outerDir, "child");
    await mkdir(innerDir, { recursive: true });
    await writeFile(join(outerDir, "AGENTS.md"), "外层宿主目录无关规范");
    await writeFile(join(innerDir, "AGENTS.md"), "当前目录规范");

    const found = discoverAgentsMdFiles(innerDir, { includeGlobal: false });
    expect(found.map((f) => f.content)).toEqual(["当前目录规范"]);

    const { parseSkillFrontmatter } = await import("../src/agent/skills.ts");
    const parsed = parseSkillFrontmatter("\uFEFF---\nname: bom-skill\ndescription: BOM 测试\n---\n\n正文");
    expect(parsed.name).toBe("bom-skill");
    expect(parsed.description).toBe("BOM 测试");
    expect(parsed.body).toBe("正文");
  });
});
