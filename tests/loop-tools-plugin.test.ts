import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverGoalSpecs, isGoalSpecText } from "../src/agent/goal-spec.ts";
import { HookManager } from "../src/agent/hooks.ts";
import { createDefaultPatternRegistry } from "../src/agent/patterns/registry.ts";
import { discoverSkills } from "../src/agent/skills.ts";
import { resolveInlineAtReferences } from "../src/cli/at-file-resolver.ts";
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
    return { tools, hooks, plugins, sessionsDir, config: readyConfig };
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
    const out = await tools.execute(
      "run_goal",
      JSON.stringify({ spec_file: "spec.md" }),
      { cwd: workDir },
    );

    expect(sawRunGoalInsideLoop).toBe(false);
    expect(out.isError).toBe(false);
    expect(out.output).toContain("Goal 交付卡");
    expect(out.output).toContain('"status": "done"');
    expect(out.output).toContain("echo ok");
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

    const captureOut = await tools.execute(
      "capture_eval_case",
      JSON.stringify({ type: "routing", tier: "complex", note: "路由误判记录" }),
      { cwd: workDir },
    );
    expect(captureOut.isError).toBeFalsy();
    expect(captureOut.output).toContain("已脱敏沉淀 Bad-Case 回归样本");
    expect(captureOut.output).toContain("type=routing");

    // 2. 验证 run_eval(gold) 对仓库真实 eval/tasks 生效
    const evalOut = await tools.execute(
      "run_eval",
      JSON.stringify({ action: "gold", filter: "01-bugfix-lru-cache" }),
      { cwd: process.cwd() },
    );
    expect(evalOut.isError).toBeFalsy();
    expect(evalOut.output).toContain("PASS");
    expect(evalOut.output).toContain("01-bugfix-lru-cache");
  });

  test("B+C+D 三层架构：插件自声明(chat_only 0-token)、@spec 自动识别与 spec-loop-delivery Skill", async () => {
    const specsDir = join(workDir, "specs");
    mkdirSync(specsDir, { recursive: true });
    writeFileSync(
      join(specsDir, "auth.md"),
      "---\ntitle: \"认证契约\"\nverify:\n  - \"bun test\"\nforbidden_paths:\n  - \"legacy/**\"\n---\n重构认证模块\n",
      "utf-8",
    );
    writeFileSync(
      join(specsDir, "notes.md"),
      "# 普通笔记\n不含 Spec Frontmatter\n",
      "utf-8",
    );

    // 1. discoverGoalSpecs 精准发现合法 Spec，忽略普通 Markdown
    const discovered = discoverGoalSpecs(workDir);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]?.relPath).toBe("specs/auth.md");
    expect(isGoalSpecText("# 普通文档")).toBe(false);

    // 2. Layer B: beforeModel 在无工具 chat_only 档 0-token 跳过，有 run_goal 时幂等注入
    const client: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield { type: "text_delta", text: "ok" };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const { hooks } = await mountPlugin(client);

    const chatOnlyMsgs = [{ role: "system" as const, content: "base" }];
    await hooks.runBeforeModel({
      step: 1,
      model: "fast",
      messages: chatOnlyMsgs,
      cwd: workDir,
      toolNames: [],
    });
    expect(chatOnlyMsgs[0]!.content).toBe("base");

    const normalMsgs = [{ role: "system" as const, content: "base" }];
    await hooks.runBeforeModel({
      step: 1,
      model: "main",
      messages: normalMsgs,
      cwd: workDir,
      toolNames: ["read", "run_goal"],
    });
    expect(normalMsgs[0]!.content).toContain("<loop_tools_guidance>");
    expect(normalMsgs[0]!.content).toContain("specs/auth.md");
    const lenAfterFirst = normalMsgs[0]!.content.length;
    await hooks.runBeforeModel({
      step: 1,
      model: "main",
      messages: normalMsgs,
      cwd: workDir,
      toolNames: ["read", "run_goal"],
    });
    expect(normalMsgs[0]!.content.length).toBe(lenAfterFirst);

    // 3. Layer C: @file 预装载自动识别 Spec Contract 与普通文件
    const atRes = resolveInlineAtReferences(
      "请按 @specs/auth.md 执行，顺便参考 @specs/notes.md",
      { cwd: workDir },
    );
    expect(atRes.attached.find((a) => a.displayPath === "specs/auth.md")?.kind).toBe("spec");
    expect(atRes.attached.find((a) => a.displayPath === "specs/notes.md")?.kind).toBe("file");
    expect(atRes.injectedBlock).toContain("[Spec Contract]");
    expect(atRes.injectedBlock).toContain('run_goal(spec_file="specs/auth.md")');

    // 4. Layer D: 内置 spec-loop-delivery Skill 可被正常发现
    const skills = discoverSkills(process.cwd(), { includeGlobal: false });
    const sld = skills.find((s) => s.name === "spec-loop-delivery");
    expect(sld).toBeDefined();
    expect(sld?.verify).toBe("bun test");
    expect(sld?.doneCriteria?.length).toBeGreaterThanOrEqual(3);
  });
});
