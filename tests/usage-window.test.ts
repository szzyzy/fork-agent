import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentTurn } from "../src/cli/repl.ts";
import {
  maybeAutoCompact,
  resolveContextWindowInfo,
} from "../src/agent/session-runtime.ts";
import {
  loadModelContextCache,
  saveModelContextCache,
} from "../src/config/preferences.ts";
import { SessionTree } from "../src/session/tree.ts";
import type {
  LLMClient,
  StreamChatOptions,
  StreamEvent,
} from "../src/llm/types.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";

/**
 * Mock LLM：两步 Tool Loop。
 * 第 1 步窗口 30k（含工具 schema），第 2 步窗口 32k（历史又长了一点）。
 * 若底栏按「跨步累加」会显示 62k（虚高），正确语义应是最近一步 32k。
 */
class MockUsageLLM implements LLMClient {
  private step = 0;

  async *streamChat(_options: StreamChatOptions): AsyncGenerator<StreamEvent> {
    this.step++;
    if (this.step === 1) {
      yield {
        type: "tool_call_delta",
        index: 0,
        id: "call_write_1",
        name: "write",
        argumentsDelta: '{"path":"a.txt","content":"hi"}',
      };
      yield { type: "done", finishReason: "tool_calls" };
      yield {
        type: "usage",
        usage: { promptTokens: 29_000, completionTokens: 1_000, totalTokens: 30_000 },
      };
      return;
    }
    yield { type: "text_delta", text: "完成" };
    yield { type: "done", finishReason: "stop" };
    yield {
      type: "usage",
      usage: { promptTokens: 31_000, completionTokens: 1_000, totalTokens: 32_000 },
    };
  }
}

describe("runAgentTurn onUsageUpdate 窗口占用语义", () => {
  test("每步回传最近一步真实窗口占用（prompt+completion），而非跨步累加", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "fa-usage-"));
    const updates: number[] = [];
    const stepPairs: Array<[number, number]> = [];
    let summary: Awaited<ReturnType<typeof runAgentTurn>>;
    try {
      summary = await runAgentTurn({
        client: new MockUsageLLM(),
        model: "mock",
        messages: [
          { role: "system", content: "SYS" },
          { role: "user", content: "写入文件" },
        ],
        tools: createBuiltinRegistry(),
        cwd: workDir,
        maxSteps: 5,
        onUsageUpdate: (windowTokens, usage) => {
          updates.push(windowTokens);
          if (usage) {
            stepPairs.push([usage.promptTokens, usage.completionTokens]);
          }
        },
      });
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }

    // 语义修正：回传的是每步真实窗口值，绝不累加（累加则会错出 62k）
    expect(updates).toEqual([30_000, 32_000]);
    expect(stepPairs).toEqual([
      [29_000, 1_000],
      [31_000, 1_000],
    ]);
    expect(summary.lastWindowTokens).toBe(32_000);
    expect(summary.lastPromptTokens).toBe(31_000);
    expect(summary.lastCompletionTokens).toBe(1_000);
    // 累计计费口径仍为跨步总和
    expect(summary.promptTokens).toBe(60_000);
    expect(summary.completionTokens).toBe(2_000);
  });
});

