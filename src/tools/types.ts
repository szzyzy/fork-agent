import { resolve } from "node:path";
import type { ToolDefinition } from "../llm/types.ts";

export interface ToolContext {
  cwd: string;
  signal?: AbortSignal;
}

export interface ToolResult {
  output: string;
  isError?: boolean;
}

export interface Tool {
  definition: ToolDefinition;
  /** 标记为纯只读无副作用工具：当模型单步返回多个只读工具调用时，AgentLoop 自动并发执行 */
  readOnly?: boolean;
  /** 标记为高风险写入/自治闭环工具（如 run_goal），供权限引擎识别 */
  dangerous?: boolean;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

const DEFAULT_MAX_OUTPUT_CHARS = 12_000;

/**
 * 截断过长的工具输出，避免单次 read/bash 直接撑爆大模型上下文窗口。
 * 保留头部与尾部，让模型既能看到开头信息又能看到末尾报错。
 */
export function truncateOutput(
  text: string,
  maxChars: number = DEFAULT_MAX_OUTPUT_CHARS,
): string {
  if (text.length <= maxChars) return text;
  const headSize = Math.floor(maxChars * 0.7);
  const tailSize = maxChars - headSize;
  const omitted = text.length - maxChars;
  return `${text.slice(0, headSize)}\n\n... [已截断 ${omitted} 字符] ...\n\n${text.slice(-tailSize)}`;
}

/**
 * 解析工具传入的路径（支持相对 cwd 的路径或绝对路径）
 */
export function resolveToolPath(cwd: string, targetPath: string): string {
  return resolve(cwd, targetPath);
}

/**
 * 工具注册表：负责管理工具定义导出与安全调度执行。
 * 关键设计原则：工具执行失败绝不抛异常炸掉整个 Agent Loop，而是把错误信息包装成 ToolResult 喂回给模型自纠。
 */
export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  register(tool: Tool): this {
    this.tools.set(tool.definition.name, tool);
    return this;
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  list(): Tool[] {
    return [...this.tools.values()];
  }

  definitions(): ToolDefinition[] {
    return this.list()
      .map((t) => t.definition)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * 派生一个只包含满足条件工具的只读视图（不修改原注册表）。
   * 供快车道只读裁剪（t.readOnly）或技能 allowed_tools 硬约束使用。
   */
  filter(predicate: (tool: Tool) => boolean): ToolRegistry {
    const view = new ToolRegistry();
    for (const tool of this.tools.values()) {
      if (predicate(tool)) {
        view.register(tool);
      }
    }
    return view;
  }

  /** 按允许的工具名白名单派生工具子集视图（大小写精确匹配） */
  subset(allowedNames: Iterable<string>): ToolRegistry {
    const allowed = new Set(allowedNames);
    return this.filter((t) => allowed.has(t.definition.name));
  }

  async execute(
    name: string,
    rawArguments: string,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return {
        output: `Error: 未知工具 "${name}"。可用工具: ${[...this.tools.keys()].join(", ")}`,
        isError: true,
      };
    }

    let parsedArgs: Record<string, unknown>;
    try {
      const trimmed = rawArguments.trim();
      const raw = trimmed ? JSON.parse(trimmed) : {};
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return {
          output: `Error: 工具 "${name}" 的参数必须是 JSON 对象，实际收到: ${rawArguments}`,
          isError: true,
        };
      }
      parsedArgs = raw as Record<string, unknown>;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        output: `Error: 工具 "${name}" 参数 JSON 解析失败 (${msg})。原始参数: ${rawArguments}`,
        isError: true,
      };
    }

    try {
      return await tool.execute(parsedArgs, ctx);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        output: `Error: 工具 "${name}" 执行异常: ${msg}`,
        isError: true,
      };
    }
  }
}
