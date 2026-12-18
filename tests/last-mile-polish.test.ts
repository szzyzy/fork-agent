import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSubagentWorktree, hasGitHead } from "../src/subagent/worktree.ts";
import { parseArgs } from "../src/cli/args.ts";
import { runDoctorChecks } from "../src/cli/doctor.ts";
import { loadConfig } from "../src/config.ts";
import { runAgentLoop } from "../src/agent/loop.ts";
import { ToolRegistry } from "../src/tools/types.ts";
import type { LLMClient, StreamEvent } from "../src/llm/types.ts";

describe("最后一公里体验打磨回归测试（Worktree/流式体感/沙箱 CLI）", () => {
  test("1. createSubagentWorktree：空仓库（unborn HEAD）提前返回明确可操作提示", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-unborn-"));
    try {
      Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
      expect(await hasGitHead(dir)).toBe(false);
      await expect(createSubagentWorktree(dir, "coder")).rejects.toThrow(
        "unborn HEAD",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2. CLI --sandbox 与 --no-network 解析与 /doctor 沙箱体检项", () => {
    const a1 = parseArgs(["--sandbox=docker", "--no-network"]);
    expect(a1.sandbox).toBe("docker");
    expect(a1.sandboxNoNetwork).toBe(true);

    const a2 = parseArgs(["--sandbox", "auto"]);
    expect(a2.sandbox).toBe("auto");
    expect(a2.sandboxNoNetwork).toBe(false);

    const cfg = loadConfig({ cwd: process.cwd() });
    const report = runDoctorChecks(cfg);
    const sandboxItem = report.items.find((i) => i.id === "sandbox");
    expect(sandboxItem).toBeDefined();
    expect(sandboxItem!.detail).toContain("实际=");
    expect(sandboxItem!.detail).toContain("本机可用=");
  });

  test("3. runAgentLoop：流式拼装大体积工具参数（≥1KB）实时抛出 tool_progress 进度事件", async () => {
    let callNum = 0;
    const bigPayload = JSON.stringify({ content: "x".repeat(2200) });
    const client: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        callNum++;
        if (callNum === 1) {
          yield { type: "tool_call_delta", index: 0, id: "c1", name: "echo" };
          for (let i = 0; i < bigPayload.length; i += 600) {
            yield {
              type: "tool_call_delta",
              index: 0,
              argumentsDelta: bigPayload.slice(i, i + 600),
            };
          }
          yield { type: "done", finishReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", text: "done" };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const tools = new ToolRegistry();
    tools.register({
      definition: { name: "echo", description: "echo", parameters: { type: "object" } },
      execute: async () => ({ output: "ok" }),
    });

    const progressLines: string[] = [];
    for await (const ev of runAgentLoop({
      client,
      model: "mock",
      messages: [{ role: "user", content: "go" }],
      tools,
      cwd: process.cwd(),
      maxSteps: 3,
    })) {
      if (ev.type === "tool_progress" && ev.lastLine) {
        progressLines.push(`${ev.name}:${ev.lastLine}`);
      }
    }
    expect(progressLines.some((l) => l.startsWith("echo:生成参数 "))).toBe(true);
  });
});
