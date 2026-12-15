import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookManager } from "../src/agent/hooks.ts";
import { createDefaultPatternRegistry } from "../src/agent/patterns/registry.ts";
import { loadConfig } from "../src/config.ts";
import type { LLMClient, StreamEvent } from "../src/llm/types.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import {
  createLoopToolsPlugin,
  type LoopToolsService,
} from "../src/plugin/loop-tools-plugin.ts";
import { SessionTree } from "../src/session/tree.ts";
import { ToolRegistry } from "../src/tools/types.ts";

describe("AI-Native Loop 内置插件 (loop-tools: run_goal / run_eval / capture_eval_case)", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "forkagent-loop-tools-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  async function mountPlugin(client: LLMClient) {
    const config = loadConfig({ cwd: workDir });
    const readyConfig = {
      ...config,
      llmConfigured: true,
      model: "claude-sonnet-4",
      fastModel: "gpt-4o-mini",
    };
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const patterns = createDefaultPatternRegistry();
    const sessionsDir = join(workDir, ".forkagent", "sessions");
    const plugins = new PluginKernel({
      cwd: workDir,
      tools,
      hooks,
      patterns,
    });
    const errors = await plugins.registerAll([
      createLoopToolsPlugin({
        client,
        config: readyConfig,
        tools,
        hooks,
        snapshots: null,
        sessionsDir,
      }),
    ]);
    expect(errors).toEqual([]);
    return { tools, plugins, sessionsDir, config: readyConfig };
  }

  test("插件挂载后正确注册 3 个工具与 loopTools 服务，且 run_goal 标记 dangerous", async () => {
    const client: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield { type: "text_delta", text: "ok" };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const { tools, plugins } = await mountPlugin(client);

    expect(tools.get("run_goal")?.dangerous).toBe(true);
    expect(tools.get("run_eval")).toBeDefined();
    expect(tools.get("capture_eval_case")).toBeDefined();
    expect(plugins.getService<LoopToolsService>("loopTools")).toBeDefined();
  });

  test("AI 调 run_goal 可加载 spec_file 启动闭环、返回交付卡，并禁止内部递归调用 run_goal", async () => {
    const specPath = join(workDir, "spec.md");
    writeFileSync(
      specPath,
      "---\ntitle: \"测试契约\"\nmax_rounds: 2\nverify:\n  - \"echo ok\"\n---\n完成目标\n",
      "utf-8",
    );

    let sawRunGoalInsideLoop = false;
    const client: LLMClient = {
      async *streamChat(req): AsyncGenerator<StreamEvent> {
        if (req.tools?.some((t) => t.name === "run_goal")) {
          sawRunGoalInsideLoop = true;
        }
        yield { type: "text_delta", text: "全部完成。<GOAL_DONE>" };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const { tools } = await mountPlugin(client);
    const runGoalTool = tools.get("run_goal")!;
    const out = await runGoalTool.execute(
      { spec_file: "spec.md" },
      { cwd: workDir },
    );

    expect(sawRunGoalInsideLoop).toBe(false);
    expect(out).toContain("Goal 交付卡");
    expect(out).toContain('"status": "done"');
    expect(out).toContain("echo ok");
  });

  test("AI 调 run_eval(gold / compare) 与 capture_eval_case 闭环工作正常", async () => {
    const client: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield { type: "text_delta", text: "ok" };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const { tools, plugins, sessionsDir } = await mountPlugin(client);

    // 1. 绑定活跃会话并验证 capture_eval_case 自动读取会话并脱敏
    const session = SessionTree.create(sessionsDir, workDir);
    session.appendMessage({
      role: "user",
      content: "修复 /Users/tester/app.ts 里的 sk-1234567890abcdef123456 报错",
    });
    plugins.getService<LoopToolsService>("loopTools")!.updateRuntime({
      getSession: () => session,
    });

    const captureOut = await tools.get("capture_eval_case")!.execute(
      { type: "routing", tier: "complex", note: "路由误判记录" },
      { cwd: workDir },
    );
    expect(captureOut).toContain("已脱敏沉淀 Bad-Case 回归样本");
    expect(captureOut).toContain("type=routing");

    // 2. 验证 run_eval(gold) 对仓库真实 eval/tasks 生效
    const evalOut = await tools.get("run_eval")!.execute(
      { action: "gold", filter: "01-bugfix-lru-cache" },
      { cwd: process.cwd() },
    );
    expect(evalOut).toContain("PASS");
    expect(evalOut).toContain("01-bugfix-lru-cache");
  });
});
