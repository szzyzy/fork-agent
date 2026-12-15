import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createLogger } from "../logger.ts";
import type { Message, ToolCall } from "../llm/types.ts";

const log = createLogger("hook");
import type { ToolResult } from "../tools/types.ts";

export interface BeforeModelContext {
  step: number;
  model: string;
  messages: Message[];
  cwd: string;
  /** 当前步下发给模型的工具名清单（供插件按工具可用性按需注入，chat_only 无工具档可 0 token 跳过） */
  toolNames?: string[];
}

export interface BeforeModelOutcome {
  /** 返回 true 时优雅中止本轮循环（例如 /debug 手动中止或预算护栏拦截） */
  abort?: boolean;
  reason?: string;
}

export interface BeforeToolContext {
  step: number;
  call: ToolCall;
  cwd: string;
}

export interface BeforeToolOutcome {
  /** 返回 true 时拦截本次工具执行，把 reason 作为工具错误反馈给模型自纠 */
  block?: boolean;
  /** 返回 true 时直接中止整轮循环 */
  abort?: boolean;
  reason?: string;
}

export interface AfterToolContext {
  step: number;
  call: ToolCall;
  result: ToolResult;
  durationMs: number;
  cwd: string;
}

export interface AfterToolOutcome {
  /** 可返回改写后的 ToolResult（如脱敏或落盘截断） */
  result?: ToolResult;
  abort?: boolean;
  reason?: string;
}

export interface AfterTurnContext {
  steps: number;
  hadToolError: boolean;
  newMessages: Message[];
  cwd: string;
}

/**
 * 统一上下文 Hook 接口（纯对象声明，极易编写与单元测试）
 */
export interface ContextHook {
  name: string;
  description: string;
  source?: "builtin" | "custom" | "runtime";
  enabled?: boolean;
  beforeModel?: (
    ctx: BeforeModelContext,
  ) => Promise<BeforeModelOutcome | void> | BeforeModelOutcome | void;
  beforeTool?: (
    ctx: BeforeToolContext,
  ) => Promise<BeforeToolOutcome | void> | BeforeToolOutcome | void;
  afterTool?: (
    ctx: AfterToolContext,
  ) => Promise<AfterToolOutcome | void> | AfterToolOutcome | void;
  afterTurn?: (ctx: AfterTurnContext) => Promise<void> | void;
}

/**
 * 辅助函数：编写自定义 hooks/*.ts 时提供完整 TypeScript 类型提示
 */
export function defineHook(hook: ContextHook): ContextHook {
  return hook;
}

export interface HookSummary {
  name: string;
  description: string;
  source: "builtin" | "custom" | "runtime";
  enabled: boolean;
  stages: string[];
}

/**
 * 可组合、带异常隔离的上下文 Hook 管道（融合 Pi 进程内事件 + Claude Code 崩溃隔离思想）
 */
export class HookManager {
  private readonly hooks: ContextHook[] = [];

  use(hook: ContextHook): this {
    const idx = this.hooks.findIndex((h) => h.name === hook.name);
    if (idx >= 0) {
      this.hooks[idx] = hook;
    } else {
      this.hooks.push(hook);
    }
    return this;
  }

  unregister(name: string): boolean {
    const idx = this.hooks.findIndex((h) => h.name === name);
    if (idx === -1) return false;
    this.hooks.splice(idx, 1);
    return true;
  }

  setEnabled(name: string, enabled: boolean): boolean {
    const target = this.hooks.find((h) => h.name === name);
    if (!target) return false;
    target.enabled = enabled;
    return true;
  }

  /** 浅拷贝一份管道并附加临时 Hook（如单轮 /debug 调试器），不污染全局管道 */
  forkWith(extraHooks: ContextHook[]): HookManager {
    const copy = new HookManager();
    for (const h of this.hooks) copy.use(h);
    for (const h of extraHooks) copy.use(h);
    return copy;
  }

  list(): HookSummary[] {
    return this.hooks.map((h) => {
      const stages: string[] = [];
      if (h.beforeModel) stages.push("beforeModel");
      if (h.beforeTool) stages.push("beforeTool");
      if (h.afterTool) stages.push("afterTool");
      if (h.afterTurn) stages.push("afterTurn");
      return {
        name: h.name,
        description: h.description,
        source: h.source ?? "builtin",
        enabled: h.enabled !== false,
        stages,
      };
    });
  }

