import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { HookManager } from "../src/agent/hooks.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { createSandboxPlugin } from "../src/plugin/sandbox-plugin.ts";
import {
  BunSandboxExecBackend,
  getActiveExecBackend,
  resolveExecBackend,
} from "../src/tools/exec-backend.ts";
import { ToolRegistry } from "../src/tools/types.ts";

describe("T7 执行隔离后端与沙箱插件（ExecBackend + sandbox-plugin）", () => {
  test("backend=bun-sandbox 且 network=false 时：cwd 内写文件成功，cwd 外写入与 curl 外网均被内核沙箱拒绝", async () => {
    const backend = new BunSandboxExecBackend();
    if (!backend.isAvailable()) {
      // 非 macOS/Linux 或缺少沙箱内核时验证自动回落 local
      expect(resolveExecBackend("bun-sandbox").name).toBe("local");
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), "forkagent-sandbox-t7-"));
    try {
      // 1. 允许在 cwd 内写文件
      const writeOk = await backend.spawn('echo "hello-sandbox" > ./out.txt', {
        cwd: dir,
        network: false,
        timeoutMs: 5000,
      });
      expect(writeOk.exitCode).toBe(0);
      expect(readFileSync(join(dir, "out.txt"), "utf-8").trim()).toBe("hello-sandbox");

      // 2. 禁止向 cwd 外（如用户主目录）写入文件
      const forbiddenPath = join(homedir(), `.forkagent-sandbox-deny-${Date.now()}.tmp`);
      const writeDenied = await backend.spawn(`echo hack > "${forbiddenPath}"`, {
        cwd: dir,
        network: false,
        timeoutMs: 5000,
      });
      expect(writeDenied.exitCode).not.toBe(0);
      expect(existsSync(forbiddenPath)).toBe(false);

      // 3. network=false 时访问外网被内核拒绝
      const netDenied = await backend.spawn(
        "curl -sS --max-time 3 https://example.com >/dev/null",
        {
          cwd: dir,
          network: false,
          timeoutMs: 5000,
        },
      );
      expect(netDenied.exitCode).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sandbox-plugin 生命周期：auto 优先探测 bun-sandbox，卸载后自动恢复 local", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-sandbox-plugin-"));
    try {
      expect(getActiveExecBackend().name).toBe("local");
      const kernel = new PluginKernel({
        cwd: dir,
        tools: new ToolRegistry(),
        hooks: new HookManager(),
      });
      await kernel.register(createSandboxPlugin({ backend: "auto", network: false }));
      const expected = new BunSandboxExecBackend().isAvailable() ? "bun-sandbox" : "local";
      expect(getActiveExecBackend().name).toBe(expected);

      await kernel.disposeAll();
      expect(getActiveExecBackend().name).toBe("local");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
