import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdaptiveLearner } from "../src/agent/adaptive-learner.ts";
import {
  computeToolSetSignature,
  PromptCacheManager,
  PromptCacheObservingLLMClient,
  TTL_MS,
  type PromptCacheRouteDescriptor,
} from "../src/llm/prompt-cache.ts";
import type { LLMClient, Message, StreamChatOptions, StreamEvent, ToolDefinition } from "../src/llm/types.ts";
import { MemoryStore } from "../src/memory/store.ts";
import {
  computeHalfLifeDecay,
  computeTermOverlapScore,
  computeTextSimilarity,
  extractNumericTokens,
  extractTextTerms,
  jaccardSimilarity,
} from "../src/text/search-primitives.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";
import { indexFileContent } from "../src/tools/code-index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("P0 算法升级回归测试", () => {
  test("text/search-primitives: 中英文 bigram 分词、相似度、数字指纹与半衰期衰减", () => {
    const terms = extractTextTerms("帮我优化一下数据库查询性能 SQL");
    expect(terms).toContain("sql");
    expect(terms).toContain("数据");
    expect(terms).toContain("据库");
    expect(terms).toContain("查询");
    expect(terms).not.toContain("帮我");
    expect(terms).not.toContain("一下");

    expect(
      computeTextSimilarity(
        "所有 git commit 必须使用中文提交",
        "所有 git commit 必须使用中文提交！",
      ),
    ).toBe(1);
    expect(
      computeTextSimilarity(
        "本地与 Gitee 是 SHA-1，GitHub 是 SHA-256",
        "本地和 Gitee 为 SHA-1，GitHub 为 SHA-256",
      ),
    ).toBeGreaterThanOrEqual(0.6);
    expect(extractNumericTokens("阈值 80% 升级到 v2.1")).toEqual(["2.1", "80%"]);
    expect(jaccardSimilarity(["a", "b", "c"], ["b", "c", "d"])).toBeCloseTo(0.5, 4);
    expect(computeTermOverlapScore(["数据", "查询", "缓存"], "数据库查询优化")).toBeGreaterThan(0.7);

    const now = Date.now();
    expect(computeHalfLifeDecay(now - 14 * 24 * 3600 * 1000, now, 14)).toBeCloseTo(0.5, 3);
  });

  test("MemoryStore: 中文 FTS5 trigram 召回排序、近重复合并（数字不同不误合并）与旧库平滑迁移", () => {
    const dir = makeTempDir("forkagent-mem-p0-");
    const projectDb = join(dir, "project.db");
    const globalDb = join(dir, "global.db");

    // 1. 构造旧版 unicode61 库，验证打开时自动平滑无损升级到 trigram
    const legacy = new Database(projectDb);
    legacy.exec(`
      CREATE TABLE memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category TEXT NOT NULL DEFAULT 'fact',
        content TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE memories_fts USING fts5(content, tags, content='memories', content_rowid='id', tokenize='unicode61');
      INSERT INTO memories (category, content, tags, pinned, created_at, updated_at)
      VALUES ('decision', '数据库查询慢时优先检查复合索引与执行计划', '["db","sql"]', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    legacy.close();

    const store = new MemoryStore({ cwd: dir, projectDbPath: projectDb, globalDbPath: globalDb });
    store.write({
      scope: "project",
      category: "fact",
      content: "数据库备份默认保留最近 7 天",
      tags: ["db"],
    });
    store.write({
      scope: "project",
      category: "fact",
      content: "数据库备份默认保留最近 30 天",
      tags: ["db"],
    });

    // 数字指纹不同（7 vs 30），绝不能误合并为同一条，且两条备份记忆应排在最前
    const backupHits = store.search("数据库备份", { scope: "project" });
    expect(backupHits.filter((h) => h.content.includes("数据库备份")).length).toBe(2);
    expect(backupHits[0]?.content).toContain("数据库备份");
    expect(backupHits[1]?.content).toContain("数据库备份");

    // 标点/微调措辞的近重复记忆自动合并去重并合并标签
    const w1 = store.write({
      scope: "project",
      category: "decision",
      content: "前端构建产物必须通过 bun build 验证单文件打包",
      tags: ["build"],
    });
    const w2 = store.write({
      scope: "project",
      category: "decision",
      content: "前端构建产物必须通过 bun build 验证单文件打包！",
      tags: ["release"],
    });
    expect(w1.deduped).toBe(false);
    expect(w2.deduped).toBe(true);
    expect(w2.item.id).toBe(w1.item.id);
    expect(w2.item.tags).toEqual(["build", "release"]);

    // 中文长句检索：覆盖更多查询词元的记忆排在最前
    const zhHits = store.search("复合索引执行计划", { scope: "project" });
    expect(zhHits[0]?.content).toContain("复合索引与执行计划");
    store.close();
  });

  test("code-index: 跨行模板字符串（含花括号与 ${} 插值）与参数默认对象精确提取符号及引用", async () => {
    const code = [
      "export function buildPrompt(name: string, opts = { verbose: true }) {",
      "  const tpl = `",
      "    function fakeInsideTemplate() {",
      "      if (true) { return `${opts.verbose ? { a: 1 }.a : 0}`; }",
      "    }",
      "    // targetHelper() inside template should not count",
      "  `;",
      "  return tpl + targetHelper(name);",
      "}",
      "",
      "export function targetHelper(v: string) {",
      "  return v.trim();",
      "}",
    ].join("\n");

    const indexed = indexFileContent("src/demo.ts", code);
    expect(indexed.symbols.map((s) => s.qualifiedName)).toEqual([
      "buildPrompt",
      "targetHelper",
    ]);
    const bp = indexed.symbols.find((s) => s.name === "buildPrompt")!;
    expect(bp.startLine).toBe(1);
    expect(bp.endLine).toBe(9);
    const th = indexed.symbols.find((s) => s.name === "targetHelper")!;
    expect(th.startLine).toBe(11);
    expect(th.endLine).toBe(13);

    const dir = makeTempDir("forkagent-codeidx-p0-");
    writeFileSync(join(dir, "demo.ts"), code, "utf-8");
    const tools = createBuiltinRegistry();
    const refs = await tools.execute(
      "find_references",
      JSON.stringify({ symbol: "targetHelper" }),
      { cwd: dir },
    );
    expect(refs.isError).toBe(false);
    expect(refs.output).toContain("demo.ts:8 (in buildPrompt)");
    expect(refs.output).not.toContain("demo.ts:6");
  });

  test("PromptCacheManager: 单次抖动 miss 不污染 TTL 画像，连续确认后平滑收紧，工具参数变更重置热态", async () => {
    let now = 50_000_000;
    let nextCached = 6000;
    const client: LLMClient = {
      async *streamChat(_opts: StreamChatOptions): AsyncGenerator<StreamEvent> {
        yield { type: "text_delta", text: "ok" };
        yield {
          type: "usage",
          usage: {
            promptTokens: 8000,
            completionTokens: 1,
            totalTokens: 8001,
            cachedInputTokens: nextCached,
            cacheCreationInputTokens: 0,
          },
        };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const resolveRoute = (model: string): PromptCacheRouteDescriptor => ({
      routeKey: `ds|openai|https://api.deepseek.com|${model}`,
      provider: "deepseek",
      api: "openai",
      baseUrl: "https://api.deepseek.com",
      model,
    });
    const mgr = new PromptCacheManager({
      config: { ttl: "auto", keepalive: false },
      humanPaced: true,
      resolveRoute,
      nowFn: () => now,
    });
    const observed = new PromptCacheObservingLLMClient(client, mgr);
    const msgs: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "u1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "u2" },
    ];
    const toolV1: ToolDefinition = {
      name: "read",
      description: "read file",
      parameters: { type: "object", properties: { path: { type: "string" } } },
    };
    const toolV2: ToolDefinition = {
      name: "read",
      description: "read file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, limit: { type: "number" } },
      },
    };
    expect(computeToolSetSignature([toolV1])).not.toBe(computeToolSetSignature([toolV2]));

    const runOnce = async (tools: ToolDefinition[]) => {
      for await (const _ of observed.streamChat({ model: "deepseek-chat", messages: msgs, tools })) {
        // drain
      }
    };

    // 1. 首次建立热态（15m 默认）
    await runOnce([toolV1]);
    expect(mgr.getSnapshot().state).toBe("warm");

    // 2. 单次偶发提前 miss（4m）后紧接着命中（2m）-> 抗噪计数清零，画像不被污染
    now += 4 * 60 * 1000;
    nextCached = 0;
    await runOnce([toolV1]);
    expect(mgr.getSnapshot().calibrated).toBe(false);
    expect(mgr.getSnapshot().effectiveTtlMs).toBe(TTL_MS["15m"]);

    now += 2 * 60 * 1000;
    nextCached = 6000;
    await runOnce([toolV1]);
    // 第 1 次 miss 未刷新 lastTouchedAt，本次命中实测跨越了 6m（4m + 2m）
    expect(mgr.getSnapshot().effectiveTtlMs).toBe(6 * 60 * 1000);

    // 3. 工具参数 Schema 变化（同名工具新增 limit 参数）应自动重置热态
    mgr.onMainRequestStart("deepseek-chat", false, [toolV2]);
    expect(mgr.getSnapshot().guaranteedUntil).toBeNull();
    mgr.dispose();
  });

  test("AdaptiveLearner: 路由偏置支持相似查询泛化命中，且外部工具错误不误锁慢车道", () => {
    const dir = makeTempDir("forkagent-adaptive-p0-");
    const learner = new AdaptiveLearner(join(dir, "adaptive.json"));

    // 慢车道 2 次 0 工具短答
    learner.recordRouteOutcome("解释一下微前端架构隔离原理", "slow", {
      toolCalls: 0,
      hadToolError: false,
      outputChars: 220,
    });
    learner.recordRouteOutcome("解释一下微前端架构隔离原理", "slow", {
      toolCalls: 0,
      hadToolError: false,
      outputChars: 180,
    });

    // 换个措辞的相似中文查询也能泛化命中 fast 偏置
    expect(learner.getRouteBias("聊聊微前端架构隔离原理和优缺点")).toBe("fast");

    // 快车道遭遇外部错误（如网络抖动/文件不存在）不应误判为欠拟合锁死慢车道
    learner.recordRouteOutcome("解释一下微前端架构隔离原理", "fast", {
      toolCalls: 1,
      hadToolError: true,
      toolErrorKind: "external",
      outputChars: 80,
    });
    expect(learner.getRouteBias("解释一下微前端架构隔离原理")).toBe("fast");

    // 快车道触发真实升档（escalated=true）则立刻纠偏回慢车道
    learner.recordRouteOutcome("解释一下微前端架构隔离原理", "fast", {
      toolCalls: 0,
      hadToolError: false,
      escalated: true,
      outputChars: 90,
    });
    expect(learner.getRouteBias("解释一下微前端架构隔离原理")).toBe("slow");
  });
});
