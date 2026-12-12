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
});
