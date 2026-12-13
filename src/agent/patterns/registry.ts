import { planExecutePattern } from "./plan-execute.ts";
import { reactPattern } from "./react.ts";
import { reflexionPattern } from "./reflexion.ts";
import type { AgentPattern } from "./types.ts";
import { workflowPattern } from "./workflow.ts";

/**
 * 可插拔执行范式注册表（支持内置 4 大范式 + PluginKernel 动态热注册/卸载自定义范式）
 */
export class PatternRegistry {
  private readonly patterns = new Map<string, AgentPattern>();

  register(pattern: AgentPattern): void {
    const key = pattern.name.trim().toLowerCase();
    if (!key) throw new Error("Pattern name 不能为空");
    this.patterns.set(key, pattern);
  }

  unregister(name: string): boolean {
    return this.patterns.delete(name.trim().toLowerCase());
  }

  get(name: string): AgentPattern | undefined {
    return this.patterns.get(name.trim().toLowerCase());
  }

  has(name: string): boolean {
    return this.patterns.has(name.trim().toLowerCase());
  }

  list(): AgentPattern[] {
    return Array.from(this.patterns.values());
  }
}

export function createDefaultPatternRegistry(): PatternRegistry {
  const registry = new PatternRegistry();
  registry.register(reactPattern);
  registry.register(planExecutePattern);
  registry.register(reflexionPattern);
  registry.register(workflowPattern);
  return registry;
}
