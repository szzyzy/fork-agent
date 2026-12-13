import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ContextHook, HookManager } from "../agent/hooks.ts";
import type { Tool, ToolRegistry } from "../tools/types.ts";

export type Disposer = () => void | Promise<void>;

export interface PluginCommandSpec {
  /** 斜杠命令名（自动补全前导 `/`） */
  name: string;
  usage?: string;
  desc: string;
  takesArgs?: boolean;
  execute: (args: string) => Promise<void> | void;
}

export interface PluginContext {
  readonly cwd: string;
  /** 注册工具（插件卸载时自动从 ToolRegistry 注销） */
  registerTool(tool: Tool): Disposer;
  /** 注册上下文 Hook（插件卸载时自动从 HookManager 注销） */
  registerHook(hook: ContextHook): Disposer;
  /** 注册自定义斜杠命令（自动进入 /help 与 Tab 补全，卸载时自动移除） */
  registerCommand(cmd: PluginCommandSpec): Disposer;
  /** 登记任意资源清理回调（如关闭子进程、定时器、文件句柄），卸载时按 LIFO 逆序执行 */
  onDispose(fn: Disposer): void;
}

export interface ForkPlugin {
  name: string;
  version?: string;
  description: string;
  source?: "builtin" | "global" | "project";
  filePath?: string;
  setup(ctx: PluginContext): Promise<void> | void;
}

export interface PluginSummary {
  name: string;
  version: string;
  description: string;
  source: "builtin" | "global" | "project";
  enabled: boolean;
  tools: string[];
  hooks: string[];
  commands: string[];
}

interface MountedRecord {
  plugin: ForkPlugin;
  enabled: boolean;
  disposers: Disposer[];
  tools: string[];
  hooks: string[];
  commands: string[];
}

/**
 * 辅助函数：编写自定义插件时提供完整 TypeScript 类型推导
 */
export function definePlugin(plugin: ForkPlugin): ForkPlugin {
  return plugin;
}

/**
 * Mini-Cordis 零依赖插件微内核（借鉴 DeepSeek Harness / Cordis 的“可逆副作用”架构）：
 * - 每个插件拿到独立 PluginContext，所有注册操作自动登记反向清理函数（Disposer）
 * - setup() 中途抛错时自动执行原子回滚（已注册的部分能力全部撤销，零半残状态）
 * - unmount() / disable() 按 LIFO 逆序执行全部 Disposer，实现真正的运行时热拔插与零残留卸载
 */
export class PluginKernel {
  private readonly records = new Map<string, MountedRecord>();
  private readonly commands = new Map<string, PluginCommandSpec>();

  constructor(
    private readonly deps: {
      cwd: string;
      tools: ToolRegistry;
      hooks: HookManager;
    },
  ) {}

  /**
   * 登记并挂载一个插件（若 enabled=false 仅登记元数据暂不执行 setup）
   */
  async register(plugin: ForkPlugin, enabled = true): Promise<void> {
    if (this.records.has(plugin.name)) {
      await this.unmount(plugin.name);
    }

    const record: MountedRecord = {
      plugin,
      enabled: false,
      disposers: [],
      tools: [],
      hooks: [],
      commands: [],
    };
    this.records.set(plugin.name, record);

    if (enabled) {
      await this.mount(plugin.name);
    }
  }

  /**
   * 挂载（启用）已登记的插件；若 setup 失败自动原子回滚全部副作用
   */
  async mount(name: string): Promise<void> {
    const rec = this.records.get(name);
    if (!rec) {
      throw new Error(`未找到插件 "${name}"`);
    }
    if (rec.enabled) return;

    const ctx: PluginContext = {
      cwd: this.deps.cwd,
      registerTool: (tool) => {
        const toolName = tool.definition.name;
        this.deps.tools.register(tool);
        rec.tools.push(toolName);
        const dispose = () => {
          this.deps.tools.unregister(toolName);
        };
        rec.disposers.push(dispose);
        return dispose;
      },
      registerHook: (hook) => {
        const hookName = hook.name;
        this.deps.hooks.use(hook);
        rec.hooks.push(hookName);
        const dispose = () => {
          this.deps.hooks.unregister(hookName);
        };
        rec.disposers.push(dispose);
        return dispose;
      },
      registerCommand: (cmd) => {
        const normalizedName = cmd.name.startsWith("/")
          ? cmd.name
          : `/${cmd.name}`;
        const spec: PluginCommandSpec = {
          ...cmd,
          name: normalizedName,
          usage: cmd.usage ?? normalizedName,
        };
        this.commands.set(normalizedName.toLowerCase(), spec);
        rec.commands.push(normalizedName);
        const dispose = () => {
          this.commands.delete(normalizedName.toLowerCase());
        };
        rec.disposers.push(dispose);
        return dispose;
      },
      onDispose: (fn) => {
        rec.disposers.push(fn);
      },
    };

    try {
      await rec.plugin.setup(ctx);
      rec.enabled = true;
    } catch (err) {
      // 原子回滚：撤销 setup 中途已经注册的部分副作用
      await this.runDisposers(rec);
      throw err;
    }
  }

