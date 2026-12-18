import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createBashJobTool,
  getBackgroundJob,
  stopBackgroundJob,
} from "../src/tools/bg-jobs.ts";
import { bashTool, createBuiltinRegistry } from "../src/tools/builtin.ts";

describe("后台长任务与 bashTool 超时上限扩展（bg-jobs + bash_job）", () => {
  test("bash({ background: true }) 立即返回 jobId 且后台任务独立完成不被误杀，bash_job 可查状态与日志", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-bg-job-"));
    try {
      const t0 = performance.now();
      const startRes = await bashTool.execute(
        {
          command: 'echo "step1"; sleep 0.2; echo "BG_DONE_OK" > ./done.txt; echo "step2"',
          background: true,
        },
        { cwd: dir },
      );
      const elapsed = performance.now() - t0;
      expect(startRes.isError).toBe(false);
      expect(elapsed).toBeLessThan(1000);

      const m = startRes.output.match(/jobId=(bg_[a-z0-9_]+)/);
      expect(m?.[1]).toBeDefined();
      const jobId = m![1]!;

      // 等待后台脚本自然完成
      await new Promise((r) => setTimeout(r, 500));
      expect(existsSync(join(dir, "done.txt"))).toBe(true);
      expect(readFileSync(join(dir, "done.txt"), "utf-8").trim()).toBe("BG_DONE_OK");

      const jobTool = createBashJobTool();
      const statusRes = await jobTool.execute({ action: "status", jobId }, { cwd: dir });
      expect(statusRes.isError).toBeFalsy();
      expect(statusRes.output).toContain("status: done");
      expect(statusRes.output).toContain("step2");

      const listRes = await jobTool.execute({ action: "list" }, { cwd: dir });
      expect(listRes.output).toContain(jobId);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bash_job({ action: 'stop' }) 可精准终止运行中的长任务，且内置工具集已注册 bash_job", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-bg-stop-"));
    try {
      const reg = createBuiltinRegistry();
      expect(reg.get("bash_job")).toBeDefined();

      const startRes = await bashTool.execute(
        { command: "sleep 30", background: true },
        { cwd: dir },
      );
      const jobId = startRes.output.match(/jobId=(bg_[a-z0-9_]+)/)![1]!;
      expect(getBackgroundJob(jobId)?.status).toBe("running");

      const stopRes = stopBackgroundJob(jobId);
      expect(stopRes.ok).toBe(true);
      expect(getBackgroundJob(jobId)?.status).toBe("stopped");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bash_job({ action: 'wait' }) 在后台任务结束时立刻唤醒返回，无需手写 sleep 轮询", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-bg-wait-"));
    try {
      const startRes = await bashTool.execute(
        { command: 'sleep 0.15; echo "WAIT_WOKE_UP"', background: true },
        { cwd: dir },
      );
      const jobId = startRes.output.match(/jobId=(bg_[a-z0-9_]+)/)![1]!;
      const jobTool = createBashJobTool();
      const t0 = performance.now();
      const waitRes = await jobTool.execute(
        { action: "wait", jobId, timeoutMs: 10_000 },
        { cwd: dir },
      );
      const elapsed = performance.now() - t0;
      expect(waitRes.isError).toBe(false);
      expect(waitRes.output).toContain("status: done");
      expect(waitRes.output).toContain("WAIT_WOKE_UP");
      expect(elapsed).toBeLessThan(3000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
