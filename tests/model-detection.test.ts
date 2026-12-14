import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyModelPromptHints,
  mergeCapabilityWithProfile,
  resolveModelTuning,
} from "../src/agent/model-adapter.ts";
import {
  DEFAULT_ROUTING_CONFIG,
  resolveRouteDecision,
} from "../src/agent/model-router.ts";
import {
  executeRoutedTurnStream,
  prepareRoutedTurn,
} from "../src/agent/routed-turn.ts";
import { handleModelDetectionCommand } from "../src/cli/slash-handlers/model-detection.ts";
import type { SlashCommandContext } from "../src/cli/slash-handlers/types.ts";
import {
  deleteModelProfile,
  getModelProfile,
  listModelProfiles,
  mergeModelProfileL2,
  saveModelProfile,
} from "../src/config/model-profiles.ts";
import {
  getProbePngBase64,
  normalizeModelProfileKey,
  runModelProbe,
  type ModelProfile,
} from "../src/llm/model-probe.ts";
import type {
  LLMClient,
  Message,
  StreamChatOptions,
  StreamEvent,
} from "../src/llm/types.ts";
import { ToolRegistry } from "../src/tools/types.ts";

const tempDirs: string[] = [];

function makeTempProfilePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "forkagent-model-profile-"));
  tempDirs.push(dir);
  return join(dir, "model-profiles.json");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createCapableMockClient(): LLMClient {
  return {
    async listModels() {
      return [
        {
          id: "openrouter/anthropic/claude-sonnet-4",
          contextWindow: 200_000,
          reasoningLevels: ["none", "low", "medium", "high"],
          pricing: { inputPer1M: 3, outputPer1M: 15 },
        },
      ];
    },
    async *streamChat(opts: StreamChatOptions): AsyncGenerator<StreamEvent> {
      const lastUser = [...opts.messages].reverse().find((m) => m.role === "user");
      const content = lastUser?.content ?? "";
      const hasImage = Boolean(
        lastUser && lastUser.role === "user" && lastUser.images && lastUser.images.length > 0,
      );

      if (hasImage) {
        yield { type: "text_delta", text: "blue" };
        yield { type: "usage", usage: { promptTokens: 20, completionTokens: 2, totalTokens: 22 } };
        yield { type: "done", finishReason: "stop" };
        return;
      }

      if (opts.tools?.some((t) => t.name === "lookup_file_meta")) {
        yield {
          type: "tool_call_delta",
          index: 0,
          id: "tc_1",
          name: "lookup_file_meta",
          argumentsDelta: JSON.stringify({ path: "README.md", mode: "lines", limit: 20 }),
        };
        yield {
          type: "usage",
          usage: {
            promptTokens: 50,
            completionTokens: 15,
            totalTokens: 65,
            cachedInputTokens: 20,
          },
        };
        yield { type: "done", finishReason: "tool_calls" };
        return;
      }

      if (opts.tools?.some((t) => t.name === "read_metric")) {
        yield {
          type: "tool_call_delta",
          index: 0,
          id: "tc_p1",
          name: "read_metric",
          argumentsDelta: JSON.stringify({ service: "auth" }),
        };
        yield {
          type: "tool_call_delta",
          index: 1,
          id: "tc_p2",
          name: "read_metric",
          argumentsDelta: JSON.stringify({ service: "billing" }),
        };
        yield { type: "usage", usage: { promptTokens: 40, completionTokens: 20, totalTokens: 60 } };
        yield { type: "done", finishReason: "tool_calls" };
        return;
      }

      if (opts.tools?.some((t) => t.name === "edit_file")) {
        yield {
          type: "tool_call_delta",
          index: 0,
          id: "tc_edit",
          name: "edit_file",
          argumentsDelta: JSON.stringify({
            path: "src/client.ts",
            old_str: "  const timeout = 1000;",
            new_str: "  const timeout = 3000;",
          }),
        };
        yield { type: "usage", usage: { promptTokens: 60, completionTokens: 20, totalTokens: 80 } };
        yield { type: "done", finishReason: "tool_calls" };
        return;
      }

      if (opts.messages.some((m) => m.role === "tool")) {
        yield {
          type: "tool_call_delta",
          index: 0,
          id: "tc_retry",
          name: "read_file",
          argumentsDelta: JSON.stringify({ path: "src/app.ts" }),
        };
        yield { type: "usage", usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 } };
        yield { type: "done", finishReason: "tool_calls" };
        return;
      }

      if (content.includes("HTTP 401")) {
        yield { type: "text_delta", text: "401 表示未认证，403 表示已认证但无权限。" };
        yield { type: "usage", usage: { promptTokens: 40, completionTokens: 16, totalTokens: 56 } };
        yield { type: "done", finishReason: "stop" };
        return;
      }

      if (content.includes("git status")) {
        yield { type: "text_delta", text: '{"tier":"simple","readonly":true,"count":1}' };
        yield { type: "usage", usage: { promptTokens: 30, completionTokens: 12, totalTokens: 42 } };
        yield { type: "done", finishReason: "stop" };
        return;
      }

      // Reasoning probe
      if (opts.reasoningEffort !== "none") {
        yield { type: "reasoning_delta", text: "17 * 20 = 340, 17 * 3 = 51, total 391" };
      }
      yield { type: "text_delta", text: "391" };
      yield { type: "usage", usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 } };
      yield { type: "done", finishReason: "stop" };
    },
  };
}

