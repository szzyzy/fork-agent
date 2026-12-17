import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookManager } from "../src/agent/hooks.ts";
import type { PermissionMode } from "../src/agent/permission.ts";
import { CopyBuffer } from "../src/cli/markdown.ts";
import {
  handleSlashCommand,
  type SlashCommandContext,
} from "../src/cli/slash-handlers/index.ts";
import { ReplSessionState } from "../src/cli/repl-state.ts";
import { buildSlashCommandContext } from "../src/cli/repl-slash-bridge.ts";
import { getActiveTheme } from "../src/cli/theme.ts";
import { loadConfig } from "../src/config.ts";
import type { LLMClient } from "../src/llm/types.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { SessionTree } from "../src/session/tree.ts";
import { SnapshotManager } from "../src/snapshot/manager.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";

describe("slash-handlers 全域命令执行防漏导入回归测试", () => {
  test("执行 session / config / extensions 三域核心斜杠命令不抛出 ReferenceError", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fa-slash-"));
    const sessionsDir = join(dir, "sessions");
    try {
      const config = loadConfig({ cwd: process.cwd() });
      let session = SessionTree.create(sessionsDir, process.cwd(), "slash-test");
      session.appendMessage({ role: "user", content: "hi" });
      session.appendMessage(
        { role: "assistant", content: "hello" },
        { windowTokens: 4321 },
      );

      let model = config.model;
      let fastModel = config.fastModel;
      let debugMode = false;
      let permissionMode: PermissionMode = "auto";
      let cachedModels = [{ id: model, contextWindow: 1_000_000 }];
      const hooks = new HookManager();
      const tools = createBuiltinRegistry();
      const plugins = new PluginKernel({
        cwd: process.cwd(),
        tools,
        hooks,
      });
      const snapshots = new SnapshotManager({ cwd: process.cwd() });
      const copyBuffer = new CopyBuffer();
      const mockClient: LLMClient = {
        async *streamChat() {
          yield { type: "done", finishReason: "stop" };
        },
      };

      const ctx: SlashCommandContext = {
        getClient: () => mockClient,
        getConfig: () => config,
        getSession: () => session,
        setSession: (s) => {
          session = s;
        },
        sessionsDir,
        tools,
        getModel: () => model,
        setModel: (m) => {
          model = m;
        },
        getFastModel: () => fastModel,
        setFastModel: (m) => {
          fastModel = m;
        },
        refreshFingerprint: () => {},
        getCachedModels: () => cachedModels,
        setCachedModels: (list) => {
          cachedModels = list;
        },
        getDebugMode: () => debugMode,
        setDebugMode: (v) => {
          debugMode = v;
        },
        getPermissionMode: () => permissionMode,
        setPermissionMode: (m) => {
          permissionMode = m;
        },
        getReasoningEffort: () => "auto",
        setReasoningEffort: () => {},
        getModelReasoningLevels: () => ["none", "low", "high", "max"],
        getCurrentPlanFile: () => null,
        clearCurrentPlanFile: () => {},
        getActivePattern: () => "react",
        getEffectiveContextMaxTokens: () => 1_000_000,
        getSessionUsage: () => ({
          turns: 1,
          steps: 1,
          toolCalls: 0,
          promptTokens: 4000,
          completionTokens: 321,
          durationMs: 1200,
        }),
        resetSessionUsage: () => {},
        syncWindowTokensFromSession: () => {},
        getContextWindowInfo: () => ({
          tokens: session.getHeadWindowTokens() || 2000,
          source: session.getHeadWindowTokens() > 0 ? "api" : "estimate",
        }),
        snapshots,
        getHooks: () => hooks,
        plugins,
        copyBuffer,
        recentImages: [],
        getActiveSkills: () => [],
        getActiveSkillSources: () => new Map(),
        activateSkill: () => {
          throw new Error("no skill");
        },
        deactivateSkill: () => 0,
        refreshConfigNow: () => {},
        switchTheme: () => getActiveTheme(),
        switchUserName: (s) => s,
        switchPrompt: (s) => ({ name: s, filePath: "" }),
      };

      const commands = [
        "/config",
        "/context",
        "/context detail",
        "/usage",
        "/think",
        "/think high",
        "/think auto",
        "/mode",
        "/gate",
        "/debug",
        "/tree",
        "/history",
        "/sessions",
        `/export ${join(dir, "out.md")}`,
        "/skills",
        "/plugins",
        "/hooks",
        "/tools",
        "/snapshots",
        "/plan list",
        "/copy",
        "/preview",
        "/help",
        "/clear",
        "/new test-fresh",
      ];

      const origStdinIsTTY = Object.getOwnPropertyDescriptor(
        process.stdin,
        "isTTY",
      );
      Object.defineProperty(process.stdin, "isTTY", {
        value: false,
        configurable: true,
      });
      try {
        for (const cmd of commands) {
          const shouldExit = await handleSlashCommand(cmd, ctx);
          expect(shouldExit).toBe(false);
        }

        expect(await handleSlashCommand("/exit", ctx)).toBe(true);
      } finally {
        if (origStdinIsTTY) {
          Object.defineProperty(process.stdin, "isTTY", origStdinIsTTY);
        } else {
          Object.defineProperty(process.stdin, "isTTY", {
            value: undefined,
            configurable: true,
          });
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Session 级大小脑模型闭环：/fast-model -s 落盘、/new 隔离、/resume 自动还原且热更新不冲掉", async () => {
    const dir = await mkdtemp(join(tmpdir(), "forkagent-session-model-"));
    try {
      const sessionsDir = join(dir, ".forkagent", "sessions");
      const s1 = SessionTree.create(sessionsDir, dir, "会话A");
      s1.appendMessage({ role: "user", content: "hello" });

      const config = loadConfig({ cwd: dir });
      const defaultModel = config.model;
      const defaultFast = config.fastModel;
      const hooks = new HookManager();
      const plugins = new PluginKernel(dir);
      const tools = createBuiltinRegistry();
      const client: LLMClient = {
        async *chatStream() {
          yield { type: "done", finishReason: "stop" };
        },
        async chat() {
          return { content: "", toolCalls: [], finishReason: "stop" };
        },
      };

      const state = new ReplSessionState({
        client,
        config,
        tools,
        hooks,
        plugins,
        session: s1,
        sessionsDir,
      });
      const ctx = buildSlashCommandContext(state);

      // 1. 在会话 A 中用 -s 覆盖小脑与大脑模型
      await handleSlashCommand("/fast-model -s zhipu/glm-5.3-flash", ctx);
      await handleSlashCommand("/model -s auto/deepseek-v4-pro", ctx);
      expect(state.currentFastModel).toBe("zhipu/glm-5.3-flash");
      expect(state.currentModel).toBe("auto/deepseek-v4-pro");
      expect(s1.fastModelOverride).toBe("zhipu/glm-5.3-flash");
      expect(s1.modelOverride).toBe("auto/deepseek-v4-pro");

      // 2. 配置刷新（模拟热更新）不得冲掉当前会话的 -s 覆盖
      state.applyFreshConfig();
      expect(state.currentFastModel).toBe("zhipu/glm-5.3-flash");
      expect(state.currentModel).toBe("auto/deepseek-v4-pro");

      // 3. 切到 /new 新会话时，回退默认配置不串台
      await handleSlashCommand("/new 会话B", ctx);
      expect(state.currentFastModel).toBe(defaultFast);
      expect(state.currentModel).toBe(defaultModel);

      // 4. /resume 切回会话 A 时，自动从 JSONL 还原会话专属大小脑模型
      await handleSlashCommand(`/resume ${s1.sessionId}`, ctx);
      expect(state.currentFastModel).toBe("zhipu/glm-5.3-flash");
      expect(state.currentModel).toBe("auto/deepseek-v4-pro");

      // 5. /prompt、/gate、/think -s、/mode 会话闭环与热更新保护
      state.cachedModels = [
        {
          id: state.currentModel,
          reasoningLevels: ["none", "low", "medium", "high"],
        },
      ];
      const defaultEffort = state.getCurrentReasoningEffort();
      const altEffort = defaultEffort === "high" ? "low" : "high";
      await handleSlashCommand("/prompt review", ctx);
      await handleSlashCommand("/gate off", ctx);
      await handleSlashCommand(`/think -s ${altEffort}`, ctx);
      await handleSlashCommand("/mode plan", ctx);

      expect(state.config.promptName).toBe("review");
      expect(state.config.intentGateMode).toBe("off");
      expect(state.getCurrentReasoningEffort()).toBe(altEffort);
      expect(state.permissionMode).toBe("plan");

      // 指纹一致不会误触发热更新，且显式热更新也不冲掉会话覆盖
      state.autoReloadIfChanged();
      state.applyFreshConfig();
      expect(state.config.promptName).toBe("review");
      expect(state.config.intentGateMode).toBe("off");
      expect(state.getCurrentReasoningEffort()).toBe(altEffort);

      // /new 切新会话：隔离 prompt / gate / think -s，且 permissionMode 恢复 auto 不卡只读
      await handleSlashCommand("/new 会话C", ctx);
      expect(state.config.promptName).toBe(config.promptName);
      expect(state.config.intentGateMode).toBe(config.intentGateMode);
      expect(state.getCurrentReasoningEffort()).not.toBe(altEffort);
      expect(state.permissionMode).toBe("auto");

      // /resume 切回会话 A：完整还原 prompt / gate / think -s
      await handleSlashCommand(`/resume ${s1.sessionId}`, ctx);
      expect(state.config.promptName).toBe("review");
      expect(state.config.intentGateMode).toBe("off");
      expect(state.getCurrentReasoningEffort()).toBe(altEffort);

      state.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
