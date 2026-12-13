import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookManager } from "../src/agent/hooks.ts";
import {
  generateInitConfigYaml,
  writeInitConfigFile,
} from "../src/cli/init-wizard.ts";
import { isPlaceholderApiKey, loadConfig, maskApiKey } from "../src/config.ts";
import {
  loadUserPreferences,
  saveUserPreferences,
} from "../src/config/preferences.ts";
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
    const prevEnvKey = process.env.LLM_API_KEY;
    const prevEnvModel = process.env.LLM_MODEL;
    process.env.FORKAGENT_HOME = fakeHome;
    delete process.env.LLM_API_KEY;
    delete process.env.LLM_MODEL;

    try {
      // 1. 全新安装（无全局配置、无项目配置、无环境变量）：必须精准识别为 llmConfigured=false
      const freshCfg = loadConfig({ cwd: emptyProject });
      expect(freshCfg.llmConfigured).toBe(false);
      expect(freshCfg.llmMissingReason).toContain("尚未配置");
      expect(isPlaceholderApiKey("YOUR_API_KEY")).toBe(true);
      expect(maskApiKey("sk-1234567890abcdef")).toBe("sk-1****def");

      // 2. 写入占位符 Key 仍应识别为未就绪，提示补填 API Key
      const globalCfgPath = join(fakeHome, "config.yml");
      writeInitConfigFile(globalCfgPath, {
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "YOUR_API_KEY",
        model: "deepseek-chat",
        fastModel: "deepseek-chat",
      });
      if (process.platform !== "win32") {
        expect(statSync(globalCfgPath).mode & 0o777).toBe(0o600);
      }
      const placeholderCfg = loadConfig({ cwd: emptyProject });
      expect(placeholderCfg.llmConfigured).toBe(false);
      expect(placeholderCfg.llmMissingReason).toContain("API Key");

      // 3. 写入真实 Key 后立即识别为 llmConfigured=true，且记录隔离来源路径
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

      const cfg1 = loadConfig({ cwd: emptyProject });
      expect(cfg1.llmConfigured).toBe(true);
      expect(cfg1.llmSource).toBe(globalCfgPath);
      expect(cfg1.baseUrl).toBe("https://api.deepseek.com/v1");
      expect(cfg1.apiKey).toBe("sk-global-test");
      expect(cfg1.model).toBe("deepseek-chat");

      // 4. 项目目录公共 forkagent.yml 只改策略时不污染/覆盖用户全局模型；显式指定时优先级更高
      writeFileSync(
        join(emptyProject, "forkagent.yml"),
        'agent:\n  max_steps: 20\n',
        "utf-8",
      );
      const cfgPolicyOnly = loadConfig({ cwd: emptyProject });
      expect(cfgPolicyOnly.llmConfigured).toBe(true);
      expect(cfgPolicyOnly.model).toBe("deepseek-chat");
      expect(cfgPolicyOnly.maxSteps).toBe(20);

      writeFileSync(
        join(emptyProject, "forkagent.local.yml"),
        'llm:\n  model: "project-override-model"\n',
        "utf-8",
      );
      const cfg2 = loadConfig({ cwd: emptyProject });
      expect(cfg2.model).toBe("project-override-model");
      expect(cfg2.baseUrl).toBe("https://api.deepseek.com/v1");
      expect(cfg2.userName).toBe("you");

      // 5. 全局记忆用户自定义称呼（跨所有项目与会话生效，支持中文昵称与增量保留 theme）
      saveUserPreferences({ theme: "dracula" });
      saveUserPreferences({ userName: "吴哥" });
      const prefs = loadUserPreferences();
      expect(prefs.theme).toBe("dracula");
      expect(prefs.userName).toBe("吴哥");

      const cfg3 = loadConfig({ cwd: emptyProject });
      expect(cfg3.userName).toBe("吴哥");
    } finally {
      if (prevHome === undefined) delete process.env.FORKAGENT_HOME;
      else process.env.FORKAGENT_HOME = prevHome;
      if (prevEnvKey !== undefined) process.env.LLM_API_KEY = prevEnvKey;
      if (prevEnvModel !== undefined) process.env.LLM_MODEL = prevEnvModel;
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

      const fakeHome = mkdtempSync(join(tmpdir(), "forkagent-rpc-home-"));
      const prevHome = process.env.FORKAGENT_HOME;
      process.env.FORKAGENT_HOME = fakeHome;
      try {
        const nameRes = await engine.dispatch({
          method: "agent.setUserName",
          id: 21,
          params: { userName: "Alex" },
        });
        expect((nameRes as { result: { userName: string } }).result.userName).toBe("Alex");
        expect(loadUserPreferences().userName).toBe("Alex");
      } finally {
        if (prevHome === undefined) delete process.env.FORKAGENT_HOME;
        else process.env.FORKAGENT_HOME = prevHome;
        rmSync(fakeHome, { recursive: true, force: true });
      }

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
