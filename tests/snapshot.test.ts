import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SnapshotManager } from "../src/snapshot/manager.ts";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@localhost",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@localhost",
};

function run(cwd: string, cmd: string[]): string {
  const proc = Bun.spawnSync({ cmd, cwd, stdout: "pipe", stderr: "pipe", env: GIT_ENV as Record<string, string> });
  if (proc.exitCode !== 0) {
    throw new Error(`cmd failed: ${cmd.join(" ")} -> ${proc.stderr.toString()}`);
  }
  return proc.stdout.toString().trim();
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "forkagent-snap-"));
  run(dir, ["git", "init", "-q", "."]);
  writeFileSync(join(dir, "a.txt"), "hello\n", "utf-8");
  run(dir, ["git", "add", "-A"]);
  run(dir, ["git", "commit", "-qm", "init"]);
  return dir;
}

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略
    }
  }
});

function repo(): string {
  const dir = makeRepo();
  dirs.push(dir);
  return dir;
}

function plainDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "forkagent-snapfs-"));
  dirs.push(dir);
  return dir;
}

describe("SnapshotManager / git 后端", () => {
  test("自动识别 git 仓库并给出仓库根", () => {
    const cwd = repo();
    const mgr = new SnapshotManager({ cwd });
    expect(mgr.backend).toBe("git");
    expect(realpathSync.native(mgr.workRoot)).toBe(realpathSync.native(cwd));
  });

  test("惰性捕获：无变化不建点，有变化才建点并正确统计", async () => {
    const cwd = repo();
    const mgr = new SnapshotManager({ cwd });

    const baseline = await mgr.captureIfChanged({ tool: "edit", step: 1 });
    expect(baseline).not.toBeNull();
    // 基线段不把整个仓库算成新增
    expect(baseline!.stats).toEqual({ added: 0, modified: 0, deleted: 0 });
    expect(baseline!.fileCount).toBeGreaterThan(0);

    // 运行测试这类不改文件的命令 -> 零快照
    expect(await mgr.captureIfChanged({ tool: "bash", step: 2 })).toBeNull();

    writeFileSync(join(cwd, "a.txt"), "hello v2\n", "utf-8");
    const modified = await mgr.captureIfChanged({ tool: "edit", step: 3 });
    expect(modified).not.toBeNull();
    expect(modified!.stats).toEqual({ added: 0, modified: 1, deleted: 0 });
    expect(modified!.parentId).toBe(baseline!.id);

    writeFileSync(join(cwd, "b.txt"), "brand new\n", "utf-8");
    const added = await mgr.captureIfChanged({ tool: "write", step: 4 });
    expect(added!.stats).toEqual({ added: 1, modified: 0, deleted: 0 });

    rmSync(join(cwd, "b.txt"));
    const deleted = await mgr.captureIfChanged({ tool: "bash", step: 5 });
    expect(deleted!.stats).toEqual({ added: 0, modified: 0, deleted: 1 });

    expect(mgr.list().length).toBe(4);
  });

  test("diff 展示变更文件清单与 unified patch", async () => {
    const cwd = repo();
    const mgr = new SnapshotManager({ cwd });
    const base = await mgr.captureIfChanged({ tool: "edit", step: 1 });
    writeFileSync(join(cwd, "a.txt"), "hello v2\n", "utf-8");
    writeFileSync(join(cwd, "new.txt"), "n\n", "utf-8");

    const d = await mgr.diff(base!.id, null);
    expect(d.totalFiles).toBe(2);
    expect(d.files.map((f) => `${f.status}:${f.path}`).sort()).toEqual([
      "A:new.txt",
      "M:a.txt",
    ]);
    expect(d.patch).toContain("-hello");
    expect(d.patch).toContain("+hello v2");
  });

  test("/undo 逐级回退，且能识别删除的文件", async () => {
    const cwd = repo();
    const mgr = new SnapshotManager({ cwd });
    await mgr.captureIfChanged({ tool: "edit", step: 1 });
    writeFileSync(join(cwd, "a.txt"), "v2\n", "utf-8");
    const s2 = await mgr.captureIfChanged({ tool: "edit", step: 2 });
    writeFileSync(join(cwd, "c.txt"), "c\n", "utf-8");
    const s3 = await mgr.captureIfChanged({ tool: "write", step: 3 });

    const undo1 = await mgr.undo(1);
    expect(undo1.applied).toBe(1);
    expect(undo1.target!.id).toBe(s2!.id);
    expect(existsSync(join(cwd, "c.txt"))).toBe(false);
    expect(readFileSync(join(cwd, "a.txt"), "utf-8").replace(/\r\n/g, "\n")).toBe("v2\n");
    expect(mgr.head()!.id).toBe(s2!.id);

    const undo2 = await mgr.undo(1);
    expect(undo2.target!.id).not.toBe(s3!.id);
    expect(readFileSync(join(cwd, "a.txt"), "utf-8").replace(/\r\n/g, "\n")).toBe("hello\n");

    // 回退不会删除历史快照：仍可用 /restore 救回
    expect(mgr.list().length).toBeGreaterThanOrEqual(3);
    await mgr.restore(s3!.id);
    expect(readFileSync(join(cwd, "a.txt"), "utf-8").replace(/\r\n/g, "\n")).toBe("v2\n");
    expect(existsSync(join(cwd, "c.txt"))).toBe(true);
  });

  test("绝不触碰用户仓库 HEAD 与真实 index", async () => {
    const cwd = repo();
    const before = run(cwd, ["git", "status", "--porcelain"]);
    const headBefore = run(cwd, ["git", "rev-parse", "HEAD"]);
    const mgr = new SnapshotManager({ cwd });
    await mgr.captureIfChanged({ tool: "edit", step: 1 });
    writeFileSync(join(cwd, "a.txt"), "changed\n", "utf-8");
    await mgr.captureIfChanged({ tool: "edit", step: 2 });

    expect(run(cwd, ["git", "rev-parse", "HEAD"])).toBe(headBefore);
    expect(run(cwd, ["git", "status", "--porcelain"])).toContain("a.txt");
    // 快照前工作区是干净的，说明临时索引没有污染真实 index
    expect(before).toBe("");
  });

  test("默认排除敏感文件（.env / *.pem）", async () => {
    const cwd = repo();
    writeFileSync(join(cwd, ".env"), "SECRET=1\n", "utf-8");
    writeFileSync(join(cwd, "cert.pem"), "pem\n", "utf-8");
    const mgr = new SnapshotManager({ cwd });
    const entry = await mgr.captureIfChanged({ tool: "write", step: 1 });
    const tree = run(cwd, ["git", "ls-tree", "-r", "--name-only", `${entry!.treeRef}^{tree}`]);
    expect(tree).not.toContain(".env");
    expect(tree).not.toContain("cert.pem");
    expect(tree).toContain("a.txt");
  });

  test("短 ID 前缀可唯一定位", async () => {
    const cwd = repo();
    const mgr = new SnapshotManager({ cwd });
    const entry = await mgr.captureIfChanged({ tool: "edit", step: 1 });
    const short = entry!.id.slice(0, 9);
    expect(mgr.get(short)?.id).toBe(entry!.id);
  });

  test("超过 max_entries 时按时间淘汰最旧快照", async () => {
    const cwd = repo();
    const mgr = new SnapshotManager({ cwd, maxEntries: 3 });
    for (let i = 0; i < 5; i++) {
      writeFileSync(join(cwd, "a.txt"), `v${i}\n`, "utf-8");
      await mgr.captureIfChanged({ tool: "edit", step: i + 1 });
    }
    expect(mgr.list().length).toBe(3);
  });

  test("pruneExpired 只清理超期快照，保留 head", async () => {
    const cwd = repo();
    const mgr = new SnapshotManager({ cwd, retentionDays: 1 });
    writeFileSync(join(cwd, "a.txt"), "v1\n", "utf-8");
    await mgr.captureIfChanged({ tool: "edit", step: 1 });
    writeFileSync(join(cwd, "a.txt"), "v2\n", "utf-8");
    await mgr.captureIfChanged({ tool: "edit", step: 2 });
    const removed = mgr.pruneExpired(Date.now() + 3 * 24 * 60 * 60 * 1000);
    expect(removed).toBe(1);
    expect(mgr.list().length).toBe(1);
    expect(mgr.head()).not.toBeNull();
  });
});

