import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "../src/cli/args.ts";
import { computeSlashCompletions } from "../src/cli/commands.ts";
import {
  cleanOrphanProjects,
  cleanProject,
  getForkAgentHome,
  getGlobalDataPath,
  getProjectDataDir,
  getProjectKey,
  inspectForkAgentDiskUsage,
  inspectProject,
  listProjects,
  migrateLegacyProjectDir,
  recordProjectMeta,
} from "../src/paths.ts";

const tempDirs: string[] = [];
const origHome = process.env.FORKAGENT_HOME;

afterEach(() => {
  if (origHome === undefined) {
    delete process.env.FORKAGENT_HOME;
  } else {
    process.env.FORKAGENT_HOME = origHome;
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("统一运行态路径解析内核 (src/paths.ts)", () => {
  test("所有项目运行态目录收口在 ~/.forkagent/projects/<项目名-hash>/，且支持 FORKAGENT_HOME 覆盖", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "fa-home-"));
    const projA = mkdtempSync(join(tmpdir(), "fa-projA-"));
    const projB = mkdtempSync(join(tmpdir(), "fa-projB-"));
    tempDirs.push(fakeHome, projA, projB);

    process.env.FORKAGENT_HOME = fakeHome;
    expect(getForkAgentHome()).toBe(resolve(fakeHome));
    expect(getGlobalDataPath("logs")).toBe(join(resolve(fakeHome), "logs"));

    const keyA = getProjectKey(projA);
    const keyB = getProjectKey(projB);
    expect(keyA).not.toBe(keyB);
    expect(keyA).toMatch(/-[0-9a-f]{8}$/);

    const sessA = getProjectDataDir(projA, "sessions");
    expect(sessA).toBe(join(resolve(fakeHome), "projects", keyA, "sessions"));
    // 不应在项目目录内创建 .forkagent
    expect(existsSync(join(projA, ".forkagent"))).toBe(false);
  });

  test("项目管理闭环：recordProjectMeta / listProjects / inspectProject / cleanProject 与斜杠补全", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "fa-home-mgmt-"));
    const projA = mkdtempSync(join(tmpdir(), "fa-alpha-"));
    const projB = mkdtempSync(join(tmpdir(), "fa-beta-"));
    tempDirs.push(fakeHome, projA, projB);
    process.env.FORKAGENT_HOME = fakeHome;

    const metaA = recordProjectMeta(projA);
    const metaB = recordProjectMeta(projB);

    // 写入会话与缓存文件用于明细统计
    const sessDirA = getProjectDataDir(projA, "sessions");
    mkdirSync(sessDirA, { recursive: true });
    writeFileSync(join(sessDirA, "s1.jsonl"), '{"type":"meta"}\n', "utf-8");
    const tracesDirA = getProjectDataDir(projA, "traces");
    mkdirSync(tracesDirA, { recursive: true });
    writeFileSync(join(tracesDirA, "s1.jsonl"), "x".repeat(512), "utf-8");

    const listed = listProjects(projA);
    expect(listed.map((p) => p.id).sort()).toEqual([metaA.id, metaB.id].sort());
    const foundA = listed.find((p) => p.id === metaA.id)!;
    expect(foundA.isCurrent).toBe(true);
    expect(foundA.sessionCount).toBe(1);
    expect(foundA.cwdExists).toBe(true);
    expect(foundA.totalBytes).toBeGreaterThan(500);

    // 支持按 ID 前缀查看明细
    const shown = inspectProject(metaA.id.slice(0, 10), projA);
    expect(shown.ok).toBe(true);
    if (shown.ok) {
      expect(shown.project.id).toBe(metaA.id);
      expect(shown.breakdown.map((b) => b.name)).toContain("sessions");
      expect(shown.breakdown.map((b) => b.name)).toContain("traces");
    }

    // Tab 补全支持 /project show <id> 与 /project clean <id>
    const compCtx = {
      getPromptProfiles: () => [],
      getSkills: () => [],
      getCachedModels: () => [],
      getCwd: () => projA,
    };
    const showComp = computeSlashCompletions("/project show ", compCtx);
    expect(showComp.candidates.map((c) => c.value)).toContain(metaA.id);
    expect(showComp.candidates.map((c) => c.value)).toContain(metaB.id);

    // 清理 projB 不影响 projA
    const cleaned = cleanProject(metaB.id, projA);
    expect(cleaned.ok).toBe(true);
    expect(existsSync(getProjectDataDir(projB))).toBe(false);
    expect(existsSync(getProjectDataDir(projA))).toBe(true);
    expect(listProjects(projA).map((p) => p.id)).toEqual([metaA.id]);
  });

  test("僵尸项目清理 (cleanOrphanProjects)、旧目录迁移 (migrateLegacyProjectDir) 与全局磁盘统计", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "fa-home-ops-"));
    const liveProj = mkdtempSync(join(tmpdir(), "fa-live-"));
    const deadProj = mkdtempSync(join(tmpdir(), "fa-dead-"));
    tempDirs.push(fakeHome, liveProj);
    process.env.FORKAGENT_HOME = fakeHome;

    const liveMeta = recordProjectMeta(liveProj);
    const deadMeta = recordProjectMeta(deadProj);
    writeFileSync(join(getProjectDataDir(deadProj), "blob.bin"), "x".repeat(2048), "utf-8");
    // 删除 deadProj 原目录使其成为僵尸项目
    rmSync(deadProj, { recursive: true, force: true });

    // 1. 全局磁盘体检能识别僵尸项目与总占用
    const disk = inspectForkAgentDiskUsage(liveProj, 1024);
    expect(disk.projectCount).toBe(2);
    expect(disk.orphanCount).toBe(1);
    expect(disk.orphanBytes).toBeGreaterThanOrEqual(2048);
    expect(disk.exceedsThreshold).toBe(true);

    // 2. --dry-run 不删文件，正式执行仅删僵尸项目
    const deadDataDir = join(fakeHome, "projects", deadMeta.id);
    const dry = cleanOrphanProjects({ dryRun: true, currentCwd: liveProj });
    expect(dry.removed.map((p) => p.id)).toEqual([deadMeta.id]);
    expect(existsSync(deadDataDir)).toBe(true);

    const real = cleanOrphanProjects({ dryRun: false, currentCwd: liveProj });
    expect(real.removed.map((p) => p.id)).toEqual([deadMeta.id]);
    expect(existsSync(deadDataDir)).toBe(false);
    expect(existsSync(getProjectDataDir(liveProj))).toBe(true);

    // 3. 旧版 <cwd>/.forkagent/ 迁移：搬走运行态数据，保留仓库级 workflows/
    const legacyDir = join(liveProj, ".forkagent");
    mkdirSync(join(legacyDir, "sessions"), { recursive: true });
    mkdirSync(join(legacyDir, "workflows"), { recursive: true });
    writeFileSync(join(legacyDir, "sessions", "old.jsonl"), '{"type":"meta"}\n', "utf-8");
    writeFileSync(join(legacyDir, "workflows", "ci.yml"), "name: ci\n", "utf-8");

    const mig = migrateLegacyProjectDir(liveProj, { removeLegacy: true });
    expect(mig.migrated).toEqual(["sessions"]);
    expect(mig.skipped).toEqual(["workflows"]);
    expect(mig.removedLegacyDir).toBe(false);
    expect(existsSync(join(getProjectDataDir(liveProj), "sessions", "old.jsonl"))).toBe(true);
    expect(existsSync(join(legacyDir, "sessions"))).toBe(false);
    expect(existsSync(join(legacyDir, "workflows", "ci.yml"))).toBe(true);
    expect(liveMeta.id).toBe(getProjectKey(liveProj));

    // 4. CLI --cwd / -C 参数解析
    expect(parseArgs(["--cwd=/tmp/app"]).cwd).toBe("/tmp/app");
    expect(parseArgs(["-C", "/tmp/app2"]).cwd).toBe("/tmp/app2");
  });
});
