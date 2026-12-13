import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookManager } from "../src/agent/hooks.ts";
import {
  generateInitConfigYaml,
  writeInitConfigFile,
} from "../src/cli/init-wizard.ts";
import { loadConfig } from "../src/config.ts";
import {
  EMBEDDED_VERSION,
  materializeEmbeddedAssets,
} from "../src/embedded-assets.ts";
import type { LLMClient, StreamEvent } from "../src/llm/types.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { RpcEngine } from "../src/rpc/engine.ts";
import { SnapshotManager } from "../src/snapshot/manager.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";
import {
  createWebFetchTool,
  htmlToReadableMarkdown,
  isBlockedSsrfHost,
} from "../src/tools/web-fetch.ts";

describe("开源就绪套件：内嵌资源、全局配置、--init、web_fetch 与 RPC 新接口", () => {
  test("materializeEmbeddedAssets 可在空目录完整解包内置 Prompts/Themes/Skills/Workflows/Docs", () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-assets-"));
    try {
      materializeEmbeddedAssets(dir);
      expect(EMBEDDED_VERSION).toMatch(/^\d+\.\d+\.\d+/);
      expect(existsSync(join(dir, "prompts", "coding.md"))).toBe(true);
      expect(existsSync(join(dir, "themes", "tokyo-night.yml"))).toBe(true);
      expect(existsSync(join(dir, "skills", "feature-delivery", "SKILL.md"))).toBe(true);
      expect(existsSync(join(dir, "workflows", "repo-check.yml"))).toBe(true);
      expect(existsSync(join(dir, "docs", "USER_GUIDE.md"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("全局 ~/.forkagent/config.yml 跨目录生效，且项目级 forkagent.yml 优先级更高", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "forkagent-home-"));
    const emptyProject = mkdtempSync(join(tmpdir(), "forkagent-emptyproj-"));
    const prevHome = process.env.FORKAGENT_HOME;
    process.env.FORKAGENT_HOME = fakeHome;

    try {
      const globalCfgPath = join(fakeHome, "config.yml");
      writeInitConfigFile(globalCfgPath, {
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-global-test",
        model: "deepseek-chat",
        fastModel: "deepseek-chat",
        theme: "catppuccin",
      });

      const yaml = generateInitConfigYaml({
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-1",
        model: "gpt-4.1",
        fastModel: "gpt-4.1-mini",
      });
      expect(yaml).toContain("https://api.openai.com/v1");

      // 在完全没有任何 forkagent.yml 的空项目目录加载，自动继承全局配置
      const cfg1 = loadConfig({ cwd: emptyProject });
      expect(cfg1.baseUrl).toBe("https://api.deepseek.com/v1");
      expect(cfg1.apiKey).toBe("sk-global-test");
      expect(cfg1.model).toBe("deepseek-chat");

      // 项目目录放入 forkagent.yml 后自动覆盖全局配置
      writeFileSync(
        join(emptyProject, "forkagent.yml"),
        'llm:\n  model: "project-override-model"\n',
        "utf-8",
      );
      const cfg2 = loadConfig({ cwd: emptyProject });
      expect(cfg2.model).toBe("project-override-model");
      expect(cfg2.baseUrl).toBe("https://api.deepseek.com/v1");
    } finally {
      if (prevHome === undefined) delete process.env.FORKAGENT_HOME;
      else process.env.FORKAGENT_HOME = prevHome;
      rmSync(fakeHome, { recursive: true, force: true });
      rmSync(emptyProject, { recursive: true, force: true });
    }
  });

  test("web_fetch 防 SSRF 拦截私网/回环地址，并将 HTML 转换为干净 Markdown", async () => {
    expect(isBlockedSsrfHost("localhost")).toBe(true);
    expect(isBlockedSsrfHost("127.0.0.1")).toBe(true);
    expect(isBlockedSsrfHost("10.0.0.8")).toBe(true);
    expect(isBlockedSsrfHost("172.20.1.2")).toBe(true);
    expect(isBlockedSsrfHost("192.168.1.1")).toBe(true);
    expect(isBlockedSsrfHost("169.254.169.254")).toBe(true);
    expect(isBlockedSsrfHost("::1")).toBe(true);
    expect(isBlockedSsrfHost("docs.github.com")).toBe(false);

    const md = htmlToReadableMarkdown(
      `<html><head><title>Doc Page</title><style>.x{}</style></head>
       <body><script>alert(1)</script><h2>Quick Start</h2>
       <p>Visit <a href="https://bun.sh">Bun</a> and run <code>bun test</code>.</p>
       <ul><li>Zero deps</li></ul><pre><code>console.log("ok");</code></pre></body></html>`,
    );
    expect(md).toContain("# Doc Page");
    expect(md).toContain("## Quick Start");
    expect(md).toContain("[Bun](https://bun.sh)");
    expect(md).toContain("`bun test`");
    expect(md).toContain("- Zero deps");
    expect(md).toContain('console.log("ok");');
    expect(md).not.toContain("alert(1)");

    // 默认生产模式必须拦截 127.0.0.1
    const strictTool = createWebFetchTool();
    const blocked = await strictTool.execute(
      { url: "http://127.0.0.1:8080/secret" },
      { cwd: process.cwd() },
    );
    expect(blocked.isError).toBe(true);
    expect(blocked.output).toContain("防 SSRF");

    // 本地测试服务（显式开启 allowPrivateHosts）验证完整 HTTP + HTML 转换闭环
    const srv = Bun.serve({
      port: 0,
      fetch() {
        return new Response(
          "<html><head><title>Hello</title></head><body><h1>World</h1><p>Content OK</p></body></html>",
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    try {
      const testTool = createWebFetchTool({ allowPrivateHosts: true });
      const ok = await testTool.execute(
        { url: `http://127.0.0.1:${srv.port}/` },
        { cwd: process.cwd() },
      );
      expect(ok.isError).toBe(false);
      expect(ok.output).toContain("# Hello");
      expect(ok.output).toContain("# World");
      expect(ok.output).toContain("Content OK");
    } finally {
      srv.stop(true);
    }
  });

  test("RpcEngine 支持 agent.patterns / agent.setPattern 与 snapshot.list / diff / undo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-rpc-ext-"));
    try {
      const targetFile = join(dir, "note.txt");
      writeFileSync(targetFile, "before\n", "utf-8");

      const snapshots = new SnapshotManager({ cwd: dir });
      await snapshots.captureIfChanged({ tool: "baseline", step: 0 });
      writeFileSync(targetFile, "after\n", "utf-8");
      await snapshots.captureIfChanged({ tool: "write", step: 1 });

      const tools = createBuiltinRegistry();
      const hooks = new HookManager();
      const plugins = new PluginKernel({ cwd: dir, tools, hooks });
      const mockClient: LLMClient = {
        async *streamChat(): AsyncGenerator<StreamEvent> {
          yield { type: "text_delta", text: "ok" };
          yield { type: "done", finishReason: "stop" };
        },
      };
      const engine = new RpcEngine({
        client: mockClient,
        config: loadConfig({ cwd: dir }),
        tools,
        hooks,
        plugins,
        sessionsDir: join(dir, ".forkagent", "sessions"),
        snapshots,
      });

      const patsRes = await engine.dispatch({ method: "agent.patterns", id: 1 });
      expect("result" in patsRes).toBe(true);
      const pats = (patsRes as { result: { currentPattern: string; patterns: unknown[] } }).result;
      expect(pats.currentPattern).toBe("react");
      expect(pats.patterns.length).toBeGreaterThanOrEqual(4);

      const setRes = await engine.dispatch({
        method: "agent.setPattern",
        id: 2,
        params: { pattern: "reflexion" },
      });
      expect((setRes as { result: { pattern: string } }).result.pattern).toBe("reflexion");

      const diffRes = await engine.dispatch({ method: "snapshot.diff", id: 3 });
      expect((diffRes as { result: { patch: string } }).result.patch).toContain("+after");

      const undoRes = await engine.dispatch({
        method: "snapshot.undo",
        id: 4,
        params: { steps: 1 },
      });
      expect((undoRes as { result: { applied: number } }).result.applied).toBe(1);
      expect(readFileSync(targetFile, "utf-8")).toBe("before\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
