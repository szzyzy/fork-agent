import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createLogger } from "../logger.ts";
import type { ContextHook, HookManager } from "../agent/hooks.ts";

const log = createLogger("plugin");
import type { PatternRegistry } from "../agent/patterns/registry.ts";
import type { AgentPattern } from "../agent/patterns/types.ts";
import type { CommandNode } from "../command/tree.ts";
import type { YamlValue } from "../config/yaml.ts";
import type { Tool, ToolRegistry } from "../tools/types.ts";

export type Disposer = () => void | Promise<void>;

export interface PluginCommandSpec extends CommandNode {
  /** 斜杠命令名（自动补全前导 `/`）；支持声明任意深度的 subcommands / args / options / complete */
  execute: (args: string) => Promise<void> | void;
}

export interface PluginSelectRequest {
  title: string;
  items: Array<{
    id: string;
    label?: string;
    description?: string;
    isCurrent?: boolean;
  }>;
  allowCustom?: boolean;
  searchable?: boolean;
}

export interface PluginSelectResult {
  cancelled: boolean;
  id?: string;
  isCustom?: boolean;
}

export interface PluginContext {
  readonly cwd: string;
  /** 来自 forkagent.yml 中 plugins.<name> 的专属配置对象 */
  readonly config: Record<string, YamlValue>;
  /** 注册工具（冲突检测 + 插件卸载时自动从 ToolRegistry 注销） */
  registerTool(tool: Tool): Disposer;
  /** 注册上下文 Hook（冲突检测 + 插件卸载时自动从 HookManager 注销） */
  registerHook(hook: ContextHook): Disposer;
  /** 注册自定义斜杠命令（冲突检测 + 自动进入 /help 与 Tab 补全，卸载时自动移除） */
  registerCommand(cmd: PluginCommandSpec): Disposer;
  /** 注册自定义 Agent 执行范式（如 ToT / Debate / Custom Loop，卸载时自动移除） */
  registerPattern?(pattern: AgentPattern): Disposer;
  /** 弹出统一交互式选择器（支持 ↑/↓、鼠标点击/滚轮与实时搜索，供插件命令直接调用） */
  select?(req: PluginSelectRequest): Promise<PluginSelectResult>;
  /** 向内核服务表提供跨插件共享服务（DI / Seam），卸载时自动撤销 */
  provide<T>(serviceName: string, impl: T): Disposer;
  /** 获取其他插件提供的服务实例 */
  getService<T>(serviceName: string): T | undefined;
  /** 登记任意资源清理回调（如关闭子进程、定时器、文件句柄），卸载时按 LIFO 逆序执行 */
  onDispose(fn: Disposer): void;
}

export interface ForkPlugin {
  name: string;
  version?: string;
  description: string;
  /** 声明依赖的前置插件名或服务名（支持拓扑排序挂载与级联卸载） */
  requires?: string[];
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
  requires: string[];
  tools: string[];
  hooks: string[];
  commands: string[];
  services: string[];
}

interface MountedRecord {
  plugin: ForkPlugin;
  enabled: boolean;
  disposers: Disposer[];
  tools: string[];
  hooks: string[];
  commands: string[];
  services: string[];
}

/**
 * 辅助函数：编写自定义插件时提供完整 TypeScript 类型推导
 */
export function definePlugin(plugin: ForkPlugin): ForkPlugin {
  return plugin;
}

/**
 * Mini-Cordis 零依赖插件微内核（借鉴 DeepSeek Harness / Cordis）：
 * 1. 可逆副作用（Reversible Effects）与原子回滚（setup 中途失败零残留）
 * 2. 插件间服务共享（provide / getService）+ requires 依赖拓扑排序与级联卸载
 * 3. 命名空间冲突检测与归属权保护（绝不静默覆盖或误删其他插件能力）
 * 4. 专属配置注入（ctx.config）与绕过 ESM 缓存的磁盘代码真热重载（reload）
 */
export class PluginKernel {
  private readonly records = new Map<string, MountedRecord>();
  private readonly commands = new Map<string, PluginCommandSpec>();
  private readonly services = new Map<string, unknown>();

  /** 归属权表：防止插件间静默覆盖或卸载时误删他人能力 */
  private readonly toolOwners = new Map<string, string>();
  private readonly hookOwners = new Map<string, string>();
  private readonly commandOwners = new Map<string, string>();
  private readonly serviceOwners = new Map<string, string>();
  private readonly patternOwners = new Map<string, string>();

