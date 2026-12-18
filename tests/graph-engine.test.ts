import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProjectDataDir } from "../src/paths.ts";
import {
  applyGraphUpdates,
  applyWorktreePatchesToMain,
  compileWorkflowYaml,
  createInitialGraphState,
  evaluateGraphCondition,
  GraphCheckpointStore,
  resolveIsolationMode,
  runGraphEngine,
  validateGraphDef,
} from "../src/agent/graph/index.ts";
import { HookManager } from "../src/agent/hooks.ts";
import type { PatternEvent } from "../src/agent/patterns/types.ts";
import {
  discoverWorkflows,
  isWorkflowReadOnly,
  matchWorkflowTrigger,
  workflowPattern,
} from "../src/agent/patterns/workflow.ts";
import { prepareRoutedTurn } from "../src/agent/routed-turn.ts";
import { loadConfig } from "../src/config.ts";
import type { LLMClient, Message, StreamEvent } from "../src/llm/types.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { createLoopToolsPlugin } from "../src/plugin/loop-tools-plugin.ts";
import { createSubagentWorktree, listSubagentWorktrees } from "../src/subagent/worktree.ts";
import { ToolRegistry } from "../src/tools/types.ts";

async function collectEvents(
  gen: AsyncGenerator<PatternEvent>,
): Promise<PatternEvent[]> {
  const out: PatternEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

const dummyClient: LLMClient = {
  async *streamChat(): AsyncGenerator<StreamEvent> {
    yield { type: "text_delta", text: "SYNTH_OK" };
    yield { type: "done", finishReason: "stop" };
  },
};

describe("Graph Engineering 状态机内核（Stage 1–3）", () => {
  test("内置 workflows/graph-delivery.yml 编译与静态拓扑校验通过", () => {
    const filePath = join(process.cwd(), "workflows", "graph-delivery.yml");
    const raw = readFileSync(filePath, "utf-8");
    const graph = compileWorkflowYaml(raw, filePath, "builtin");

    expect(graph.format).toBe("graph");
    expect(graph.name).toBe("graph-delivery");
    expect(graph.entryNodes).toEqual(["plan"]);
    expect(graph.nodes.map((n) => n.id)).toEqual([
      "plan",
      "research",
      "code",
      "review",
      "reduce",
      "verify",
      "human_gate",
      "synthesize",
    ]);
    const validation = validateGraphDef(graph);
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);
  });

  test("静态校验拦截悬空边与未标记 feedback 的隐式环路", () => {
    const badYaml = [
      "name: cyclic",
      "nodes:",
      "  - id: a",
      "    kind: shell",
      "    command: echo a",
      "  - id: b",
      "    kind: shell",
      "    command: echo b",
      "edges:",
      "  - { from: a, to: b }",
      "  - { from: b, to: a }",
      "  - { from: a, to: ghost }",
    ].join("\n");
    const graph = compileWorkflowYaml(badYaml, "cyclic.yml", "project");
    const res = validateGraphDef(graph);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes("ghost"))).toBe(true);
    expect(res.errors.some((e) => e.includes("feedback"))).toBe(true);
  });

  test("表达式求值器支持复合逻辑、数值比较与 GraphState 预算/访问次数", () => {
    const state = createInitialGraphState({
      input: "fix bug",
      cwd: "/tmp",
      maxSteps: 20,
      usdLimit: 1.0,
    });
    state.lastOk = false;
    state.budget.usedSteps = 6;
    state.budget.nodeVisits.code = 2;
    state.human.choice = "继续修复";

    expect(
      evaluateGraphCondition(
        "{{state.last_ok}} == false && {{state.budget.remaining_steps}} > 5 && {{state.visits.code}} < 3",
        state,
      ),
    ).toBe(true);
    expect(
      evaluateGraphCondition(
        "{{state.visits.code}} >= 3 || {{state.human.choice}} == 继续修复",
        state,
      ),
    ).toBe(true);
    expect(
      evaluateGraphCondition("{{state.budget.remaining_steps}} < 5", state),
    ).toBe(false);
  });

  test("Reducer 确定性合并：并发更新按节点 ID 排序并支持 unique_by_source / sum / merge", () => {
    const state = createInitialGraphState({ input: "test", cwd: "/tmp" });
    applyGraphUpdates(
      state,
      [
        {
          nodeId: "z_node",
          update: {
            stepResult: { id: "z_node", ok: true, output: "z" },
            data: { score: 3, meta: { b: 2 } },
            evidence: [{ source: "shared", ok: true, summary: "from-z" }],
          },
        },
        {
          nodeId: "a_node",
          update: {
            stepResult: { id: "a_node", ok: true, output: "a" },
            data: { score: 5, meta: { a: 1 } },
            evidence: [{ source: "shared", ok: false, summary: "from-a" }],
          },
        },
      ],
      {
        score: { kind: "sum" },
        meta: { kind: "merge" },
        evidence: { kind: "unique_by_source" },
      },
    );

    expect(state.data.score).toBe(8);
    expect(state.data.meta).toEqual({ a: 1, b: 2 });
    // a_node 先执行、z_node 后执行，故 unique_by_source 确定性保留 z_node 最新值
    expect(state.evidence).toHaveLength(1);
    expect(state.evidence[0]?.summary).toBe("from-z");
  });

  test("并发隔离策略 resolveIsolationMode：只读→readonly，并行写→worktree，串行/非Git→direct", () => {
    const readNode = { id: "r", kind: "loop" as const, mutates: false };
    const writeNode = { id: "w", kind: "loop" as const, mutates: true };
    const parallelWave = {
      waveIndex: 1,
      waveNodeIds: ["r", "w"],
      waveSize: 2,
      waveHasMutatingNode: true,
    };
    const serialWave = {
      waveIndex: 1,
      waveNodeIds: ["w"],
      waveSize: 1,
      waveHasMutatingNode: true,
    };

    expect(resolveIsolationMode(readNode, parallelWave, true)).toBe("readonly");
    expect(resolveIsolationMode(writeNode, parallelWave, true)).toBe("worktree");
    expect(resolveIsolationMode(writeNode, parallelWave, false)).toBe("direct");
    expect(resolveIsolationMode(writeNode, serialWave, true)).toBe("direct");
  });

  test("真依赖 fan-out → reducer → verify → feedback 环回修复 → synthesize 全链路", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-graph-loop-"));
    try {
      mkdirSync(join(dir, ".forkagent", "workflows"), { recursive: true });
      const flagFile = join(dir, "fixed.flag");
      const wfPath = join(dir, ".forkagent", "workflows", "self-heal.yml");
      writeFileSync(
        wfPath,
        [
          "name: self-heal",
          "description: 验证失败经 feedback 环回修复后通过",
          "nodes:",
          "  - id: research",
          "    kind: shell",
          '    command: "echo found-context"',
          "  - id: fix",
          "    kind: shell",
          "    max_visits: 3",
          `    command: 'if [ -f "${flagFile}" ]; then echo ALREADY_FIXED; else echo FIRST_TRY; fi'`,
          "  - id: reduce",
          "    kind: fn",
          "    fn: builtin:merge_evidence_and_artifacts",
          "  - id: verify",
          "    kind: verify",
          "    verify:",
          "      detect_tampering: false",
          "      commands:",
          `        - 'if [ -f "${flagFile}" ]; then echo PASS; else touch "${flagFile}"; exit 1; fi'`,
          "  - id: done_summary",
          "    kind: llm",
          "    prompt: '总结: {{steps.reduce.output}}'",
          "edges:",
          "  - { from: research, to: reduce }",
          "  - { from: fix, to: reduce }",
          "  - { from: reduce, to: verify }",
          '  - { from: verify, to: done_summary, when: "{{state.last_ok}} == true" }',
          '  - { from: verify, to: fix, kind: feedback, when: "{{state.last_ok}} == false && {{state.visits.fix}} < 3" }',
        ].join("\n"),
        "utf-8",
      );

      const messages: Message[] = [{ role: "user", content: "self-heal" }];
      const events = await collectEvents(
        workflowPattern.run({
          client: dummyClient,
          model: "brain",
          messages,
          tools: new ToolRegistry(),
          cwd: dir,
          patternArgs: "self-heal",
        }),
      );

      const doneEv = events.find((e) => e.type === "done");
      expect(doneEv?.type === "done" && doneEv.finishReason).toBe("stop");
      expect(messages[messages.length - 1]?.content).toContain("SYNTH_OK");

      const store = new GraphCheckpointStore(getProjectDataDir(dir, "graphs"));
      const runs = store.listRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0]?.status).toBe("completed");
      const latest = store.getLatestCheckpoint(runs[0]!.runId);
      // fix 执行了 2 次（首次失败后经 feedback 环回修复一次）
      expect(latest?.state.budget.nodeVisits.fix).toBe(2);
      expect(latest?.state.steps.verify?.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Human Interrupt 暂停落盘 Checkpoint，并支持 resume 注入决策与 fork 分叉重跑", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-graph-hitl-"));
    try {
      mkdirSync(join(dir, ".forkagent", "workflows"), { recursive: true });
      writeFileSync(
        join(dir, ".forkagent", "workflows", "hitl-flow.yml"),
        [
          "name: hitl-flow",
          "description: 测试 HITL 暂停与恢复/分叉",
          "nodes:",
          "  - id: prep",
          "    kind: shell",
          '    command: "echo prep-ok"',
          "  - id: approve",
          "    kind: human",
          "    human:",
          '      question: "是否发布到生产环境？"',
          "      options:",
          "        - 发布",
          "        - 取消",
          "      pause_on_headless: true",
          "  - id: deploy",
          "    kind: shell",
          '    command: "echo DEPLOYED_{{state.human.choice}}"',
          "edges:",
          "  - { from: prep, to: approve }",
          '  - { from: approve, to: deploy, when: "{{state.human.choice}} == 发布" }',
          "  - { from: approve, to: __end__, else: true }",
        ].join("\n"),
        "utf-8",
      );

      // 1. Headless 首次运行应在 approve 节点暂停并落盘 Checkpoint
      const msgs1: Message[] = [{ role: "user", content: "hitl-flow" }];
      const ev1 = await collectEvents(
        workflowPattern.run({
          client: dummyClient,
          model: "brain",
          messages: msgs1,
          tools: new ToolRegistry(),
          cwd: dir,
          patternArgs: "hitl-flow",
        }),
      );
      const done1 = ev1.find((e) => e.type === "done");
      expect(done1?.type === "done" && done1.finishReason).toBe("paused_for_human");

      const store = new GraphCheckpointStore(getProjectDataDir(dir, "graphs"));
      const runs = store.listRuns();
      expect(runs).toHaveLength(1);
      const runId = runs[0]!.runId;
      const pausedCpId = runs[0]!.lastCheckpointId;
      expect(runs[0]?.status).toBe("paused_for_human");

      // 2. 使用 resume 注入人工选择 "发布"，从断点继续跑完 deploy
      const msgs2: Message[] = [{ role: "user", content: `resume ${runId}` }];
      const ev2 = await collectEvents(
        workflowPattern.run({
          client: dummyClient,
          model: "brain",
          messages: msgs2,
          tools: new ToolRegistry(),
          cwd: dir,
          patternArgs: `resume ${runId} --choice "发布"`,
        }),
      );
      const done2 = ev2.find((e) => e.type === "done");
      expect(done2?.type === "done" && done2.finishReason).toBe("stop");
      expect(
        ev2.some(
          (e) =>
            e.type === "tool_call_end" &&
            e.result.output.includes("DEPLOYED_发布"),
        ),
      ).toBe(true);

      // 3. 使用 fork 从暂停检查点分叉出新 run，并选择 "取消" 走 __end__
      const msgs3: Message[] = [{ role: "user", content: `fork ${runId}` }];
      const ev3 = await collectEvents(
        workflowPattern.run({
          client: dummyClient,
          model: "brain",
          messages: msgs3,
          tools: new ToolRegistry(),
          cwd: dir,
          patternArgs: `fork ${runId} ${pausedCpId} --choice "取消"`,
        }),
      );
      const done3 = ev3.find((e) => e.type === "done");
      expect(done3?.type === "done" && done3.finishReason).toBe("stop");
      expect(
        ev3.some(
          (e) =>
            e.type === "tool_call_end" &&
            e.result.output.includes("DEPLOYED_"),
        ),
      ).toBe(false);
      expect(store.listRuns()).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("真实 Git Worktree 隔离写 → Reducer 3-way 合并回主工作区 → 自动清理分支", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-graph-wt-"));
    try {
      spawnSync("git", ["init"], { cwd: dir });
      spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
      spawnSync("git", ["config", "user.name", "Test"], { cwd: dir });
      writeFileSync(join(dir, "app.txt"), "v1\n", "utf-8");
      spawnSync("git", ["add", "-A"], { cwd: dir });
      spawnSync("git", ["commit", "-m", "init"], { cwd: dir });

      const wt = await createSubagentWorktree(dir, "graph-code");
      writeFileSync(join(wt.path, "app.txt"), "v2-from-worktree\n", "utf-8");
      const diffRes = spawnSync("git", ["diff", wt.baseCommit || "HEAD"], {
        cwd: wt.path,
        encoding: "utf-8",
      });
      expect(diffRes.stdout).toContain("v2-from-worktree");

      const mergeRes = await applyWorktreePatchesToMain(dir, [
        {
          id: "patch:code",
          kind: "patch",
          value: diffRes.stdout,
          meta: {
            branch: wt.branch,
            path: wt.path,
            repoRoot: wt.repoRoot,
            applied: false,
          },
        },
      ]);

      expect(mergeRes.ok).toBe(true);
      expect(mergeRes.appliedIds).toEqual(["patch:code"]);
      // 主工作区真实收到隔离分支的改动
      expect(readFileSync(join(dir, "app.txt"), "utf-8").replace(/\r\n/g, "\n")).toBe("v2-from-worktree\n");
      // 临时 worktree 已被自动清理，无残留
      expect(existsSync(wt.path)).toBe(false);
      expect(await listSubagentWorktrees(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("USD 费用预算真实扣减并门控 feedback 环回边转入 human_gate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-graph-usd-"));
    try {
      mkdirSync(join(dir, ".forkagent", "workflows"), { recursive: true });
      writeFileSync(
        join(dir, ".forkagent", "workflows", "usd-guard.yml"),
        [
          "name: usd-guard",
          "description: 验证费用预算耗尽阻断环回并转入人工门禁",
          "state:",
          "  budget:",
          "    max_steps: 20",
          "    usd_limit: 0.001",
          "nodes:",
          "  - id: draft",
          "    kind: llm",
          "    max_visits: 5",
          '    prompt: "write draft"',
          "  - id: check",
          "    kind: gate",
          '    prompt: "false"',
          "  - id: human_gate",
          "    kind: human",
          "    human:",
          '      question: "预算已耗尽，是否继续？"',
          "      pause_on_headless: true",
          "edges:",
          "  - { from: draft, to: check }",
          '  - { from: check, to: draft, kind: feedback, when: "{{state.last_ok}} == false" }',
          "  - { from: check, to: human_gate, else: true }",
        ].join("\n"),
        "utf-8",
      );

      const expensiveClient: LLMClient = {
        async *streamChat() {
          yield {
            type: "usage",
            usage: { promptTokens: 5000, completionTokens: 2000, totalTokens: 7000 },
          };
          yield { type: "text_delta", text: "draft-out" };
          yield { type: "done", finishReason: "stop" };
        },
      };

      const events = await collectEvents(
        workflowPattern.run({
          client: expensiveClient,
          model: "gpt-4o",
          messages: [{ role: "user", content: "usd-guard" }],
          tools: new ToolRegistry(),
          cwd: dir,
          patternArgs: "usd-guard",
        }),
      );

      // 费用超限后 feedback 被拦截，else 边自动路由至 human_gate 暂停
      const doneEv = events.find((e) => e.type === "done");
      expect(doneEv?.type === "done" && doneEv.finishReason).toBe("paused_for_human");
      expect(
        events.some(
          (e) => e.type === "pattern_phase" && e.phase.includes("环回边拦截"),
        ),
      ).toBe(true);
      const store = new GraphCheckpointStore(getProjectDataDir(dir, "graphs"));
      const latest = store.getLatestCheckpoint(store.listRuns()[0]!.runId);
      expect((latest?.state.budget.usedUsd ?? 0) > 0.001).toBe(true);
      expect(latest?.state.budget.nodeVisits.draft).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("AI 自主感知闭环：loop-tools 注册 run_workflow、冻结缓存前缀并支持中途增量发现", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-graph-ai-"));
    try {
      const tools = new ToolRegistry();
      const hooks = new HookManager();
      const config = loadConfig({ cwd: dir });
      const kernel = new PluginKernel({ cwd: dir, tools, hooks });
      await kernel.register(
        createLoopToolsPlugin({
          client: dummyClient,
          config,
          tools,
          hooks,
          sessionsDir: join(dir, ".forkagent", "sessions"),
        }),
      );

      expect(Boolean(tools.get("run_workflow"))).toBe(true);

      // 1. 首轮冻结基线指引包含 run_workflow 与内置 graph-delivery
      const turn1: Message[] = [
        { role: "system", content: "SYS_BASE" },
        { role: "user", content: "hi" },
      ];
      await hooks.runBeforeModel({
        step: 1,
        cwd: dir,
        model: config.model,
        messages: turn1,
        toolNames: tools.list().map((t) => t.definition.name),
      });
      const frozenSys = turn1[0]!.content;
      expect(frozenSys).toContain("run_workflow");
      expect(frozenSys).toContain("graph-delivery");

      // 2. 会话中途新增自定义工作流，不修改 system 前缀，改以 <workflows_delta> 挂尾
      mkdirSync(join(dir, ".forkagent", "workflows"), { recursive: true });
      writeFileSync(
        join(dir, ".forkagent", "workflows", "custom-check.yml"),
        [
          "name: custom-check",
          "description: 自定义检查流",
          "steps:",
          "  - id: ping",
          "    type: shell",
          '    command: "echo CUSTOM_WF_OK"',
        ].join("\n"),
        "utf-8",
      );

      const turn2: Message[] = [
        { role: "system", content: frozenSys },
        { role: "user", content: "hi" },
        { role: "assistant", content: "ok" },
        { role: "user", content: "run custom" },
      ];
      await hooks.runBeforeModel({
        step: 1,
        cwd: dir,
        model: config.model,
        messages: turn2,
        toolNames: tools.list().map((t) => t.definition.name),
      });
      expect(turn2[0]!.content).toBe(frozenSys);
      expect(turn2[3]!.content).toContain("<workflows_delta>");
      expect(turn2[3]!.content).toContain("custom-check");

      // 3. AI 直接调用 run_workflow 工具执行自定义工作流
      const res = await tools.execute(
        "run_workflow",
        JSON.stringify({ action: "run", name: "custom-check" }),
        { cwd: dir },
      );
      expect(res.isError).toBe(false);
      expect(res.output).toContain("[workflow:stop");
      expect(res.output).toContain("ping");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("跨状态声明式 triggers 防快车道误杀、只读判定与挂起检查点自动唤醒（不破缓存前缀）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-graph-trigger-"));
    try {
      mkdirSync(join(dir, ".forkagent", "workflows"), { recursive: true });
      writeFileSync(
        join(dir, ".forkagent", "workflows", "db-audit.yml"),
        [
          "name: db-audit",
          "description: 只读数据库巡检",
          "triggers:",
          "  - 数据库巡检",
          "steps:",
          "  - id: check",
          "    type: shell",
          '    command: "echo OK"',
        ].join("\n"),
        "utf-8",
      );

      // 1. 声明式 trigger 命中与只读/可写判定
      const matched = matchWorkflowTrigger("请帮我做一次数据库巡检", dir);
      expect(matched?.name).toBe("db-audit");
      expect(isWorkflowReadOnly(matched!)).toBe(true);
      const deliveryWf = discoverWorkflows(dir).find((w) => w.name === "graph-delivery");
      expect(deliveryWf && isWorkflowReadOnly(deliveryWf)).toBe(false);

      // 2. 快车道原本可能裁掉非只读工具，命中声明式 trigger 时自动保留 run_workflow
      const tools = new ToolRegistry();
      const hooks = new HookManager();
      const config = loadConfig({ cwd: dir });
      const kernel = new PluginKernel({ cwd: dir, tools, hooks });
      await kernel.register(
        createLoopToolsPlugin({
          client: dummyClient,
          config,
          tools,
          hooks,
          sessionsDir: join(dir, ".forkagent", "sessions"),
        }),
      );

      const prepared = await prepareRoutedTurn({
        userQuery: "数据库巡检",
        client: dummyClient,
        mainModel: config.model,
        fastModel: config.fastModel,
        routing: config.routing,
        tools,
        cwd: dir,
        rulesOnly: true,
      });
      expect(Boolean(prepared.turnTools.get("run_workflow"))).toBe(true);

      // 3. 挂起检查点自动唤醒：仅当存在 paused_for_human 时挂尾 <pending_workflow_checkpoint>，不改 system
      const store = new GraphCheckpointStore(getProjectDataDir(dir, "graphs"));
      const state = createInitialGraphState({ input: "release", cwd: dir });
      state.human = {
        pendingNodeId: "approve",
        question: "是否发布？",
        options: ["发布", "取消"],
      };
      store.save({
        type: "checkpoint",
        checkpointId: "cp_pause_1",
        parentCheckpointId: null,
        runId: "run_pause_1",
        graphName: "hitl-flow",
        completedNodeIds: ["prep"],
        nextReadyNodes: ["approve"],
        status: "paused_for_human",
        state,
        createdAt: new Date().toISOString(),
      });

      const msgs: Message[] = [
        { role: "system", content: "SYS_FROZEN" },
        { role: "user", content: "同意发布" },
      ];
      await hooks.runBeforeModel({
        step: 1,
        cwd: dir,
        model: config.model,
        messages: msgs,
        toolNames: tools.list().map((t) => t.definition.name),
      });
      expect(msgs[0]!.content).toContain("工具路由决策矩阵");
      expect(msgs[1]!.content).toContain("<pending_workflow_checkpoint>");
      expect(msgs[1]!.content).toContain("run_pause_1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("T1 写操作幂等键：节点成功后模拟崩溃，resume 命中幂等键跳过重执行并复用上次输出", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-graph-idemp-"));
    try {
      const yaml = `
name: order-pay-flow
description: 订单支付幂等流
nodes:
  - id: charge
    kind: tool
    tool: mcp_pay_charge
    idempotency_key: "\${state.order_id}"
  - id: notify
    kind: fn
    fn: builtin:noop
    depends_on: [charge]
`;
      const graph = compileWorkflowYaml(yaml, join(dir, "order-pay-flow.yml"));
      expect(graph.nodes[0]!.idempotencyKey).toBe("${state.order_id}");

      const store = new GraphCheckpointStore(getProjectDataDir(dir, "graphs"));
      let chargeCalls = 0;
      let notifyCalls = 0;

      const state1 = createInitialGraphState({ input: "pay", cwd: dir });
      state1.data.order_id = "ORD-2026-001";

      // 1. 首次运行：charge 成功，notify 模拟崩溃失败
      const gen1 = runGraphEngine({
        graph,
        initialState: state1,
        runId: "run_order_1",
        checkpointHook: store.createEngineHook(null),
        executeNode: async (node) => {
          if (node.id === "charge") {
            chargeCalls++;
            return {
              nodeId: node.id,
              events: [],
              update: {
                stepResult: { id: node.id, ok: true, output: "charged:tx_998" },
              },
            };
          }
          notifyCalls++;
          return {
            nodeId: node.id,
            events: [],
            update: {
              stepResult: { id: node.id, ok: false, output: "simulated crash" },
            },
          };
        },
      });
      let res1;
      while (true) {
        const n = await gen1.next();
        if (n.done) {
          res1 = n.value;
          break;
        }
      }
      expect(res1.status).toBe("failed");
      expect(chargeCalls).toBe(1);
      expect(notifyCalls).toBe(1);

      const latestCp = store.getLatestCheckpoint("run_order_1");
      expect(latestCp?.idempotencyLog?.["ORD-2026-001"]?.stepResult.output).toBe("charged:tx_998");

      // 2. 模拟崩溃后从 charge 重新入队 resume：命中幂等键，charge 执行计数仍为 1 且复用上次输出
      const resumedState = structuredClone(latestCp!.state);
      const gen2 = runGraphEngine({
        graph,
        initialState: resumedState,
        runId: "run_order_1",
        checkpointHook: store.createEngineHook(null),
        resumeFrom: {
          parentCheckpointId: latestCp!.checkpointId,
          completedNodeIds: [],
          nextReadyNodes: ["charge"],
          idempotencyLog: latestCp!.idempotencyLog,
        },
        executeNode: async (node) => {
          if (node.id === "charge") {
            chargeCalls++;
            return {
              nodeId: node.id,
              events: [],
              update: {
                stepResult: { id: node.id, ok: true, output: "SHOULD_NOT_RUN" },
              },
            };
          }
          notifyCalls++;
          return {
            nodeId: node.id,
            events: [],
            update: {
              stepResult: { id: node.id, ok: true, output: "notified" },
            },
          };
        },
      });
      let res2;
      while (true) {
        const n = await gen2.next();
        if (n.done) {
          res2 = n.value;
          break;
        }
      }
      expect(res2.status).toBe("completed");
      expect(chargeCalls).toBe(1);
      expect(notifyCalls).toBe(2);
      expect(res2.state.steps.charge?.output).toContain("[skipped: idempotent replay]");
      expect(res2.state.steps.charge?.output).toContain("charged:tx_998");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Graph Saga 逆序补偿：reserve_stock → charge_pay → ship_order 失败时自动按 LIFO 逆序执行 refund_pay → release_stock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-graph-saga-"));
    try {
      const yaml = `
name: order-saga-flow
description: 多步写 Saga 补偿流
nodes:
  - id: reserve_stock
    kind: fn
    fn: builtin:noop
    compensate: release_stock
  - id: charge_pay
    kind: fn
    fn: builtin:noop
    depends_on: [reserve_stock]
    compensate: refund_pay
  - id: ship_order
    kind: fn
    fn: builtin:noop
    depends_on: [charge_pay]
  - id: release_stock
    kind: fn
    fn: builtin:noop
  - id: refund_pay
    kind: fn
    fn: builtin:noop
`;
      const graph = compileWorkflowYaml(yaml, join(dir, "saga.yml"));
      // 仅作补偿目标的节点绝不误入入口节点列表
      expect(graph.entryNodes).toEqual(["reserve_stock"]);

      const executionOrder: string[] = [];
      const gen = runGraphEngine({
        graph,
        initialState: createInitialGraphState({ input: "order", cwd: dir }),
        runId: "run_saga_1",
        executeNode: async (node) => {
          executionOrder.push(node.id);
          if (node.id === "ship_order") {
            return {
              nodeId: node.id,
              events: [],
              update: { stepResult: { id: node.id, ok: false, output: "carrier unavailable" } },
            };
          }
          return {
            nodeId: node.id,
            events: [],
            update: { stepResult: { id: node.id, ok: true, output: `ok:${node.id}` } },
          };
        },
      });

      let summary;
      while (true) {
        const n = await gen.next();
        if (n.done) {
          summary = n.value;
          break;
        }
      }

      expect(summary.status).toBe("failed");
      expect(summary.sagaCompensatedNodes).toEqual(["refund_pay", "release_stock"]);
      expect(executionOrder).toEqual([
        "reserve_stock",
        "charge_pay",
        "ship_order",
        "refund_pay",
        "release_stock",
      ]);
      expect(summary.state.steps.refund_pay?.ok).toBe(true);
      expect(summary.state.steps.release_stock?.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
