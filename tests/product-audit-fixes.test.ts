import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeProjectPath, PermissionEngine } from "../src/agent/permission-engine.ts";
import { parseArgs } from "../src/cli/args.ts";
import { renderZshCompletionScript } from "../src/cli/session-picker.ts";
import { toAnthropicPayload } from "../src/llm/protocols/anthropic.ts";
import { toGeminiPayload } from "../src/llm/protocols/gemini.ts";
import { startHttpRpcServer } from "../src/rpc/http-server.ts";
import { WEB_UI_SCRIPT_APP } from "../src/rpc/web-ui/client-app.ts";
import { WEB_UI_SCRIPT_CORE } from "../src/rpc/web-ui/client-core.ts";
import { configureDlpService, getDlpService } from "../src/security/service.ts";
import { DEFAULT_SENSITIVE_EXCLUDES, isExcludedPath } from "../src/snapshot/hash.ts";
import { createBatchWriteTool } from "../src/tools/batch-write.ts";
import { startBackgroundJob } from "../src/tools/bg-jobs.ts";
import { createDlpManageTool } from "../src/tools/dlp-tool.ts";
import {
  DockerExecBackend,
  getActiveExecBackend,
  LocalExecBackend,
  setActiveExecBackend,
} from "../src/tools/exec-backend.ts";
import { spillLargeToolOutput } from "../src/tools/output-spill.ts";
import { isBlockedSsrfHost } from "../src/tools/web-fetch.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setActiveExecBackend(new LocalExecBackend());
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("全链路产品体检修复回归测试套件", () => {
  test("P0-1: Web UI 拼装脚本必须为合法 JavaScript 语法（防模板字符串未转义换行导致页面瘫痪）", () => {
    expect(() => new Function(`${WEB_UI_SCRIPT_CORE}\n${WEB_UI_SCRIPT_APP}`)).not.toThrow();
  });

  test("P0-2/3/4: PermissionEngine 拦截 symlink 越界、沙箱外写、plan 下写工具/dlp_manage 与 batch_write 夹带 override", () => {
    const workDir = makeTmp("fa-perm-work-");
    const outsideDir = makeTmp("fa-perm-out-");
    writeFileSync(join(outsideDir, "secret.txt"), "top-secret");
    symlinkSync(outsideDir, join(workDir, "escape-link"));

    // 符号链接穿透必须识别为 outside_project
    const symInfo = analyzeProjectPath("escape-link/secret.txt", workDir);
    expect(symInfo.relation).toBe("outside_project");

    // plan 模式下写类 dlp_manage、bash_job(stop) 与 MCP 写工具一律拦截；只读查询放行
    const planEng = new PermissionEngine({ cwd: workDir, getMode: () => "plan" });
    expect(
      planEng.evaluate({ id: "1", name: "dlp_manage", arguments: JSON.stringify({ action: "save" }) }).action,
    ).toBe("deny");
    expect(
      planEng.evaluate({ id: "2", name: "dlp_manage", arguments: JSON.stringify({ action: "status" }) }).action,
    ).toBe("allow");
    expect(
      planEng.evaluate({ id: "3", name: "mcp_github_create_issue", arguments: "{}" }).action,
    ).toBe("deny");

    // user_override 不得绕过 plan 模式，且 batch_write 夹带单文件 override 不得绕过 ask 审批
    planEng.addOverrideRule("write(a.ts)");
    expect(
      planEng.evaluate({ id: "4", name: "write", arguments: JSON.stringify({ path: "a.ts" }) }).action,
    ).toBe("deny");

    const askEng = new PermissionEngine({ cwd: workDir, getMode: () => "ask" });
    askEng.addOverrideRule("batch_write(a.ts)");
    expect(
      askEng.evaluate({
        id: "5",
        name: "batch_write",
        arguments: JSON.stringify({ files: [{ path: "a.ts", content: "1" }, { path: "b.ts", content: "2" }] }),
      }).action,
    ).toBe("ask");

    // 沙箱激活时拒绝项目外写入
    setActiveExecBackend(new DockerExecBackend());
    const autoEng = new PermissionEngine({ cwd: workDir, getMode: () => "auto" });
    const outsideWrite = autoEng.evaluate({
      id: "6",
      name: "write",
      arguments: JSON.stringify({ path: join(outsideDir, "pwn.txt") }),
    });
    expect(outsideWrite.action).toBe("deny");
    expect(outsideWrite.matchedRule).toBe("sandbox_boundary");
  });

  test("P0-2/4: Docker 沙箱下禁止 background 宿主机裸跑；dlp_manage 禁止模型关闭 DLP", async () => {
    const workDir = makeTmp("fa-bg-");
    const prev = getActiveExecBackend();
    setActiveExecBackend(new DockerExecBackend());
    expect(() => startBackgroundJob({ command: "echo hi", cwd: workDir })).toThrow(/Docker/);
    setActiveExecBackend(prev);

    const dlpTool = createDlpManageTool();
    const res = await dlpTool.execute({ action: "set_mode", mode: "off" }, { cwd: workDir });
    expect(res.isError).toBe(true);
    expect(res.output).toContain("禁止模型");
  });

  test("P0-5: HTTP RPC 服务拒绝跨站 Origin 防本地 RCE", async () => {
    const fakeEngine = {
      getInfo: () => ({ cwd: process.cwd() }),
      dispatch: async () => ({ jsonrpc: "2.0", id: 1, result: { ok: true } }),
      abort: () => ({ aborted: false }),
      runPrompt: async () => ({}),
      diagnoseError: async () => ({}),
    } as unknown as Parameters<typeof startHttpRpcServer>[0]["engine"];

    const handle = startHttpRpcServer({ engine: fakeEngine, port: 0 });
    try {
      const evilRes = await fetch(`${handle.url}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example.com",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(evilRes.status).toBe(403);
      expect(evilRes.headers.get("access-control-allow-origin")).toBeNull();

      const localRes = await fetch(`${handle.url}/health`, {
        headers: { Origin: handle.url },
      });
      expect(localRes.status).toBe(200);
      expect(localRes.headers.get("access-control-allow-origin")).toBe(handle.url);
    } finally {
      handle.stop();
    }
  });

  test("P0-6: spillLargeToolOutput 落盘前脱敏；快照默认排除 .env.* 与 forkagent.local.yml", () => {
    const spillDir = makeTmp("fa-spill-");
    const prevMode = getDlpService().getConfig().mode;
    configureDlpService({ mode: "redact" });
    try {
      const secret = "sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456";
      const big = `${"x".repeat(13_000)}\nAPI_KEY=${secret}\n`;
      const res = spillLargeToolOutput(big, { spillDir, toolName: "bash", maxInlineChars: 2000 });
      expect(res.spilledPath).toBeTruthy();
      const persisted = readFileSync(res.spilledPath!, "utf-8");
      expect(persisted).not.toContain(secret);
    } finally {
      configureDlpService({ mode: prevMode });
    }

    expect(isExcludedPath(".env.local", DEFAULT_SENSITIVE_EXCLUDES)).toBe(true);
    expect(isExcludedPath("forkagent.local.yml", DEFAULT_SENSITIVE_EXCLUDES)).toBe(true);
    expect(isExcludedPath("id_ed25519", DEFAULT_SENSITIVE_EXCLUDES)).toBe(true);
    expect(isExcludedPath("credentials.json", DEFAULT_SENSITIVE_EXCLUDES)).toBe(true);
  });

  test("P0-7: Anthropic & Gemini 协议合并连续 user 与 tool+user 消息防 400", () => {
    const req = {
      model: "claude-sonnet-4",
      messages: [
        { role: "user" as const, content: "压缩摘要" },
        { role: "user" as const, content: "最近问题" },
        {
          role: "assistant" as const,
          content: "",
          toolCalls: [{ id: "c1", name: "read", arguments: "{}" }],
        },
        { role: "tool" as const, toolCallId: "c1", name: "read", content: "ok" },
        { role: "user" as const, content: "后台任务已完成" },
      ],
    };

    const anth = toAnthropicPayload(req);
    expect(anth.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);

    const gem = toGeminiPayload(req);
    expect(gem.contents.map((c) => c.role)).toEqual(["user", "model", "user"]);
  });

  test("P1/P2: web_fetch 不误杀 fc/fd 公网域名；batch_write 拒绝超限/目录；args 不吞后续 flag；zsh 补全无硬编码 cwd", async () => {
    expect(isBlockedSsrfHost("fdroid.org")).toBe(false);
    expect(isBlockedSsrfHost("fc2.com")).toBe(false);
    expect(isBlockedSsrfHost("fc00::1")).toBe(true);
    expect(isBlockedSsrfHost("fd12:3456::1")).toBe(true);

    const workDir = makeTmp("fa-bw-");
    mkdirSync(join(workDir, "existing-dir"));
    const bw = createBatchWriteTool();
    const dirRes = await bw.execute(
      { files: [{ path: "existing-dir", content: "x" }] },
      { cwd: workDir },
    );
    expect(dirRes.isError).toBe(true);
    expect(dirRes.output).toContain("目录");

    const tooMany = Array.from({ length: 11 }, (_, i) => ({ path: `f${i}.txt`, content: "a" }));
    const limitRes = await bw.execute({ files: tooMany }, { cwd: workDir });
    expect(limitRes.isError).toBe(true);
    expect(existsSync(join(workDir, "f0.txt"))).toBe(false);

    const parsed = parseArgs(["--sandbox", "--no-network"]);
    expect(parsed.sandboxNoNetwork).toBe(true);
    expect(parsed.sandbox).toBeUndefined();

    const zsh = renderZshCompletionScript("forkagent");
    expect(zsh).not.toContain(process.cwd());
    expect(zsh).toContain("--sandbox");
    expect(zsh).toContain("--goal");
  });
});
