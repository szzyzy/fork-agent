import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveModelTuning } from "../src/agent/model-adapter.ts";
import { DEFAULT_ROUTING_CONFIG } from "../src/agent/model-router.ts";
import {
  createPermissionHook,
  PermissionEngine,
} from "../src/agent/permission.ts";
import {
  executeRoutedTurnStream,
  prepareRoutedTurn,
} from "../src/agent/routed-turn.ts";
import {
  classifyTurnPosture,
  resolveWriteGuardDecision,
} from "../src/agent/turn-posture.ts";
import { loadConfig } from "../src/config.ts";
import type { ModelProfile } from "../src/llm/model-probe.ts";
import type { LLMClient, Message, StreamEvent } from "../src/llm/types.ts";
import { ToolRegistry } from "../src/tools/types.ts";

function buildTestRegistry(): ToolRegistry {
  const reg = new ToolRegistry();
  reg.register({
    readOnly: true,
    definition: {
      name: "read",
      description: "read file",
      parameters: { type: "object", properties: {} },
    },
    execute: async () => ({ content: "ok" }),
  });
  reg.register({
    readOnly: true,
    definition: {
      name: "grep",
      description: "grep",
      parameters: { type: "object", properties: {} },
    },
    execute: async () => ({ content: "ok" }),
  });
  reg.register({
    readOnly: false,
    definition: {
      name: "write",
      description: "write file",
      parameters: { type: "object", properties: {} },
    },
    execute: async () => ({ content: "written" }),
  });
  reg.register({
    readOnly: false,
    definition: {
      name: "edit",
      description: "edit file",
      parameters: { type: "object", properties: {} },
    },
    execute: async () => ({ content: "edited" }),
  });
  reg.register({
    readOnly: false,
    definition: {
      name: "bash",
      description: "run bash",
      parameters: { type: "object", properties: {} },
    },
    execute: async () => ({ content: "ran" }),
  });
  return reg;
}

