import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultPatternRegistry } from "../src/agent/patterns/registry.ts";
import { handleReplPatternCommand } from "../src/cli/repl-pattern.ts";
import {
  createCodeOutlineTool,
  createFindSymbolTool,
} from "../src/tools/code-index.ts";

describe("Wave-6 优化：Vue/Svelte 语义索引与 repl-pattern 抽离模块", () => {
  test("code_outline 与 find_symbol 精确解析 .vue / .svelte 中的 <script> 符号并保留原始行号", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-sfc-index-"));
    try {
      const vueFile = join(dir, "Counter.vue");
      writeFileSync(
        vueFile,
        [
          "<template>",
          "  <button @click='increment'>{{ count }}</button>",
          "</template>",
          "",
          '<script setup lang="ts">',
          "export interface CounterProps {",
          "  initial: number;",
          "}",
          "export function increment(step: number) {",
          "  return step + 1;",
          "}",
          "</script>",
        ].join("\n"),
        "utf-8",
      );

      const outline = await createCodeOutlineTool().execute(
        { path: "Counter.vue" },
        { cwd: dir },
      );
      expect(outline.isError).toBe(false);
      expect(outline.output).toContain("CounterProps");
      expect(outline.output).toContain("increment");
      expect(outline.output).toContain("L9");

      const sym = await createFindSymbolTool().execute(
        { name: "increment" },
        { cwd: dir },
      );
      expect(sym.isError).toBe(false);
      expect(sym.output).toContain("Counter.vue");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handleReplPatternCommand 支持切换范式、单次 reflexion 参数拆分与 workflow 透传", () => {
    const registry = createDefaultPatternRegistry();

    const sw = handleReplPatternCommand({
      rawPatArg: "plan-execute",
      activePatternName: "react",
      patternRegistry: registry,
      cwd: process.cwd(),
    });
    expect(sw.done).toBe(true);
    expect(sw.nextActivePatternName).toBe("plan-execute");

    const ref = handleReplPatternCommand({
      rawPatArg: "reflexion --max-iters 3 优化性能",
      activePatternName: "react",
      patternRegistry: registry,
      cwd: process.cwd(),
    });
    expect(ref.done).toBe(false);
    expect(ref.oneShotPattern?.name).toBe("reflexion");
    expect(ref.oneShotPatternArgs).toBe("--max-iters 3");
    expect(ref.userInputForTurn).toBe("优化性能");
  });
});
