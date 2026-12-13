import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanAllPlans,
  deletePlan,
  listPlans,
  loadPlan,
  pruneExpiredPlans,
  savePlan,
  startPlanCleanupTimer,
  updatePlanStatus,
} from "../src/agent/plan-store.ts";

describe("Plan 方案全生命周期管理与定时自动清理 (plan-store)", () => {
  let plansDir: string;

  beforeEach(async () => {
    plansDir = await mkdtemp(join(tmpdir(), "forkagent-plans-"));
  });

  afterEach(async () => {
    await rm(plansDir, { recursive: true, force: true });
  });

  test("保存 -> 读取 -> 状态流转 (pending -> rejected / done 保留12h) -> 清理", async () => {
    const saved = savePlan(plansDir, {
      sessionId: "sess-1",
      nodeId: "n4",
      content: "# 优化计划\n\n1. 拆分 repl.ts\n2. 补单测",
    });
    expect(saved.fileName).toBe("plan-sess-1-n4.md");

    const rec = loadPlan(saved.filePath, 3);
    expect(rec).not.toBeNull();
    expect(rec!.status).toBe("pending");
    expect(rec!.summary).toBe("优化计划");
    expect(rec!.body).toContain("拆分 repl.ts");

    // 拒绝后状态变为 rejected
    expect(updatePlanStatus(saved.filePath, "rejected")).toBe(true);
    expect(loadPlan(saved.filePath, 3)?.status).toBe("rejected");

    // 标记为 done -> 保留 12 小时，6 小时内不被清理，超过 12 小时自动清理
    const nowMs = Date.parse("2026-12-13T12:00:00.000Z");
    const sixHoursAgo = new Date(nowMs - 6 * 60 * 60 * 1000).toISOString();
    const thirteenHoursAgo = new Date(nowMs - 13 * 60 * 60 * 1000).toISOString();

    const freshDone = join(plansDir, "plan-done-fresh.md");
    const expiredDone = join(plansDir, "plan-done-expired.md");
    await writeFile(
      freshDone,
      `---\nstatus: done\nsession_id: "s4"\ncreated_at: "${sixHoursAgo}"\nupdated_at: "${sixHoursAgo}"\n---\n\n刚完成的方案\n`,
    );
    await writeFile(
      expiredDone,
      `---\nstatus: done\nsession_id: "s5"\ncreated_at: "${thirteenHoursAgo}"\nupdated_at: "${thirteenHoursAgo}"\n---\n\n半天前完成的方案\n`,
    );

    expect(pruneExpiredPlans(plansDir, 3, nowMs, 12)).toBe(1);
    expect(existsSync(freshDone)).toBe(true);
    expect(existsSync(expiredDone)).toBe(false);
    expect(loadPlan(freshDone, 3, nowMs, 12)?.remainingHours).toBe(6);

    expect(deletePlan(saved.filePath)).toBe(true);
    expect(existsSync(saved.filePath)).toBe(false);
  });

  test("pruneExpiredPlans 自动清理超过保留天数的未理睬与已拒绝方案，保留未过期方案", async () => {
    const nowMs = Date.parse("2026-12-13T12:00:00.000Z");
    const fourDaysAgo = new Date(nowMs - 4 * 24 * 60 * 60 * 1000).toISOString();
    const oneDayAgo = new Date(nowMs - 1 * 24 * 60 * 60 * 1000).toISOString();

    const expiredPending = join(plansDir, "plan-old-pending.md");
    const expiredRejected = join(plansDir, "plan-old-rejected.md");
    const freshPending = join(plansDir, "plan-fresh.md");

    await writeFile(
      expiredPending,
      `---\nstatus: pending\nsession_id: "s1"\ncreated_at: "${fourDaysAgo}"\nupdated_at: "${fourDaysAgo}"\n---\n\n旧未理睬方案\n`,
    );
    await writeFile(
      expiredRejected,
      `---\nstatus: rejected\nsession_id: "s2"\ncreated_at: "${fourDaysAgo}"\nupdated_at: "${fourDaysAgo}"\n---\n\n旧已拒绝方案\n`,
    );
    await writeFile(
      freshPending,
      `---\nstatus: pending\nsession_id: "s3"\ncreated_at: "${oneDayAgo}"\nupdated_at: "${oneDayAgo}"\n---\n\n新方案\n`,
    );

    const removed = pruneExpiredPlans(plansDir, 3, nowMs);
    expect(removed).toBe(2);
    expect(existsSync(expiredPending)).toBe(false);
    expect(existsSync(expiredRejected)).toBe(false);
    expect(existsSync(freshPending)).toBe(true);

    expect(listPlans(plansDir, 3, nowMs)).toHaveLength(1);
    expect(cleanAllPlans(plansDir)).toBe(1);
    expect(listPlans(plansDir, 3, nowMs)).toHaveLength(0);
  });

  test("startPlanCleanupTimer 后台定时自动清理过期方案并支持正常停止", async () => {
    const oldDate = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
    const oldFile = join(plansDir, "plan-stale.md");
    await writeFile(
      oldFile,
      `---\nstatus: pending\nsession_id: "s9"\ncreated_at: "${oldDate}"\nupdated_at: "${oldDate}"\n---\n\n超时方案\n`,
    );

    const handle = startPlanCleanupTimer(plansDir, 3, 25);
    try {
      await Bun.sleep(70);
      expect(existsSync(oldFile)).toBe(false);
    } finally {
      handle.stop();
    }
  });
});