function createWeakMockClient(): LLMClient {
  return {
    async listModels() {
      return [{ id: "local/tiny-7b", contextWindow: 16_384 }];
    },
    async *streamChat(opts: StreamChatOptions): AsyncGenerator<StreamEvent> {
      const lastUser = [...opts.messages].reverse().find((m) => m.role === "user");
      if (lastUser && lastUser.role === "user" && lastUser.images?.length) {
        throw new Error("400 Bad Request: model does not support image_url input");
      }
      if (opts.reasoningEffort) {
        throw new Error("400 Bad Request: unknown parameter reasoning_effort");
      }
      if (opts.tools?.some((t) => t.name === "lookup_file_meta")) {
        throw new Error("400 Bad Request: tools not supported for this model");
      }
      if (lastUser?.content.includes("HTTP 401")) {
        yield {
          type: "tool_call_delta",
          index: 0,
          id: "bad_call",
          name: "bash",
          argumentsDelta: '{"command":"ls"}',
        };
        yield { type: "done", finishReason: "tool_calls" };
        return;
      }
      yield { type: "text_delta", text: "Here is the answer: not valid json" };
      yield { type: "done", finishReason: "stop" };
    },
  };
}

describe("normalizeModelProfileKey & PNG probe asset", () => {
  it("normalizes model keys across providers and preserves ollama tags", () => {
    expect(normalizeModelProfileKey("anthropic/claude-sonnet-4")).toBe("claude-sonnet-4");
    expect(normalizeModelProfileKey("openrouter/anthropic/claude-sonnet-4")).toBe(
      "claude-sonnet-4",
    );
    expect(normalizeModelProfileKey("auto/claude-sonnet-4")).toBe("claude-sonnet-4");
    expect(normalizeModelProfileKey("Claude-Sonnet-4")).toBe("claude-sonnet-4");
    expect(normalizeModelProfileKey("ollama/qwen2.5-coder:7b")).toBe("qwen2.5-coder:7b");
  });

  it("generates a valid 32x32 PNG for vision probing", () => {
    const buf = Buffer.from(getProbePngBase64(), "base64");
    expect(buf.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(buf.subarray(12, 16).toString("ascii")).toBe("IHDR");
    expect(buf.readUInt32BE(16)).toBe(32);
    expect(buf.readUInt32BE(20)).toBe(32);
  });
});

describe("runModelProbe & profile persistence", () => {
  it("probes capable model in deep mode and persists cross-provider profile", async () => {
    const filePath = makeTempProfilePath();
    const { profile } = await runModelProbe({
      client: createCapableMockClient(),
      model: "openrouter/anthropic/claude-sonnet-4",
      mode: "deep",
    });

    expect(profile.key).toBe("claude-sonnet-4");
    expect(profile.depth).toBe("deep");
    expect(profile.l0.contextWindow).toBe(200_000);
    expect(profile.l1.toolCalling).toBe("native");
    expect(profile.l1.parallelTools).toBe(true);
    expect(profile.l1.supportsReasoning).toBe(true);
    expect(profile.l1.canDisableReasoning).toBe(true);
    expect(profile.l1.strictJson).toBe(true);
    expect(profile.l1.supportsVision).toBe(true);
    expect(profile.l1.returnsUsage).toBe(true);
    expect(profile.l1.supportsPromptCache).toBe(true);
    expect(profile.l2?.chatNoToolDiscipline).toBe(true);
    expect(profile.l2?.errorRecovery).toBe(true);
    expect(profile.l2?.editPrecision).toBe(true);

    saveModelProfile(profile, filePath);
    // 换任意前缀查同一模型均命中
    expect(getModelProfile("anthropic/claude-sonnet-4", filePath)?.key).toBe(
      "claude-sonnet-4",
    );
    expect(getModelProfile("claude-sonnet-4", filePath)?.l1.toolCalling).toBe("native");
    expect(listModelProfiles(filePath)).toHaveLength(1);
    expect(deleteModelProfile("auto/claude-sonnet-4", filePath)).toBe(true);
    expect(listModelProfiles(filePath)).toHaveLength(0);
  });

  it("detects weak/restricted model limitations accurately", async () => {
    const { profile } = await runModelProbe({
      client: createWeakMockClient(),
      model: "local/tiny-7b",
      mode: "deep",
    });

    expect(profile.key).toBe("tiny-7b");
    expect(profile.l0.contextWindow).toBe(16_384);
    expect(profile.l1.toolCalling).toBe("none");
    expect(profile.l1.parallelTools).toBe(false);
    expect(profile.l1.supportsReasoning).toBe(false);
    expect(profile.l1.reasoningParamRejected).toBe(true);
    expect(profile.l1.strictJson).toBe(false);
    expect(profile.l1.supportsVision).toBe(false);
    expect(profile.l2?.chatNoToolDiscipline).toBe(false);

    const tuning = resolveModelTuning(profile);
    expect(tuning.disableTools).toBe(true);
    expect(tuning.disableReasoningParam).toBe(true);
    expect(tuning.preferRulesOverFastClassifier).toBe(true);
    expect(tuning.blockImages).toBe(true);
    expect(tuning.compactThresholdOverride).toBe(0.65);
    expect(tuning.aggressiveNoTools).toBe(true);
  });

  it("merges supplemental L2 into existing L1 profile without losing L1 data", () => {
    const base: ModelProfile = {
      version: 1,
      key: "demo-model",
      lastModelId: "demo-model",
      probedAt: 1000,
      depth: "fast",
      l0: { contextWindow: 128_000 },
      l1: {
        toolCalling: "native",
        parallelTools: true,
        supportsReasoning: false,
        canDisableReasoning: true,
        reasoningParamRejected: false,
        strictJson: true,
        supportsVision: true,
        returnsUsage: true,
        supportsPromptCache: false,
      },
    };
    const l2Only: ModelProfile = {
      ...base,
      probedAt: 2000,
      depth: "deep",
      l1: {
        ...base.l1,
        toolCalling: "none",
      },
      l2: {
        chatNoToolDiscipline: true,
        errorRecovery: false,
        editPrecision: true,
      },
    };
    const merged = mergeModelProfileL2(base, l2Only);
    expect(merged.depth).toBe("deep");
    expect(merged.l1.toolCalling).toBe("native");
    expect(merged.l2?.errorRecovery).toBe(false);
  });
});

describe("model-adapter kernel wiring (router & routed-turn)", () => {
  const noToolsProfile: ModelProfile = {
    version: 1,
    key: "plain-chat",
    lastModelId: "plain-chat",
    probedAt: Date.now(),
    depth: "fast",
    l0: {},
    l1: {
      toolCalling: "none",
      parallelTools: false,
      supportsReasoning: false,
      canDisableReasoning: true,
      reasoningParamRejected: true,
      strictJson: false,
      supportsVision: false,
      returnsUsage: true,
      supportsPromptCache: false,
    },
  };

  it("disables tools and reasoning_effort in resolveRouteDecision when profile says unsupported", () => {
    const decision = resolveRouteDecision({
      classification: {
        tier: "complex",
        readonly: false,
        confidence: 1,
        source: "rule",
        reason: "test",
        durationMs: 0,
      },
      mainModel: "provider-a/plain-chat",
      fastModel: "provider-a/plain-chat",
      routing: DEFAULT_ROUTING_CONFIG,
      modelProfiles: { "plain-chat": noToolsProfile },
    });

    expect(decision.toolFilter).toBe("none");
    expect(decision.reasoningEffort).toBeUndefined();
  });

  it("picks lowest non-none reasoning level on fast lane when canDisableReasoning=false", () => {
    const lockedReasoner: ModelProfile = {
      ...noToolsProfile,
      key: "locked-r1",
      l0: { reasoningLevels: ["none", "low", "high"] },
      l1: {
        ...noToolsProfile.l1,
        toolCalling: "native",
        supportsReasoning: true,
        canDisableReasoning: false,
        reasoningParamRejected: false,
        strictJson: true,
      },
    };
    const cap = mergeCapabilityWithProfile(undefined, lockedReasoner);
    expect(cap?.reasoningLevels).toEqual(["low", "high"]);

    const decision = resolveRouteDecision({
      classification: {
        tier: "simple",
        readonly: true,
        confidence: 1,
        source: "rule",
        reason: "test",
        durationMs: 0,
      },
      mainModel: "locked-r1",
      fastModel: "locked-r1",
      routing: DEFAULT_ROUTING_CONFIG,
      modelProfiles: { "locked-r1": lockedReasoner },
    });
    expect(decision.reasoningEffort).toBe("low");
  });

  it("injects system prompt hints temporarily during executeRoutedTurnStream and restores after", async () => {
    const looseProfile: ModelProfile = {
      ...noToolsProfile,
      key: "loose-coder",
      l1: {
        ...noToolsProfile.l1,
        toolCalling: "loose",
        parallelTools: false,
        strictJson: true,
      },
    };

    let seenSystemPrompt = "";
    const mockClient: LLMClient = {
      async *streamChat(opts) {
        const sys = opts.messages.find((m) => m.role === "system");
        seenSystemPrompt = sys?.content ?? "";
        yield { type: "text_delta", text: "done" };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const tools = new ToolRegistry();
    const prepared = await prepareRoutedTurn({
      userQuery: "修改 src/a.ts",
      client: mockClient,
      mainModel: "loose-coder",
      fastModel: "loose-coder",
      routing: DEFAULT_ROUTING_CONFIG,
      tools,
      modelProfiles: { "loose-coder": looseProfile },
    });

    const messages: Message[] = [
      { role: "system", content: "BASE SYSTEM" },
      { role: "user", content: "修改 src/a.ts" },
    ];

    for await (const _ev of executeRoutedTurnStream({
      client: mockClient,
      prepared,
      mainModel: "loose-coder",
      fastModel: "loose-coder",
      routing: DEFAULT_ROUTING_CONFIG,
      messages,
      fullTools: tools,
      cwd: process.cwd(),
      modelProfiles: { "loose-coder": looseProfile },
    })) {
      // consume
    }

    expect(seenSystemPrompt).toContain("<model_runtime_hints>");
    expect(messages[0]?.content).toBe("BASE SYSTEM");
    expect(applyModelPromptHints(messages, []).length).toBe(messages.length);
  });
});

describe("/model-detection slash command handler", () => {
  function makeStubCtx(client: LLMClient, model = "openrouter/claude-sonnet-4"): SlashCommandContext {
    return {
      getClient: () => client,
      getModel: () => model,
      getFastModel: () => model,
      getCachedModels: () => [],
    } as unknown as SlashCommandContext;
  }

  it("probes on first run, asks confirmation on duplicate, and supports --force / show / list / reset", async () => {
    const profilesPath = makeTempProfilePath();
    let probeCalls = 0;
    const probeRunner: typeof runModelProbe = async (opts) => {
      probeCalls++;
      return runModelProbe({ ...opts, client: createCapableMockClient() });
    };

    const ctx = makeStubCtx(createCapableMockClient());

    // 1. 首次探测：不弹窗直接探测并保存
    await handleModelDetectionCommand(
      { cmd: "/model-detection", rest: [], arg: "" },
      ctx,
      { profilesPath, probeRunner },
    );
    expect(probeCalls).toBe(1);
    expect(getModelProfile("claude-sonnet-4", profilesPath)?.depth).toBe("fast");

    // 2. 重复探测且用户取消：不重复调探针
    let confirmCalled = 0;
    await handleModelDetectionCommand(
      { cmd: "/model-detection", rest: [], arg: "" },
      ctx,
      {
        profilesPath,
        probeRunner,
        confirmDuplicate: async () => {
          confirmCalled++;
          return "cancel";
        },
      },
    );
    expect(confirmCalled).toBe(1);
    expect(probeCalls).toBe(1);

    // 3. 已有 L1 时 --deep 选择仅补充 L2
    await handleModelDetectionCommand(
      { cmd: "/model-detection", rest: ["--deep"], arg: "--deep" },
      ctx,
      {
        profilesPath,
        probeRunner,
        confirmDuplicate: async ({ wantDeep }) => {
          expect(wantDeep).toBe(true);
          return "supplement-l2";
        },
      },
    );
    expect(probeCalls).toBe(2);
    expect(getModelProfile("claude-sonnet-4", profilesPath)?.depth).toBe("deep");
    expect(getModelProfile("claude-sonnet-4", profilesPath)?.l2?.editPrecision).toBe(true);

    // 4. --force 跳过确认直接覆盖
    await handleModelDetectionCommand(
      { cmd: "/model-detection", rest: ["--force"], arg: "--force" },
      ctx,
      {
        profilesPath,
        probeRunner,
        confirmDuplicate: async () => {
          throw new Error("should not confirm when --force is passed");
        },
      },
    );
    expect(probeCalls).toBe(3);

    // 5. show / list / reset
    await handleModelDetectionCommand(
      { cmd: "/model-detection", rest: ["show"], arg: "show" },
      ctx,
      { profilesPath },
    );
    await handleModelDetectionCommand(
      { cmd: "/model-detection", rest: ["list"], arg: "list" },
      ctx,
      { profilesPath },
    );
    await handleModelDetectionCommand(
      { cmd: "/model-detection", rest: ["reset"], arg: "reset" },
      ctx,
      { profilesPath },
    );
    expect(getModelProfile("claude-sonnet-4", profilesPath)).toBeUndefined();
  });

  it("refuses to persist a poisoned profile when all L1 probes fail (e.g. 401/network)", async () => {
    const profilesPath = makeTempProfilePath();
    const brokenClient: LLMClient = {
      async *streamChat() {
        throw new Error("401 Unauthorized: invalid api key");
      },
    };
    const ctx = makeStubCtx(brokenClient, "broken-model");
    await handleModelDetectionCommand(
      { cmd: "/model-detection", rest: [], arg: "" },
      ctx,
      { profilesPath },
    );
    expect(getModelProfile("broken-model", profilesPath)).toBeUndefined();
  });

  it("preserves readonly tools for file-anchored queries even when aggressiveNoTools=true", async () => {
    const overuseProfile: ModelProfile = {
      version: 1,
      key: "eager-fast",
      lastModelId: "eager-fast",
      probedAt: Date.now(),
      depth: "deep",
      l0: {},
      l1: {
        toolCalling: "native",
        parallelTools: true,
        supportsReasoning: false,
        canDisableReasoning: true,
        reasoningParamRejected: false,
        strictJson: true,
        supportsVision: false,
        returnsUsage: true,
        supportsPromptCache: false,
      },
      l2: {
        chatNoToolDiscipline: false,
        errorRecovery: true,
        editPrecision: true,
      },
    };
    const tools = new ToolRegistry();
    tools.register({
      definition: { name: "read", description: "read", parameters: { type: "object" } },
      readOnly: true,
      async execute() {
        return "ok";
      },
    });
    const mockClient = createCapableMockClient();

    // 带文件锚点：绝不能被 aggressiveNoTools 剥掉只读工具
    const fileAnchored = await prepareRoutedTurn({
      userQuery: "看看 src/config.ts",
      client: mockClient,
      mainModel: "eager-fast",
      fastModel: "eager-fast",
      routing: DEFAULT_ROUTING_CONFIG,
      tools,
      modelProfiles: { "eager-fast": overuseProfile },
    });
    expect(fileAnchored.decision.toolFilter).toBe("readonly");
    expect(fileAnchored.turnTools.list().length).toBe(1);

    // 纯概念短问（无文件锚点）：命中 aggressiveNoTools，直接无工具秒答
    const conceptual = await prepareRoutedTurn({
      userQuery: "TCP 为什么三次握手？",
      client: mockClient,
      mainModel: "eager-fast",
      fastModel: "eager-fast",
      routing: DEFAULT_ROUTING_CONFIG,
      tools,
      modelProfiles: { "eager-fast": overuseProfile },
    });
    expect(conceptual.decision.toolFilter).toBe("none");
    expect(conceptual.turnTools.list().length).toBe(0);
  });

  it("accepts valid JSON wrapped in markdown code fences during strictJson probe", async () => {
    const fencedClient: LLMClient = {
      async *streamChat(opts) {
        const lastUser = [...opts.messages].reverse().find((m) => m.role === "user");
        if (lastUser?.content.includes("git status")) {
          yield {
            type: "text_delta",
            text: '```json\n{"tier":"simple","readonly":true,"count":1}\n```',
          };
          yield { type: "done", finishReason: "stop" };
          return;
        }
        yield { type: "text_delta", text: "ok" };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const { profile } = await runModelProbe({
      client: fencedClient,
      model: "fenced-json-model",
      mode: "fast",
    });
    expect(profile.l1.strictJson).toBe(true);
  });
});
