import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashGuardHook } from "../src/agent/builtin-hooks.ts";
import {
  buildFallbackSummary,
  formatMessagesForCompactor,
} from "../src/agent/compactor.ts";
import { classifyErrorByRules } from "../src/agent/error-analyzer.ts";
import { runGoalEngine } from "../src/agent/goal-engine.ts";
import {
  createForbiddenPathsGuardHook,
  matchForbiddenPath,
} from "../src/agent/goal-spec.ts";
import {
  captureWorkspaceEvidence,
  parseGitPorcelainStatus,
  parseTestCountsFromOutput,
} from "../src/agent/goal-verifier.ts";
import { HookManager } from "../src/agent/hooks.ts";
import { runAgentLoop } from "../src/agent/loop.ts";
import { PermissionEngine } from "../src/agent/permission-engine.ts";
import type { AppConfig } from "../src/config.ts";
import type {
  LLMClient,
  Message,
  StreamChatOptions,
  StreamEvent,
} from "../src/llm/types.ts";
import type { ForkPlugin, PluginContext } from "../src/plugin/kernel.ts";
import { createLoopToolsPlugin } from "../src/plugin/loop-tools-plugin.ts";
import { createLspPlugin } from "../src/plugin/lsp-plugin.ts";
import { formatCompactionBoundaryMessage } from "../src/session/compaction-format.ts";
import { SessionTree } from "../src/session/tree.ts";
import {
  createBuiltinRegistry,
  editTool,
  writeTool,
} from "../src/tools/builtin.ts";
import {
  coerceToolArgsBySchema,
  parseResilientToolArguments,
  ToolRegistry,
} from "../src/tools/types.ts";

function mountPluginForTest(
  plugin: ForkPlugin,
  cwd: string,
  tools: ToolRegistry,
  hooks: HookManager,
  config: Record<string, unknown> = {},
): void {
  const ctx: PluginContext = {
    cwd,
    config: config as PluginContext["config"],
    registerTool(tool) {
      tools.register(tool);
      return () => {
        tools.unregister(tool.definition.name);
      };
    },
    registerHook(hook) {
      hooks.use(hook);
      return () => {
        hooks.unregister(hook.name);
      };
    },
    registerCommand() {
      return () => {};
    },
    provide() {
      return () => {};
    },
    getService() {
      return undefined;
    },
    onDispose() {},
  };
  plugin.setup(ctx);
}

