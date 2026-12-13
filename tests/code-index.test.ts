import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceSnapshotHook } from "../src/agent/builtin-hooks.ts";
import { HookManager } from "../src/agent/hooks.ts";
import { computeSlashCompletions, type CompletionContext } from "../src/cli/commands.ts";
import {
  setActiveSnapshotManager,
  SnapshotManager,
} from "../src/snapshot/manager.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";
import { indexFileContent } from "../src/tools/code-index.ts";

describe("零依赖代码语义索引 (code_outline / find_symbol / find_references)", () => {
  test("indexFileContent 精准提取 TS / Python / Go 符号、起止行号与导入", () => {
    const tsCode = [
      'import { foo } from "./foo.ts";',
      "",
      "export interface Config {",
      "  port: number;",
      "}",
      "",
      "export class Server {",
      "  start() {",
      "    return foo();",
      "  }",
      "}",
      "",
      "export async function boot(c: Config) {",
      "  const s = new Server();",
      "  return s.start();",
      "}",
    ].join("\n");

    const tsIdx = indexFileContent("src/server.ts", tsCode);
    expect(tsIdx.imports).toHaveLength(1);
    expect(tsIdx.imports[0]?.source).toBe("./foo.ts");
    expect(tsIdx.symbols.map((s) => `${s.kind}:${s.qualifiedName}`)).toEqual([
      "interface:Config",
      "class:Server",
      "method:Server.start",
      "function:boot",
    ]);
    const startMethod = tsIdx.symbols.find((s) => s.qualifiedName === "Server.start")!;
    expect(startMethod.startLine).toBe(8);
    expect(startMethod.endLine).toBe(10);

    const pyIdx = indexFileContent(
      "app.py",
      "import os\n\nclass Worker:\n    def run(self):\n        return 1\n\ndef main():\n    pass\n",
    );
    expect(pyIdx.symbols.map((s) => `${s.kind}:${s.qualifiedName}`)).toEqual([
      "class:Worker",
      "method:Worker.run",
      "function:main",
    ]);

    const goIdx = indexFileContent(
      "main.go",
      'package main\nimport "fmt"\ntype App struct {\n  Name string\n}\nfunc (a *App) Run() {\n  fmt.Println(a.Name)\n}\n',
    );
    expect(goIdx.symbols.map((s) => `${s.kind}:${s.qualifiedName}`)).toEqual([
      "struct:App",
      "method:Run",
    ]);
  });

  test("内置工具 code_outline / find_symbol / find_references 跨文件追踪且跳过注释字符串", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-codeidx-"));
    try {
      writeFileSync(
        join(dir, "math.ts"),
        [
          "export function calcTotal(a: number, b: number) {",
          "  return a + b;",
          "}",
        ].join("\n"),
        "utf-8",
      );
      writeFileSync(
        join(dir, "app.ts"),
        [
          'import { calcTotal } from "./math.ts";',
          "// calcTotal in comment should be skipped",
          'const label = "calcTotal in string should be skipped";',
          "export function runOrder() {",
          "  return calcTotal(10, 20);",
          "}",
        ].join("\n"),
        "utf-8",
      );

      const tools = createBuiltinRegistry();

      const outline = await tools.execute(
        "code_outline",
        JSON.stringify({ path: "app.ts", includeImports: true }),
        { cwd: dir },
      );
      expect(outline.isError).toBe(false);
      expect(outline.output).toContain("runOrder");
      expect(outline.output).toContain("./math.ts");

      const found = await tools.execute(
        "find_symbol",
        JSON.stringify({ name: "calcTotal" }),
        { cwd: dir },
      );
      expect(found.isError).toBe(false);
      expect(found.output).toContain("math.ts:L1-L3");
      expect(found.output).toContain("[function]");

      const refs = await tools.execute(
        "find_references",
        JSON.stringify({ symbol: "calcTotal" }),
        { cwd: dir },
      );
      expect(refs.isError).toBe(false);
      expect(refs.output).toContain("[定义 Definitions (1)]");
      expect(refs.output).toContain("[导入 Imports (1)]");
      expect(refs.output).toContain("[调用/引用 References (1)]");
      expect(refs.output).toContain("app.ts:5 (in runOrder)");
      expect(refs.output).not.toContain("comment should be skipped");
      expect(refs.output).not.toContain("string should be skipped");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("工作区自动快照 Hook + /undo /diff /restore 安全网", () => {
  test("workspaceSnapshotHook 自动记录基线与改动，支持 undo 一键回滚与 restore 救回", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-snap-hook-"));
    try {
      const file = join(dir, "hello.txt");
      writeFileSync(file, "v1\n", "utf-8");

      const mgr = new SnapshotManager({ cwd: dir });
      setActiveSnapshotManager(mgr);

      const hooks = new HookManager();
      hooks.use(workspaceSnapshotHook);

      const call = {
        id: "t1",
        name: "write",
        arguments: JSON.stringify({ path: "hello.txt", content: "v2\n" }),
      };
      await hooks.runBeforeTool({ step: 1, call, cwd: dir });
      writeFileSync(file, "v2\n", "utf-8");
      await hooks.runAfterTool({
        step: 1,
        call,
        result: { output: "ok", isError: false },
        durationMs: 1,
        cwd: dir,
      });

      const list = mgr.list();
      expect(list.length).toBe(2); // baseline + write
      const afterWriteId = list[1]!.id;

      // diff 能看到 v1 -> v2 改动
      const d = await mgr.diff(list[0]!.id, afterWriteId);
      expect(d.totalFiles).toBe(1);
      expect(d.patch).toContain("+v2");

      // undo 1 步回到 v1
      const undone = await mgr.undo(1);
      expect(undone.applied).toBe(1);
      expect(readFileSync(file, "utf-8")).toBe("v1\n");

      // restore 救回到 v2
      await mgr.restore(afterWriteId);
      expect(readFileSync(file, "utf-8")).toBe("v2\n");

      // /undo /diff /restore /snapshots 命令补全
      const ctx: CompletionContext = {
        getPromptProfiles: () => [],
        getSkills: () => [],
        getCachedModels: () => [],
        getSnapshots: () => mgr.list(),
      };
      expect(computeSlashCompletions("/un", ctx).completions).toEqual(["/undo "]);
      expect(computeSlashCompletions("/restore ", ctx).completions).toContain(afterWriteId);
      expect(computeSlashCompletions("/snapshots c", ctx).completions).toEqual(["clean"]);
    } finally {
      setActiveSnapshotManager(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
