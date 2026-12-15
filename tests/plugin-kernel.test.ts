import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookManager } from "../src/agent/hooks.ts";
import {
  definePlugin,
  discoverPlugins,
  PluginKernel,
} from "../src/plugin/kernel.ts";
import { ToolRegistry } from "../src/tools/types.ts";

describe("Mini-Cordis 插件内核 (PluginKernel)", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "forkagent-plugins-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("可逆副作用：mount 注册 Tool/Hook/Command，unmount 按 LIFO 逆序彻底清理零残留", async () => {
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const kernel = new PluginKernel({ cwd: workDir, tools, hooks });
    const disposeOrder: string[] = [];

    const plugin = definePlugin({
      name: "demo-bundle",
      version: "1.0.0",
      description: "测试组合插件",
      setup(ctx) {
        ctx.onDispose(() => {
          disposeOrder.push("first-registered");
        });
        ctx.registerTool({
          definition: { name: "ping", description: "ping", parameters: { type: "object", properties: {} } },
          async execute() {
            return { output: "pong" };
          },
        });
        ctx.registerHook({
          name: "ping-hook",
          description: "hook",
          afterTool({ result }) {
            return { result };
          },
        });
        ctx.registerCommand({
          name: "ping",
          desc: "运行 ping",
          execute() {},
        });
        ctx.onDispose(() => {
          disposeOrder.push("last-registered");
        });
      },
    });

    await kernel.register(plugin);
    expect(tools.get("ping")).toBeDefined();
    expect(hooks.list().map((h) => h.name)).toEqual(["ping-hook"]);
    expect(kernel.getCommand("/ping")).toBeDefined();

    // 卸载后所有注册项必须 100% 清除，且自定义 disposer 按 LIFO 逆序执行
    await kernel.unmount("demo-bundle");
    expect(tools.get("ping")).toBeUndefined();
    expect(hooks.list()).toHaveLength(0);
    expect(kernel.getCommand("/ping")).toBeUndefined();
    expect(disposeOrder).toEqual(["last-registered", "first-registered"]);

    // 支持运行时再次热挂载
    await kernel.mount("demo-bundle");
    expect(tools.get("ping")).toBeDefined();
    expect(kernel.list()[0]?.enabled).toBe(true);
  });

  test("原子回滚：setup 中途抛错时自动撤销已注册的部分能力", async () => {
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const kernel = new PluginKernel({ cwd: workDir, tools, hooks });

    const brokenPlugin = definePlugin({
      name: "half-broken",
      description: "半路崩溃的插件",
      setup(ctx) {
        ctx.registerTool({
          definition: { name: "ghost_tool", description: "ghost", parameters: { type: "object", properties: {} } },
          async execute() {
            return { output: "boo" };
          },
        });
        throw new Error("init failed halfway");
      },
    });

    await expect(kernel.register(brokenPlugin)).rejects.toThrow("init failed halfway");
    // ghost_tool 必须已被原子回滚清理，不能残留！
    expect(tools.get("ghost_tool")).toBeUndefined();
    expect(kernel.list()[0]?.enabled).toBe(false);
  });

  test("discoverPlugins 自动发现 plugins/<name>/index.ts 并可挂载运行", async () => {
    const pluginDir = join(workDir, "plugins", "hello-ext");
    await mkdir(pluginDir, { recursive: true });
    await writeFile(
      join(pluginDir, "index.ts"),
      `export default {
        name: "hello-ext",
        version: "0.2.0",
        description: "外部目录插件",
        setup(ctx) {
          ctx.registerCommand({
            name: "/hello",
            desc: "打招呼",
            execute() {}
          });
        }
      };`,
    );

    const discovered = await discoverPlugins(workDir, { includeGlobal: false });
    expect(discovered).toHaveLength(1);
    expect(discovered[0]?.name).toBe("hello-ext");

    const kernel = new PluginKernel({
      cwd: workDir,
      tools: new ToolRegistry(),
      hooks: new HookManager(),
    });
    await kernel.register(discovered[0]!);
    expect(kernel.getCommand("/hello")?.desc).toBe("打招呼");
    await kernel.disposeAll();
    expect(kernel.getCommand("/hello")).toBeUndefined();
  });

  test("服务共享 (provide/getService)、requires 拓扑排序挂载与级联卸载", async () => {
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const kernel = new PluginKernel({
      cwd: workDir,
      tools,
      hooks,
      pluginConfigs: {
        "provider-a": { prefix: "MEM" },
      },
    });
    const order: string[] = [];

    const consumer = definePlugin({
      name: "consumer-b",
      description: "消费 memory 服务",
      requires: ["provider-a"],
      setup(ctx) {
        order.push("mount:consumer-b");
        const svc = ctx.getService<{ tag: (s: string) => string }>("memory")!;
        ctx.registerTool({
          definition: { name: "use_mem", description: "use", parameters: { type: "object", properties: {} } },
          async execute() {
            return { output: svc.tag("ok") };
          },
        });
      },
    });

    const provider = definePlugin({
      name: "provider-a",
      description: "提供 memory 服务",
      setup(ctx) {
        order.push("mount:provider-a");
        const prefix = String(ctx.config.prefix ?? "DEF");
        ctx.provide("memory", { tag: (s: string) => `${prefix}:${s}` });
      },
    });

    // 故意把 consumer 排在 provider 前面，验证 registerAll 自动拓扑排序
    const errs = await kernel.registerAll([consumer, provider]);
    expect(errs).toEqual([]);
    expect(order).toEqual(["mount:provider-a", "mount:consumer-b"]);

    const res = await tools.execute("use_mem", "{}", { cwd: workDir });
    expect(res.output).toBe("MEM:ok");

    // 卸载 provider-a 时必须先级联卸载 consumer-b，并清理服务与工具
    const unmounted = await kernel.unmount("provider-a");
    expect(unmounted).toEqual(["consumer-b", "provider-a"]);
    expect(tools.get("use_mem")).toBeUndefined();
    expect(kernel.getService("memory")).toBeUndefined();
  });

  test("命名冲突检测与归属权保护：重名工具直接报错并原子回滚，不覆盖原插件", async () => {
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const kernel = new PluginKernel({ cwd: workDir, tools, hooks });

    await kernel.register(
      definePlugin({
        name: "p1",
        description: "p1",
        setup(ctx) {
          ctx.registerTool({
            definition: { name: "dup_tool", description: "v1", parameters: { type: "object", properties: {} } },
            async execute() {
              return { output: "from-p1" };
            },
          });
        },
      }),
    );

    await expect(
      kernel.register(
        definePlugin({
          name: "p2",
          description: "p2",
          setup(ctx) {
            ctx.registerTool({
              definition: { name: "dup_tool", description: "v2", parameters: { type: "object", properties: {} } },
              async execute() {
                return { output: "from-p2" };
              },
            });
          },
        }),
      ),
    ).rejects.toThrow("工具名冲突");

    // 原插件 p1 的工具必须安然无恙
    const out = await tools.execute("dup_tool", "{}", { cwd: workDir });
    expect(out.output).toBe("from-p1");
  });

  test("reload() 绕过 Bun ESM 缓存重读磁盘最新代码", async () => {
    const pluginFile = join(workDir, "plugins", "live-ext.ts");
    await mkdir(join(workDir, "plugins"), { recursive: true });
    await writeFile(
      pluginFile,
      `export default {
        name: "live-ext",
        description: "v1",
        setup(ctx) {
          ctx.registerCommand({ name: "/ver", desc: "v1", execute() {} });
        }
      };`,
    );

    const discovered = await discoverPlugins(workDir, { includeGlobal: false });
    const kernel = new PluginKernel({
      cwd: workDir,
      tools: new ToolRegistry(),
      hooks: new HookManager(),
    });
    await kernel.register(discovered[0]!);
    expect(kernel.getCommand("/ver")?.desc).toBe("v1");

    // 修改磁盘文件为 v2，执行 reload() 验证拿到最新代码
    await writeFile(
      pluginFile,
      `export default {
        name: "live-ext",
        description: "v2",
        setup(ctx) {
          ctx.registerCommand({ name: "/ver", desc: "v2-reloaded", execute() {} });
        }
      };`,
    );

    const res = await kernel.reload("live-ext");
    expect(res.reloadedFromDisk).toBe(true);
    expect(kernel.getCommand("/ver")?.desc).toBe("v2-reloaded");

    // 回归：磁盘新版代码写坏时，reload() 抛错并自动回滚恢复旧版 v2-reloaded，不致插件失联
    await writeFile(pluginFile, `export default { name: "live-ext", description: "broken" };`);
    await expect(kernel.reload("live-ext")).rejects.toThrow("未默认导出有效的 ForkPlugin");
    expect(kernel.getCommand("/ver")?.desc).toBe("v2-reloaded");
  });

  test("手动调用 hook/command/service disposer 同步清理元数据，且 disposeAll 隔离单插件异常", async () => {
    const kernel = new PluginKernel({
      cwd: workDir,
      tools: new ToolRegistry(),
      hooks: new HookManager(),
    });
    let disposeHook!: () => void;
    let disposeCmd!: () => void;
    let disposeSvc!: () => void;
    let cleanedSecond = false;

    await kernel.register(
      definePlugin({
        name: "dyn",
        description: "dynamic disposers",
        setup(ctx) {
          disposeHook = ctx.registerHook({ name: "dyn-h", description: "h" });
          disposeCmd = ctx.registerCommand({ name: "/dyn", desc: "c", execute() {} });
          disposeSvc = ctx.provide("dyn-svc", { ok: true });
          ctx.onDispose(() => {
            cleanedSecond = true;
          });
        },
      }),
    );
    await kernel.register(
      definePlugin({
        name: "bad-dispose",
        description: "throws on dispose",
        setup(ctx) {
          ctx.onDispose(() => {
            throw new Error("boom on dispose");
          });
        },
      }),
    );

    disposeHook();
    disposeCmd();
    disposeSvc();
    const summary = kernel.list().find((p) => p.name === "dyn")!;
    expect(summary.hooks).toEqual([]);
    expect(summary.commands).toEqual([]);
    expect(summary.services).toEqual([]);

    // bad-dispose 在逆序中先于 dyn 卸载并抛错，dyn 仍必须正常完成清理
    await kernel.disposeAll();
    expect(cleanedSecond).toBe(true);
  });
});