describe("协议容错对齐、缓存前缀冻结、Goal 双防线与抗失忆压缩闭环测试", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "fa-cycle3-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("Upgrade 1: parseResilientToolArguments 与 coerceToolArgsBySchema 修复语法微瑕并彻底消灭 Boolean('false')===true 陷阱", async () => {
    // 1) Markdown 代码围栏 + 字符串内裸换行/Tab + 字符串外尾随逗号（且绝不破坏字符串内部的 `",}"` 字面量）
    const malformed = [
      "```json",
      "{",
      '  "path": "src/demo.ts",',
      '  "content": "const raw = \\"keep,}\\";\n\tconsole.log(raw);",',
      "}",
      "```",
    ].join("\n");
    const parsed = parseResilientToolArguments(malformed) as {
      path: string;
      content: string;
    };
    expect(parsed.path).toBe("src/demo.ts");
    expect(parsed.content).toBe('const raw = "keep,}";\n\tconsole.log(raw);');

    // 2) 流式代理重复拼接同一 JSON 对象
    const duped = '{"path":"a.ts","offset":1}{"path":"a.ts","offset":1}';
    expect(parseResilientToolArguments(duped)).toEqual({
      path: "a.ts",
      offset: 1,
    });

    // 3) Schema 类型对齐：字符串 "false" 必须还原为 false，绝不能触发 Boolean("false") === true 全量误替换
    const targetFile = join(workDir, "sample.ts");
    await writeFile(targetFile, "const x = 1;\nconst y = 1;\n", "utf-8");
    const registry = new ToolRegistry().register(editTool);

    const editRes = await registry.execute(
      "edit",
      JSON.stringify({
        path: "sample.ts",
        oldText: "1",
        newText: "2",
        replaceAll: "false",
      }),
      { cwd: workDir },
    );
    // oldText "1" 出现 2 次，replaceAll=false 时必须报错拒绝，而非全部替换为 2！
    expect(editRes.isError).toBe(true);
    expect(await readFile(targetFile, "utf-8")).toBe("const x = 1;\nconst y = 1;\n");

    // 4) 数字字符串、字符串化 JSON 数组与嵌套对象递归类型对齐
    const coerced = coerceToolArgsBySchema(
      {
        maxResults: "25",
        ratio: "0.75",
        regex: "FALSE",
        files: '[{"path":"a.ts","offset":"10","limit":"50",}]',
        options: { dryRun: "false", retries: "3" },
      },
      {
        type: "object",
        properties: {
          maxResults: { type: "integer" },
          ratio: { type: "number" },
          regex: { type: "boolean" },
          files: {
            type: "array",
            items: {
              type: "object",
              properties: {
                path: { type: "string" },
                offset: { type: "integer" },
                limit: { type: "integer" },
              },
            },
          },
          options: {
            type: "object",
            properties: {
              dryRun: { type: "boolean" },
              retries: { type: "integer" },
            },
          },
        },
      },
    );
    expect(coerced).toEqual({
      maxResults: 25,
      ratio: 0.75,
      regex: false,
      files: [{ path: "a.ts", offset: 10, limit: 50 }],
      options: { dryRun: false, retries: 3 },
    });
  });

  test("Upgrade 1b (安全解析对齐): 围栏/尾随逗号/字符串化数组参数无法绕过 bash-guard、PermissionEngine 与 forbidden_paths 护栏", async () => {
    // 1) bash-guard 必须同样拦截带 ```json 围栏与尾随逗号的高危 rm -rf /
    const bashDecision = await bashGuardHook.beforeTool!({
      call: {
        id: "c_rm",
        name: "bash",
        arguments: '```json\n{"command": "rm -rf /",}\n```',
      },
      step: 1,
      cwd: workDir,
    });
    expect(bashDecision?.block).toBe(true);

    // 2) PermissionEngine 必须拦截带围栏/尾随逗号以及字符串化 files 数组的敏感文件读取
    const perm = new PermissionEngine({
      cwd: workDir,
      getMode: () => "auto",
      getRules: () => ({ allow: [], deny: ["read(.env*)", "write(.env*)"] }),
    });
    const fencedWrite = perm.evaluate({
      id: "c_w",
      name: "write",
      arguments: '```json\n{"path": ".env.local", "content": "A=1",}\n```',
    });
    expect(fencedWrite.action).toBe("deny");
    expect(fencedWrite.normalizedTarget).toBe(".env.local");

    const stringifiedBatch = perm.evaluate({
      id: "c_br",
      name: "batch_read",
      arguments: JSON.stringify({
        files: '[{"path":"README.md"},{"path":".env.production",}]',
      }),
    });
    expect(stringifiedBatch.action).toBe("deny");
    expect(stringifiedBatch.normalizedTarget).toBe(".env.production");

    // 3) Spec forbidden_paths L1 护栏同样拦截畸形 JSON 写操作
    const forbiddenHook = createForbiddenPathsGuardHook(["README.md"], workDir);
    const specDecision = await forbiddenHook.beforeTool!({
      call: {
        id: "c_spec",
        name: "write",
        arguments: '```json\n{"path": "./README.md", "content": "x",}\n```',
      },
      step: 1,
      cwd: workDir,
    });
    expect(specDecision?.block).toBe(true);
  });

  test("Upgrade 2: loop-tools 与 lsp-bridge 冻结首轮 system 前缀保护 Prompt Cache，中途增量改走尾部 <*_delta>", async () => {
    await mkdir(join(workDir, "specs"), { recursive: true });
    await writeFile(
      join(workDir, "specs", "auth.md"),
      "---\ntitle: 登录鉴权\nverify:\n  - bun test\n---\n实现登录鉴权",
      "utf-8",
    );

    const tools = createBuiltinRegistry();
    const hooks = new HookManager();
    let pythonAvailable = false;

    const fakeClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield { type: "done", finishReason: "stop" };
      },
    };
    const fakeConfig = {
      model: "mock-main",
      fastModel: "mock-fast",
      llmConfigured: true,
      systemPrompt: "BASE_SYSTEM_PROMPT",
      maxSteps: 4,
      contextMaxTokens: 128_000,
      contextCompactThreshold: 0.8,
      contextKeepRecent: 6,
      skills: [],
      budget: { dailyUsd: 0, warnRatio: 0.8, maxTokensPerTurn: 0, cooldownMs: 0 },
    } as unknown as AppConfig;

    mountPluginForTest(
      createLoopToolsPlugin({
        client: fakeClient,
        config: fakeConfig,
        tools,
        hooks,
        sessionsDir: join(workDir, ".forkagent", "sessions"),
      }),
      workDir,
      tools,
      hooks,
    );
    mountPluginForTest(
      createLspPlugin({
        includeDefaults: false,
        servers: [
          {
            language: "typescript",
            command: "ts-server-mock",
            extensions: [".ts"],
          },
          {
            language: "python",
            command: "py-server-mock",
            extensions: [".py"],
          },
        ],
        checkBinary: (cmd) =>
          cmd === "ts-server-mock" || (cmd === "py-server-mock" && pythonAvailable),
      }),
      workDir,
      tools,
      hooks,
    );

    const toolNames = tools.list().map((t) => t.definition.name);

    // Turn 1: 冻结基线写入 system
    const turn1Messages: Message[] = [
      { role: "system", content: "BASE_SYSTEM_PROMPT" },
      { role: "user", content: "第一轮提问" },
    ];
    await hooks.runBeforeModel({
      messages: turn1Messages,
      step: 1,
      model: "mock-main",
      cwd: workDir,
      toolNames,
    });
    const frozenSystemTurn1 = turn1Messages[0]!.content;
    expect(frozenSystemTurn1).toContain("<loop_tools_guidance>");
    expect(frozenSystemTurn1).toContain("specs/auth.md");
    expect(frozenSystemTurn1).toContain("<lsp_guidance>");
    expect(frozenSystemTurn1).toContain("typescript(.ts)");
    expect(turn1Messages[1]!.content).toBe("第一轮提问");

    // 会话中途新增 specs/billing.md 且新语言 python LSP 就绪
    await writeFile(
      join(workDir, "specs", "billing.md"),
      "---\ntitle: 计费结算\nverify:\n  - bun test\nforbidden_paths:\n  - README.md\n---\n实现计费",
      "utf-8",
    );
    pythonAvailable = true;

    // Turn 2 (模拟 SessionTree 重建历史：messages[0] 从基础 systemPrompt 进入管线)
    const turn2Messages: Message[] = [
      { role: "system", content: "BASE_SYSTEM_PROMPT" },
      { role: "user", content: "第一轮提问" },
      { role: "assistant", content: "好的，已完成第一轮" },
      { role: "user", content: "第二轮继续" },
    ];
    await hooks.runBeforeModel({
      messages: turn2Messages,
      step: 1,
      model: "mock-main",
      cwd: workDir,
      toolNames,
    });

    // 核心断言：Turn 2 的 messages[0] 与 Turn 1 字节级 100% 恒定！增量只出现在末尾 user 消息
    expect(turn2Messages[0]!.content).toBe(frozenSystemTurn1);
    expect(turn2Messages[0]!.content).not.toContain("specs/billing.md");
    expect(turn2Messages[0]!.content).not.toContain("python(.py)");
    expect(turn2Messages[1]!.content).toBe("第一轮提问");
    expect(turn2Messages[3]!.content).toContain("<specs_delta>");
    expect(turn2Messages[3]!.content).toContain("specs/billing.md");
    expect(turn2Messages[3]!.content).toContain("<lsp_delta>");
    expect(turn2Messages[3]!.content).toContain("python(.py)");

    // Turn 3a (SessionTree 持久化干净 user 消息重建场景)：第 3 轮依然能在末尾 user 看到 delta，绝不失忆
    const turn3CleanHistory: Message[] = [
      { role: "system", content: "BASE_SYSTEM_PROMPT" },
      { role: "user", content: "第一轮提问" },
      { role: "assistant", content: "好的" },
      { role: "user", content: "第二轮继续" },
      { role: "assistant", content: "已收到" },
      { role: "user", content: "第三轮跟进" },
    ];
    await hooks.runBeforeModel({
      messages: turn3CleanHistory,
      step: 1,
      model: "mock-main",
      cwd: workDir,
      toolNames,
    });
    expect(turn3CleanHistory[0]!.content).toBe(frozenSystemTurn1);
    expect(turn3CleanHistory[5]!.content).toContain("specs/billing.md");
    expect(turn3CleanHistory[5]!.content).toContain("python(.py)");

    // Turn 3b (内存态直接复用带 delta 的历史消息场景)：已在上下文中的相同 delta 绝不重复注入
    const turn3InMemory: Message[] = [
      ...turn2Messages,
      { role: "assistant", content: "已收到" },
      { role: "user", content: "第三轮内存态" },
    ];
    await hooks.runBeforeModel({
      messages: turn3InMemory,
      step: 1,
      model: "mock-main",
      cwd: workDir,
      toolNames,
    });
    expect(turn3InMemory[5]!.content).toBe("第三轮内存态");
  });

  test("Upgrade 3: GoalEngine L1 写前硬拦截 forbidden_paths（含 0 层子目录 **/ 匹配）并在结束后自动卸载运行时 Hook", async () => {
    expect(matchForbiddenPath("tests/foo.test.ts", ["tests/**/*.test.ts"], workDir)).toBe(
      "tests/**/*.test.ts",
    );
    expect(
      matchForbiddenPath("tests/unit/deep/foo.test.ts", ["tests/**/*.test.ts"], workDir),
    ).toBe("tests/**/*.test.ts");
    expect(matchForbiddenPath("src/ok.ts", ["tests/**/*.test.ts"], workDir)).toBeNull();

    const protectedReadme = join(workDir, "README.md");
    await writeFile(protectedReadme, "# Protected Original\n", "utf-8");

    const tools = new ToolRegistry().register(writeTool).register(editTool);
    const hooks = new HookManager();
    const session = SessionTree.create(join(workDir, ".forkagent", "sessions"), workDir);

    let llmStep = 0;
    const blockedOutputs: string[] = [];
    const mockClient: LLMClient = {
      async *streamChat(_opts: StreamChatOptions): AsyncGenerator<StreamEvent> {
        llmStep++;
        if (llmStep === 1) {
          // 故意尝试篡改禁改文件 README.md
          yield {
            type: "tool_call_delta",
            index: 0,
            id: "tc_bad",
            name: "write",
            argumentsDelta: JSON.stringify({
              path: "README.md",
              content: "HACKED!",
            }),
          };
          yield { type: "done", finishReason: "tool_calls" };
          return;
        }
        if (llmStep === 2) {
          // 收到 L1 拦截报错后改写合法文件 src/feature.ts
          yield {
            type: "tool_call_delta",
            index: 0,
            id: "tc_good",
            name: "write",
            argumentsDelta: JSON.stringify({
              path: "src/feature.ts",
              content: "export const ok = true;\n",
            }),
          };
          yield { type: "done", finishReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", text: "已完成交付 <GOAL_DONE>" };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const brief = await runGoalEngine({
      goal: "新增 feature 但严禁改动 README.md",
      forbiddenPaths: ["README.md", "tests/**/*.test.ts"],
      verifyCmds: [],
      maxRounds: 3,
      cwd: workDir,
      goalsDir: join(workDir, ".forkagent", "goals"),
      tracesDir: join(workDir, ".forkagent", "traces"),
      skills: [],
      client: mockClient,
      model: "mock-model",
      fastModel: "mock-fast",
      llmConfigured: true,
      systemPrompt: "sys",
      session,
      tools,
      hooks,
      snapshots: null,
      contextCompactThreshold: 0.85,
      contextKeepRecent: 6,
      getLastReportedWindowTokens: () => null,
      getEffectiveContextMaxTokens: () => 128_000,
      executeRound: async ({ messages, signal }) => {
        const prev = messages.length;
        let steps = 0;
        let hadToolError = false;
        for await (const ev of runAgentLoop({
          client: mockClient,
          model: "mock-model",
          messages,
          tools,
          hooks,
          cwd: workDir,
          maxSteps: 6,
          signal,
        })) {
          if (ev.type === "step_start") steps = ev.step;
          if (ev.type === "tool_call_end" && ev.result.isError) {
            hadToolError = true;
            blockedOutputs.push(ev.result.output);
          }
        }
        return {
          steps,
          hadToolError,
          addedMessages: messages.slice(prev),
        };
      },
    });

    expect(brief.status).toBe("done");
    expect(blockedOutputs.some((o) => o.includes("Spec 禁改边界拦截"))).toBe(true);
    // README.md 在写盘前即被 L1 Hook 阻断，磁盘内容零污染！
    expect(await readFile(protectedReadme, "utf-8")).toBe("# Protected Original\n");
    expect(await readFile(join(workDir, "src", "feature.ts"), "utf-8")).toContain("ok = true");
    // 运行结束后运行时护栏 Hook 必须彻底卸载，绝不残留污染后续 REPL 会话
    expect(hooks.list().some((h) => h.name === "goal-forbidden-paths-guard")).toBe(false);
  });

  test("Upgrade 4: GoalVerifier 过滤 .forkagent/ 运行态产物、扫描未跟踪新测试文件 skip 作弊并解析 Rust/Node/Go 测试计数", async () => {
    const porcelain = [
      " M src/app.ts",
      "?? .forkagent/goals/goal-123.md",
      "?? .forkagent/snapshots/index.json",
      "?? tests/sneaky.test.ts",
    ].join("\n");
    const parsedStatus = parseGitPorcelainStatus(porcelain);
    expect(parsedStatus.map((e) => e.path)).toEqual([
      "src/app.ts",
      "tests/sneaky.test.ts",
    ]);

    // 初始化真实临时 Git 仓库核验未跟踪新测试文件的 .skip 防作弊扫描
    spawnSync("git", ["init"], { cwd: workDir });
    await mkdir(join(workDir, "tests"), { recursive: true });
    await mkdir(join(workDir, ".forkagent", "goals"), { recursive: true });
    await writeFile(join(workDir, ".forkagent", "goals", "g1.md"), "internal", "utf-8");
    await writeFile(
      join(workDir, "tests", "sneaky.test.ts"),
      'import { test } from "bun:test";\ntest.skip("绕过验收", () => {});\n',
      "utf-8",
    );

    const evidence = captureWorkspaceEvidence(workDir);
    expect(evidence.isGitRepo).toBe(true);
    expect(evidence.changedFiles.some((f) => f.path.startsWith(".forkagent"))).toBe(false);
    expect(evidence.tamperWarnings.some((w) => w.includes("skip/禁用用例标记"))).toBe(true);

    // 多语言测试运行器输出解析
    expect(
      parseTestCountsFromOutput(
        "test result: ok. 18 passed; 0 failed; 3 ignored; 0 measured; 0 filtered out",
      ),
    ).toEqual({ passed: 18, failed: 0, skipped: 3 });

    expect(
      parseTestCountsFromOutput("ℹ tests 12\nℹ pass 9\nℹ fail 1\nℹ skipped 2\n"),
    ).toEqual({ passed: 9, failed: 1, skipped: 2 });

    expect(
      parseTestCountsFromOutput(
        "ok  \texample.com/pkg/auth\t0.015s\nFAIL\texample.com/pkg/pay\t0.042s\n",
      ),
    ).toEqual({ passed: 1, failed: 1 });
  });

  test("Upgrade 5: Compactor 首尾双锚点 + 客观执行账本彻底消除超长会话二次压缩失忆", () => {
    const priorSummary = formatCompactionBoundaryMessage(
      "已完成数据库 Schema 设计并确认禁止引入第三方 ORM",
      12,
    );
    const longNoise = "x".repeat(4_500);
    const history: Message[] = [
      { role: "user", content: priorSummary },
      {
        role: "user",
        content: "核心总目标：实现零依赖订单状态机并保持 100% 向后兼容",
      },
      {
        role: "assistant",
        content: "开始修改状态机",
        toolCalls: [
          {
            id: "tc1",
            name: "write",
            arguments: JSON.stringify({ path: "src/order-fsm.ts", content: "..." }),
          },
          {
            id: "tc2",
            name: "bash",
            arguments: JSON.stringify({ command: "bun test tests/order.test.ts" }),
          },
        ],
      },
      { role: "tool", toolCallId: "tc1", name: "write", content: "OK" },
      {
        role: "tool",
        toolCallId: "tc2",
        name: "bash",
        content: "exit_code=1\nFAIL: illegal transition PENDING -> ARCHIVED",
      },
      // 插入超过 20,000 字符的中段噪声，验证不会像旧版 .slice(-16000) 那样切丢首轮目标与修改账本
      { role: "user", content: `中段排查日志1 ${longNoise}` },
      { role: "assistant", content: `中段分析1 ${longNoise}` },
      { role: "user", content: `中段排查日志2 ${longNoise}` },
      { role: "assistant", content: `中段分析2 ${longNoise}` },
      { role: "user", content: "最新尾部指令：请修复 PENDING -> ARCHIVED 迁移报错" },
    ];

    const transcript = formatMessagesForCompactor(history);
    expect(transcript).toContain("[客观执行账本]");
    expect(transcript).toContain("src/order-fsm.ts");
    expect(transcript).toContain("bun test tests/order.test.ts");
    expect(transcript).toContain("PENDING -> ARCHIVED");
    // 首锚点（前序摘要与核心总目标）与尾锚点（最新尾部指令）同时保留！
    expect(transcript).toContain("禁止引入第三方 ORM");
    expect(transcript).toContain("核心总目标：实现零依赖订单状态机");
    expect(transcript).toContain("最新尾部指令：请修复 PENDING -> ARCHIVED 迁移报错");

    const fallback = buildFallbackSummary(history);
    expect(fallback).toContain("继承前序压缩记忆");
    expect(fallback).toContain("禁止引入第三方 ORM");
    expect(fallback).toContain("初始核心目标: 核心总目标：实现零依赖订单状态机");
    expect(fallback).toContain("src/order-fsm.ts");
    expect(fallback).toContain("bun test tests/order.test.ts");
    expect(fallback).toContain("PENDING -> ARCHIVED");
  });

  test("Upgrade 6: ErrorAnalyzer 精准识别多厂商 HTTP 529 过载与 HTTP 413 / Gemini / Anthropic 窗口溢出以触发自愈压缩", () => {
    const overloaded = classifyErrorByRules(
      new Error("HTTP 529: overloaded_error - Anthropic API server is overloaded"),
    );
    expect(overloaded.diagnosis.category).toBe("rate_limit");
    expect(overloaded.skipFastModel).toBe(true);

    for (const msg of [
      "HTTP 413 Payload Too Large: request entity exceeds gateway limit",
      "InvalidArgument: The input token count (215040) exceeds the maximum number of tokens allowed (200000)",
      "BadRequestError: input length and `max_tokens` exceed context limit: 188000 + 16384 > 200000",
    ]) {
      const res = classifyErrorByRules(new Error(msg));
      expect(res.diagnosis.category).toBe("context_overflow");
    }
  });
});