describe("防越权写护栏（TurnPosture & WriteGuard）", () => {
  test("单轮姿态分类：准确区分显式禁写、强讨论、边界探讨、只读调研与明确执行", () => {
    const noWrite = classifyTurnPosture("先别改代码，我们先讨论一下缓存方案");
    expect(noWrite.posture).toBe("discuss");
    expect(noWrite.confidence).toBe("high");
    expect(noWrite.explicitNoWrite).toBe(true);

    const strongDiscuss = classifyTurnPosture("类似这样的问题你怎么看？");
    expect(strongDiscuss.posture).toBe("discuss");
    expect(strongDiscuss.confidence).toBe("high");

    const boundary = classifyTurnPosture("这里是不是应该加个本地缓存？");
    expect(boundary.posture).toBe("discuss");
    expect(boundary.confidence).toBe("medium");

    const inspect = classifyTurnPosture("分析一下 src/agent/loop.ts 的停滞检测逻辑");
    expect(inspect.posture).toBe("inspect");
    expect(inspect.confidence).toBe("high");

    const execute = classifyTurnPosture("可以按这套来，动手实现防越权护栏");
    expect(execute.posture).toBe("execute");
    expect(execute.confidence).toBe("high");

    const fixCmd = classifyTurnPosture("帮我修复 src/config.ts 的解析 bug");
    expect(fixCmd.posture).toBe("execute");
    expect(fixCmd.confidence).toBe("high");
  });

  test("护栏策略决策：auto / ask / off / plan 与 strictModelPolicy 行为准确", () => {
    // auto + 强讨论 -> 硬裁剪 + 单轮 plan
    const d1 = resolveWriteGuardDecision({
      userQuery: "讨论一下这个模块怎么设计更好",
      mode: "auto",
      permissionMode: "auto",
    });
    expect(d1.action).toBe("strip_write_tools");
    expect(d1.trimWriteTools).toBe(true);
    expect(d1.turnPermissionModeOverride).toBe("plan");
    expect(d1.promptHint).toContain("防越权护栏");

    // auto + 边界句 -> 降级 ask 弹窗，不藏工具
    const d2 = resolveWriteGuardDecision({
      userQuery: "如果把 A 改成 B 会不会更好？",
      mode: "auto",
      permissionMode: "auto",
    });
    expect(d2.action).toBe("downgrade_to_ask");
    expect(d2.trimWriteTools).toBe(false);
    expect(d2.turnPermissionModeOverride).toBe("ask");

    // auto + 边界句 + strictModelPolicy（爱抢跑模型） -> 升级为硬裁剪
    const d3 = resolveWriteGuardDecision({
      userQuery: "如果把 A 改成 B 会不会更好？",
      mode: "auto",
      permissionMode: "auto",
      strictModelPolicy: true,
    });
    expect(d3.action).toBe("strip_write_tools");
    expect(d3.trimWriteTools).toBe(true);
    expect(d3.turnPermissionModeOverride).toBe("plan");

    // ask 保守模式 -> 强讨论也不藏工具，一律降级 ask
    const d4 = resolveWriteGuardDecision({
      userQuery: "讨论一下缓存方案的利弊",
      mode: "ask",
      permissionMode: "auto",
    });
    expect(d4.action).toBe("downgrade_to_ask");
    expect(d4.trimWriteTools).toBe(false);
    expect(d4.turnPermissionModeOverride).toBe("ask");

    // off 模式 -> 完全关闭
    const d5 = resolveWriteGuardDecision({
      userQuery: "先别改，聊聊方案",
      mode: "off",
      permissionMode: "auto",
    });
    expect(d5.action).toBe("none");
    expect(d5.trimWriteTools).toBe(false);

    // 全局 plan 模式 -> 即使执行句也物理裁剪写工具
    const d6 = resolveWriteGuardDecision({
      userQuery: "帮我修改 src/index.ts",
      mode: "auto",
      permissionMode: "plan",
    });
    expect(d6.action).toBe("strip_write_tools");
    expect(d6.trimWriteTools).toBe(true);
  });

  test("PermissionEngine 单轮覆写与自动还原闭环（不污染全局 auto 模式）", () => {
    const engine = new PermissionEngine({
      cwd: process.cwd(),
      getMode: () => "auto",
    });

    const editCall = {
      id: "c1",
      name: "edit",
      arguments: JSON.stringify({ path: "src/index.ts" }),
    };
    const roBash = {
      id: "c2",
      name: "bash",
      arguments: JSON.stringify({ command: "git status" }),
    };
    const writeBash = {
      id: "c3",
      name: "bash",
      arguments: JSON.stringify({ command: "echo hi > a.txt" }),
    };

    // 默认 auto 放行
    expect(engine.evaluate(editCall).action).toBe("allow");

    // 注入单轮 plan 覆写：edit 与写 bash 被硬拦截，只读 bash 放行
    engine.setTurnModeOverride("plan", "命中方案讨论信号");
    const vEdit = engine.evaluate(editCall);
    expect(vEdit.action).toBe("deny");
    expect(vEdit.guardTriggered).toBe(true);
    expect(vEdit.reason).toContain("[防越权护栏]");
    expect(engine.evaluate(roBash).action).toBe("allow");
    expect(engine.evaluate(writeBash).action).toBe("deny");

    // 注入单轮 ask 覆写：edit 返回 ask 且标记 guardTriggered
    engine.setTurnModeOverride("ask", "边界探讨句");
    const vAsk = engine.evaluate(editCall);
    expect(vAsk.action).toBe("ask");
    expect(vAsk.guardTriggered).toBe(true);

    // 回合结束清理后立即恢复全局 auto
    engine.clearTurnModeOverride();
    expect(engine.getTurnModeOverride()).toBeNull();
    expect(engine.evaluate(editCall).action).toBe("allow");
  });

  test("createPermissionHook 拒绝回流引导与 allow_session 解除护栏", async () => {
    let promptedGuard = false;
    let nextDecision: "skip" | "allow_session" = "skip";
    const hook = createPermissionHook({
      cwd: process.cwd(),
      getMode: () => "auto",
      askApproval: async (_call, ctx) => {
        promptedGuard = Boolean(ctx?.guardTriggered);
        return nextDecision;
      },
    });

    hook.setTurnModeOverride("ask", "边界探讨句");
    const blocked = await hook.beforeTool!({
      call: { id: "t1", name: "edit", arguments: JSON.stringify({ path: "src/a.ts" }) },
      cwd: process.cwd(),
      step: 1,
    });
    expect(promptedGuard).toBe(true);
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toContain("[防越权护栏 · 用户选择仅讨论]");

    // 用户选择 allow_session 后清除本轮护栏并放行
    nextDecision = "allow_session";
    const allowed = await hook.beforeTool!({
      call: { id: "t2", name: "edit", arguments: JSON.stringify({ path: "src/a.ts" }) },
      cwd: process.cwd(),
      step: 2,
    });
    expect(allowed).toBeUndefined();
    expect(hook.getTurnModeOverride()).toBeNull();
  });

  test("prepareRoutedTurn 与 executeRoutedTurnStream 端到端闭环：讨论态物理裁剪写工具，慢车道升档也不泄露且系统提示自动还原", async () => {
    const tools = buildTestRegistry();
    const seenToolNamesPerCall: string[][] = [];
    const seenSystemPrompts: string[] = [];
    const seenTailUsers: string[] = [];
    let callIdx = 0;

    const fakeClient: LLMClient = {
      async *streamChat(params): AsyncGenerator<StreamEvent> {
        callIdx++;
        seenToolNamesPerCall.push((params.tools ?? []).map((t) => t.name));
        seenSystemPrompts.push(params.messages[0]?.content ?? "");
        const lastUser = [...params.messages].reverse().find((m) => m.role === "user");
        seenTailUsers.push(lastUser?.content ?? "");
        if (callIdx === 1) {
          // 模拟快车道失败，触发 runSlowEscalation 升档至慢车道
          throw new Error("fast lane transient error");
        }
        yield { type: "text_delta", text: "以下是两种缓存方案的利弊对比，确认后再动手改。" };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const prepared = await prepareRoutedTurn({
      userQuery: "讨论一下缓存方案的利弊，先别改代码",
      rulesOnly: true,
      client: fakeClient,
      mainModel: "slow-model",
      fastModel: "fast-model",
      routing: { ...DEFAULT_ROUTING_CONFIG, mode: "auto" },
      tools,
      writeGuardMode: "auto",
      permissionMode: "auto",
    });

    // 显式构造快车道起点以覆盖“快车道报错自动升档至慢车道”路径，验证升档后仍严守写护栏
    const fastPrepared = {
      ...prepared,
      decision: {
        ...prepared.decision,
        lane: "fast" as const,
        model: "fast-model",
        degraded: false,
      },
    };

    expect(fastPrepared.writeGuard.action).toBe("strip_write_tools");
    const turnToolNames = fastPrepared.turnTools.list().map((t) => t.definition.name);
    expect(turnToolNames).not.toContain("write");
    expect(turnToolNames).not.toContain("edit");

    const origSystem = "你是专业开发助手。";
    const messages: Message[] = [
      { role: "system", content: origSystem },
      { role: "user", content: "讨论一下缓存方案的利弊，先别改代码" },
    ];

    for await (const _ev of executeRoutedTurnStream({
      client: fakeClient,
      prepared: fastPrepared,
      mainModel: "slow-model",
      fastModel: "fast-model",
      routing: { ...DEFAULT_ROUTING_CONFIG, mode: "auto" },
      messages,
      fullTools: tools,
      cwd: process.cwd(),
    })) {
      // consume stream
    }

    // 确认发生了快车道 -> 慢车道升档（共 2 次调用），且每次下发给模型的工具里都不含 write / edit
    expect(seenToolNamesPerCall.length).toBe(2);
    for (const names of seenToolNamesPerCall) {
      expect(names).not.toContain("write");
      expect(names).not.toContain("edit");
    }
    // 确认动态防越权护栏提示注入在末尾 user 消息（绝不污染 system 前缀缓存），且流结束后自动还原
    expect(seenSystemPrompts.every((p) => p === origSystem)).toBe(true);
    expect(seenTailUsers.some((p) => p.includes("防越权护栏"))).toBe(true);
    expect(messages[0]?.content).toBe(origSystem);
    expect(messages[1]?.content).toBe("讨论一下缓存方案的利弊，先别改代码");

    // 明确执行句则完整保留写工具
    const execPrepared = await prepareRoutedTurn({
      userQuery: "按方案 1 动手修改 src/index.ts",
      rulesOnly: true,
      client: fakeClient,
      mainModel: "slow-model",
      fastModel: "fast-model",
      routing: { ...DEFAULT_ROUTING_CONFIG, mode: "off" },
      tools,
      writeGuardMode: "auto",
      permissionMode: "auto",
    });
    expect(execPrepared.writeGuard.action).toBe("none");
    expect(execPrepared.turnTools.list().map((t) => t.definition.name)).toContain("write");
    expect(execPrepared.turnTools.list().map((t) => t.definition.name)).toContain("edit");
  });

  test("模型画像联动：L2 检出抢跑倾向自动开启 strictWriteGuard", () => {
    const profile: ModelProfile = {
      key: "aggressive-coder",
      probedAt: Date.now(),
      l0: { contextWindow: 128000 },
      l1: {
        toolCalling: "strict",
        parallelTools: true,
        supportsReasoning: true,
        reasoningParamRejected: false,
        canDisableReasoning: true,
        strictJson: true,
        supportsVision: false,
      },
      l2: {
        chatNoToolDiscipline: false,
        editPrecision: true,
        errorRecovery: true,
      },
    };
    const tuning = resolveModelTuning(profile);
    expect(tuning.strictWriteGuard).toBe(true);
    expect(tuning.appliedReasons.some((r) => r.includes("防越权写护栏"))).toBe(true);
  });

  test("配置加载向后兼容：默认 auto，支持 forkagent.yml 的 agent.write_guard", () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-wg-"));
    try {
      const cfgDefault = loadConfig({ cwd: dir, includeGlobal: false });
      expect(cfgDefault.writeGuardMode).toBe("auto");

      writeFileSync(
        join(dir, "forkagent.yml"),
        "agent:\n  write_guard: ask\n",
        "utf-8",
      );
      const cfgAsk = loadConfig({ cwd: dir, includeGlobal: false });
      expect(cfgAsk.writeGuardMode).toBe("ask");

      writeFileSync(
        join(dir, "forkagent.yml"),
        "agent:\n  write_guard: off\n",
        "utf-8",
      );
      const cfgOff = loadConfig({ cwd: dir, includeGlobal: false });
      expect(cfgOff.writeGuardMode).toBe("off");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
