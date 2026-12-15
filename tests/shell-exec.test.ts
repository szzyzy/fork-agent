import { describe, expect, test } from "bun:test";
import { runExecProcess, runShellCommand } from "../src/tools/shell-exec.ts";

describe("runShellCommand 统一进程组执行内核", () => {
  test("正常命令返回 stdout/stderr 与 exitCode", async () => {
    const res = await runShellCommand("echo hello && echo err >&2", {
      cwd: process.cwd(),
      timeoutMs: 5000,
    });
    expect(res.exitCode).toBe(0);
    expect(res.timedOut).toBe(false);
    expect(res.aborted).toBe(false);
    expect(res.stdout.trim()).toBe("hello");
    expect(res.stderr.trim()).toBe("err");
  });

  test("超时时级联终止孙进程且不因管道占用挂死", async () => {
    const start = Date.now();
    // 故意派生后台孙进程 sleep 20 占用 stdout，验证进程组终止可在 <2s 内立即返回
    const res = await runShellCommand("sleep 20 & wait", {
      cwd: process.cwd(),
      timeoutMs: 300,
    });
    const elapsed = Date.now() - start;
    expect(res.timedOut).toBe(true);
    expect(elapsed).toBeLessThan(2000);
  });

  test("AbortSignal 中断时级联终止孙进程并立即返回", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const start = Date.now();
    const res = await runShellCommand("sleep 20 & wait", {
      cwd: process.cwd(),
      timeoutMs: 10_000,
      signal: ac.signal,
    });
    const elapsed = Date.now() - start;
    expect(res.aborted).toBe(true);
    expect(elapsed).toBeLessThan(2000);
  });

  test("超长输出受 maxOutputBytes 有界截断不撑爆内存", async () => {
    const res = await runShellCommand("head -c 20000 /dev/zero | tr '\\0' 'A'", {
      cwd: process.cwd(),
      timeoutMs: 5000,
      maxOutputBytes: 4096,
    });
    expect(res.exitCode).toBe(0);
    expect(res.truncated).toBe(true);
    expect(Buffer.byteLength(res.stdout, "utf-8")).toBe(4096);
  });

  test("runExecProcess 支持 stdinText 投喂并在 EOF 后正常退出", async () => {
    const res = await runExecProcess("cat", [], {
      cwd: process.cwd(),
      timeoutMs: 5000,
      stdinText: "hello-from-stdin",
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("hello-from-stdin");
  });
});
