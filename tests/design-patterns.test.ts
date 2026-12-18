import { describe, expect, test } from "bun:test";
import {
  createRpcAuditMiddleware,
  RpcMethodNotFoundError,
  RpcMethodRegistry,
  type RpcAuditRecord,
} from "../src/rpc/engine-methods.ts";
import {
  createDefaultPromptCacheStrategyRegistry,
  PROMPT_CACHE_POLICIES,
  PromptCacheManager,
  TTL_MS,
} from "../src/llm/prompt-cache.ts";
import {
  ProbePipelineRegistry,
  runModelProbe,
} from "../src/llm/model-probe.ts";
import type { LLMClient, StreamEvent } from "../src/llm/types.ts";
import {
  InMemorySessionStorage,
  SessionTree,
} from "../src/session/tree.ts";
import {
  defaultConfigSlashRegistry,
  SlashHandlerRegistry,
} from "../src/cli/slash-handlers/config.ts";
import type { SlashCommandContext } from "../src/cli/slash-handlers/types.ts";

describe("架构设计模式扩展性与可控性验证", () => {
  test("1. RPC Registry + Middleware：支持动态注册/反注册、洋葱中间件顺序、短路拦截与审计埋点", async () => {
    const reg = new RpcMethodRegistry();
    const order: string[] = [];
    const audits: RpcAuditRecord[] = [];

    reg.use(createRpcAuditMiddleware((rec) => audits.push(rec)));
    reg.use(async (ctx, next) => {
      order.push(`mw1:before:${ctx.method}`);
      if (ctx.params.deny === true) {
        throw new Error("blocked by guard");
      }
      const res = await next();
      order.push(`mw1:after:${ctx.method}`);
      return res;
    });
    reg.use(async (ctx, next) => {
      order.push(`mw2:before:${ctx.method}`);
      const res = await next();
      order.push(`mw2:after:${ctx.method}`);
      return res;
    });

    const dispose = reg.register("plugin.echo", (params) => {
      order.push("handler");
      return { echoed: params.msg };
    });

    expect(() => reg.register("plugin.echo", () => null)).toThrow(
      "already registered",
    );

    const out = await reg.execute({
      id: 1,
      method: "plugin.echo",
      params: { msg: "hi" },
      meta: {},
    });
    expect(out).toEqual({ echoed: "hi" });
    expect(order).toEqual([
      "mw1:before:plugin.echo",
      "mw2:before:plugin.echo",
      "handler",
      "mw2:after:plugin.echo",
      "mw1:after:plugin.echo",
    ]);

    await expect(
      reg.execute({
        id: 2,
        method: "plugin.echo",
        params: { deny: true },
        meta: {},
      }),
    ).rejects.toThrow("blocked by guard");

    expect(audits).toHaveLength(2);
    expect(audits[0]?.ok).toBe(true);
    expect(audits[1]?.ok).toBe(false);
    expect(audits[1]?.error).toContain("blocked by guard");

    dispose();
    await expect(
      reg.execute({ id: 3, method: "plugin.echo", params: {}, meta: {} }),
    ).rejects.toBeInstanceOf(RpcMethodNotFoundError);
  });

  test("2. PromptCacheStrategyRegistry：支持按优先级热插拔自定义厂商缓存策略且不影响状态机", () => {
    const registry = createDefaultPromptCacheStrategyRegistry();
    const dispose = registry.register({
      id: "custom_gateway",
      priority: 150,
      match: (route) => route.provider === "my-corp-gw",
      resolvePolicy: () => PROMPT_CACHE_POLICIES.auto_prefix,
      resolveInitialTtlMs: () => TTL_MS["30m"],
    });

    const mgr = new PromptCacheManager({
      strategyRegistry: registry,
      resolveRoute: (model) => ({
        routeKey: `my-corp-gw|openai|${model}`,
        provider: "my-corp-gw",
        api: "openai",
        model,
      }),
    });

    mgr.onMainRequestStart("gpt-4.1", false);
    expect(mgr.getSnapshot().effectiveTtlMs).toBe(TTL_MS["30m"]);

    dispose();
    const fallback = registry.resolve({
      routeKey: "my-corp-gw|openai|gpt-4.1",
      provider: "my-corp-gw",
      api: "openai",
      model: "gpt-4.1",
    });
    expect(fallback.initialTtlMs).toBe(TTL_MS["10m"]);
  });

  test("3. ProbePipelineRegistry：支持注册自定义探针、按 ID 过滤/跳过、并发可控与异常隔离", async () => {
    const registry = new ProbePipelineRegistry();
    const executed: string[] = [];

    registry.register({
      id: "fast_ok",
      label: "快速探针",
      layer: "L1",
      async run(ctx) {
        executed.push("fast_ok");
        ctx.l1.strictJson = true;
        return { ok: true, tokens: 12, note: "custom ok" };
      },
    });
    registry.register({
      id: "boom_isolated",
      label: "异常隔离探针",
      layer: "L1",
      async run() {
        executed.push("boom_isolated");
        throw new Error("simulated timeout");
      },
    });
    registry.register({
      id: "skipped_probe",
      label: "被跳过探针",
      layer: "L1",
      async run() {
        executed.push("skipped_probe");
        return { ok: true, tokens: 99 };
      },
    });

    const dummyClient: LLMClient = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        yield { type: "done", finishReason: "stop" };
      },
    };

    const res = await runModelProbe({
      client: dummyClient,
      model: "test-model",
      mode: "fast",
      registry,
      skipProbes: ["skipped_probe"],
      maxConcurrency: 1,
    });

    expect(executed).toEqual(["fast_ok", "boom_isolated"]);
    expect(res.profile.l1.strictJson).toBe(true);
    expect(res.profile.telemetry.probeTokens).toBe(12);
    expect(res.probeNotes.fast_ok).toBe("custom ok");
    expect(res.probeNotes.boom_isolated).toContain("simulated timeout");
  });

  test("4. SessionStorage Repository：InMemorySessionStorage 零磁盘 I/O 完整支持分支/标签/重放与空会话清理", () => {
    const storage = new InMemorySessionStorage("memory://unit-test");
    const tree = SessionTree.createWithStorage(storage, "/tmp/demo", "内存会话");
    const n1 = tree.appendMessage({ role: "user", content: "hello" });
    tree.appendMessage({ role: "assistant", content: "world" });
    tree.addLabel(n1.id, "cp-1");
    tree.fork("cp-1", "branch-a");
    tree.appendMessage({ role: "user", content: "alt branch" });

    const replayed = SessionTree.loadFromStorage(storage);
    expect(replayed.sessionId).toBe(tree.sessionId);
    expect(replayed.title).toBe("内存会话");
    expect(replayed.getNodeCount()).toBe(3);
    expect(replayed.getLabels(n1.id)).toContain("cp-1");
    expect(replayed.getActiveMessages("sys").map((m) => m.content)).toEqual([
      "sys",
      "hello",
      "alt branch",
    ]);

    const emptyStorage = new InMemorySessionStorage("memory://empty");
    const emptyTree = SessionTree.createWithStorage(emptyStorage, "/tmp/demo");
    expect(emptyTree.deleteIfEmpty()).toBe(true);
    expect(emptyStorage.readAll()).toHaveLength(0);
  });

  test("5. SlashHandlerRegistry：支持多别名表驱动分发、中间件拦截与反注册，默认配置表完整涵盖安全与配置命令", async () => {
    expect(defaultConfigSlashRegistry.list()).toEqual(
      expect.arrayContaining([
        "/config",
        "/debug",
        "/dlp",
        "/doctor",
        "/guard",
        "/mode",
        "/model",
        "/permissions",
        "/provider",
        "/think",
      ]),
    );

    const reg = new SlashHandlerRegistry();
    const trace: string[] = [];
    reg.use(async (parsed, _ctx, next) => {
      trace.push(`mw:${parsed.cmd}`);
      if (parsed.arg === "block") return false;
      return next();
    });
    const dispose = reg.register(["/custom", "/c"], ({ arg }) => {
      trace.push(`run:${arg}`);
      return true;
    });

    const dummyCtx = {} as SlashCommandContext;
    expect(
      await reg.dispatch({ cmd: "/C", rest: ["go"], arg: "go" }, dummyCtx),
    ).toBe(true);
    expect(
      await reg.dispatch(
        { cmd: "/custom", rest: ["block"], arg: "block" },
        dummyCtx,
      ),
    ).toBe(false);
    expect(trace).toEqual(["mw:/C", "run:go", "mw:/custom"]);

    dispose();
    expect(
      await reg.dispatch({ cmd: "/custom", rest: [], arg: "" }, dummyCtx),
    ).toBeNull();
  });
});
