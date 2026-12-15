import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBatchReadTool } from "../src/tools/batch-read.ts";
import { editTool, grepTool, readTool, writeTool } from "../src/tools/builtin.ts";

describe("核心文件工具边界防护 (read / write / edit / grep)", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "forkagent-builtin-edge-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("readTool 优雅拒绝包含 NUL 字节的二进制文件，避免污染上下文", async () => {
    const binPath = join(dir, "sample.bin");
    writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    const res = await readTool.execute({ path: "sample.bin" }, { cwd: dir });
    expect(res.isError).toBe(true);
    expect(res.output).toContain("二进制文件");
  });

  test("writeTool 对已存在目录返回明确错误而非抛出 EISDIR", async () => {
    const res = await writeTool.execute({ path: ".", content: "hi" }, { cwd: dir });
    expect(res.isError).toBe(true);
    expect(res.output).toContain("目录而非文件");
  });

  test("editTool 使用 LF 片段精准编辑 CRLF 文件并保留原文件 CRLF 换行风格", async () => {
    const crlfPath = join(dir, "win.ts");
    writeFileSync(crlfPath, "const a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n", "utf-8");

    const res = await editTool.execute(
      {
        path: "win.ts",
        oldText: "const a = 1;\nconst b = 2;",
        newText: "const a = 10;\nconst b = 20;",
      },
      { cwd: dir },
    );
    expect(res.isError).toBeUndefined();
    const updated = readFileSync(crlfPath, "utf-8");
    expect(updated).toBe("const a = 10;\r\nconst b = 20;\r\nconst c = 3;\r\n");
  });

  test("grepTool 响应 AbortSignal 立即停止扫描", async () => {
    writeFileSync(join(dir, "a.ts"), "export const NEEDLE = 1;\n", "utf-8");
    const ac = new AbortController();
    ac.abort();
    const res = await grepTool.execute(
      { pattern: "NEEDLE" },
      { cwd: dir, signal: ac.signal },
    );
    expect(res.output).toContain("未找到");
  });

  test("batch_read 自动跳过包含 NUL 字节的二进制文件且不影响同批其余文本文件", async () => {
    writeFileSync(join(dir, "ok.txt"), "hello batch\n", "utf-8");
    writeFileSync(join(dir, "img.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    const tool = createBatchReadTool();
    const res = await tool.execute(
      { files: [{ path: "ok.txt" }, { path: "img.bin" }] },
      { cwd: dir },
    );
    expect(res.output).toContain("hello batch");
    expect(res.output).toContain("疑似二进制文件");
  });
});