describe("SnapshotManager / 非 git 目录回退", () => {
  test("自动回退文件副本后端，并支持 diff / undo", async () => {
    const cwd = plainDir();
    writeFileSync(join(cwd, "a.txt"), "hello\n", "utf-8");
    const mgr = new SnapshotManager({ cwd });
    expect(mgr.backend).toBe("fs");

    const base = await mgr.captureIfChanged({ tool: "write", step: 1 });
    expect(base).not.toBeNull();
    expect(await mgr.captureIfChanged({ tool: "bash", step: 2 })).toBeNull();

    writeFileSync(join(cwd, "a.txt"), "hello v2\n", "utf-8");
    writeFileSync(join(cwd, "b.txt"), "new\n", "utf-8");
    const s2 = await mgr.captureIfChanged({ tool: "write", step: 3 });
    expect(s2!.stats).toEqual({ added: 1, modified: 1, deleted: 0 });

    const d = await mgr.diff(s2!.id, null);
    expect(d.totalFiles).toBe(0);

    const d2 = await mgr.diff(base!.id, s2!.id);
    expect(d2.files.map((f) => `${f.status}:${f.path}`).sort()).toEqual([
      "A:b.txt",
      "M:a.txt",
    ]);

    await mgr.undo(1);
    expect(readFileSync(join(cwd, "a.txt"), "utf-8")).toBe("hello\n");
    expect(existsSync(join(cwd, "b.txt"))).toBe(false);
  });

  test("非 git 目录同样排除敏感文件与 .forkagent 自身", async () => {
    const cwd = plainDir();
    writeFileSync(join(cwd, ".env"), "SECRET=1\n", "utf-8");
    writeFileSync(join(cwd, "keep.txt"), "k\n", "utf-8");
    const mgr = new SnapshotManager({ cwd });
    const entry = await mgr.captureIfChanged({ tool: "write", step: 1 });
    const manifest = JSON.parse(
      readFileSync(join(resolve(cwd, entry!.dirPath!), "manifest.json"), "utf-8"),
    ) as { files: Record<string, unknown> };
    expect(Object.keys(manifest.files)).toContain("keep.txt");
    expect(Object.keys(manifest.files)).not.toContain(".env");
    expect(Object.keys(manifest.files).some((p) => p.startsWith(".forkagent"))).toBe(false);
  });
});

