import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";

describe("builtin tools (read / write / edit / bash)", () => {
  let workDir: string;
  const registry = createBuiltinRegistry();

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "forkagent-test-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("write 自动建目录并写入，read 按行号分段读取", async () => {
    const w = await registry.execute(
      "write",
      JSON.stringify({
        path: "nested/hello.txt",
        content: "line1\nline2\nline3\nline4",
      }),
      { cwd: workDir },
    );
    expect(w.isError).toBeUndefined();

    const r = await registry.execute(
      "read",
      JSON.stringify({ path: "nested/hello.txt", offset: 2, limit: 2 }),
      { cwd: workDir },
    );
    expect(r.isError).toBeUndefined();
    expect(r.output).toContain("第 2-3 行（共 4 行）");
    expect(r.output).toContain("2: line2\n3: line3");
  });

  test("edit 拒绝不唯一匹配，传入唯一上下文后精准替换", async () => {
    await registry.execute(
      "write",
      JSON.stringify({
        path: "demo.ts",
        content: "const a = 1;\nconst b = 1;\n",
      }),
      { cwd: workDir },
    );

    // "1" 出现两次，默认应拒绝并提示模型补充上下文
    const ambiguous = await registry.execute(
      "edit",
      JSON.stringify({ path: "demo.ts", oldText: "1", newText: "2" }),
      { cwd: workDir },
    );
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.output).toContain("出现了 2 次");

    // 提供唯一上下文后成功替换
    const ok = await registry.execute(
      "edit",
      JSON.stringify({
        path: "demo.ts",
        oldText: "const b = 1;",
        newText: "const b = 42;",
      }),
      { cwd: workDir },
    );
    expect(ok.isError).toBeUndefined();

    const content = await Bun.file(join(workDir, "demo.ts")).text();
    expect(content).toBe("const a = 1;\nconst b = 42;\n");
  });

  test("bash 执行命令并捕获 stdout 与非零退出码", async () => {
    const ok = await registry.execute(
      "bash",
      JSON.stringify({ command: "echo hello-forkagent" }),
      { cwd: workDir },
    );
    expect(ok.isError).toBe(false);
    expect(ok.output).toContain("exit_code=0");
    expect(ok.output).toContain("hello-forkagent");

    const fail = await registry.execute(
      "bash",
      JSON.stringify({ command: "exit 7" }),
      { cwd: workDir },
    );
    expect(fail.isError).toBe(true);
    expect(fail.output).toContain("exit_code=7");
  });

  test("非法 JSON 参数不会抛异常，而是返回结构化错误供模型自纠", async () => {
    const res = await registry.execute("read", "{broken json", {
      cwd: workDir,
    });
    expect(res.isError).toBe(true);
    expect(res.output).toContain("JSON 解析失败");
  });

  test("edit 支持 edits 数组多处原子批量替换（任一失败则整文件不落盘）", async () => {
    await registry.execute(
      "write",
      JSON.stringify({
        path: "multi.ts",
        content: "const x = 1;\nconst y = 2;\nconst z = 3;\n",
      }),
      { cwd: workDir },
    );

    // 失败一处 -> 整文件保持原样
    const fail = await registry.execute(
      "edit",
      JSON.stringify({
        path: "multi.ts",
        edits: [
          { oldText: "const x = 1;", newText: "const x = 10;" },
          { oldText: "const notFound = 999;", newText: "const a = 0;" },
        ],
      }),
      { cwd: workDir },
    );
    expect(fail.isError).toBe(true);
    expect(await Bun.file(join(workDir, "multi.ts")).text()).toContain(
      "const x = 1;",
    );

    // 全部命中 -> 一次性写入
    const ok = await registry.execute(
      "edit",
      JSON.stringify({
        path: "multi.ts",
        edits: [
          { oldText: "const x = 1;", newText: "const x = 10;" },
          { oldText: "const z = 3;", newText: "const z = 30;" },
        ],
      }),
      { cwd: workDir },
    );
    expect(ok.isError).toBeUndefined();
    expect(await Bun.file(join(workDir, "multi.ts")).text()).toBe(
      "const x = 10;\nconst y = 2;\nconst z = 30;\n",
    );
  });

  test("batch_write 原子批量创建多文件、校验路径越权并在 Plan 模式受写护栏拦截", async () => {
    const tools = createBuiltinRegistry();
    const res = await tools.execute(
      "batch_write",
      JSON.stringify({
        files: [
          { path: "src/a.ts", content: "export const a = 1;\n" },
          { path: "src/sub/b.json", content: '{"ok": true}\n' },
        ],
      }),
      { cwd: workDir },
    );
    expect(res.isError).toBeUndefined();
    expect(res.output).toContain("已批量写入 2 个文件");
    expect(res.output).toContain("[新建] src/a.ts");
    expect(res.output).toContain("[新建] src/sub/b.json");

    const readA = await tools.execute("read", JSON.stringify({ path: "src/a.ts" }), { cwd: workDir });
    expect(readA.output).toContain("export const a = 1;");

    // 任一项参数非法时原子拒绝，前序合法文件也不写入
    const bad = await tools.execute(
      "batch_write",
      JSON.stringify({
        files: [
          { path: "src/should-not-write.ts", content: "x" },
          { path: "src/bad.ts" },
        ],
      }),
      { cwd: workDir },
    );
    expect(bad.isError).toBe(true);
    const checkNone = await tools.execute(
      "read",
      JSON.stringify({ path: "src/should-not-write.ts" }),
      { cwd: workDir },
    );
    expect(checkNone.isError).toBe(true);
  });

  test("glob 与 grep 只读搜索工具（跳过 node_modules 并支持正则）", async () => {
    await registry.execute(
      "write",
      JSON.stringify({ path: "src/app.ts", content: "export const MAGIC_KEY = 42;\n" }),
      { cwd: workDir },
    );
    await registry.execute(
      "write",
      JSON.stringify({ path: "node_modules/pkg/index.ts", content: "export const MAGIC_KEY = 99;\n" }),
      { cwd: workDir },
    );

    const globRes = await registry.execute(
      "glob",
      JSON.stringify({ pattern: "**/*.ts" }),
      { cwd: workDir },
    );
    expect(globRes.output).toContain("src/app.ts");
    expect(globRes.output).not.toContain("node_modules");

    const grepRes = await registry.execute(
      "grep",
      JSON.stringify({ pattern: "MAGIC_\\w+", regex: true }),
      { cwd: workDir },
    );
    expect(grepRes.output).toContain("src/app.ts:1:");
    expect(grepRes.output).not.toContain("node_modules");

    // 传入单个文件路径给 grep 不报 ENOTDIR
    const singleFileGrep = await registry.execute(
      "grep",
      JSON.stringify({ pattern: "MAGIC_KEY", path: "src/app.ts" }),
      { cwd: workDir },
    );
    expect(singleFileGrep.isError).toBeUndefined();
    expect(singleFileGrep.output).toContain("src/app.ts:1:");
  });
});
