import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compactHistoryWithFastModel,
  splitForCompaction,
} from "../src/agent/compactor.ts";
import {
  analyzeContextBudget,
  estimateTokens,
  estimateToolsSchemaTokens,
  renderBudgetBar,
  spillLargeToolOutput,
} from "../src/agent/context.ts";
import type {
  LLMClient,
  Message,
  StreamChatOptions,
  StreamEvent,
} from "../src/llm/types.ts";
import { SessionTree } from "../src/session/tree.ts";

class MockCompactorLLM implements LLMClient {
  async *streamChat(_options: StreamChatOptions): AsyncGenerator<StreamEvent> {
    yield {
      type: "text_delta",
      text: "1. **已完成**：排查 CPU 为 Apple M4 Pro。\n2. **文件**：src/config.ts。\n3. **约束**：中文提交。\n4. **下一步**：继续实现 Stage 4。",
    };
    yield { type: "done", finishReason: "stop" };
  }
}

describe("Stage 4: 上下文工程与无损 Compaction", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "forkagent-stage4-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("estimateTokens 与 analyzeContextBudget 正确拆解 System/对话/工具输出预算", () => {
    expect(estimateTokens("hello world")).toBeGreaterThan(0);
    expect(estimateTokens("从零实现一个Agent")).toBeGreaterThan(5);

    const budget = analyzeContextBudget([
      { role: "system", content: "You are ForkAgent." },
      { role: "user", content: "读取 package.json" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "read", arguments: '{"path":"package.json"}' }],
      },
      { role: "tool", toolCallId: "c1", name: "read", content: '{"name":"fork-agent"}' },
    ]);

    expect(budget.systemTokens).toBeGreaterThan(0);
    expect(budget.conversationTokens).toBeGreaterThan(0);
    expect(budget.toolOutputTokens).toBeGreaterThan(0);
    expect(budget.toolSchemaTokens).toBe(0);
    expect(budget.totalTokens).toBe(
      budget.systemTokens + budget.conversationTokens + budget.toolOutputTokens,
    );
    expect(renderBudgetBar(50, 100, 10)).toBe("[█████░░░░░] 50%");

    // 传入工具定义时，准确拆解内置/插件工具与各 MCP Server 的 Tool Schema 占用
    const defs = [
      {
        name: "read",
        description: "读取本地文件内容",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
      {
        name: "mcp_math_add",
        description: "[MCP:math] 计算两数之和",
        parameters: {
          type: "object",
          properties: { a: { type: "number" }, b: { type: "number" } },
        },
      },
    ];
    const toolBreakdown = estimateToolsSchemaTokens(defs);
    expect(toolBreakdown.totalCount).toBe(2);
    expect(toolBreakdown.builtinCount).toBe(1);
    expect(toolBreakdown.mcpCount).toBe(1);
    expect(toolBreakdown.byMcpServer.math?.count).toBe(1);
    expect(toolBreakdown.byMcpServer.math?.tokens).toBeGreaterThan(0);

    const budgetWithTools = analyzeContextBudget(
      [{ role: "system", content: "You are ForkAgent." }],
      defs,
    );
    expect(budgetWithTools.toolSchemaTokens).toBe(toolBreakdown.totalTokens);
    expect(budgetWithTools.totalTokens).toBe(
      budgetWithTools.systemTokens + toolBreakdown.totalTokens,
    );
  });

  test("spillLargeToolOutput 将超大输出落盘并在截断提示中附带文件路径", async () => {
    const huge = "LINE\n".repeat(500); // 2500 chars
    const spillDir = join(workDir, "tool-outputs");
    const { output, spilledPath } = spillLargeToolOutput(huge, {
      spillDir,
      toolName: "bash",
      maxInlineChars: 300,
    });

    expect(spilledPath).toBeDefined();
    expect(existsSync(spilledPath!)).toBe(true);
    expect(await Bun.file(spilledPath!).text()).toBe(huge);
    expect(output).toContain(spilledPath!);
    expect(output.length).toBeLessThan(huge.length);
  });

  test("splitForCompaction 绝不劈断 assistant(toolCalls) + tool 工具调用组", () => {
    const history: Message[] = [
      { role: "user", content: "第1问" },
      { role: "assistant", content: "第1答" },
      { role: "user", content: "第2问" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "bash", arguments: '{"command":"ls"}' }],
      },
      { role: "tool", toolCallId: "c1", name: "bash", content: "src/\ntests/" },
      { role: "assistant", content: "目录有 src 和 tests" },
    ];

    // keepRecent=2 原本会落在 index 4（孤立的 role:"tool"），算法必须自动回退到 index 2（user）
    const split = splitForCompaction(history, 2);
    expect(split.toCompact).toHaveLength(2);
    expect(split.toKeep[0]?.role).toBe("user");
    expect(split.toKeep[0]?.content).toBe("第2问");
    expect(split.toKeep).toHaveLength(4);
  });

  test("splitForCompaction 支持超长单轮工具链在安全 assistant 边界压缩（不再因仅 1 条 user 放弃压缩）", () => {
    const history: Message[] = [
      { role: "user", content: "重构整个模块并跑测试" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read", arguments: "{}" }] },
      { role: "tool", toolCallId: "c1", name: "read", content: "file1" },
      { role: "assistant", content: "", toolCalls: [{ id: "c2", name: "read", arguments: "{}" }] },
      { role: "tool", toolCallId: "c2", name: "read", content: "file2" },
      { role: "assistant", content: "", toolCalls: [{ id: "c3", name: "edit", arguments: "{}" }] },
      { role: "tool", toolCallId: "c3", name: "edit", content: "ok" },
      { role: "assistant", content: "", toolCalls: [{ id: "c4", name: "bash", arguments: "{}" }] },
      { role: "tool", toolCallId: "c4", name: "bash", content: "pass" },
    ];

    // keepRecent=3 落在 index 6（role: "tool"），应回退到 index 5（assistant c3），绝不劈断 c3+tool 且成功压缩前 5 条
    const split = splitForCompaction(history, 3);
    expect(split.toCompact).toHaveLength(5);
    expect(split.toKeep).toHaveLength(4);
    expect(split.toKeep[0]?.role).toBe("assistant");
    expect(split.toKeep[0]?.toolCalls?.[0]?.id).toBe("c3");
    expect(split.toKeep[1]?.role).toBe("tool");
  });

  test("SessionTree 无损 Compaction：压缩后上下文瘦身、重启可还原、且 /checkout 可无损回到压缩前", async () => {
    const tree = SessionTree.create(join(workDir, "sessions"), workDir);
    tree.appendMessage({ role: "user", content: "早期问题 A" });
    tree.appendMessage({ role: "assistant", content: "早期回答 A" });
    tree.appendMessage({ role: "user", content: "早期问题 B" });
    const beforeCompactHead = tree.appendMessage({
      role: "assistant",
      content: "早期回答 B",
    });
    tree.appendMessage({ role: "user", content: "近期问题 C" });
    const latestBeforeCompact = tree.appendMessage({
      role: "assistant",
      content: "近期回答 C",
    });

    const history = tree
      .getActiveMessages("SYS")
      .filter((m) => m.role !== "system");
    const compacted = await compactHistoryWithFastModel({
      client: new MockCompactorLLM(),
      fastModel: "mock-fast",
      historyMessages: history,
      keepRecentMessages: 2,
    });

    expect(compacted.compactedCount).toBe(4);
    expect(compacted.keptMessages).toHaveLength(2);

    const compNode = tree.appendCompaction({
      summary: compacted.summary,
      compactedCount: compacted.compactedCount,
      keptMessages: compacted.keptMessages,
    });

    // 压缩后继续发新消息
    tree.appendMessage({ role: "user", content: "压缩后的新问题 D" });

    // 从磁盘重新加载验证持久化
    const reloaded = SessionTree.load(tree.filePath);
    const active = reloaded.getActiveMessages("SYS");
    // system + compaction boundary + 2 kept + 1 new user = 5
    expect(active).toHaveLength(5);
    expect(active[1]?.content).toContain("<context_compaction");
    expect(active[1]?.content).toContain("Apple M4 Pro");
    expect(active[2]?.content).toBe("近期问题 C");
    expect(active[4]?.content).toBe("压缩后的新问题 D");

    // 无损验证：/checkout 回到压缩前的节点，完整 6 条原始历史丝毫未损！
    reloaded.checkout(latestBeforeCompact.id);
    const restored = reloaded.getActiveMessages("SYS");
    expect(restored).toHaveLength(7); // system + 6 original msgs
    expect(restored[1]?.content).toBe("早期问题 A");

    // 树形渲染包含压缩节点标记
    expect(reloaded.renderTree()).toContain(`[${compNode.id}]`);
    expect(reloaded.renderTree()).toContain("compaction");
    expect(beforeCompactHead.id).toBeTruthy();
  });
});
