import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentLoop } from "../src/agent/loop.ts";
import {
  createSearchToolsTool,
  SEARCH_TOOLS_NAME,
  selectTools,
  SessionToolRouter,
} from "../src/agent/tool-router.ts";
import type {
  LLMClient,
  Message,
  StreamChatOptions,
  StreamEvent,
  ToolDefinition,
} from "../src/llm/types.ts";
import { ToolRegistry } from "../src/tools/types.ts";

function makeToolDef(name: string, description: string): ToolDefinition {
  return {
    name,
    description,
    parameters: { type: "object", properties: {} },
  };
}

describe("T2 Tool RAG / 工具域路由（tool-router）", () => {
  const catalog: ToolDefinition[] = [
    makeToolDef("read", "读取文件内容"),
    makeToolDef("write", "写入文件"),
    makeToolDef("edit", "编辑文件"),
    makeToolDef("bash", "执行 shell 命令"),
    makeToolDef(SEARCH_TOOLS_NAME, "搜索工具"),
    makeToolDef("grep", "搜索代码文本"),
    makeToolDef("glob", "按 glob 查找文件"),
    makeToolDef("web_fetch", "抓取网页内容"),
    makeToolDef("lsp_definition", "跳转到符号定义"),
    makeToolDef("mcp__db__query_sql", "执行 SQL 查询数据库表"),
    makeToolDef("mcp__db__list_tables", "列出数据库所有表结构"),
    makeToolDef("mcp__jira__create_issue", "创建 Jira 工单"),
    makeToolDef("mcp__jira__list_issues", "查询 Jira 工单列表"),
    makeToolDef("mcp__slack__post_message", "发送 Slack 频道消息"),
    makeToolDef("mcp__slack__list_channels", "列出 Slack 频道"),
    makeToolDef("mcp__stripe__refund", "执行 Stripe 退款"),
  ];

  test("核心工具恒入 + 域路由按打分取 Top-N + 显式 @tool 与 pinnedTools 恒入 + 字典序稳定排序", () => {
    const res = selectTools("请帮我查一下数据库表结构并 @mcp__stripe__refund", catalog, {
      budget: 9,
      pinnedTools: ["grep"],
    });
    const names = res.selected.map((t) => t.name);

    expect(res.totalCount).toBe(catalog.length);
    expect(res.selectedCount).toBe(9);
    expect(res.omittedCount).toBe(catalog.length - 9);
    // 核心工具恒入
    for (const core of ["read", "write", "edit", "bash", SEARCH_TOOLS_NAME]) {
      expect(names).toContain(core);
    }
    // pinned + @mention 恒入
    expect(names).toContain("grep");
    expect(names).toContain("mcp__stripe__refund");
    // 数据库域工具命中高分入选
    expect(
      names.includes("mcp__db__query_sql") || names.includes("mcp__db__list_tables"),
    ).toBe(true);
    // 严格字典序稳定排序，保护 Prompt Cache 前缀
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  });

  test("Prompt Cache 稳定性：SessionToolRouter 在未调用 search_tools 时跨轮保持完全一致的工具列表，解锁后增量注入", async () => {
    const router = new SessionToolRouter(catalog, { budget: 8 });
    const turn1 = router.getDefinitions("帮我查一下数据库表");
    const turn2 = router.getDefinitions("换成发一条 Slack 消息");
    // 未显式解锁前保持同一份锁定列表，绝不中途抖动破坏 Prompt Cache
    expect(turn2.selected.map((t) => t.name)).toEqual(
      turn1.selected.map((t) => t.name),
    );

    const searchTool = createSearchToolsTool(catalog, (names) => router.unlock(names));
    const searchRes = await searchTool.execute(
      { query: "slack message" },
      { cwd: process.cwd() },
    );
    expect(searchRes.isError).toBe(false);
    expect(searchRes.output).toContain("mcp__slack__post_message");

    const turn3 = router.getDefinitions("继续");
    const names3 = turn3.selected.map((t) => t.name);
    expect(names3).toContain("mcp__slack__post_message");
    expect(names3).toEqual([...names3].sort((a, b) => a.localeCompare(b)));
  });

  test("runAgentLoop 集成：启用 toolBudget 时自动注入 search_tools，模型拉取后下一轮自动注入完整工具 Schema", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-toolrag-loop-"));
    try {
      const reg = new ToolRegistry();
      for (const def of catalog.filter((d) => d.name !== SEARCH_TOOLS_NAME)) {
        reg.register({
          definition: def,
          readOnly: true,
          async execute() {
            return { output: `ok:${def.name}`, isError: false };
          },
        });
      }

      const seenToolsPerStep: string[][] = [];
      let stepIdx = 0;
      const mockClient: LLMClient = {
        async *streamChat(opts: StreamChatOptions): AsyncGenerator<StreamEvent> {
          stepIdx++;
          seenToolsPerStep.push((opts.tools ?? []).map((t) => t.name));
          if (stepIdx === 1) {
            yield {
              type: "tool_call_delta",
              index: 0,
              id: "call_search_1",
              name: SEARCH_TOOLS_NAME,
              argumentsDelta: JSON.stringify({ query: "jira issue" }),
            };
            yield { type: "done", finishReason: "tool_calls" };
            return;
          }
          yield { type: "text_delta", text: "已找到 Jira 工具" };
          yield { type: "done", finishReason: "stop" };
        },
      };

      const msgs: Message[] = [{ role: "user", content: "看看项目代码" }];
      for await (const _ev of runAgentLoop({
        client: mockClient,
        model: "mock-model",
        messages: msgs,
        tools: reg,
        cwd: dir,
        toolBudget: 7,
      })) {
        // consume
      }

      expect(seenToolsPerStep.length).toBe(2);
      expect(seenToolsPerStep[0]!.length).toBe(7);
      expect(seenToolsPerStep[0]!).toContain(SEARCH_TOOLS_NAME);
      // 第 2 轮已自动注入通过 search_tools 解锁的 Jira 工具
      expect(seenToolsPerStep[1]!).toContain("mcp__jira__create_issue");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