  private pluginConfigs: Record<string, Record<string, YamlValue>>;

  constructor(
    private readonly deps: {
      cwd: string;
      tools: ToolRegistry;
      hooks: HookManager;
      patterns?: PatternRegistry;
      pluginConfigs?: Record<string, Record<string, YamlValue>>;
      select?: (req: PluginSelectRequest) => Promise<PluginSelectResult>;
    },
  ) {
    this.pluginConfigs = deps.pluginConfigs ?? {};
  }

  updatePluginConfigs(
    configs: Record<string, Record<string, YamlValue>>,
  ): void {
    this.pluginConfigs = configs;
  }

  getService<T>(serviceName: string): T | undefined {
    return this.services.get(serviceName) as T | undefined;
  }

  /**
   * 登记并挂载单个插件（若 enabled=false 仅登记元数据暂不执行 setup）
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
      services: [],
    };
    this.records.set(plugin.name, record);

    if (enabled) {
      await this.mount(plugin.name);
    }
  }

  /**
   * 批量登记并按 requires 拓扑顺序依次挂载（自动检测循环依赖）
   */
  async registerAll(
    plugins: ForkPlugin[],
    disabledNames: string[] = [],
  ): Promise<Array<{ name: string; error: string }>> {
    const disabledSet = new Set(disabledNames.map((n) => n.trim().toLowerCase()));
    const ordered = sortPluginsByRequires(plugins);
    const errors: Array<{ name: string; error: string }> = [];

    for (const plugin of ordered) {
      const shouldEnable = !disabledSet.has(plugin.name.toLowerCase());
      try {
        await this.register(plugin, shouldEnable);
      } catch (err) {
        errors.push({
          name: plugin.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return errors;
  }

  /**
   * 挂载（启用）已登记的插件；校验前置 requires，若 setup 失败自动原子回滚全部副作用
   */
  async mount(name: string): Promise<void> {
    const rec = this.records.get(name);
    if (!rec) {
      throw new Error(`未找到插件 "${name}"`);
    }
    if (rec.enabled) return;

function removeOnce<T>(list: T[], item: T): void {
  const idx = list.indexOf(item);
  if (idx >= 0) list.splice(idx, 1);
}

/**
 * 校验 requires：支持声明依赖前置插件名或服务名
 */
    for (const dep of rec.plugin.requires ?? []) {
      const depPlugin = this.records.get(dep);
      const hasPluginReady = Boolean(depPlugin?.enabled);
      const hasServiceReady = this.services.has(dep);
      if (!hasPluginReady && !hasServiceReady) {
        throw new Error(
          `插件 "${name}" 依赖的前置插件或服务 "${dep}" 尚未就绪`,
        );
      }
    }

    const pluginName = rec.plugin.name;
    const pluginConfig = this.pluginConfigs[pluginName] ?? {};

    const ctx: PluginContext = {
      cwd: this.deps.cwd,
      config: pluginConfig,
      registerTool: (tool) => {
        const toolName = tool.definition.name;
        const owner = this.toolOwners.get(toolName);
        if (owner && owner !== pluginName) {
          throw new Error(
            `工具名冲突: "${toolName}" 已被插件 "${owner}" 注册`,
          );
        }
        if (!owner && this.deps.tools.get(toolName)) {
          throw new Error(
            `工具名冲突: "${toolName}" 与内置核心工具重名，请使用带前缀的唯一名称`,
          );
        }
        this.deps.tools.register(tool);
        this.toolOwners.set(toolName, pluginName);
        rec.tools.push(toolName);
        const dispose = () => {
          if (this.toolOwners.get(toolName) === pluginName) {
            this.deps.tools.unregister(toolName);
            this.toolOwners.delete(toolName);
          }
          removeOnce(rec.tools, toolName);
          removeOnce(rec.disposers, dispose);
        };
        rec.disposers.push(dispose);
        return dispose;
      },
      registerHook: (hook) => {
        const hookName = hook.name;
        const owner = this.hookOwners.get(hookName);
        if (owner && owner !== pluginName) {
          throw new Error(
            `Hook 名冲突: "${hookName}" 已被插件 "${owner}" 注册`,
          );
        }
        this.deps.hooks.use(hook);
        this.hookOwners.set(hookName, pluginName);
        rec.hooks.push(hookName);
        const dispose = () => {
          if (this.hookOwners.get(hookName) === pluginName) {
            this.deps.hooks.unregister(hookName);
            this.hookOwners.delete(hookName);
          }
          removeOnce(rec.hooks, hookName);
          removeOnce(rec.disposers, dispose);
        };
        rec.disposers.push(dispose);
        return dispose;
      },
      registerPattern: (pattern) => {
        if (!this.deps.patterns) {
          throw new Error("当前宿主未启用 PatternRegistry，无法注册自定义执行范式");
        }
        const key = pattern.name.trim().toLowerCase();
        const owner = this.patternOwners.get(key);
        if (owner && owner !== pluginName) {
          throw new Error(
            `执行范式名冲突: "${key}" 已被插件 "${owner}" 注册`,
          );
        }
        if (!owner && this.deps.patterns.has(key)) {
          throw new Error(`执行范式名冲突: "${key}" 与内置范式重名`);
        }
        this.deps.patterns.register({ ...pattern, source: "plugin" });
        this.patternOwners.set(key, pluginName);
        const dispose = () => {
          if (this.patternOwners.get(key) === pluginName) {
            this.deps.patterns?.unregister(key);
            this.patternOwners.delete(key);
          }
          removeOnce(rec.disposers, dispose);
        };
        rec.disposers.push(dispose);
        return dispose;
      },
      registerCommand: (cmd) => {
        const normalizedName = cmd.name.startsWith("/")
          ? cmd.name
          : `/${cmd.name}`;
        const key = normalizedName.toLowerCase();
        const owner = this.commandOwners.get(key);
        if (owner && owner !== pluginName) {
          throw new Error(
            `斜杠命令冲突: "${normalizedName}" 已被插件 "${owner}" 注册`,
          );
        }
        const spec: PluginCommandSpec = {
          ...cmd,
          name: normalizedName,
          usage: cmd.usage ?? normalizedName,
        };
        this.commands.set(key, spec);
        this.commandOwners.set(key, pluginName);
        rec.commands.push(normalizedName);
        const dispose = () => {
          if (this.commandOwners.get(key) === pluginName) {
            this.commands.delete(key);
            this.commandOwners.delete(key);
          }
          removeOnce(rec.commands, normalizedName);
          removeOnce(rec.disposers, dispose);
        };
        rec.disposers.push(dispose);
        return dispose;
      },
      provide: <T>(serviceName: string, impl: T) => {
        const owner = this.serviceOwners.get(serviceName);
        if (owner && owner !== pluginName) {
          throw new Error(
            `服务名冲突: "${serviceName}" 已被插件 "${owner}" 提供`,
          );
        }
        this.services.set(serviceName, impl);
        this.serviceOwners.set(serviceName, pluginName);
        rec.services.push(serviceName);
        const dispose = () => {
          if (this.serviceOwners.get(serviceName) === pluginName) {
            this.services.delete(serviceName);
            this.serviceOwners.delete(serviceName);
          }
          removeOnce(rec.services, serviceName);
          removeOnce(rec.disposers, dispose);
        };
        rec.disposers.push(dispose);
        return dispose;
      },
      getService: <T>(serviceName: string) => this.getService<T>(serviceName),
      select: this.deps.select,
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
   * 卸载（禁用）插件：
   * 若存在其他已挂载插件依赖当前插件或其提供的服务，先自动级联卸载依赖方，再按 LIFO 逆序执行 Disposer。
   */
  async unmount(name: string): Promise<string[]> {
    const rec = this.records.get(name);
    if (!rec) return [];
    if (!rec.enabled && rec.disposers.length === 0) return [];

    const unmounted: string[] = [];
    const providedSet = new Set([name, ...rec.services]);

    // 先级联卸载所有依赖当前插件或其服务的下游插件
    for (const [otherName, otherRec] of this.records.entries()) {
      if (otherName === name || !otherRec.enabled) continue;
      const dependsOnUs = (otherRec.plugin.requires ?? []).some((r) =>
        providedSet.has(r),
      );
      if (dependsOnUs) {
        const cascaded = await this.unmount(otherName);
        unmounted.push(...cascaded);
      }
    }

    await this.runDisposers(rec);
    rec.enabled = false;
    unmounted.push(name);
    return unmounted;
  }

  /**
   * 真正的热重载（绕过 Bun ESM 模块缓存，重读磁盘最新代码并重新挂载）
   */
  async reload(name: string): Promise<{ reloadedFromDisk: boolean; remounted: string[] }> {
    const rec = this.records.get(name);
    if (!rec) {
      throw new Error(`未找到插件 "${name}"`);
    }

    const previousPlugin = rec.plugin;
    const filePath = rec.plugin.filePath;
    const source = rec.plugin.source;
    const unmounted = await this.unmount(name);
    const toRemount = [...unmounted].reverse();
    if (!toRemount.includes(name)) toRemount.unshift(name);

    let reloadedFromDisk = false;
    try {
      if (filePath && existsSync(filePath)) {
        // Bun 的模块缓存会忽略 file://?t=... 查询参数；
        // 在同目录写一次性临时文件导入后立即删除，既 100% 绕过缓存又保持相对 import 路径不变。
        const ext = extname(filePath) || ".ts";
        const stem = basename(filePath, ext);
        const tempFile = join(
          dirname(filePath),
          `.${stem}.reload-${Date.now()}-${Math.random().toString(36).slice(2, 6)}${ext}`,
        );
        try {
          writeFileSync(tempFile, readFileSync(filePath, "utf-8"), "utf-8");
          const mod = (await import(pathToFileURL(tempFile).href)) as {
            default?: ForkPlugin;
          };
          const fresh = mod.default;
          if (
            !fresh ||
            typeof fresh.name !== "string" ||
            typeof fresh.setup !== "function"
          ) {
            throw new Error(`热重载失败: ${filePath} 未默认导出有效的 ForkPlugin`);
          }
          rec.plugin = { ...fresh, source, filePath };
          reloadedFromDisk = true;
        } finally {
          try {
            if (existsSync(tempFile)) unlinkSync(tempFile);
          } catch {
            // 忽略清理异常
          }
        }
      }

      // 按卸载的反序重新挂载（先挂自身，再恢复被级联卸载的下游插件）
      for (const target of toRemount) {
        await this.mount(target);
      }

      return { reloadedFromDisk, remounted: toRemount };
    } catch (err) {
      // 原子回滚：磁盘新版语法错误或 setup 抛错时自动恢复旧版插件及下游依赖，避免整个会话插件失联
      rec.plugin = previousPlugin;
      for (const target of toRemount) {
        await this.mount(target).catch(() => {});
      }
      throw err;
    }
  }

  /**
   * 退出时清理全部已挂载插件（逐个隔离异常，确保单插件清理失败不阻塞释放其余子进程/句柄）
   */
  async disposeAll(): Promise<void> {
    const names = [...this.records.keys()].reverse();
    for (const name of names) {
      try {
        await this.unmount(name);
      } catch {
        // 单插件清理失败绝不影响后续插件释放资源
      }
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
      requires: [...(r.plugin.requires ?? [])],
      tools: [...r.tools],
      hooks: [...r.hooks],
      commands: [...r.commands],
      services: [...r.services],
    }));
  }

  private async runDisposers(rec: MountedRecord): Promise<void> {
    while (rec.disposers.length > 0) {
      const fn = rec.disposers.pop()!;
      try {
        await fn();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error(`[${rec.plugin.name}] 清理异常已隔离: ${msg}`);
      }
    }
    rec.tools.length = 0;
    rec.hooks.length = 0;
    rec.commands.length = 0;
    rec.services.length = 0;
  }
}

/**
 * 按 requires 拓扑排序（把被依赖的前置插件排在前面，检测循环依赖）
 */
function sortPluginsByRequires(plugins: ForkPlugin[]): ForkPlugin[] {
  const byName = new Map(plugins.map((p) => [p.name, p]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const sorted: ForkPlugin[] = [];

  const visit = (p: ForkPlugin) => {
    if (visited.has(p.name)) return;
    if (visiting.has(p.name)) {
      throw new Error(`检测到插件循环依赖: ${p.name}`);
    }
    visiting.add(p.name);
    for (const dep of p.requires ?? []) {
      const depPlugin = byName.get(dep);
      if (depPlugin) visit(depPlugin);
    }
    visiting.delete(p.name);
    visited.add(p.name);
    sorted.push(p);
  };

  for (const p of plugins) {
    visit(p);
  }
  return sorted;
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
        log.error(`加载失败 ${targetFile}: ${msg}`);
      }
    }
  }

  return [...found.values()];
}
