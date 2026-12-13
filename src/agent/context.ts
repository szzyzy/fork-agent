import type { Message, ToolDefinition } from "../llm/types.ts";
export { spillLargeToolOutput } from "../tools/output-spill.ts";

export interface ContextBudgetBreakdown {
  systemTokens: number;
  conversationTokens: number;
  toolOutputTokens: number;
  /** 本轮随请求下发的 Tool Definitions (JSON Schema) 估算 token */
  toolSchemaTokens: number;
  totalTokens: number;
  messageCount: number;
}

export interface ToolSchemaEstimate {
  name: string;
  tokens: number;
}

export interface ToolSchemaBreakdown {
  totalTokens: number;
  totalCount: number;
  builtinCount: number;
  builtinTokens: number;
  mcpCount: number;
  mcpTokens: number;
  byMcpServer: Record<string, { count: number; tokens: number; tools: ToolSchemaEstimate[] }>;
  otherTools: ToolSchemaEstimate[];
}

/**
 * 零依赖中英文混合 Token 估算器：
 * - 中文/全角字符按约 0.85 token/字 估算
 * - 英文/代码/数字按约 4 字符/token 估算
 * 用于上下文预算条展示与自动 Compaction 阈值判断（无需引入重型 tiktoken WASM）
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjkChars = 0;
  let otherChars = 0;

  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkChars++;
    } else {
      otherChars++;
    }
  }

  return Math.ceil(cjkChars * 0.85 + otherChars / 4);
}

/**
 * 估算单个工具 JSON Schema 定义占用的 Token 数
 */
export function estimateToolDefinitionTokens(def: ToolDefinition): number {
  let paramsJson = "";
  try {
    paramsJson = JSON.stringify(def.parameters ?? {});
  } catch {
    paramsJson = "{}";
  }
  return 12 + estimateTokens(def.name) + estimateTokens(def.description) + estimateTokens(paramsJson);
}

/**
 * 统计工具定义集合的 Token 占用，并按 MCP Server（基于描述 `[MCP:<name>]` 或 `mcp_` 前缀）与非 MCP 工具归类
 */
export function estimateToolsSchemaTokens(
  toolDefinitions: ToolDefinition[],
): ToolSchemaBreakdown {
  let totalTokens = 0;
  let builtinCount = 0;
  let builtinTokens = 0;
  let mcpCount = 0;
  let mcpTokens = 0;
  const byMcpServer: ToolSchemaBreakdown["byMcpServer"] = {};
  const otherTools: ToolSchemaEstimate[] = [];

  for (const def of toolDefinitions) {
    const tokens = estimateToolDefinitionTokens(def);
    totalTokens += tokens;
    const mcpMatch = def.description.match(/^\[MCP:([^\]]+)\]/);
    if (mcpMatch) {
      const serverName = mcpMatch[1]!;
      mcpCount++;
      mcpTokens += tokens;
      if (!byMcpServer[serverName]) {
        byMcpServer[serverName] = { count: 0, tokens: 0, tools: [] };
      }
      byMcpServer[serverName]!.count++;
      byMcpServer[serverName]!.tokens += tokens;
      byMcpServer[serverName]!.tools.push({ name: def.name, tokens });
    } else {
      builtinCount++;
      builtinTokens += tokens;
      otherTools.push({ name: def.name, tokens });
    }
  }

  return {
    totalTokens,
    totalCount: toolDefinitions.length,
    builtinCount,
    builtinTokens,
    mcpCount,
    mcpTokens,
    byMcpServer,
    otherTools,
  };
}

/**
 * 估算整个 messages 数组的 Token 占用构成（System / 对话 / 工具输出 / 可选 Tool Schema）
 */
export function analyzeContextBudget(
  messages: Message[],
  toolDefinitions?: ToolDefinition[],
): ContextBudgetBreakdown {
  let systemTokens = 0;
  let conversationTokens = 0;
  let toolOutputTokens = 0;

  for (const m of messages) {
    // 每条消息的 JSON 角色包装开销约 4 tokens
    let msgTokens = 4 + estimateTokens(m.content);
    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      for (const tc of m.toolCalls) {
        msgTokens += 6 + estimateTokens(tc.name) + estimateTokens(tc.arguments);
      }
    }

    if (m.role === "system") {
      systemTokens += msgTokens;
    } else if (m.role === "tool") {
      toolOutputTokens += msgTokens;
    } else {
      conversationTokens += msgTokens;
    }
  }

  const toolSchemaTokens =
    toolDefinitions && toolDefinitions.length > 0
      ? estimateToolsSchemaTokens(toolDefinitions).totalTokens
      : 0;

  return {
    systemTokens,
    conversationTokens,
    toolOutputTokens,
    toolSchemaTokens,
    totalTokens:
      systemTokens + conversationTokens + toolOutputTokens + toolSchemaTokens,
    messageCount: messages.length,
  };
}

/**
 * 渲染终端可视化 Token 预算进度条
 */
export function renderBudgetBar(
  usedTokens: number,
  maxTokens: number,
  width = 24,
): string {
  const ratio = maxTokens > 0 ? Math.min(1, usedTokens / maxTokens) : 0;
  const filled = Math.round(ratio * width);
  const empty = Math.max(0, width - filled);
  const pct = Math.round(ratio * 100);
  return `[${"█".repeat(filled)}${"░".repeat(empty)}] ${pct}%`;
}
