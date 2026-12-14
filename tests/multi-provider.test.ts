import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeSlashCompletions } from "../src/cli/commands.ts";
import {
  getGlobalProviderConfigPath,
  persistModelSelection,
  removeProviderFromConfigFile,
  setDefaultProviderInConfigFile,
  upsertProviderInConfigFile,
} from "../src/cli/init-wizard.ts";
import { createLLMClientFromConfig, loadConfig } from "../src/config.ts";
import { MultiProviderLLMClient } from "../src/llm/multi-client.ts";
import { ProtocolRegistry } from "../src/llm/protocols/registry.ts";
import type { StreamEvent } from "../src/llm/types.ts";

const tempDirs: string[] = [];
const origHome = process.env.FORKAGENT_HOME;
const origTestKey = process.env.TEST_PROVIDER_KEY;

function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "forkagent-multiprov-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (origHome === undefined) delete process.env.FORKAGENT_HOME;
  else process.env.FORKAGENT_HOME = origHome;
  if (origTestKey === undefined) delete process.env.TEST_PROVIDER_KEY;
  else process.env.TEST_PROVIDER_KEY = origTestKey;
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("多模型提供商与按需协议架构 (provider.yml + MultiProviderLLMClient)", () => {
  test("独立 ~/.forkagent/provider.yml 扁平加载、${ENV} 展开与 CRUD 无损操作", () => {
    const fakeHome = makeTmpDir();
    const projectDir = makeTmpDir();
    process.env.FORKAGENT_HOME = fakeHome;
    process.env.TEST_PROVIDER_KEY = "sk-env-secret-999";

    const providerFile = getGlobalProviderConfigPath();
    expect(providerFile).toBe(join(fakeHome, "provider.yml"));

    // 新增两个不同协议的提供商
    upsertProviderInConfigFile(providerFile, {
      name: "deepseek",
      api: "openai",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "${TEST_PROVIDER_KEY}",
      model: "deepseek-chat",
      fastModel: "deepseek-chat",
      setAsDefault: true,
    });
    upsertProviderInConfigFile(providerFile, {
      name: "claude",
      api: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      apiKey: "sk-ant-123456",
      model: "claude-sonnet-4-20250514",
      fastModel: "claude-3-5-haiku-20241022",
      setAsDefault: false,
    });

    // 验证 provider.yml 采用干净扁平结构（不嵌套冗余 llm:）
    const raw = readFileSync(providerFile, "utf-8");
    expect(raw).not.toContain("\nllm:\n");
    expect(raw).toContain("default_provider:");
    expect(raw).toContain("providers:");

    const cfg = loadConfig({ cwd: projectDir });
    expect(cfg.defaultProvider).toBe("deepseek");
    expect(cfg.llmConfigured).toBe(true);
    expect(cfg.providers.deepseek?.apiKey).toBe("sk-env-secret-999");
    expect(cfg.providers.claude?.api).toBe("anthropic");
    expect(cfg.configFiles).toContain(providerFile);

    // 切换默认提供商
    expect(setDefaultProviderInConfigFile(providerFile, "claude")).toBe(true);
    const cfg2 = loadConfig({ cwd: projectDir });
    expect(cfg2.defaultProvider).toBe("claude");
    expect(cfg2.model).toBe("claude/claude-sonnet-4-20250514");

    // 移除提供商
    expect(removeProviderFromConfigFile(providerFile, "claude")).toBe(true);
    const cfg3 = loadConfig({ cwd: projectDir });
    expect(cfg3.providers.claude).toBeUndefined();
    expect(cfg3.defaultProvider).toBe("deepseek");
  });

  test("MultiProviderLLMClient 跨厂商前缀路由且不误切网关自带斜杠模型 ID", () => {
    const client = new MultiProviderLLMClient({
      defaultProvider: "magpie",
      providers: {
        magpie: {
          name: "magpie",
          api: "openai",
          baseUrl: "http://127.0.0.1:3425/v1",
          apiKey: "magpie",
        },
        ollama: {
          name: "ollama",
          api: "openai",
          baseUrl: "http://127.0.0.1:11434/v1",
          apiKey: "local",
        },
      },
    });

    // 精确命中已配置提供商前缀 -> 拆出目标提供商与裸模型名
    const r1 = client.resolveRoute("ollama/qwen2.5-coder:7b");
    expect(r1.providerName).toBe("ollama");
    expect(r1.modelId).toBe("qwen2.5-coder:7b");

    // "auto" 不是提供商名 -> 完整保留 auto/deepseek-v4.1-flash 走默认提供商
    const r2 = client.resolveRoute("auto/deepseek-v4.1-flash");
    expect(r2.providerName).toBe("magpie");
    expect(r2.modelId).toBe("auto/deepseek-v4.1-flash");
  });

  test("协议适配器按需懒加载：启动时仅加载 openai，anthropic 与 gemini 按需触发", async () => {
    const reg = new ProtocolRegistry();
    expect(reg.isLoaded("openai")).toBe(true);
    expect(reg.isLoaded("anthropic")).toBe(false);
    expect(reg.isLoaded("gemini")).toBe(false);

    const before = reg.listStatuses();
    expect(before.find((s) => s.name === "anthropic")?.state).toBe("lazy");
    expect(before.find((s) => s.name === "gemini")?.state).toBe("lazy");

    const antAdapter = await reg.resolve("anthropic");
    expect(antAdapter.name).toBe("anthropic");
    expect(reg.isLoaded("anthropic")).toBe(true);
    expect(reg.isLoaded("gemini")).toBe(false);
  });

  test("原生 Anthropic /v1/messages SSE 流式文本 + thinking + tool_use 端到端解析", async () => {
    let seenHeaders: Headers | undefined;
    let seenBody: Record<string, unknown> | undefined;

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        seenHeaders = req.headers;
        seenBody = (await req.json()) as Record<string, unknown>;
        const sse = [
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":42}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"先查文件"}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"好的，我来读取"}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_01","name":"read"}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.ts\\"}"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":18}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ].join("");
        return new Response(sse, {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });

    try {
      const fakeHome = makeTmpDir();
      const projectDir = makeTmpDir();
      process.env.FORKAGENT_HOME = fakeHome;
      mkdirSync(fakeHome, { recursive: true });
      writeFileSync(
        join(fakeHome, "provider.yml"),
        [
          'default_provider: "claude"',
          'model: "claude/claude-sonnet-4-20250514"',
          "providers:",
          "  claude:",
          '    api: "anthropic"',
          `    base_url: "http://127.0.0.1:${server.port}/v1"`,
          '    api_key: "sk-ant-test"',
        ].join("\n"),
      );

      const cfg = loadConfig({ cwd: projectDir });
      const client = createLLMClientFromConfig(cfg);
      const events: StreamEvent[] = [];
      for await (const ev of client.streamChat({
        model: cfg.model,
        messages: [
          { role: "system", content: "你是助手" },
          { role: "user", content: "读 a.ts" },
        ],
        tools: [
          {
            name: "read",
            description: "读文件",
            parameters: { type: "object", properties: { path: { type: "string" } } },
          },
        ],
      })) {
        events.push(ev);
      }

      expect(seenHeaders?.get("x-api-key")).toBe("sk-ant-test");
      expect(seenHeaders?.get("anthropic-version")).toBe("2023-06-01");
      expect(seenBody?.model).toBe("claude-sonnet-4-20250514");
      expect(seenBody?.system).toEqual([
        {
          type: "text",
          text: "你是助手",
          cache_control: { type: "ephemeral" },
        },
      ]);

      expect(events.some((e) => e.type === "reasoning_delta" && e.text === "先查文件")).toBe(true);
      expect(events.some((e) => e.type === "text_delta" && e.text === "好的，我来读取")).toBe(true);
      expect(
        events.some((e) => e.type === "tool_call_delta" && e.id === "toolu_01" && e.name === "read"),
      ).toBe(true);
      expect(
        events.some(
          (e) => e.type === "tool_call_delta" && e.argumentsDelta === '{"path":"a.ts"}',
        ),
      ).toBe(true);
      expect(
        events.some(
          (e) =>
            e.type === "usage" &&
            e.usage.promptTokens === 42 &&
            e.usage.completionTokens === 18,
        ),
      ).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("原生 Google Gemini SSE 流式文本 + functionCall + usage 端到端解析", async () => {
    let seenUrl = "";
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        seenUrl = req.url;
        const sse = [
          'data: {"candidates":[{"content":{"parts":[{"text":"思考过程","thought":true},{"text":"Gemini 回复"}]}}]}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"glob","args":{"pattern":"*.ts"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":30,"candidatesTokenCount":12,"totalTokenCount":42}}\n\n',
        ].join("");
        return new Response(sse, {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });

    try {
      const client = new MultiProviderLLMClient({
        defaultProvider: "gemini",
        providers: {
          gemini: {
            name: "gemini",
            api: "gemini",
            baseUrl: `http://127.0.0.1:${server.port}/v1beta`,
            apiKey: "AIza-test-key",
          },
        },
      });

      const events: StreamEvent[] = [];
      for await (const ev of client.streamChat({
        model: "gemini/gemini-2.5-pro",
        messages: [{ role: "user", content: "找 ts 文件" }],
      })) {
        events.push(ev);
      }

      expect(seenUrl).toContain("/models/gemini-2.5-pro:streamGenerateContent");
      expect(seenUrl).toContain("alt=sse");
      expect(events.some((e) => e.type === "reasoning_delta" && e.text === "思考过程")).toBe(true);
      expect(events.some((e) => e.type === "text_delta" && e.text === "Gemini 回复")).toBe(true);
      expect(
        events.some(
          (e) =>
            e.type === "tool_call_delta" &&
            e.name === "glob" &&
            e.argumentsDelta === '{"pattern":"*.ts"}',
        ),
      ).toBe(true);
      expect(events.some((e) => e.type === "usage" && e.usage.totalTokens === 42)).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("/provider 二级 Tab 补全支持子命令与已配置提供商名", () => {
    const ctx = {
      getPromptProfiles: () => [],
      getSkills: () => [],
      getCachedModels: () => [],
      getProviders: () => [
        { name: "deepseek", api: "openai", baseUrl: "https://api.deepseek.com/v1", apiKey: "k" },
        { name: "claude", api: "anthropic", baseUrl: "https://api.anthropic.com/v1", apiKey: "k" },
      ],
    };

    const top = computeSlashCompletions("/provider ", ctx);
    expect(top.candidates.some((c) => c.value === "protocols")).toBe(true);
    expect(top.candidates.some((c) => c.value.trim() === "add")).toBe(true);

    // 2 级与 3 级补全：/provider add 后带空格不误弹 --api（免劫持 Enter），输入 `-` 才弹出选项，--api 后弹出协议值
    const addSpaceLvl = computeSlashCompletions("/provider add ", ctx);
    expect(addSpaceLvl.candidates).toEqual([]);

    const addDashLvl = computeSlashCompletions("/provider add -", ctx);
    expect(addDashLvl.candidates.some((c) => c.value === "--api ")).toBe(true);
    expect(addDashLvl.candidates.some((c) => c.value === "--help")).toBe(true);

    const apiValLvl = computeSlashCompletions(
      "/provider add claude https://api.anthropic.com/v1 sk-123 --api ",
      ctx,
    );
    expect(apiValLvl.completions).toEqual(["openai", "anthropic", "gemini"]);

    const useComp = computeSlashCompletions("/provider use c", ctx);
    expect(useComp.completions).toEqual(["claude"]);
  });

  test("模型全局持久化 (global/local/session)、forkagent.local.yml 同步与 CLI -m 优先级", () => {
    const fakeHome = makeTmpDir();
    const projectDir = makeTmpDir();
    process.env.FORKAGENT_HOME = fakeHome;

    // 1. 先写入全局 provider.yml 与项目私有 forkagent.local.yml（带注释与其他块）
    const providerFile = getGlobalProviderConfigPath();
    upsertProviderInConfigFile(providerFile, {
      name: "deepseek",
      api: "openai",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-ds-123",
      model: "deepseek-chat",
      setAsDefault: true,
    });
    const localFile = join(projectDir, "forkagent.local.yml");
    writeFileSync(
      localFile,
      [
        "# 项目私有注释",
        "llm:",
        '  base_url: "http://127.0.0.1:3425/v1"',
        '  api_key: "magpie"',
        '  model: "auto/old-model"',
        "ui:",
        "  theme: dracula",
        "",
      ].join("\n"),
    );

    // 2. session 作用域不写盘
    const sessRes = persistModelSelection(projectDir, { model: "temp-model" }, "session");
    expect(sessRes.savedPaths).toEqual([]);

    // 3. global 作用域写 ~/.forkagent/provider.yml 且同步项目内已锁定的 forkagent.local.yml（保留注释与 ui 块）
    const globRes = persistModelSelection(projectDir, { model: "auto/glm-5.4" }, "global");
    expect(globRes.syncedLocal).toBe(true);
    expect(globRes.savedPaths).toContain(providerFile);
    expect(globRes.savedPaths).toContain(localFile);

    const localRaw = readFileSync(localFile, "utf-8");
    expect(localRaw).toContain("# 项目私有注释");
    expect(localRaw).toContain("theme: dracula");
    expect(localRaw).toContain('model: "auto/glm-5.4"');

    // 新会话重启后自动生效
    const reloaded = loadConfig({ cwd: projectDir });
    expect(reloaded.model).toBe("auto/glm-5.4");

    // 4. 启动参数 CLI -m 依然优先级最高，不被全局持久化覆盖
    const cliOverride = loadConfig({ cwd: projectDir, model: "cli-forced-model" });
    expect(cliOverride.model).toBe("cli-forced-model");

    // 5. local 作用域只改当前项目 forkagent.local.yml，不动全局 provider.yml
    const anotherDir = makeTmpDir();
    persistModelSelection(projectDir, { model: "project-only-model" }, "local");
    expect(loadConfig({ cwd: projectDir }).model).toBe("project-only-model");
    expect(loadConfig({ cwd: anotherDir }).model).toBe("auto/glm-5.4");
  });
});