  async runBeforeModel(
    ctx: BeforeModelContext,
  ): Promise<{ aborted: boolean; reason?: string; by?: string }> {
    for (const hook of this.hooks) {
      if (hook.enabled === false || !hook.beforeModel) continue;
      try {
        const res = await hook.beforeModel(ctx);
        if (res?.abort) {
          return { aborted: true, reason: res.reason, by: hook.name };
        }
      } catch (err) {
        // 故障隔离：单个 Hook 抛异常绝不拖垮主循环
        const msg = err instanceof Error ? err.message : String(err);
        log.error(`[${hook.name}] beforeModel 异常已隔离: ${msg}`);
      }
    }
    return { aborted: false };
  }

  async runBeforeTool(ctx: BeforeToolContext): Promise<{
    blocked: boolean;
    aborted: boolean;
    reason?: string;
    by?: string;
  }> {
    for (const hook of this.hooks) {
      if (hook.enabled === false || !hook.beforeTool) continue;
      try {
        const res = await hook.beforeTool(ctx);
        if (res?.abort) {
          return {
            blocked: true,
            aborted: true,
            reason: res.reason,
            by: hook.name,
          };
        }
        if (res?.block) {
          return {
            blocked: true,
            aborted: false,
            reason: res.reason || `被 Hook [${hook.name}] 拦截`,
            by: hook.name,
          };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error(`[${hook.name}] beforeTool 异常已隔离: ${msg}`);
      }
    }
    return { blocked: false, aborted: false };
  }

  async runAfterTool(ctx: AfterToolContext): Promise<{
    result: ToolResult;
    aborted: boolean;
    reason?: string;
    by?: string;
  }> {
    let currentResult = ctx.result;
    for (const hook of this.hooks) {
      if (hook.enabled === false || !hook.afterTool) continue;
      try {
        const res = await hook.afterTool({ ...ctx, result: currentResult });
        if (res?.result) {
          currentResult = res.result;
        }
        if (res?.abort) {
          return {
            result: currentResult,
            aborted: true,
            reason: res.reason,
            by: hook.name,
          };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error(`[${hook.name}] afterTool 异常已隔离: ${msg}`);
      }
    }
    return { result: currentResult, aborted: false };
  }

  async runAfterTurn(ctx: AfterTurnContext): Promise<void> {
    for (const hook of this.hooks) {
      if (hook.enabled === false || !hook.afterTurn) continue;
      try {
        await hook.afterTurn(ctx);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error(`[${hook.name}] afterTurn 异常已隔离: ${msg}`);
      }
    }
  }
}

/**
 * 自动发现并动态加载用户自定义 TS Hook（Bun 原生直接 import .ts，零编译）：
 * 1. 全局 ~/.forkagent/hooks/*.ts
 * 2. 项目级 <cwd>/hooks/*.ts（同名覆盖全局）
 */
export async function discoverCustomHooks(
  cwd: string,
  options?: { includeGlobal?: boolean },
): Promise<ContextHook[]> {
  const dirs: string[] = [];
  if (options?.includeGlobal !== false) {
    dirs.push(join(homedir(), ".forkagent", "hooks"));
  }
  dirs.push(resolve(cwd, "hooks"));

  const loaded = new Map<string, ContextHook>();

  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let files: string[];
    try {
      files = readdirSync(dir)
        .filter((f) => f.endsWith(".ts") || f.endsWith(".js"))
        .sort();
    } catch {
      continue;
    }

    for (const file of files) {
      const fullPath = join(dir, file);
      try {
        const mod = (await import(pathToFileURL(fullPath).href)) as {
          default?: ContextHook;
        };
        const candidate = mod.default;
        if (candidate && typeof candidate.name === "string") {
          loaded.set(candidate.name, {
            ...candidate,
            source: "custom",
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error(`加载失败 ${fullPath}: ${msg}`);
      }
    }
  }

  return [...loaded.values()];
}