describe("SessionTree windowTokens 持久化与分支/压缩还原", () => {
  test("resume / checkout / fork 还原真实 windowTokens，/clear 与 /compact 归零回退估算", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fa-tree-win-"));
    try {
      const tree = SessionTree.create(dir, dir, "window-test");
      expect(tree.getHeadWindowTokens()).toBe(0);

      tree.appendMessage({ role: "user", content: "第一轮" });
      const a1 = tree.appendMessage(
        { role: "assistant", content: "回复1" },
        { windowTokens: 12_345 },
      );
      expect(tree.getHeadWindowTokens()).toBe(12_345);

      tree.appendMessage({ role: "user", content: "第二轮" });
      const a2 = tree.appendMessage(
        { role: "assistant", content: "回复2" },
        { windowTokens: 28_900 },
      );
      expect(tree.getHeadWindowTokens()).toBe(28_900);

      // 模拟退出后 -s / /resume 重新加载 JSONL
      const reloaded = SessionTree.load(tree.filePath);
      expect(reloaded.headId).toBe(a2.id);
      expect(reloaded.getHeadWindowTokens()).toBe(28_900);

      // 模拟 /checkout 回到第一轮节点 -> 精确还原当时窗口占用
      reloaded.checkout(a1.id);
      expect(reloaded.getHeadWindowTokens()).toBe(12_345);

      // 模拟 /fork 从第二轮节点分叉 -> 还原第二轮窗口占用
      reloaded.fork(a2.id, "branch-2");
      expect(reloaded.getHeadWindowTokens()).toBe(28_900);

      // 模拟 /compact 压缩节点 -> 返回 0，触发本地重新估算压缩后窗口
      reloaded.appendCompaction({
        summary: "摘要",
        compactedCount: 2,
        keptMessages: [{ role: "user", content: "保留" }],
      });
      expect(reloaded.getHeadWindowTokens()).toBe(0);

      // 模拟 /clear 回到 root -> 返回 0
      reloaded.checkout(a2.id);
      expect(reloaded.getHeadWindowTokens()).toBe(28_900);
      reloaded.checkout("root");
      expect(reloaded.getHeadWindowTokens()).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("session-runtime 统一窗口口径与自动压缩 & modelContextCache", () => {
  test("resolveContextWindowInfo 优先 API 实测，回退含 toolDefinitions 估算；maybeAutoCompact 按实测触发", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fa-rt-win-"));
    try {
      const tree = SessionTree.create(dir, dir, "rt-test");
      const tools = createBuiltinRegistry().list().map((t) => t.definition);

      // 初始无实测值 -> 回退含 toolDefinitions 的本地估算
      const est = resolveContextWindowInfo({
        session: tree,
        systemPrompt: "SYS",
        toolDefinitions: tools,
        lastReportedWindowTokens: 0,
      });
      expect(est.source).toBe("estimate");
      expect(est.tokens).toBeGreaterThan(500);

      // 写入多轮消息并在最后一条记录真实 windowTokens = 90_000
      for (let i = 1; i <= 5; i++) {
        tree.appendMessage({ role: "user", content: `第 ${i} 轮问题` });
        tree.appendMessage(
          { role: "assistant", content: `第 ${i} 轮回答` },
          i === 5 ? { windowTokens: 90_000 } : undefined,
        );
      }

      const apiInfo = resolveContextWindowInfo({
        session: tree,
        systemPrompt: "SYS",
        toolDefinitions: tools,
        lastReportedWindowTokens: 0,
      });
      expect(apiInfo).toEqual({ tokens: 90_000, source: "api" });

      // 即使本地估算远小于 75_000，按 API 实测 90_000 >= 75_000 仍应触发自动压缩
      const compactLLM: LLMClient = {
        async *streamChat() {
          yield { type: "text_delta", text: "### 压缩摘要\n- 保留核心结论" };
          yield { type: "done", finishReason: "stop" };
        },
      };
      const res = await maybeAutoCompact({
        session: tree,
        client: compactLLM,
        fastModel: "mock-fast",
        systemPrompt: "SYS",
        toolDefinitions: tools,
        lastReportedWindowTokens: 90_000,
        maxTokens: 100_000,
        compactThreshold: 0.75,
        keepRecentMessages: 4,
      });
      expect(res.compacted).toBe(true);
      // 压缩后 HEAD 为 compaction 节点，getHeadWindowTokens 归零
      expect(tree.getHeadWindowTokens()).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("saveModelContextCache / loadModelContextCache 持久化有效 contextWindow 并忽略无效值", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fa-mcache-"));
    const cacheFile = join(dir, "model-context-cache.json");
    try {
      expect(loadModelContextCache(cacheFile)).toEqual({});
      saveModelContextCache(
        [
          { id: "auto/glm-5.4", contextWindow: 1_000_000 },
          { id: "tiny/invalid", contextWindow: 500 },
          { id: "no-window" },
        ],
        cacheFile,
      );
      expect(loadModelContextCache(cacheFile)).toEqual({
        "auto/glm-5.4": 1_000_000,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
