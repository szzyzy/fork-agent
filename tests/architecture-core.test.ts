import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProjectDataDir } from "../src/paths.ts";
import { runContextPipeline } from "../src/agent/context-pipeline.ts";
import { HookManager } from "../src/agent/hooks.ts";
import { createHeadlessInteractionPort } from "../src/agent/interaction.ts";
import { AgentRuntime } from "../src/agent/runtime.ts";
import { summarizeTrace, TraceRecorder } from "../src/agent/trace.ts";
import { loadConfig } from "../src/config.ts";
import type { LLMClient, Message, StreamEvent } from "../src/llm/types.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { RpcEngine } from "../src/rpc/engine.ts";
import { SessionTree } from "../src/session/tree.ts";
import { createBuiltinRegistry, editTool, writeTool } from "../src/tools/builtin.ts";
import { runQuickSyntaxCheck } from "../src/tools/diagnostics.ts";
import {
  parseBingSearchHtml,
  parseDuckDuckGoHtml,
} from "../src/tools/web-search.ts";

describe("架构核心：InteractionPort / ContextPipeline / TraceRecorder / AgentRuntime", () => {
  test("InteractionPort headless 适配器永不阻塞并按默认策略返回", async () => {
    const logs: string[] = [];
    const port = createHeadlessInteractionPort({
      defaultConfirm: true,
      onNotify: (lvl, msg) => logs.push(`${lvl}:${msg}`),
    });
    expect(port.mode).toBe("headless");
    const choice = await port.choose({
      question: "选哪个？",
      options: [{ label: "A" }, { label: "B" }],
      defaultIndex: 1,
    });
    expect(choice).toEqual({ cancelled: false, selected: ["B"] });
    expect(await port.confirm({ title: "继续？" })).toBe(true);
    expect(await port.confirm({ title: "危险", defaultValue: false })).toBe(false);
    port.notify?.("info", "ok");
    expect(logs).toEqual(["info:ok"]);
  });

  test("ContextPipeline 自动折叠同文件旧版 read、保留不同行段、保护 System Prompt Cache 前缀", () => {
    const bigBodyA = "const a = 1;\n".repeat(80);
    const bigBodyB = "const b = 2;\n".repeat(80);
    const messages: Message[] = [
      { role: "system", content: "STATIC_SYSTEM_PROMPT" },
      { role: "user", content: "看看 repl.ts" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "c1", name: "read", arguments: '{"path":"src/cli/repl.ts","offset":1,"limit":50}' },
          { id: "c2", name: "read", arguments: '{"path":"src/cli/repl.ts","offset":51,"limit":50}' },
        ],
      },
      { role: "tool", toolCallId: "c1", name: "read", content: bigBodyA },
      { role: "tool", toolCallId: "c2", name: "read", content: bigBodyB },
      { role: "user", content: "再读一次前 50 行" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "c3", name: "read", arguments: '{"path":"src/cli/repl.ts","offset":1,"limit":50}' },
        ],
      },
      { role: "tool", toolCallId: "c3", name: "read", content: bigBodyA },
      { role: "user", content: "总结" },
    ];

    const res = runContextPipeline({
      messages,
      foldDuplicateReads: true,
      injectedSkillsText: "<skill>demo</skill>",
    });

    // System Prompt 静态前缀原样保持不变
    expect(res.messages[0]).toEqual({ role: "system", content: "STATIC_SYSTEM_PROMPT" });
    // c1 被 c3（同范围）覆盖折叠；c2（不同行段）原样保留
    expect(res.foldedReadCount).toBe(1);
    expect(res.savedTokens).toBeGreaterThan(150);
    expect(res.messages[3]!.content).toContain("已折叠旧版 read");
    expect(res.messages[4]!.content).toBe(bigBodyB);
    expect(res.messages[7]!.content).toBe(bigBodyA);
    // 动态技能后置到末尾 user 消息
    expect(res.messages[8]!.content).toContain("<skill>demo</skill>");
    // Top 文件归因
    expect(res.topReadFiles[0]?.path).toBe("src/cli/repl.ts");
    expect(res.topReadFiles[0]?.foldedReads).toBe(1);
  });

  test("TraceRecorder 落盘结构化 JSONL 且 summarizeTrace 准确汇总", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fa-trace-"));
    try {
      const tracer = new TraceRecorder("sess-1", dir);
      tracer.startTurn({ model: "mock", pattern: "react", foldedReadCount: 2, savedTokens: 900 });
      tracer.recordEvent({ type: "step_start", step: 1 });
      tracer.recordEvent({ type: "text_delta", text: "hi" });
      tracer.recordEvent({
        type: "tool_call_end",
        call: { id: "1", name: "read", arguments: "{}" },
        result: { output: "content", isError: false },
        durationMs: 42,
      });
      tracer.recordEvent({
        type: "usage",
        usage: { promptTokens: 5000, completionTokens: 200, totalTokens: 5200 },
      });
      tracer.recordEvent({
        type: "done",
        steps: 1,
        finishReason: "stop",
        hitMaxSteps: false,
      });

      expect(existsSync(tracer.filePath)).toBe(true);
      const sum = summarizeTrace(tracer.filePath);
      expect(sum.turns).toBe(1);
      expect(sum.totalSteps).toBe(1);
      expect(sum.totalToolCalls).toBe(1);
      expect(sum.toolErrors).toBe(0);
      expect(sum.maxWindowTokens).toBe(5200);
      expect(sum.slowestTool).toEqual({ name: "read", durationMs: 42 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("AgentRuntime 驱动 RpcEngine：落盘 windowTokens、生成 Trace 且 getInfo 口径一致", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fa-runtime-rpc-"));
    const sessionsDir = join(dir, "sessions");
    try {
      const mockClient: LLMClient = {
        async *streamChat(): AsyncGenerator<StreamEvent> {
          yield { type: "text_delta", text: "收到" };
          yield { type: "done", finishReason: "stop" };
          yield {
            type: "usage",
            usage: { promptTokens: 12_000, completionTokens: 345, totalTokens: 12_345 },
          };
        },
      };
      const config = { ...loadConfig({ cwd: process.cwd() }), cwd: dir };
      const tools = createBuiltinRegistry();
      const hooks = new HookManager();
      const plugins = new PluginKernel({ cwd: dir, tools, hooks });
      const engine = new RpcEngine({
        client: mockClient,
        config,
        tools,
        hooks,
        plugins,
        sessionsDir,
      });

      const res = await engine.runPrompt({ prompt: "你好" });
      expect(res.text).toBe("收到");

      const info = engine.getInfo();
      expect(info.context.source).toBe("api");
      expect(info.context.usedTokens).toBe(12_345);

      // 会话 JSONL 已持久化 windowTokens，重新加载仍精确还原
      const reloaded = SessionTree.load(engine.getCurrentSession().filePath);
      expect(reloaded.getHeadWindowTokens()).toBe(12_345);

      // Trace JSONL 已自动落盘
      const tracePath = getProjectDataDir(dir, "traces", `${res.sessionId}.jsonl`);
      expect(existsSync(tracePath)).toBe(true);
      expect(summarizeTrace(tracePath).maxWindowTokens).toBe(12_345);

      // 直接验证独立 AgentRuntime 实例化
      const rt = new AgentRuntime({
        client: mockClient,
        session: reloaded,
        tools,
        cwd: dir,
        model: config.model,
        fastModel: config.fastModel,
        systemPrompt: "SYS",
        maxSteps: 5,
        contextMaxTokens: 64_000,
        contextCompactThreshold: 0.75,
        contextKeepRecent: 6,
      });
      expect(rt.getContextSnapshot().usedTokens).toBe(12_345);
      expect(rt.getContextSnapshot().source).toBe("api");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("智能工具反馈：write/edit 实时语法诊断 + edit 失败最接近行号提示与多处命中行号", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fa-diag-"));
    try {
      expect(runQuickSyntaxCheck("a.ts", "export const x: number = 1;\n")).toBeNull();
      expect(runQuickSyntaxCheck("a.ts", "export const x = {\n")).toContain("语法诊断");
      expect(runQuickSyntaxCheck("a.json", '{"ok":')).toContain("JSON 解析失败");
      expect(runQuickSyntaxCheck("README.md", "### hello")).toBeNull();

      // write 写入带语法错误的 TS -> 工具返回值自带语法诊断提醒
      const wBad = await writeTool.execute(
        { path: "broken.ts", content: "export function foo( {\n  return 1;\n}\n" },
        { cwd: dir },
      );
      expect(wBad.output).toContain("⚠ [语法诊断]");

      // 写入正常文件用于测试 edit 智能报错提示
      await writeTool.execute(
        {
          path: "demo.ts",
          content: [
            "const a = 1;",
            "const target = 'alpha';",
            "function greet(name: string) {",
            "  return `hello ${name}`;",
            "}",
            "const target = 'alpha';",
          ].join("\n"),
        },
        { cwd: dir },
      );

      // 1) 未命中 oldText -> 返回最接近行号与上下文
      const eMiss = await editTool.execute(
        { path: "demo.ts", oldText: "function greet(user: string) {\n  return 'hi';\n}", newText: "x" },
        { cwd: dir },
      );
      expect(eMiss.isError).toBe(true);
      expect(eMiss.output).toContain("最接近的匹配位置");
      expect(eMiss.output).toContain("function greet(name: string)");

      // 2) 多处命中 -> 返回精确行号 L2, L6
      const eMulti = await editTool.execute(
        { path: "demo.ts", oldText: "const target = 'alpha';", newText: "const target = 'beta';" },
        { cwd: dir },
      );
      expect(eMulti.isError).toBe(true);
      expect(eMulti.output).toContain("L2, L6");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("ContextPipeline 早期陈旧大工具输出时间衰减折叠（保留最近 N 条原文）", () => {
    const bigBash = "PASS test case line\n".repeat(60);
    const messages: Message[] = [
      { role: "system", content: "SYS" },
      { role: "user", content: "跑测试" },
      { role: "tool", toolCallId: "t1", name: "bash", content: bigBash },
      { role: "tool", toolCallId: "t2", name: "bash", content: bigBash },
      { role: "tool", toolCallId: "t3", name: "bash", content: bigBash },
      { role: "tool", toolCallId: "t4", name: "bash", content: bigBash },
    ];
    const res = runContextPipeline({
      messages,
      decayStaleToolOutputs: true,
      keepRecentToolMessages: 2,
    });
    expect(res.decayedToolCount).toBe(2);
    expect(res.savedTokens).toBeGreaterThan(200);
    expect(res.messages[2]!.content).toContain("已衰减折叠早期 bash 输出");
    expect(res.messages[3]!.content).toContain("已衰减折叠早期 bash 输出");
    // 最近 2 条原样保留
    expect(res.messages[4]!.content).toBe(bigBash);
    expect(res.messages[5]!.content).toBe(bigBash);
  });

  test("web_search 内置注册与 Bing / DuckDuckGo 公开结果解析", () => {
    const reg = createBuiltinRegistry();
    expect(reg.get("web_search")).toBeDefined();

    const bingHtml = `
      <ol id="b_results">
        <li class="b_algo">
          <h2><a href="https://bun.sh/docs">Bun Docs &amp; Guide</a></h2>
          <div class="b_caption"><p class="b_lineclamp2">Fast all-in-one JavaScript runtime.</p></div>
        </li>
      </ol>
    `;
    expect(parseBingSearchHtml(bingHtml)).toEqual([
      {
        title: "Bun Docs & Guide",
        url: "https://bun.sh/docs",
        snippet: "Fast all-in-one JavaScript runtime.",
      },
    ]);

    const ddgHtml = `
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa">Example Title</a>
      <a class="result__snippet">Example snippet text</a>
    `;
    expect(parseDuckDuckGoHtml(ddgHtml)).toEqual([
      {
        title: "Example Title",
        url: "https://example.com/a",
        snippet: "Example snippet text",
      },
    ]);
  });
});
