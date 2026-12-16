import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceSnapshotHook } from "../src/agent/builtin-hooks.ts";
import { BudgetGuard } from "../src/agent/budget-guard.ts";
import {
  normalizeContextPath,
  runContextPipeline,
} from "../src/agent/context-pipeline.ts";
import { HookManager } from "../src/agent/hooks.ts";
import {
  isToolCallReadOnly,
  partitionToolCallWaves,
  runAgentLoop,
} from "../src/agent/loop.ts";
import { summarizeDailyTraces } from "../src/agent/trace.ts";
import { loadConfig } from "../src/config.ts";
import {
  PromptCacheManager,
  PromptCacheObservingLLMClient,
} from "../src/llm/prompt-cache.ts";
import type {
  LLMClient,
  Message,
  StreamChatOptions,
  StreamEvent,
} from "../src/llm/types.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { RpcEngine } from "../src/rpc/engine.ts";
import {
  setActiveSnapshotManager,
  SnapshotManager,
} from "../src/snapshot/manager.ts";
import {
  formatSubagentResult,
  SubagentManager,
} from "../src/subagent/runner.ts";
import {
  createSubagentWorktree,
  inspectWorktreeChanges,
  removeSubagentWorktree,
} from "../src/subagent/worktree.ts";
import { createBuiltinRegistry, editTool, writeTool } from "../src/tools/builtin.ts";
import { runExecProcess } from "../src/tools/shell-exec.ts";
import { ToolRegistry } from "../src/tools/types.ts";

