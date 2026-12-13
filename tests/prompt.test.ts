import { describe, expect, test } from "bun:test";
import {
  buildSystemPrompt,
  STATIC_SYSTEM_PREFIX,
} from "../src/agent/prompt.ts";

describe("buildSystemPrompt", () => {
  test("静态前缀置于开头且在不同 cwd 下字节完全一致（利于 Prompt Cache 命中）", () => {
    const p1 = buildSystemPrompt({ cwd: "/tmp/project-a", os: "darwin (arm64)" });
    const p2 = buildSystemPrompt({ cwd: "/tmp/project-b", os: "linux (x64)" });

    expect(p1.startsWith(STATIC_SYSTEM_PREFIX)).toBe(true);
    expect(p2.startsWith(STATIC_SYSTEM_PREFIX)).toBe(true);
    expect(p1).toContain("/tmp/project-a");
    expect(p2).toContain("/tmp/project-b");
  });

  test("包含正反成对工具约束（避免同一会话重复调用工具）", () => {
    const prompt = buildSystemPrompt({ cwd: "/tmp/demo" });
    expect(prompt).toContain("必须用工具查证");
    expect(prompt).toContain("禁止重复调工具");
  });
});
