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
});
