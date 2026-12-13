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
});