describe("Agent 核心执行力与三端安全/缓存闭环升级测试", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "fa-exec-upg-"));
  });

  afterEach(async () => {
    setActiveSnapshotManager(null);
    await rm(workDir, { recursive: true, force: true });
  });

  test("Pillar 1: ContextPipeline 路径归一化、写后旧 read 自动失效折叠与热缓存 <stale_reads_notice>", () => {
    expect(normalizeContextPath("./src//agent\\loop.ts", "/repo")).toBe(
      "src/agent/loop.ts",
    );
    expect(normalizeContextPath("/repo/src/agent/loop.ts", "/repo")).toBe(
      "src/agent/loop.ts",
    );

    const staleReadBody = Array.from(
      { length: 30 },
      (_, i) => `${i + 1}: const oldLine${i} = ${i};`,
    ).join("\n");

    const baseMessages: Message[] = [
      { role: "system", content: "SYS" },
      { role: "user", content: "先读再改" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "r1",
            name: "read",
            arguments: JSON.stringify({ path: "./src/foo.ts" }),
          },
        ],
      },
      { role: "tool", toolCallId: "r1", name: "read", content: staleReadBody },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "e1",
            name: "edit",
            arguments: JSON.stringify({
              path: "/repo/src/foo.ts",
              oldText: "a",
              newText: "b",
            }),
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "e1",
        name: "edit",
        content: "已更新 /repo/src/foo.ts（共替换 1 处）",
      },
      { role: "user", content: "继续修改 foo.ts 的下一处逻辑" },
    ];

    // 1) 冷态：旧 read 因随后成功 edit 而自动折叠失效，释放旧行号噪声
    const cold = runContextPipeline({
      messages: baseMessages,
      cwd: "/repo",
      cacheWarm: false,
    });
    expect(cold.invalidatedReadCount).toBe(1);
    expect(cold.foldedReadCount).toBe(1);
    expect(cold.staleUnreadFiles).toEqual(["src/foo.ts"]);
    expect(cold.messages[3]!.content).toContain("已折叠过期 read: src/foo.ts");
    expect(cold.messages[6]!.content).toBe("继续修改 foo.ts 的下一处逻辑");

    // 2) 热态低压力：历史消息 100% 不改写（保护 Append-Only KV Cache），同时在末尾 user 追加 <stale_reads_notice>
    const warm = runContextPipeline({
      messages: baseMessages,
      cwd: "/repo",
      cacheWarm: true,
      contextPressureRatio: 0.25,
    });
    expect(warm.prefixPreservedForCache).toBe(true);
    expect(warm.foldedReadCount).toBe(0);
    expect(warm.messages[3]!.content).toBe(staleReadBody);
    expect(warm.messages[6]!.content).toContain("<stale_reads_notice>");
    expect(warm.messages[6]!.content).toContain("src/foo.ts");

    // 3) 若后续 edit 报错失败，则原 read 仍然有效，绝不误判过期
    const failedEditMessages: Message[] = [
      ...baseMessages.slice(0, 5),
      {
        role: "tool",
        toolCallId: "e1",
        name: "edit",
        content: "Error: 未找到匹配的 oldText",
      },
      { role: "user", content: "重试" },
    ];
    const afterFailedEdit = runContextPipeline({
      messages: failedEditMessages,
      cwd: "/repo",
      cacheWarm: false,
    });
    expect(afterFailedEdit.invalidatedReadCount).toBe(0);
    expect(afterFailedEdit.staleUnreadFiles).toEqual([]);
    expect(afterFailedEdit.messages[3]!.content).toBe(staleReadBody);
  });

  test("Pillar 2: editTool 四级确定性抗漂移匹配（空改拦截 / read 行号自剥离 / 行尾空白归一 / 块级整体缩进补偿 / 多匹配零猜测）", async () => {
    const targetFile = join(workDir, "service.ts");
    await writeTool.execute(
      {
        path: targetFile,
        content: [
          "export class OrderService {",
          "  async processOrder(id: string) {   ",
          "    const normalized = id.trim();",
          "    if (!normalized) {",
          "      return null;",
          "    }",
          "    return normalized;",
          "  }",
          "",
          "  helperOne() {",
          "    const tag = 'dup';",
          "    return tag;",
          "  }",
          "",
          "  helperTwo() {",
          "    const tag = 'dup';",
          "    return tag;",
          "  }",
          "}",
        ].join("\n"),
      },
      { cwd: workDir },
    );

    // 1) 空改拦截（oldText === newText）
    const noop = await editTool.execute(
      { path: targetFile, oldText: "return null;", newText: "return null;" },
      { cwd: workDir },
    );
    expect(noop.isError).toBe(true);
    expect(noop.output).toContain("完全相同");

    // 2) 自动剥离误拷入的 read 行号前缀（保留冒号单空格后的真实缩进）+ 兼容原文件第 2 行末尾多余空格
    const lineNumRes = await editTool.execute(
      {
        path: targetFile,
        oldText: [
          "2:   async processOrder(id: string) {",
          "3:     const normalized = id.trim();",
        ].join("\n"),
        newText: [
          "2:   async processOrder(id: string) {",
          "3:     const normalized = id.trim().toUpperCase();",
        ].join("\n"),
      },
      { cwd: workDir },
    );
    expect(lineNumRes.isError).toBeFalsy();
    let text = await readFile(targetFile, "utf-8");
    expect(text).toContain("    const normalized = id.trim().toUpperCase();");

    // 3) 整体缩进偏移自动对齐与补偿（模型少写了 4 格类内缩进，但内部相对缩进完全一致 -> 自动补齐 4 格写入）
    const indentRes = await editTool.execute(
      {
        path: targetFile,
        oldText: [
          "if (!normalized) {",
          "  return null;",
          "}",
        ].join("\n"),
        newText: [
          "if (!normalized) {",
          "  throw new Error('empty_order_id');",
          "}",
        ].join("\n"),
      },
      { cwd: workDir },
    );
    expect(indentRes.isError).toBeFalsy();
    text = await readFile(targetFile, "utf-8");
    expect(text).toContain(
      "    if (!normalized) {\n      throw new Error('empty_order_id');\n    }",
    );

    // 4) 缩进偏移下遇到多处相同代码块（helperOne 与 helperTwo）且未开 replaceAll -> 严格拒绝并报出精确行号 L11, L16
    const ambigRes = await editTool.execute(
      {
        path: targetFile,
        oldText: "const tag = 'dup';\nreturn tag;",
        newText: "const tag = 'changed';\nreturn tag;",
      },
      { cwd: workDir },
    );
    expect(ambigRes.isError).toBe(true);
    expect(ambigRes.output).toContain("出现了 2 次");
    expect(ambigRes.output).toContain("L11, L16");
  });

  test("Pillar 3a: AgentLoop 波次屏障并发调度（连续只读与只读 bash 并发，写工具严格屏障串行，有界并发度生效）", async () => {
    const reg = new ToolRegistry();
    const timeline: string[] = [];
    let activeNow = 0;
    let peakConcurrency = 0;

    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    reg.register({
      readOnly: true,
      definition: { name: "slow_read", description: "ro", parameters: { type: "object", properties: {} } },
      async execute(args) {
        const id = String(args.id ?? "");
        activeNow++;
        peakConcurrency = Math.max(peakConcurrency, activeNow);
        timeline.push(`start:read:${id}`);
        await sleep(35);
        timeline.push(`end:read:${id}`);
        activeNow--;
        return { output: `read_${id}` };
      },
    });
    reg.register({
      readOnly: false,
      definition: { name: "bash", description: "bash", parameters: { type: "object", properties: {} } },
      async execute(args) {
        const cmd = String(args.command ?? "");
        activeNow++;
        peakConcurrency = Math.max(peakConcurrency, activeNow);
        timeline.push(`start:bash:${cmd}`);
        await sleep(35);
        timeline.push(`end:bash:${cmd}`);
        activeNow--;
        return { output: `bash_${cmd}` };
      },
    });
    reg.register({
      readOnly: false,
      definition: { name: "mut_edit", description: "write", parameters: { type: "object", properties: {} } },
      async execute(args) {
        const id = String(args.id ?? "");
        expect(activeNow).toBe(0); // 写屏障执行期间绝无其他并发工具
        activeNow++;
        timeline.push(`barrier:edit:${id}`);
        await sleep(15);
        activeNow--;
        return { output: `edited_${id}` };
      },
    });

    const sampleCalls = [
      { id: "1", name: "slow_read", arguments: '{"id":"A"}' },
      { id: "2", name: "bash", arguments: '{"command":"git status"}' },
      { id: "3", name: "slow_read", arguments: '{"id":"B"}' },
      { id: "4", name: "mut_edit", arguments: '{"id":"M1"}' },
      { id: "5", name: "slow_read", arguments: '{"id":"C"}' },
      { id: "6", name: "slow_read", arguments: '{"id":"D"}' },
    ];
    expect(isToolCallReadOnly(sampleCalls[1]!, reg)).toBe(true);
    expect(
      isToolCallReadOnly(
        { id: "x", name: "bash", arguments: '{"command":"rm -rf build"}' },
        reg,
      ),
    ).toBe(false);

    const waves = partitionToolCallWaves(sampleCalls, reg);
    expect(waves.map((w) => ({ ro: w.readOnly, len: w.calls.length }))).toEqual([
      { ro: true, len: 3 },
      { ro: false, len: 1 },
      { ro: true, len: 2 },
    ]);

    let stepNo = 0;
    const client: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        stepNo++;
        if (stepNo === 1) {
          sampleCalls.forEach((c, idx) => {
            // noop
            void idx;
          });
          for (let i = 0; i < sampleCalls.length; i++) {
            const c = sampleCalls[i]!;
            yield {
              type: "tool_call_delta",
              index: i,
              id: c.id,
              name: c.name,
              argumentsDelta: c.arguments,
            };
          }
          yield { type: "done", finishReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", text: "全部波次完成" };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const messages: Message[] = [{ role: "user", content: "混合读写任务" }];
    for await (const _ev of runAgentLoop({
      client,
      model: "mock-main",
      messages,
      tools: reg,
      cwd: workDir,
      maxParallelTools: 2, // 验证有界并发上限=2
    })) {
      // drain
    }

    expect(peakConcurrency).toBe(2);
    const barrierIdx = timeline.indexOf("barrier:edit:M1");
    expect(barrierIdx).toBeGreaterThan(0);
    // Wave 1 的所有 end 必须在写屏障之前；Wave 2 的所有 start 必须在写屏障之后
    expect(timeline.indexOf("end:read:A")).toBeLessThan(barrierIdx);
    expect(timeline.indexOf("end:bash:git status")).toBeLessThan(barrierIdx);
    expect(timeline.indexOf("end:read:B")).toBeLessThan(barrierIdx);
    expect(timeline.indexOf("start:read:C")).toBeGreaterThan(barrierIdx);
    expect(timeline.indexOf("start:read:D")).toBeGreaterThan(barrierIdx);
  });

  test("Pillar 3b: AgentLoop 触顶收尾（wrapup）不打穿主会话 Prompt Cache 热态，且 workspaceSnapshotHook 跳过只读 bash 与隔离 worktree", async () => {
    let now = 1_000_000;
    const cacheMgr = new PromptCacheManager({
      humanPaced: true,
      nowFn: () => now,
      resolveRoute: (m) => ({
        routeKey: `anthropic|anthropic|https://api.anthropic.com|${m}`,
        provider: "anthropic",
        api: "anthropic",
        baseUrl: "https://api.anthropic.com",
        model: m,
      }),
    });

    const observedOptions: StreamChatOptions[] = [];
    const rawClient: LLMClient = {
      async *streamChat(opts: StreamChatOptions): AsyncGenerator<StreamEvent> {
        observedOptions.push(opts);
        if (opts.tools && opts.tools.length === 0) {
          yield { type: "text_delta", text: "触顶收尾总结" };
          yield {
            type: "usage",
            usage: { promptTokens: 4500, completionTokens: 50, totalTokens: 4550 },
          };
          yield { type: "done", finishReason: "stop" };
          return;
        }
        yield {
          type: "tool_call_delta",
          index: 0,
          id: `c_${observedOptions.length}`,
          name: "glob",
          argumentsDelta: '{"pattern":"*.ts"}',
        };
        yield {
          type: "usage",
          usage: {
            promptTokens: 4500,
            completionTokens: 40,
            cachedInputTokens: 4000,
            totalTokens: 4540,
          },
        };
        yield { type: "done", finishReason: "tool_calls" };
      },
    };
    const observedClient = new PromptCacheObservingLLMClient(rawClient, cacheMgr);
    const msgs: Message[] = [
      { role: "system", content: "SYS" },
      { role: "user", content: "调研" },
    ];

    for await (const _ev of runAgentLoop({
      client: observedClient,
      model: "claude-sonnet-4-5",
      messages: msgs,
      tools: createBuiltinRegistry(),
      cwd: workDir,
      maxSteps: 1,
    })) {
      // drain
    }

    // 第 1 步已将主路由推入 warm 态；第 2 次请求为 tools=[] 的 wrapup，不得重置主路由热态且 cacheTtl 强制为 "off"
    expect(observedOptions).toHaveLength(2);
    expect(observedOptions[1]!.purpose).toBe("wrapup");
    expect(observedOptions[1]!.cacheTtl).toBe("off");
    expect(cacheMgr.getSnapshot().state).toBe("warm");

    // 验证 workspaceSnapshotHook 跳过只读 bash 与非主目录 worktree
    const snapMgr = new SnapshotManager({ cwd: workDir });
    setActiveSnapshotManager(snapMgr);
    await writeFile(join(workDir, "hello.txt"), "v1", "utf-8");

    await workspaceSnapshotHook.beforeTool?.({
      step: 1,
      call: { id: "b1", name: "bash", arguments: '{"command":"git status"}' },
      cwd: workDir,
    });
    expect(snapMgr.head()).toBeNull(); // 只读 bash 不触发基线快照

    const otherWorktreeDir = join(workDir, "wt-isolated");
    await mkdir(otherWorktreeDir, { recursive: true });
    await workspaceSnapshotHook.beforeTool?.({
      step: 1,
      call: { id: "w1", name: "write", arguments: '{"path":"a.ts"}' },
      cwd: otherWorktreeDir,
    });
    expect(snapMgr.head()).toBeNull(); // 隔离 worktree 不触发主工作区快照
  });

  test("Pillar 4: Subagent 只读角色 bash 硬拦截、Token/费用落盘入账日预算，以及 worktree 忽略内部 .forkagent 溢出产物", async () => {
    const tracesDir = join(workDir, ".forkagent", "traces");
    let subStep = 0;
    const subClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        subStep++;
        if (subStep === 1) {
          yield {
            type: "tool_call_delta",
            index: 0,
            id: "sub_bash_bad",
            name: "bash",
            argumentsDelta: JSON.stringify({ command: "echo pwned > hacked.txt" }),
          };
          yield {
            type: "usage",
            usage: { promptTokens: 2000, completionTokens: 100, totalTokens: 2100 },
          };
          yield { type: "done", finishReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", text: "已确认只读拦截生效" };
        yield {
          type: "usage",
          usage: { promptTokens: 2200, completionTokens: 80, totalTokens: 2280 },
        };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const mgr = new SubagentManager({
      cwd: workDir,
      client: subClient,
      model: "claude-sonnet-4-5",
      fastModel: "claude-haiku-4-5",
      tools: createBuiltinRegistry(),
      tracesDir,
      projectStorePath: join(workDir, ".forkagent", "subagents.yml"),
      globalStorePath: join(workDir, ".forkagent", "global-subagents.yml"),
    });

    const res = await mgr.run({
      agent: "researcher",
      task: "尝试调研并验证只读边界",
    });
    expect(res.ok).toBe(true);
    // hacked.txt 绝未被写出
    expect(await Bun.file(join(workDir, "hacked.txt")).exists()).toBe(false);
    // Token 与成本已统计并写入 tracesDir 供日预算与 /usage 汇总
    expect(res.usage?.totalTokens).toBe(4380);
    expect((res.estimatedCostUsd ?? 0) > 0).toBe(true);
    const formatted = formatSubagentResult(res);
    expect(formatted).toContain("tokens=4380");
    expect(formatted).toContain("cost=$");

    const daily = summarizeDailyTraces(tracesDir);
    expect(daily.totalPromptTokens).toBe(4200);
    expect(daily.estimatedCostUsd).toBeGreaterThan(0);
    const guard = new BudgetGuard(tracesDir, {
      dailyUsd: 0.0001,
      warnRatio: 0.8,
      maxTokensPerTurn: 0,
      cooldownMs: 60_000,
    });
    expect(guard.evaluate().status).toBe("exhausted");

    // 验证 git worktree 内部产生 .forkagent/tool-outputs 溢出文件且无 .gitignore 时，不会被误判为 dirty 残留
    await runExecProcess("git", ["init"], { cwd: workDir });
    await runExecProcess("git", ["config", "user.email", "test@example.com"], { cwd: workDir });
    await runExecProcess("git", ["config", "user.name", "Test"], { cwd: workDir });
    await writeFile(join(workDir, "app.ts"), "export const v = 1;\n", "utf-8");
    await runExecProcess("git", ["add", "app.ts"], { cwd: workDir });
    await runExecProcess("git", ["commit", "-m", "init"], { cwd: workDir });

    const wt = await createSubagentWorktree(workDir, "researcher");
    try {
      await mkdir(join(wt.path, ".forkagent", "tool-outputs"), { recursive: true });
      await writeFile(
        join(wt.path, ".forkagent", "tool-outputs", "read-1.txt"),
        "spilled",
        "utf-8",
      );
      const changes = await inspectWorktreeChanges(wt.path, wt.baseCommit);
      expect(changes.dirty).toBe(false);
    } finally {
      await removeSubagentWorktree(wt);
    }
  });

  test("Pillar 5: RpcEngine 挂载权限引擎（拦截 deny 规则与 plan 只读模式）并冻结 SystemPrompt 增量保护 Prompt Cache", async () => {
    await mkdir(join(workDir, ".forkagent"), { recursive: true });
    await writeFile(
      join(workDir, "forkagent.local.yml"),
      [
        "permissions:",
        '  deny:',
        '    - "write(.env*)"',
      ].join("\n"),
      "utf-8",
    );

    const config = loadConfig({ cwd: workDir });
    const tools = createBuiltinRegistry();
    const hooks = new HookManager();
    const plugins = new PluginKernel({ cwd: workDir, tools, hooks });

    const seenSystemPrompts: string[] = [];
    const seenTailUserMessages: string[] = [];
    let turnCall = 0;
    const rpcClient: LLMClient = {
      async *streamChat(opts: StreamChatOptions): AsyncGenerator<StreamEvent> {
        turnCall++;
        const sys = opts.messages.find((m) => m.role === "system");
        if (sys) seenSystemPrompts.push(sys.content);
        const lastUser = [...opts.messages].reverse().find((m) => m.role === "user");
        if (lastUser) seenTailUserMessages.push(lastUser.content);

        // 首轮尝试写被 deny 规则保护的 .env 文件
        if (turnCall === 1) {
          yield {
            type: "tool_call_delta",
            index: 0,
            id: "rpc_w_env",
            name: "write",
            argumentsDelta: JSON.stringify({ path: ".env.prod", content: "SECRET=1" }),
          };
          yield { type: "done", finishReason: "tool_calls" };
          return;
        }
        // 第 3 次调用（第二轮切换到 plan 模式后）尝试写普通文件 src.ts
        if (turnCall === 3) {
          yield {
            type: "tool_call_delta",
            index: 0,
            id: "rpc_w_plan",
            name: "write",
            argumentsDelta: JSON.stringify({ path: "src.ts", content: "export {};" }),
          };
          yield { type: "done", finishReason: "tool_calls" };
          return;
        }

        const lastTool = [...opts.messages].reverse().find((m) => m.role === "tool");
        yield { type: "text_delta", text: lastTool?.content ?? "ok" };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const engine = new RpcEngine({
      client: rpcClient,
      config,
      tools,
      hooks,
      plugins,
      sessionsDir: join(workDir, ".forkagent", "sessions"),
    });

    // Turn 1: deny 规则 write(.env*) 在 RPC 引擎硬拦截
    const r1 = await engine.dispatch({
      jsonrpc: "2.0",
      id: 1,
      method: "agent.prompt",
      params: { prompt: "请创建配置文件" },
    });
    expect("result" in r1).toBe(true);
    expect(await Bun.file(join(workDir, ".env.prod")).exists()).toBe(false);
    expect((r1 as { result: { text: string } }).result.text).toContain("拒绝");

    // 切换 RPC 为 plan 只读模式，并模拟会话中途 runtime.systemPrompt 追加了新画像行
    const modeRes = await engine.dispatch({
      jsonrpc: "2.0",
      id: 2,
      method: "agent.setPermissionMode",
      params: { mode: "plan" },
    });
    expect(
      "result" in modeRes &&
        (modeRes.result as { permissionMode: string }).permissionMode,
    ).toBe("plan");

    (engine as unknown as { runtime: { systemPrompt: string } }).runtime.systemPrompt +=
      "\n- 用户偏好：始终优先使用表驱动架构";

    // Turn 2: plan 模式下写 src.ts 被硬拦截，且 messages[0] 保持冻结不变、增量进入 <context_delta>
    const r2 = await engine.dispatch({
      jsonrpc: "2.0",
      id: 3,
      method: "agent.prompt",
      params: { prompt: "实现模块" },
    });
    expect("result" in r2).toBe(true);
    expect(await Bun.file(join(workDir, "src.ts")).exists()).toBe(false);
    expect(seenSystemPrompts[0]).toBe(seenSystemPrompts[2]);
    expect(seenTailUserMessages[2]).toContain("<context_delta");
    expect(seenTailUserMessages[2]).toContain("始终优先使用表驱动架构");
  });

  test("Deep Audit Regressions: 数字对象键防误剥行号、非对称缩进重定基线、非 user 尾消息热缓存零回溯篡改、RPC afterTurn 闭环与 skills.extra_dirs YAML 合并", async () => {
    // 1) 200: "OK" / 404: "Not Found" 非连续数字键名绝不误判为 read 行号前缀
    const codesFile = join(workDir, "codes.ts");
    await writeTool.execute(
      {
        path: codesFile,
        content: [
          "export const HTTP_TEXT = {",
          '  200: "OK",   ',
          '  404: "Not Found",',
          "};",
        ].join("\n"),
      },
      { cwd: workDir },
    );
    const numKeyEdit = await editTool.execute(
      {
        path: codesFile,
        oldText: '200: "OK",\n404: "Not Found",',
        newText: '200: "Success",\n404: "Missing",',
      },
      { cwd: workDir },
    );
    expect(numKeyEdit.isError).toBeFalsy();
    const codesAfter = await readFile(codesFile, "utf-8");
    expect(codesAfter).toContain('  200: "Success",\n  404: "Missing",');

    // 2) 非对称缩进重定基线：oldText 误多写 4 格，newText 写 0 格（含内层 +2 格嵌套），原文件实际为 2 格 -> 精准重定为 [2, 4, 2] 不压扁嵌套
    const nestFile = join(workDir, "nested.ts");
    await writeTool.execute(
      {
        path: nestFile,
        content: [
          "function run() {",
          "  if (ready) {",
          "    doOldWork();",
          "  }",
          "}",
        ].join("\n"),
      },
      { cwd: workDir },
    );
    const asymEdit = await editTool.execute(
      {
        path: nestFile,
        oldText: "    if (ready) {\n      doOldWork();\n    }",
        newText: "if (ready) {\n  doNewWork();\n}",
      },
      { cwd: workDir },
    );
    expect(asymEdit.isError).toBeFalsy();
    const nestAfter = await readFile(nestFile, "utf-8");
    expect(nestAfter).toContain("  if (ready) {\n    doNewWork();\n  }");

    // 3) 热态 ContextPipeline 若传入末尾为 assistant/tool 的消息列表，绝不向前回溯篡改历史中间的 user 消息
    const midTurnMsgs: Message[] = [
      { role: "system", content: "SYS" },
      { role: "user", content: "原始历史用户提问" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "r_mid", name: "read", arguments: '{"path":"a.ts"}' }],
      },
      { role: "tool", toolCallId: "r_mid", name: "read", content: "1: const a = 1;\n".repeat(20) },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "w_mid", name: "write", arguments: '{"path":"a.ts"}' }],
      },
      { role: "tool", toolCallId: "w_mid", name: "write", content: "已写入 a.ts" },
      { role: "assistant", content: "已完成修改" },
    ];
    const warmSnapshotPipe = runContextPipeline({
      messages: midTurnMsgs,
      cacheWarm: true,
      contextPressureRatio: 0.2,
    });
    expect(warmSnapshotPipe.staleUnreadFiles).toEqual(["a.ts"]);
    expect(warmSnapshotPipe.messages[1]!.content).toBe("原始历史用户提问");

    // 4) 验证 loadConfig 跨 forkagent.yml 与 forkagent.local.yml 正确加载并合并 permissions 与 skills.extra_dirs，且 RpcEngine 执行 afterTurn Hook
    const extraSkillDir = join(workDir, "ext-skills");
    await mkdir(join(extraSkillDir, "custom-audit-skill"), { recursive: true });
    await writeFile(
      join(extraSkillDir, "custom-audit-skill", "SKILL.md"),
      "---\nname: custom-audit-skill\ndescription: 外部目录技能测试\n---\n步骤说明\n",
      "utf-8",
    );
    await writeFile(
      join(workDir, "forkagent.yml"),
      [
        "skills:",
        "  extra_dirs:",
        '    - "./ext-skills"',
        "permissions:",
        "  deny:",
        '    - "write(secrets/*)"',
      ].join("\n"),
      "utf-8",
    );
    await writeFile(
      join(workDir, "forkagent.local.yml"),
      [
        "permissions:",
        "  allow:",
        '    - "bash(bun test*)"',
      ].join("\n"),
      "utf-8",
    );

    const mergedCfg = loadConfig({ cwd: workDir });
    expect(mergedCfg.permissions.deny).toEqual(["write(secrets/*)"]);
    expect(mergedCfg.permissions.allow).toEqual(["bash(bun test*)"]);
    expect(mergedCfg.skills.some((s) => s.name === "custom-audit-skill")).toBe(
      true,
    );

    let afterTurnFired = 0;
    const hooks = new HookManager();
    hooks.use({
      name: "test-after-turn",
      description: "verify rpc afterTurn",
      source: "project",
      afterTurn() {
        afterTurnFired++;
      },
    });
    const tools = createBuiltinRegistry();
    const plugins = new PluginKernel({ cwd: workDir, tools, hooks });
    const simpleClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield { type: "text_delta", text: "afterTurn ok" };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const engine = new RpcEngine({
      client: simpleClient,
      config: mergedCfg,
      tools,
      hooks,
      plugins,
      sessionsDir: join(workDir, ".forkagent", "sessions-2"),
    });
    await engine.dispatch({
      jsonrpc: "2.0",
      id: 99,
      method: "agent.prompt",
      params: { prompt: "验证 afterTurn" },
    });
    expect(afterTurnFired).toBe(1);
  });
});
