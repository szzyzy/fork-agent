import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookManager } from "../src/agent/hooks.ts";
import {
  parsePlanSteps,
  planExecutePattern,
} from "../src/agent/patterns/plan-execute.ts";
import {
  createDefaultPatternRegistry,
} from "../src/agent/patterns/registry.ts";
import {
  parseCriticResult,
  reflexionPattern,
} from "../src/agent/patterns/reflexion.ts";
import type { PatternEvent } from "../src/agent/patterns/types.ts";
import {
  discoverWorkflows,
  evaluateCondition,
  interpolateTemplate,
  workflowPattern,
} from "../src/agent/patterns/workflow.ts";
import { parseSkillFrontmatter } from "../src/agent/skills.ts";
import { computeSlashCompletions, type CompletionContext } from "../src/cli/commands.ts";
import type { LLMClient, Message, StreamEvent } from "../src/llm/types.ts";
import { definePlugin, PluginKernel } from "../src/plugin/kernel.ts";
import { ToolRegistry } from "../src/tools/types.ts";

async function collectEvents(
  gen: AsyncGenerator<PatternEvent>,
): Promise<PatternEvent[]> {
  const events: PatternEvent[] = [];
  for await (const ev of gen) events.push(ev);
  return events;
}

describe("多范式 Agent 执行引擎 (PatternRegistry + 4 大模式)", () => {
  test("PatternRegistry 内置 4 大范式且支持插件动态注册与卸载零残留", async () => {
    const registry = createDefaultPatternRegistry();
    expect(registry.list().map((p) => p.name)).toEqual([
      "react",
      "plan-execute",
      "reflexion",
      "workflow",
    ]);

    const kernel = new PluginKernel({
      cwd: process.cwd(),
      tools: new ToolRegistry(),
      hooks: new HookManager(),
      patterns: registry,
    });
    const customPlugin = definePlugin({
      name: "tot-plugin",
      description: "Tree-of-Thoughts 范式扩展",
      setup(ctx) {
        ctx.registerPattern?.({
          name: "tot",
          label: "ToT",
          icon: "🌳",
          description: "思维树搜索范式",
          async *run() {
            yield { type: "text_delta", text: "tot-ok" };
            yield { type: "done", steps: 1, finishReason: "stop", hitMaxSteps: false };
          },
        });
      },
    });

    await kernel.registerAll([customPlugin]);
    expect(registry.has("tot")).toBe(true);
    expect(registry.get("tot")?.source).toBe("plugin");

    await kernel.unmount("tot-plugin");
    expect(registry.has("tot")).toBe(false);
  });

  test("Plan-and-Execute：先 Planner 拆解步骤，再 Executor 逐项推进并在工具出错时触发 Re-plan", async () => {
    expect(
      parsePlanSteps('[{"title":"查代码","objective":"读取入口"},{"title":"改测试","objective":"跑单测"}]'),
    ).toHaveLength(2);
    expect(parsePlanSteps("1. 第一步\n2. 第二步")).toHaveLength(2);

    const tools = new ToolRegistry();
    tools.register({
      definition: {
        name: "flaky_check",
        description: "模拟出错工具",
        parameters: { type: "object", properties: {} },
      },
      async execute() {
        return { output: "模拟编译报错", isError: true };
      },
    });

    let callCount = 0;
    const mockClient: LLMClient = {
      async *streamChat(req): AsyncGenerator<StreamEvent> {
        callCount++;
        const promptText = req.messages.map((m) => m.content).join("\n");
        if (callCount === 1) {
          // Planner 输出 2 步计划
          yield {
            type: "text_delta",
            text: JSON.stringify([
              { title: "运行检查", objective: "调用 flaky_check" },
              { title: "输出总结", objective: "整理结果" },
            ]),
          };
        } else if (callCount === 2) {
          // Step 1 调用会失败的工具
          yield {
            type: "tool_call_delta",
            index: 0,
            id: "c1",
            name: "flaky_check",
            argumentsDelta: "{}",
          };
        } else if (callCount === 3) {
          yield { type: "text_delta", text: "第 1 步发现编译报错" };
        } else if (promptText.includes("Re-planner")) {
          // Re-planner 修订剩余步骤
          yield {
            type: "text_delta",
            text: JSON.stringify([
              { title: "修复并总结", objective: "给出修复方案" },
            ]),
          };
        } else {
          yield { type: "text_delta", text: "已修复并完成总结" };
        }
        yield { type: "done", finishReason: "stop" };
      },
    };

    const messages: Message[] = [{ role: "user", content: "帮我检查并修复项目" }];
    const events = await collectEvents(
      planExecutePattern.run({
        client: mockClient,
        model: "brain",
        fastModel: "fast",
        messages,
        tools,
        cwd: process.cwd(),
      }),
    );

    const phases = events
      .filter((e): e is Extract<PatternEvent, { type: "pattern_phase" }> => e.type === "pattern_phase")
      .map((e) => e.phase);
    expect(phases.some((p) => p.includes("Planner"))).toBe(true);
    expect(phases.some((p) => p.includes("Re-planner"))).toBe(true);
    expect(events.at(-1)?.type).toBe("done");
    expect(messages.at(-1)?.role).toBe("assistant");
  });

  test("Reflexion：Actor 初版未达标 -> Critic 打回并提炼反思记忆 -> 第 2 轮携带记忆改进通过", async () => {
    const parsedFail = parseCriticResult(
      '{"score": 5, "passed": false, "critique": "缺少边界校验", "reflection": "必须检查空数组"}',
      8,
    );
    expect(parsedFail.passed).toBe(false);
    expect(parsedFail.score).toBe(5);

    const seenPrompts: string[] = [];
    let actorRound = 0;
    let criticRound = 0;
    const mockClient: LLMClient = {
      async *streamChat(req): AsyncGenerator<StreamEvent> {
        const joined = req.messages.map((m) => m.content).join("\n");
        seenPrompts.push(joined);
        if (joined.includes("Reflexion 批判评审专家")) {
          criticRound++;
          const payload =
            criticRound === 1
              ? '{"score": 5, "passed": false, "critique": "漏掉空输入处理", "reflection": "下一轮补充空输入边界判断"}'
              : '{"score": 9, "passed": true, "critique": "完整严谨", "reflection": ""}';
          yield { type: "text_delta", text: payload };
        } else {
          actorRound++;
          yield {
            type: "text_delta",
            text: actorRound === 1 ? "初版实现" : "改进版实现（已补齐空输入判断）",
          };
        }
        yield { type: "done", finishReason: "stop" };
      },
    };

    const messages: Message[] = [{ role: "user", content: "写一个健壮的解析函数" }];
    const events = await collectEvents(
      reflexionPattern.run({
        client: mockClient,
        model: "brain",
        fastModel: "fast",
        messages,
        tools: new ToolRegistry(),
        cwd: process.cwd(),
      }),
    );

    expect(actorRound).toBe(2);
    expect(criticRound).toBe(2);
    // 第 2 轮 Actor 确实收到了第 1 轮提炼的反思记忆
    expect(seenPrompts.some((p) => p.includes("下一轮补充空输入边界判断"))).toBe(true);
    expect(messages.at(-1)?.content).toContain("改进版实现");
    expect(events.at(-1)?.type).toBe("done");
  });

  test("Workflow / Deterministic Tool Use：tool/shell 节点零 LLM 直调 + when 条件跳过 + 模板插值", async () => {
    const vars = {
      input: "hello",
      cwd: "/tmp",
      steps: {
        s1: { id: "s1", ok: true, output: "build-ok" },
      },
    };
    expect(interpolateTemplate("{{input}}={{steps.s1.output}}", vars)).toBe(
      "hello=build-ok",
    );
    expect(evaluateCondition("{{steps.s1.ok}} == true", vars)).toBe(true);
    expect(evaluateCondition("{{steps.s1.output}} contains ok", vars)).toBe(true);
    expect(evaluateCondition("{{steps.s1.ok}} == false", vars)).toBe(false);

    // 内置示例工作流 repo-check 可被自动发现
    const builtinWfs = discoverWorkflows(process.cwd());
    expect(builtinWfs.some((w) => w.name === "repo-check")).toBe(true);

    // 创建临时确定性工作流（包含 tool + shell + 被跳过节点 + 无 LLM 调用验证）
    const dir = mkdtempSync(join(tmpdir(), "forkagent-wf-"));
    try {
      const wfDir = join(dir, ".forkagent", "workflows");
      const { mkdirSync } = await import("node:fs");
      mkdirSync(wfDir, { recursive: true });
      writeFileSync(
        join(wfDir, "demo.yml"),
        [
          "name: demo",
          "description: 确定性工具直调测试",
          "steps:",
          "  - id: echo_tool",
          "    type: tool",
          "    tool: echo_box",
          "    args:",
          '      msg: "hi-{{input}}"',
          "  - id: skipped_node",
          "    type: shell",
          '    when: "{{steps.echo_tool.ok}} == false"',
          '    command: "echo should-not-run"',
          "  - id: sh_node",
          "    type: shell",
          '    command: "printf verified:{{steps.echo_tool.output}}"',
        ].join("\n"),
        "utf-8",
      );

      const tools = new ToolRegistry();
      let toolCalledWith = "";
      tools.register({
        definition: {
          name: "echo_box",
          description: "回显",
          parameters: { type: "object", properties: { msg: { type: "string" } } },
        },
        async execute(args) {
          toolCalledWith = String(args.msg ?? "");
          return { output: `BOX(${toolCalledWith})`, isError: false };
        },
      });

      let llmCalls = 0;
      const neverCalledLlm: LLMClient = {
        async *streamChat(): AsyncGenerator<StreamEvent> {
          llmCalls++;
          yield { type: "done", finishReason: "stop" };
        },
      };

      const messages: Message[] = [{ role: "user", content: "demo world" }];
      const events = await collectEvents(
        workflowPattern.run({
          client: neverCalledLlm,
          model: "brain",
          messages,
          tools,
          cwd: dir,
          patternArgs: "demo world",
        }),
      );

      expect(llmCalls).toBe(0); // 确定性 tool/shell 节点全程零 LLM 调用
      expect(toolCalledWith).toBe("hi-world");
      expect(
        events.some(
          (e) =>
            e.type === "tool_call_end" &&
            e.call.name === "workflow:shell" &&
            e.result.output.includes("verified:BOX(hi-world)"),
        ),
      ).toBe(true);
      expect(
        events.some(
          (e) => e.type === "pattern_phase" && e.phase.includes("跳过节点 [skipped_node]"),
        ),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("/pattern 补全与 SKILL.md frontmatter pattern 字段解析", () => {
    const registry = createDefaultPatternRegistry();
    const ctx: CompletionContext = {
      getPromptProfiles: () => [],
      getSkills: () => [],
      getCachedModels: () => [],
      getPatterns: () => registry.list(),
      getWorkflows: () => discoverWorkflows(process.cwd()),
    };

    const r1 = computeSlashCompletions("/pat", ctx);
    expect(r1.completions).toEqual(["/pattern "]);

    const r2 = computeSlashCompletions("/pattern re", ctx);
    expect(r2.completions).toEqual(["react", "reflexion"]);

    const r3 = computeSlashCompletions("/pattern workflow re", ctx);
    expect(r3.completions).toEqual(["release-check ", "repo-check ", "pr-review "]);

    const skill = parseSkillFrontmatter(
      "---\nname: deep-review\ndescription: 深度评审\npattern: reflexion\n---\n\n正文",
    );
    expect(skill.pattern).toBe("reflexion");
  });

  test("workflow llm 节点瞬态抛错支持 retry 重试，且传入目录名不触发 EISDIR", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-wf-retry-"));
    try {
      mkdirSync(join(dir, ".forkagent", "workflows"), { recursive: true });
      writeFileSync(
        join(dir, ".forkagent", "workflows", "flaky.yml"),
        [
          "name: flaky",
          "description: 测试 llm 节点重试",
          "steps:",
          "  - id: ask",
          "    type: llm",
          "    retry: 1",
          "    retry_delay_ms: 10",
          "    prompt: say hi",
        ].join("\n"),
        "utf-8",
      );

      let attempts = 0;
      const flakyClient: LLMClient = {
        async *streamChat() {
          attempts++;
          if (attempts === 1) throw new Error("transient 503");
          yield { type: "text_delta", text: "recovered-ok" };
          yield { type: "done", finishReason: "stop" };
        },
      };

      const events = await collectEvents(
        workflowPattern.run({
          client: flakyClient,
          model: "brain",
          messages: [{ role: "user", content: "flaky" }],
          tools: new ToolRegistry(),
          cwd: dir,
          patternArgs: "flaky",
        }),
      );
      expect(attempts).toBe(2);
      expect(events.some((e) => e.type === "text_delta" && e.text.includes("recovered-ok"))).toBe(true);

      // 传入 "." 目录作为工作流名时，应优雅提示未找到而非抛 EISDIR
      const dirEvents = await collectEvents(
        workflowPattern.run({
          client: flakyClient,
          model: "brain",
          messages: [{ role: "user", content: "." }],
          tools: new ToolRegistry(),
          cwd: dir,
          patternArgs: ".",
        }),
      );
      expect(dirEvents.some((e) => e.type === "text_delta" && e.text.includes("未找到名为"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
