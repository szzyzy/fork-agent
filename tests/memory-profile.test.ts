import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookManager } from "../src/agent/hooks.ts";
import {
  distillProfileWithFastModel,
  hasProfileSignal,
} from "../src/agent/profile-distiller.ts";
import { buildSystemPrompt } from "../src/agent/prompt.ts";
import type { LLMClient, StreamEvent } from "../src/llm/types.ts";
import {
  McpMemoryProvider,
  type McpToolInvoker,
} from "../src/memory/mcp-provider.ts";
import { UserProfileStore } from "../src/memory/profile-store.ts";
import { SqliteMemoryProvider } from "../src/memory/sqlite-provider.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import type { McpService } from "../src/plugin/mcp-plugin.ts";
import {
  createMemoryPlugin,
  type MemoryService,
} from "../src/plugin/memory-plugin.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";

describe("可替换记忆组件与用户画像（MemoryProvider / MCP / USER.md）", () => {
  test("UserProfileStore 读写、追加、静态 Prompt 注入块与清空", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fa-profile-"));
    const profilePath = join(dir, "USER.md");
    try {
      const store = new UserProfileStore(profilePath);
      expect(store.exists()).toBe(false);
      expect(store.formatPromptBlock()).toBeUndefined();

      store.appendNote("称呼：吴Ge，常驻深圳");
      expect(store.exists()).toBe(true);
      const block = store.formatPromptBlock();
      expect(block).toContain("<user_profile>");
      expect(block).toContain("吴Ge");

      const prompt = buildSystemPrompt({
        cwd: process.cwd(),
        prompt: "coding",
        userProfile: block,
      });
      expect(prompt).toContain("<user_profile>");
      expect(prompt).toContain("常驻深圳");

      expect(store.clear()).toBe(true);
      expect(store.exists()).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("SqliteMemoryProvider 实现 MemoryProvider 完整读写与遗忘闭环", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fa-sqlite-mem-"));
    try {
      const provider = new SqliteMemoryProvider({
        cwd: dir,
        projectDbPath: join(dir, "proj.db"),
        globalDbPath: join(dir, "global.db"),
      });
      const { entry } = await provider.remember({
        content: "项目坚持零第三方运行时依赖",
        scope: "project",
        category: "decision",
        pinned: true,
      });
      expect(entry.content).toContain("零第三方");

      const found = await provider.recall({ query: "零第三方" });
      expect(found.length).toBe(1);
      expect(await provider.formatContextBlock()).toContain("零第三方");

      expect(await provider.forget(entry.id, "project")).toBe(true);
      expect((await provider.recall({ query: "零第三方" })).length).toBe(0);
      provider.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("McpMemoryProvider 1:1 转发至外部 MCP 工具（shared-memory 协议）", async () => {
    const calls: Array<{ server: string; tool: string; args: Record<string, unknown> }> = [];
    const invoker: McpToolInvoker = {
      async callServerTool(serverName, toolName, args) {
        calls.push({ server: serverName, tool: toolName, args });
        if (toolName === "memory_write") {
          return { output: JSON.stringify({ id: 42, deduped: false }) };
        }
        if (toolName === "memory_search") {
          return {
            output: JSON.stringify({
              results: [{ id: 42, scope: "global", category: "preference", content: "结论先行" }],
            }),
          };
        }
        if (toolName === "memory_context") {
          return { output: JSON.stringify({ context: "[profile] 吴Ge 偏好结论先行" }) };
        }
        return { output: JSON.stringify({ ok: true }) };
      },
    };

    const mcpProvider = new McpMemoryProvider({
      serverName: "shared-memory",
      cwd: "/tmp/ForkAgent",
      invoker,
    });
    const w = await mcpProvider.remember({
      content: "结论先行",
      scope: "global",
      category: "preference",
    });
    expect(w.entry.id).toBe("42");

    const hits = await mcpProvider.recall({ query: "结论" });
    expect(hits[0]?.content).toBe("结论先行");

    const ctxBlock = await mcpProvider.formatContextBlock();
    expect(ctxBlock).toContain('source="mcp:shared-memory"');
    expect(ctxBlock).toContain("结论先行");

    expect(await mcpProvider.forget("42")).toBe(true);
    expect(calls.map((c) => c.tool)).toEqual([
      "memory_write",
      "memory_search",
      "memory_context",
      "memory_forget",
    ]);
  });

  test("createMemoryPlugin 支持配置切换 provider=mcp 并注册 /profile 命令", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fa-mem-plug-"));
    try {
      const tools = createBuiltinRegistry();
      const hooks = new HookManager();
      const kernel = new PluginKernel({ cwd: dir, tools, hooks });

      // 挂载 mock mcp 服务
      const mockMcp: McpService = {
        listServers: () => [
          {
            name: "shared-memory",
            transport: "stdio",
            target: "bun memory-mcp",
            connected: true,
            mounted: true,
            lazy: false,
            tools: ["memory_write", "memory_search", "memory_context"],
          },
        ],
        mountServer: async () => {
          throw new Error("unused");
        },
        unmountServer: async () => [],
        resetToDefaults: async () => {},
        callServerTool: async () => ({ output: JSON.stringify({ id: 7, deduped: false }) }),
      };

      await kernel.registerAll([
        {
          name: "mock-mcp",
          description: "mock mcp provider",
          setup(ctx) {
            ctx.provide("mcp", mockMcp);
          },
        },
        createMemoryPlugin({
          projectDbPath: join(dir, "p.db"),
          globalDbPath: join(dir, "g.db"),
          memoryConfig: {
            provider: "mcp",
            mcpServer: "shared-memory",
            profilePath: join(dir, "USER.md"),
            autoDistill: false,
            maxInject: 5,
          },
        }),
      ]);

      const memSvc = kernel.getService<MemoryService>("memory");
      expect(memSvc?.provider.name).toBe("mcp:shared-memory");
      expect(kernel.getCommand("/profile")).toBeDefined();
      expect(kernel.getCommand("/memory")).toBeDefined();

      await kernel.disposeAll();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("hasProfileSignal 与 distillProfileWithFastModel 准确识别并蒸馏画像", async () => {
    expect(hasProfileSignal("我住在深圳，以后默认用中文表格回复")).toBe(true);
    expect(hasProfileSignal("帮我跑一下 bun test")).toBe(false);

    const noOpClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield { type: "text_delta", text: "NO_UPDATE" };
        yield { type: "done", finishReason: "stop" };
      },
    };
    expect(
      await distillProfileWithFastModel({
        client: noOpClient,
        fastModel: "fast",
        existingProfile: "",
        conversationText: "随便聊两句",
      }),
    ).toBeNull();

    const updateClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield {
          type: "text_delta",
          text: "# 用户画像（USER.md）\n\n## 身份与基础信息\n- 称呼：吴Ge\n- 所在城市：深圳",
        };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const distilled = await distillProfileWithFastModel({
      client: updateClient,
      fastModel: "fast",
      existingProfile: "",
      conversationText: "我叫吴Ge，在深圳",
    });
    expect(distilled).toContain("吴Ge");
    expect(distilled).toContain("深圳");
  });
});
