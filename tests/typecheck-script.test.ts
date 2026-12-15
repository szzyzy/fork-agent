import { describe, expect, test } from "bun:test";
import { filterZeroDepTypecheckLines } from "../scripts/typecheck.ts";

describe("scripts/typecheck.ts 零依赖真静态类型门禁", () => {
  test("过滤缺失 bun-types/@types/node 的运行时噪声，绝不放过真实 TS 错误", () => {
    const sampleOutput = [
      "src/tools/shell-exec.ts(10,20): error TS2307: Cannot find module 'node:child_process' or its corresponding type declarations.",
      "src/cli/bootstrap.ts(45,10): error TS2304: Cannot find name 'Bun'.",
      "src/cli/updater.ts(186,42): error TS2339: Property 'dir' does not exist on type 'ImportMeta'.",
      "src/agent/goal-engine.ts(546,43): error TS2339: Property 'restoredCount' does not exist on type 'RestoreResult'.",
      "src/llm/protocols/anthropic.ts(231,15): error TS2304: Cannot find name 'options'.",
      "src/plugin/loop-tools-plugin.ts(196,15): error TS2322: Type 'Promise<string>' is not assignable to type 'Promise<ToolResult>'.",
    ].join("\n");

    const realErrors = filterZeroDepTypecheckLines(sampleOutput);
    expect(realErrors).toHaveLength(3);
    expect(realErrors[0]).toContain("restoredCount");
    expect(realErrors[1]).toContain("Cannot find name 'options'");
    expect(realErrors[2]).toContain("Promise<ToolResult>");
  });
});
