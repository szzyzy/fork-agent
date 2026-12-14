import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/cli/args.ts";
import { formatDoctorReport, runDoctorChecks } from "../src/cli/doctor.ts";
import {
  buildGrillMePrompt,
  resolvePlanSlashDirective,
} from "../src/cli/repl-plan.ts";
import { loadConfig } from "../src/config.ts";
import { createBatchReadTool } from "../src/tools/batch-read.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";
import { createGitInfoTool } from "../src/tools/git-info.ts";

describe("只读高速工具 (git_info + batch_read)", () => {
  test("createBuiltinRegistry 注册 git_info 与 batch_read 且均标记 readOnly=true（快车道与 Plan 模式可用）", () => {
    const reg = createBuiltinRegistry();
    const gitTool = reg.get("git_info");
    const batchTool = reg.get("batch_read");
    expect(gitTool?.readOnly).toBe(true);
    expect(batchTool?.readOnly).toBe(true);

    const readonlyTools = reg.filter((t) => Boolean(t.readOnly));
    expect(readonlyTools.get("git_info")).toBeDefined();
    expect(readonlyTools.get("batch_read")).toBeDefined();
  });

  test("git_info 支持 status / log / branch，并拦截非法 action 与缺 path 的 blame", async () => {
    const tool = createGitInfoTool();
    const cwd = process.cwd();

    const statusRes = await tool.execute({ action: "status" }, { cwd });
    expect(statusRes.isError).toBeUndefined();
    expect(statusRes.output).toContain("##");

    const logRes = await tool.execute({ action: "log", limit: 3 }, { cwd });
    expect(logRes.isError).toBeUndefined();
    expect(logRes.output.split("\n").length).toBeGreaterThanOrEqual(1);

    const badAction = await tool.execute({ action: "push" }, { cwd });
    expect(badAction.isError).toBe(true);

    const badBlame = await tool.execute({ action: "blame", path: "--evil" }, { cwd });
    expect(badBlame.isError).toBe(true);
  });

  test("batch_read 并发读取多文件并优雅报告缺失文件", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-batch-read-"));
    try {
      writeFileSync(join(dir, "a.txt"), "line1\nline2\nline3\n", "utf-8");
      writeFileSync(join(dir, "b.txt"), "alpha\nbeta\n", "utf-8");

      const tool = createBatchReadTool();
      const res = await tool.execute(
        {
          files: [
            { path: "a.txt", offset: 2, limit: 2 },
            { path: "b.txt" },
            { path: "missing.txt" },
          ],
        },
        { cwd: dir },
      );

      expect(res.isError).toBeUndefined();
      expect(res.output).toContain("2: line2");
      expect(res.output).toContain("1: alpha");
      expect(res.output).toContain("文件不存在");

      const emptyRes = await tool.execute({ files: [] }, { cwd: dir });
      expect(emptyRes.isError).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("环境体检 (--doctor / /doctor) 与 repl-plan 抽离模块", () => {
  test("parseArgs 识别 --doctor，runDoctorChecks 返回完整体检项与格式化报告", () => {
    expect(parseArgs(["--doctor"]).doctorMode).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), "forkagent-doctor-"));
    try {
      const cfg = loadConfig({ cwd: dir });
      const report = runDoctorChecks(cfg);
      expect(report.items.length).toBeGreaterThanOrEqual(7);
      expect(report.items.some((i) => i.id === "runtime" && i.status === "pass")).toBe(true);
      const formatted = formatDoctorReport(report);
      expect(formatted).toContain("/doctor");
      expect(formatted).toContain("结论:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolvePlanSlashDirective 正确处理 /grill-me、/plan <任务>、/proceed --ask 并放行 /plan off", () => {
    const g = resolvePlanSlashDirective({
      trimmed: "/grill-me 重构认证层",
      firstTok: "/grill-me",
      restToks: ["重构认证层"],
      cwd: process.cwd(),
      currentPlanFile: null,
      planRetentionDays: 7,
    });
    expect(g?.nextPermissionMode).toBe("plan");
    expect(g?.userInputForTurn).toContain("重构认证层");
    expect(buildGrillMePrompt("")).toContain("ask_user");

    const pOff = resolvePlanSlashDirective({
      trimmed: "/plan off",
      firstTok: "/plan",
      restToks: ["off"],
      cwd: process.cwd(),
      currentPlanFile: null,
      planRetentionDays: 7,
    });
    expect(pOff).toBeNull();

    const proc = resolvePlanSlashDirective({
      trimmed: "/proceed --ask 仅改核心模块",
      firstTok: "/proceed",
      restToks: ["--ask", "仅改核心模块"],
      cwd: process.cwd(),
      currentPlanFile: null,
      planRetentionDays: 7,
    });
    expect(proc?.nextPermissionMode).toBe("ask");
    expect(proc?.userInputForTurn).toContain("仅改核心模块");
  });
});
