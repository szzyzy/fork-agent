import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeSlashCompletions, type CompletionContext } from "../src/cli/commands.ts";
import {
  applyUpgrade,
  checkForUpdates,
  compareSemver,
  getCurrentVersionInfo,
  getPlatformAssetName,
  parseGitHubRepoFromRemote,
  rollbackUpgrade,
} from "../src/cli/updater.ts";

async function git(cwd: string, args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const code = await proc.exited;
  if (code !== 0) {
    const err = await new Response(proc.stderr).text();
    throw new Error(`git ${args.join(" ")} failed: ${err}`);
  }
}

describe("自升级系统 (--upgrade / /upgrade)", () => {
  test("compareSemver 正确比较带 v 前缀与多段版本号", () => {
    expect(compareSemver("0.2.0", "0.1.9")).toBe(1);
    expect(compareSemver("v1.0.0", "1.0.0")).toBe(0);
    expect(compareSemver("v0.3.0-beta.1", "0.3.1")).toBe(-1);
  });

  test("端到端真实 Git 仓闭环：check -> 脏工作区拦截 -> --stash 安全升级 -> rollback 一键回退", async () => {
    const root = mkdtempSync(join(tmpdir(), "forkagent-updater-"));
    const bareDir = join(root, "remote.git");
    const authorDir = join(root, "author");
    const clientDir = join(root, "client");
    const cachePath = join(root, "update-check.json");
    const statePath = join(root, "upgrade-state.json");

    try {
      // 1. 初始化 bare 远端 + 作者仓 v1
      await git(root, ["init", "--bare", bareDir]);
      await git(root, ["clone", bareDir, authorDir]);
      await git(authorDir, ["config", "user.email", "test@example.com"]);
      await git(authorDir, ["config", "user.name", "Tester"]);
      await git(authorDir, ["checkout", "-B", "main"]);
      writeFileSync(join(authorDir, "package.json"), '{"version":"0.1.0"}\n');
      writeFileSync(join(authorDir, "app.txt"), "v1\n");
      await git(authorDir, ["add", "."]);
      await git(authorDir, ["commit", "-m", "v1"]);
      await git(authorDir, ["push", "-u", "origin", "main"]);

      // 2. 克隆客户端仓（停留在 v1）
      await git(root, ["clone", "-b", "main", bareDir, clientDir]);
      await git(clientDir, ["config", "user.email", "test@example.com"]);
      await git(clientDir, ["config", "user.name", "Tester"]);

      // 3. 作者仓推送 v2
      writeFileSync(join(authorDir, "package.json"), '{"version":"0.2.0"}\n');
      writeFileSync(join(authorDir, "app.txt"), "v2\n");
      await git(authorDir, ["add", "."]);
      await git(authorDir, ["commit", "-m", "feat: upgrade to v2"]);
      await git(authorDir, ["push", "origin", "main"]);

      // 4. 客户端检查更新：应发现落后 1 个提交
      const info = await getCurrentVersionInfo(clientDir);
      expect(info.version).toBe("0.1.0");
      expect(info.isGitRepo).toBe(true);

      const chk = await checkForUpdates({ repoRoot: clientDir, cachePath });
      expect(chk.hasUpdate).toBe(true);
      expect(chk.behindCount).toBe(1);
      expect(chk.commits[0]).toContain("upgrade to v2");

      // 5. 制造本地未提交改动：默认应拒绝覆盖，--stash 应自动暂存并恢复
      writeFileSync(join(clientDir, "local-note.txt"), "keep-me\n");
      const blocked = await applyUpgrade({
        repoRoot: clientDir,
        statePath,
        cachePath,
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.message).toContain("未提交改动");

      const upgraded = await applyUpgrade({
        repoRoot: clientDir,
        autoStash: true,
        statePath,
        cachePath,
      });
      expect(upgraded.ok).toBe(true);
      expect(readFileSync(join(clientDir, "app.txt"), "utf-8").replace(/\r\n/g, "\n")).toBe("v2\n");
      expect(readFileSync(join(clientDir, "local-note.txt"), "utf-8").replace(/\r\n/g, "\n")).toBe(
        "keep-me\n",
      );

      // 6. 清理本地未追踪文件后执行 rollback 应精确回到 v1
      rmSync(join(clientDir, "local-note.txt"));
      const rolled = await rollbackUpgrade({ repoRoot: clientDir, statePath });
      expect(rolled.ok).toBe(true);
      expect(readFileSync(join(clientDir, "app.txt"), "utf-8").replace(/\r\n/g, "\n")).toBe("v1\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("/upgrade 命令 Tab 补全完整覆盖 check / apply / rollback", () => {
    const ctx: CompletionContext = {
      getPromptProfiles: () => [],
      getSkills: () => [],
      getCachedModels: () => [],
    };
    expect(computeSlashCompletions("/up", ctx).completions).toEqual(["/upgrade "]);
    expect(computeSlashCompletions("/upgrade r", ctx).completions).toEqual(["rollback"]);
  });

  test("GitHub Releases 开源升级闭环：解析仓库/产物名 -> 模拟 Release API -> 原子替换二进制 -> rollback 恢复旧版", async () => {
    expect(
      parseGitHubRepoFromRemote("https://github.com/myorg/fork-agent.git"),
    ).toBe("myorg/fork-agent");
    expect(
      parseGitHubRepoFromRemote("git@github.com:myorg/fork-agent.git"),
    ).toBe("myorg/fork-agent");
    expect(
      parseGitHubRepoFromRemote("https://gitee.com/myorg/fork-agent.git"),
    ).toBeNull();
    expect(getPlatformAssetName("darwin", "arm64")).toBe("forkagent-darwin-arm64");
    expect(getPlatformAssetName("win32", "x64")).toBe("forkagent-windows-x64.exe");

    const dir = mkdtempSync(join(tmpdir(), "forkagent-gh-release-"));
    const assetName = getPlatformAssetName();
    const fakeBin = join(dir, "forkagent");
    const statePath = join(dir, "upgrade-state.json");
    const cachePath = join(dir, "update-check.json");
    writeFileSync(fakeBin, "OLD-BINARY-v0.1.0");
    writeFileSync(join(dir, "package.json"), '{"version":"0.1.0"}\n');

    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/releases/latest") {
          return Response.json({
            tag_name: "v0.5.0",
            html_url: "https://github.com/myorg/fork-agent/releases/tag/v0.5.0",
            body: "- 新增 GitHub 自动升级\n- 性能优化",
            assets: [
              {
                name: assetName,
                browser_download_url: `http://127.0.0.1:${srv.port}/download/${assetName}`,
              },
            ],
          });
        }
        if (url.pathname === `/download/${assetName}`) {
          return new Response("NEW-BINARY-v0.5.0");
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const apiUrl = `http://127.0.0.1:${srv.port}/releases/latest`;
      const chk = await checkForUpdates({
        repoRoot: dir,
        releaseApiUrl: apiUrl,
        cachePath,
      });
      expect(chk.hasUpdate).toBe(true);
      expect(chk.latestVersion).toBe("v0.5.0");
      expect(chk.assetName).toBe(assetName);

      const up = await applyUpgrade({
        repoRoot: dir,
        releaseApiUrl: apiUrl,
        binaryTargetPath: fakeBin,
        statePath,
        cachePath,
      });
      expect(up.ok).toBe(true);
      expect(readFileSync(fakeBin, "utf-8")).toBe("NEW-BINARY-v0.5.0");

      const rb = await rollbackUpgrade({ statePath });
      expect(rb.ok).toBe(true);
      expect(readFileSync(fakeBin, "utf-8")).toBe("OLD-BINARY-v0.1.0");
    } finally {
      srv.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("applyBinaryUpgrade 拦截空包下载与 SHA-256 校验不匹配，保护原二进制不被覆盖", async () => {
    const { applyBinaryUpgrade } = await import("../src/cli/updater.ts");
    const dir = mkdtempSync(join(tmpdir(), "forkagent-bin-integrity-"));
    const fakeBin = join(dir, "forkagent");
    writeFileSync(fakeBin, "ORIGINAL-SAFE-BIN", "utf-8");

    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/empty") return new Response("", { status: 200 });
        return new Response("TAMPERED-PAYLOAD", { status: 200 });
      },
    });
    try {
      const emptyRes = await applyBinaryUpgrade({
        assetUrl: `http://127.0.0.1:${srv.port}/empty`,
        targetBinaryPath: fakeBin,
        prevVersion: "0.1.0",
        newVersion: "0.2.0",
        statePath: join(dir, "state.json"),
      });
      expect(emptyRes.ok).toBe(false);
      expect(emptyRes.message).toContain("为空");
      expect(readFileSync(fakeBin, "utf-8")).toBe("ORIGINAL-SAFE-BIN");

      const badShaRes = await applyBinaryUpgrade({
        assetUrl: `http://127.0.0.1:${srv.port}/bin`,
        targetBinaryPath: fakeBin,
        prevVersion: "0.1.0",
        newVersion: "0.2.0",
        statePath: join(dir, "state.json"),
        expectedSha256: "0".repeat(64),
      });
      expect(badShaRes.ok).toBe(false);
      expect(badShaRes.message).toContain("SHA-256 校验失败");
      expect(readFileSync(fakeBin, "utf-8")).toBe("ORIGINAL-SAFE-BIN");
    } finally {
      srv.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
