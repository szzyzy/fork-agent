import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookManager } from "../src/agent/hooks.ts";
import {
  discoverWorkflows,
  interpolateTemplate,
  loadWorkflowFile,
  workflowPattern,
} from "../src/agent/patterns/workflow.ts";
import {
  summarizeDailyTraces,
  summarizeTrace,
  TraceRecorder,
} from "../src/agent/trace.ts";
import { parseArgs } from "../src/cli/args.ts";
import {
  combinePromptWithStdin,
  encodeWorkflowPatternArgs,
} from "../src/cli/headless.ts";
import { createToolApprovalPrompter } from "../src/cli/repl-approval.ts";
import { loadConfig } from "../src/config.ts";
import {
  estimateCacheSavingsUsd,
  estimateTokenCostUsd,
} from "../src/llm/pricing.ts";
import { toAnthropicPayload } from "../src/llm/protocols/anthropic.ts";
import type { LLMClient } from "../src/llm/types.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { RpcEngine } from "../src/rpc/engine.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";

describe("全链路 Prompt Caching（协议断点 + 折扣计费 + Trace 命中率）", () => {
  test("Anthropic payload 自动在 system、最后一个 tool 及多轮末条 user 上注入 ephemeral 缓存断点", () => {
    const payload = toAnthropicPayload({
      model: "claude-sonnet-4-5",
      messages: [
        { role: "system", content: "You are ForkAgent." },
        { role: "user", content: "第一轮问题" },
        { role: "assistant", content: "第一轮回答" },
        { role: "user", content: "第二轮追问" },
      ],
      tools: [
        { name: "read", description: "read file", parameters: { type: "object" } },
        { name: "grep", description: "search", parameters: { type: "object" } },
      ],
    });

    expect(Array.isArray(payload.system)).toBe(true);
    const sys = payload.system as Array<{ type: string; cache_control?: { type: string } }>;
    expect(sys[0]?.cache_control?.type).toBe("ephemeral");

    expect(payload.tools?.[0]).not.toHaveProperty("cache_control");
    expect((payload.tools?.[1] as { cache_control?: { type: string } })?.cache_control?.type).toBe("ephemeral");

    const lastMsg = payload.messages[payload.messages.length - 1]!;
    expect(Array.isArray(lastMsg.content)).toBe(true);
    const blocks = lastMsg.content as Array<{ cache_control?: { type: string } }>;
    expect(blocks[blocks.length - 1]?.cache_control?.type).toBe("ephemeral");
  });

  test("estimateTokenCostUsd 按缓存命中折扣计价，estimateCacheSavingsUsd 准确计算节省金额", () => {
    // claude-sonnet: input=$3/1M, cached=$0.3/1M, output=$15/1M
    const fullCost = estimateTokenCostUsd("claude-sonnet", 100_000, 10_000);
    const cachedCost = estimateTokenCostUsd("claude-sonnet", 100_000, 10_000, undefined, {
      cachedInputTokens: 80_000,
    });
    const saved = estimateCacheSavingsUsd("claude-sonnet", 80_000);

    expect(fullCost).toBeCloseTo(0.45, 5);
    // uncached 20k * $3/1M ($0.06) + cached 80k * $0.3/1M ($0.024) + out 10k * $15/1M ($0.15) = $0.234
    expect(cachedCost).toBeCloseTo(0.234, 5);
    expect(saved).toBeCloseTo(0.216, 5);
    expect(cachedCost + saved).toBeCloseTo(fullCost, 5);
  });

  test("TraceRecorder 记录 cachedInputTokens 并在会话与按日汇总中输出命中率与节省费用", () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-cache-trace-"));
    try {
      const tracer = new TraceRecorder("sess-cache", dir);
      tracer.startTurn({ model: "claude-sonnet", pattern: "react", lane: "slow" });
      tracer.recordEvent({
        type: "usage",
        usage: {
          promptTokens: 100_000,
          completionTokens: 2_000,
          totalTokens: 102_000,
          cachedInputTokens: 80_000,
        },
      });
      tracer.recordEvent({
        type: "done",
        steps: 1,
        finishReason: "stop",
        hitMaxSteps: false,
      });

      const summary = summarizeTrace(tracer.filePath);
      expect(summary.totalCachedInputTokens).toBe(80_000);
      expect(summary.cacheHitRate).toBe(80);
      expect(summary.cacheSavedUsd).toBeGreaterThan(0.2);

      const daily = summarizeDailyTraces(dir);
      expect(daily.totalCachedInputTokens).toBe(80_000);
      expect(daily.cacheHitRate).toBe(80);
      expect(daily.cacheSavedUsd).toBeGreaterThan(0.2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("无头管道与 CI 参数解析 (args + headless)", () => {
  test("parseArgs 正确解析 -o json|jsonl、--max-cost、--max-steps 与可重复 --var", () => {
    const parsed = parseArgs([
      "-p",
      "审查代码",
      "-o",
      "json",
      "--max-cost",
      "0.25",
      "--max-steps",
      "6",
      "--var",
      "cmd=bun test",
      "--var",
      "env=ci",
    ]);
    expect(parsed.printPrompt).toBe("审查代码");
    expect(parsed.outputFormat).toBe("json");
    expect(parsed.maxCostUsd).toBe(0.25);
    expect(parsed.maxSteps).toBe(6);
    expect(parsed.vars).toEqual({ cmd: "bun test", env: "ci" });

    // 支持裸 -p 搭配 stdin 管道
    const pipeOnly = parseArgs(["-p", "--output", "jsonl"]);
    expect(pipeOnly.printPrompt).toBe("");
    expect(pipeOnly.outputFormat).toBe("jsonl");
  });

  test("combinePromptWithStdin 与 encodeWorkflowPatternArgs 正确拼装管道输入与工作流变量", () => {
    expect(combinePromptWithStdin("请审查", "diff --git a/x b/x")).toContain("<stdin>");
    expect(combinePromptWithStdin("", "only stdin")).toBe("only stdin");
    expect(encodeWorkflowPatternArgs("ci-triage", {})).toBe("ci-triage");
    expect(JSON.parse(encodeWorkflowPatternArgs("ci-triage", { cmd: "bun test" }))).toEqual({
      name: "ci-triage",
      vars: { cmd: "bun test" },
    });
  });
});

describe("确定性 YAML Workflow 引擎增强 (parallel + retry + vars + 内置模板)", () => {
  test("内置发现 4 套工程工作流（repo-check / pr-review / release-check / ci-triage）", () => {
    const wfs = discoverWorkflows(process.cwd());
    const names = wfs.map((w) => w.name);
    expect(names).toContain("repo-check");
    expect(names).toContain("pr-review");
    expect(names).toContain("release-check");
    expect(names).toContain("ci-triage");
  });

  test("interpolateTemplate 支持 {{vars.key}}、默认值 {{vars.key | fallback}} 与 {{input}} 回退", () => {
    expect(
      interpolateTemplate("run {{vars.cmd}} on {{input}}", {
        input: "",
        cwd: "/tmp",
        steps: {},
        customVars: { cmd: "bun test", input: "piped" },
      }),
    ).toBe("run bun test on piped");
    expect(
      interpolateTemplate("run {{vars.cmd | bun test}}", {
        input: "",
        cwd: "/tmp",
        steps: {},
        customVars: {},
      }),
    ).toBe("run bun test");
  });

  test("Workflow 执行 parallel 并发节点、retry 重试与 --var 变量注入", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-wf-enh-"));
    try {
      const markerFile = join(dir, "attempt.txt");
      const wfPath = join(dir, "test-wf.yml");
      writeFileSync(
        wfPath,
        [
          "name: test-enh",
          "description: test parallel and retry",
          "steps:",
          "  - id: par",
          "    type: parallel",
          "    steps:",
          "      - id: a",
          "        type: shell",
          '        command: "echo A-{{vars.tag}}"',
          "      - id: b",
          "        type: shell",
          '        command: "echo B-{{vars.tag}}"',
          "  - id: flaky",
          "    type: shell",
          `    command: 'if [ -f "${markerFile}" ]; then echo RETRIED_OK; else touch "${markerFile}"; exit 1; fi'`,
          "    retry: 2",
          "    retry_delay_ms: 10",
          "  - id: check",
          "    type: gate",
          '    prompt: "{{steps.flaky.ok}} == true"',
        ].join("\n"),
        "utf-8",
      );

      const loaded = loadWorkflowFile(wfPath);
      expect(loaded.steps[0]?.type).toBe("parallel");
      expect(loaded.steps[0]?.steps?.length).toBe(2);
      expect(loaded.steps[1]?.retry).toBe(2);

      const dummyClient: LLMClient = {
        async *streamChat() {
          yield { type: "done", finishReason: "stop" };
        },
      };
      const events: unknown[] = [];
      const msgs: Array<{ role: "user" | "assistant"; content: string }> = [
        { role: "user", content: wfPath },
      ];
      for await (const ev of workflowPattern.run({
        client: dummyClient,
        model: "test-model",
        messages: msgs,
        tools: createBuiltinRegistry(),
        hooks: new HookManager(),
        cwd: dir,
        maxSteps: 5,
        patternArgs: encodeWorkflowPatternArgs(wfPath, { tag: "v1" }),
      })) {
        events.push(ev);
      }

      const finalMsg = msgs[msgs.length - 1]?.content ?? "";
      expect(finalMsg).toContain("✓ **par** (parallel): 成功");
      expect(finalMsg).toContain("✓ **flaky** (shell): 成功");
      expect(finalMsg).toContain("✓ **check** (gate): 成功");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("RpcEngine 表驱动分发与 usage.summary + REPL 抽离模块", () => {
  test("RpcEngine 支持 usage.summary 并对未知方法返回 -32601", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-rpc-usage-"));
    try {
      const config = loadConfig({ cwd: dir });
      const tools = createBuiltinRegistry();
      const hooks = new HookManager();
      const plugins = new PluginKernel({ cwd: dir, tools, hooks });
      const dummyClient: LLMClient = {
        async *streamChat() {
          yield { type: "done", finishReason: "stop" };
        },
      };
      const engine = new RpcEngine({
        client: dummyClient,
        config,
        tools,
        hooks,
        plugins,
        sessionsDir: join(dir, "sessions"),
      });

      const usageRes = await engine.dispatch({
        jsonrpc: "2.0",
        id: 1,
        method: "usage.summary",
      });
      expect("result" in usageRes).toBe(true);
      if ("result" in usageRes) {
        const data = usageRes.result as {
          session: { cacheHitRate: number };
          daily: { turns: number };
          budget: { status: string };
          bottleneckReport: string;
        };
        expect(data.session.cacheHitRate).toBe(0);
        expect(data.daily.turns).toBe(0);
        expect(data.budget.status).toBe("normal");
        expect(typeof data.bottleneckReport).toBe("string");
      }

      const notFound = await engine.dispatch({
        jsonrpc: "2.0",
        id: 2,
        method: "unknown.method",
      });
      expect("error" in notFound && notFound.error.code).toBe(-32601);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("createToolApprovalPrompter 在非 TTY 环境下默认安全返回 allow_once", async () => {
    const ask = createToolApprovalPrompter({
      getActivity: () => null,
      setActivity: () => {},
      getBottomDock: () => null,
    });
    if (!process.stdin.isTTY) {
      const decision = await ask({ name: "bash", arguments: '{"command":"ls"}' });
      expect(decision).toBe("allow_once");
    } else {
      expect(typeof ask).toBe("function");
    }
  });
});