  /**
   * 卸载（禁用）插件：按 LIFO 逆序执行全部 Disposer，撤销工具/Hook/命令并释放资源
   */
  async unmount(name: string): Promise<boolean> {
    const rec = this.records.get(name);
    if (!rec) return false;
    if (!rec.enabled && rec.disposers.length === 0) return false;
    await this.runDisposers(rec);
    rec.enabled = false;
    return true;
  }

  /**
   * 退出时清理全部已挂载插件（释放子进程、句柄等）
   */
  async disposeAll(): Promise<void> {
    const names = [...this.records.keys()].reverse();
    for (const name of names) {
      await this.unmount(name);
    }
  }

  getCommand(cmdName: string): PluginCommandSpec | undefined {
    return this.commands.get(cmdName.toLowerCase());
  }

  listCommands(): PluginCommandSpec[] {
    return [...this.commands.values()];
  }

  list(): PluginSummary[] {
    return [...this.records.values()].map((r) => ({
      name: r.plugin.name,
      version: r.plugin.version ?? "0.1.0",
      description: r.plugin.description,
      source: r.plugin.source ?? "builtin",
      enabled: r.enabled,
      tools: [...r.tools],
      hooks: [...r.hooks],
      commands: [...r.commands],
    }));
  }

  private async runDisposers(rec: MountedRecord): Promise<void> {
    while (rec.disposers.length > 0) {
      const fn = rec.disposers.pop()!;
      try {
        await fn();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[Plugin:${rec.plugin.name}] 清理异常已隔离: ${msg}`);
      }
    }
    rec.tools.length = 0;
    rec.hooks.length = 0;
    rec.commands.length = 0;
  }
}

/**
 * 自动发现外部插件（Bun 原生直接 import .ts，零编译）：
 * - 全局：~/.forkagent/plugins/*.ts 或 ~/.forkagent/plugins/<name>/index.ts
 * - 项目：<cwd>/plugins/*.ts 或 <cwd>/plugins/<name>/index.ts（同名覆盖全局）
 */
export async function discoverPlugins(
  cwd: string,
  options?: { includeGlobal?: boolean },
): Promise<ForkPlugin[]> {
  const roots: Array<{ dir: string; source: "global" | "project" }> = [];
  if (options?.includeGlobal !== false) {
    roots.push({
      dir: join(homedir(), ".forkagent", "plugins"),
      source: "global",
    });
  }
  roots.push({ dir: resolve(cwd, "plugins"), source: "project" });

  const found = new Map<string, ForkPlugin>();

  for (const { dir, source } of roots) {
    if (!existsSync(dir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.startsWith(".") || entry.startsWith("_")) continue;
      const full = join(dir, entry);
      let targetFile: string | null = null;

      try {
        const st = statSync(full);
        if (st.isFile() && (entry.endsWith(".ts") || entry.endsWith(".js"))) {
          targetFile = full;
        } else if (st.isDirectory()) {
          if (existsSync(join(full, "index.ts"))) {
            targetFile = join(full, "index.ts");
          } else if (existsSync(join(full, "index.js"))) {
            targetFile = join(full, "index.js");
          }
        }
      } catch {
        continue;
      }

      if (!targetFile) continue;

      try {
        const mod = (await import(pathToFileURL(targetFile).href)) as {
          default?: ForkPlugin;
        };
        const candidate = mod.default;
        if (
          candidate &&
          typeof candidate.name === "string" &&
          typeof candidate.setup === "function"
        ) {
          found.set(candidate.name, {
            ...candidate,
            source,
            filePath: targetFile,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[Plugin 加载失败] ${targetFile}: ${msg}`);
      }
    }
  }

  return [...found.values()];
}