describe("SnapshotManager / 开关与清理", () => {
  test("disabled 时完全不建点", async () => {
    const cwd = repo();
    const mgr = new SnapshotManager({ cwd, enabled: false });
    writeFileSync(join(cwd, "a.txt"), "v\n", "utf-8");
    expect(await mgr.captureIfChanged({ tool: "edit", step: 1 })).toBeNull();
    expect(mgr.list().length).toBe(0);
  });

  test("索引持久化后重新加载能恢复 head 指针", async () => {
    const cwd = repo();
    const mgr = new SnapshotManager({ cwd });
    await mgr.captureIfChanged({ tool: "edit", step: 1 });
    writeFileSync(join(cwd, "a.txt"), "v2\n", "utf-8");
    const second = await mgr.captureIfChanged({ tool: "edit", step: 2 });

    const reopened = new SnapshotManager({ cwd });
    expect(reopened.head()?.id).toBe(second!.id);
    expect(reopened.list().length).toBe(2);
  });

  test("Git 快照后端完整支持中文文件名建点、diff 与精确回滚删除", async () => {
    const cwd = repo();
    const cnFile = join(cwd, "中文说明.md");
    const extraCnFile = join(cwd, "新增草稿.md");
    writeFileSync(cnFile, "第一版中文内容\n", "utf-8");

    const mgr = new SnapshotManager({ cwd });
    expect(mgr.backend).toBe("git");
    const s1 = await mgr.captureIfChanged({ tool: "write", step: 1 });
    expect(s1).not.toBeNull();

    writeFileSync(cnFile, "第二版被改坏\n", "utf-8");
    writeFileSync(extraCnFile, "临时新增中文文件\n", "utf-8");
    const s2 = await mgr.captureIfChanged({ tool: "write", step: 2 });
    expect(s2).not.toBeNull();

    const diff = await mgr.diff(s1!.id, s2!.id);
    expect(diff.files.map((f) => f.path).sort()).toEqual(["中文说明.md", "新增草稿.md"].sort());

    await mgr.undo(1);
    expect(readFileSync(cnFile, "utf-8").replace(/\r\n/g, "\n")).toBe("第一版中文内容\n");
    expect(existsSync(extraCnFile)).toBe(false);
  });
});
