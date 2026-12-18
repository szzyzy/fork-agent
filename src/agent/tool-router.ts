import type { ToolDefinition } from "../llm/types.ts";
import type { Tool } from "../tools/types.ts";

export const DEFAULT_TOOL_BUDGET = 12;
export const SEARCH_TOOLS_NAME = "search_tools";

/** 核心基础工具（始终注入，不参与裁切） */
export const CORE_TOOL_NAMES: readonly string[] = [
  "read",
  "write",
  "batch_write",
  "edit",
  "bash",
  "update_tasks",
  SEARCH_TOOLS_NAME,
];

interface DomainKeywordRule {
  domain: string;
  queryRe: RegExp;
  toolRe: RegExp;
  boost: number;
}

/** 零依赖域路由规则表（表驱动） */
const DOMAIN_ROUTING_RULES: DomainKeywordRule[] = [
  {
    domain: "search",
    queryRe: /搜索|查找|定位|grep|glob|find|search|符号|引用|定义|索引/i,
    toolRe: /^(grep|glob|batch_read|code_|search_|lsp_)/i,
    boost: 6,
  },
  {
    domain: "web",
    queryRe: /网页|链接|文档|http|https|url|fetch|crawl|官网|查资料|联网/i,
    toolRe: /^(web_|fetch|http|browser|curl)/i,
    boost: 7,
  },
  {
    domain: "git",
    queryRe: /git|commit|branch|diff|pr|merge|rebase|提交|分支|冲突/i,
    toolRe: /(git|pr_|repo_|diff)/i,
    boost: 6,
  },
  {
    domain: "memory",
    queryRe: /记忆|记住|偏好|历史|handoff|memory|recall|经验/i,
    toolRe: /(memory|recall|remember)/i,
    boost: 7,
  },
  {
    domain: "workflow",
    queryRe: /工作流|workflow|流水线|巡检|发布|subagent|子代理|并行|goal/i,
    toolRe: /^(run_workflow|run_goal|subagent|delegate)/i,
    boost: 7,
  },
  {
    domain: "database",
    queryRe: /sql|数据库|表结构|mysql|postgres|sqlite|db|查询|索引/i,
    toolRe: /(sql|db|database|postgres|mysql|sqlite|schema)/i,
    boost: 7,
  },
  {
    domain: "lsp",
    queryRe: /类型|诊断|跳转|重命名|hover|lsp|definition|reference/i,
    toolRe: /^lsp_/i,
    boost: 6,
  },
  {
    domain: "build_bg",
    queryRe: /gradle|apk|android|docker|编译|构建|后台|job|日志|长耗时|preview|serve|启动|安装|下载|初始化|测试|开发/i,
    toolRe: /^(bash_job|delegate_subagent|parallel_subagents|manage_subagent)$/i,
    boost: 7,
  },
];

export interface ToolRouterOptions {
  /** 最大注入工具数（默认 12；<= 0 表示关闭路由全量注入） */
  budget?: number;
  /** 技能 allowed_tools 或调用方显式固定的工具名 */
  pinnedTools?: readonly string[];
  /** 通过 search_tools 已在当前会话解锁的工具名 */
  unlockedTools?: ReadonlySet<string>;
  /** 可选自定义打分器（供外部向量检索插件挂载，不进内核） */
  customScorer?: (query: string, tool: ToolDefinition) => number;
}

export interface ToolSelectionResult {
  /** 最终注入模型的工具定义（严格按工具名字典序稳定排序，保护 Prompt Cache 前缀） */
  selected: ToolDefinition[];
  /** 未被注入的工具名称列表 */
  omittedNames: string[];
  totalCount: number;
  selectedCount: number;
  omittedCount: number;
  pinnedNames: string[];
}

function tokenizeQuery(query: string): string[] {
  const raw = query
    .toLowerCase()
    .split(/[\s,.;:!?/\\()[\]{}"'`<>，。；：！？（）【】]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  return [...new Set(raw)];
}

/** 提取 query 中用户显式 `@tool_name` 点名的工具 */
export function extractExplicitToolMentions(query: string): string[] {
  const out: string[] = [];
  const re = /@([a-zA-Z0-9_.:-]{2,64})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(query)) !== null) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

function extractMcpServerName(toolName: string): string {
  const m = toolName.match(/^mcp__([^_]+(?:_[^_]+)*)__/);
  return m?.[1]?.toLowerCase() ?? "";
}

/**
 * 零依赖域路由打分器：
 * 结合工具名、描述、MCP server 名与域关键词规则计算相关性得分
 */
export function scoreToolRelevance(
  query: string,
  tool: ToolDefinition,
  tokens: readonly string[],
): number {
  let score = 0;
  const nameLower = tool.name.toLowerCase();
  const descLower = (tool.description ?? "").toLowerCase();
  const mcpServer = extractMcpServerName(tool.name);

  for (const rule of DOMAIN_ROUTING_RULES) {
    if (rule.queryRe.test(query) && (rule.toolRe.test(tool.name) || rule.toolRe.test(descLower))) {
      score += rule.boost;
    }
  }

  for (const tok of tokens) {
    if (nameLower === tok) score += 12;
    else if (nameLower.includes(tok)) score += 6;
    if (mcpServer && (mcpServer === tok || mcpServer.includes(tok))) score += 8;
    if (descLower.includes(tok)) score += 2;
  }

  return score;
}

/**
 * 按需选择工具 Schema（Tool RAG / 工具域路由）：
 * 1. 核心工具（read/write/edit/bash/search_tools）+ pinnedTools + `@tool` 点名 + unlockedTools 恒入；
 * 2. 其余工具按相关性打分取 Top-N 补足至 budget；
 * 3. 输出严格按工具名字典序稳定排序，防止顺序抖动破坏 Prompt Cache 前缀。
 */
export function selectTools(
  query: string,
  allTools: readonly ToolDefinition[],
  options?: ToolRouterOptions,
): ToolSelectionResult {
  const budget = options?.budget ?? DEFAULT_TOOL_BUDGET;
  const sortedAll = [...allTools].sort((a, b) => a.name.localeCompare(b.name));

  if (budget <= 0 || sortedAll.length <= budget) {
    return {
      selected: sortedAll,
      omittedNames: [],
      totalCount: sortedAll.length,
      selectedCount: sortedAll.length,
      omittedCount: 0,
      pinnedNames: sortedAll.map((t) => t.name),
    };
  }

  const pinnedSet = new Set<string>(CORE_TOOL_NAMES);
  for (const name of options?.pinnedTools ?? []) pinnedSet.add(name);
  for (const name of extractExplicitToolMentions(query)) pinnedSet.add(name);
  if (options?.unlockedTools) {
    for (const name of options.unlockedTools) pinnedSet.add(name);
  }

  const pinned: ToolDefinition[] = [];
  const candidates: ToolDefinition[] = [];
  for (const t of sortedAll) {
    if (pinnedSet.has(t.name)) pinned.push(t);
    else candidates.push(t);
  }

  const remainingSlots = Math.max(0, budget - pinned.length);
  const tokens = tokenizeQuery(query);
  const scored = candidates
    .map((tool) => ({
      tool,
      score:
        scoreToolRelevance(query, tool, tokens) +
        (options?.customScorer ? options.customScorer(query, tool) : 0),
    }))
    .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));

  const picked = scored.slice(0, remainingSlots).map((s) => s.tool);
  const selected = [...pinned, ...picked].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const selectedNames = new Set(selected.map((t) => t.name));
  const omittedNames = sortedAll
    .filter((t) => !selectedNames.has(t.name))
    .map((t) => t.name);

  return {
    selected,
    omittedNames,
    totalCount: sortedAll.length,
    selectedCount: selected.length,
    omittedCount: omittedNames.length,
    pinnedNames: pinned.map((t) => t.name),
  };
}

/**
 * 构造 `search_tools` 兜底元工具：
 * 当模型所需工具被预算裁剪时，可按关键词/域名搜索并自动解锁到下一轮工具列表中。
 */
export function createSearchToolsTool(
  allTools: readonly ToolDefinition[],
  onUnlock?: (toolNames: string[]) => void,
): Tool {
  return {
    readOnly: true,
    definition: {
      name: SEARCH_TOOLS_NAME,
      description:
        "按关键词、功能描述或 MCP 服务名检索当前未注入的可用工具，并自动解锁供下一轮直接调用。",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "要检索的工具关键词、域名或 MCP 服务名",
          },
          limit: {
            type: "number",
            description: "最多返回并解锁的工具数量（默认 5，最大 15）",
          },
        },
        required: ["query"],
      },
    },
    async execute(args) {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const limit = Math.max(
        1,
        Math.min(15, typeof args.limit === "number" ? Math.floor(args.limit) : 5),
      );
      if (!query) {
        return { output: "错误: 请提供非空的 query 参数。", isError: true };
      }
      const tokens = tokenizeQuery(query);
      const ranked = allTools
        .filter((t) => t.name !== SEARCH_TOOLS_NAME)
        .map((tool) => ({ tool, score: scoreToolRelevance(query, tool, tokens) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
        .slice(0, limit);

      if (ranked.length === 0) {
        return {
          output: `未找到与 "${query}" 匹配的工具。可用工具总数: ${allTools.length}。`,
          isError: false,
        };
      }

      const unlocked = ranked.map((r) => r.tool.name);
      onUnlock?.(unlocked);
      const lines = ranked.map(
        (r) => `- **${r.tool.name}**: ${r.tool.description.slice(0, 160)}`,
      );
      return {
        output: `已检索并解锁 ${unlocked.length} 个工具（下一轮将自动注入完整 Schema）：\n${lines.join("\n")}`,
        isError: false,
      };
    },
  };
}

/**
 * 会话级 Tool Router（严格保护 Prompt Cache 前缀）：
 * - 首轮按用户查询与预算锁定稳定排序的工具列表；
 * - 后续步骤保持工具列表完全不变，仅在模型显式调用 `search_tools` 解锁新工具时增量更新。
 */
export class SessionToolRouter {
  private readonly unlocked = new Set<string>();
  private cachedSelection: ToolSelectionResult | null = null;
  private dirty = true;

  constructor(
    private readonly allTools: readonly ToolDefinition[],
    private readonly options: Omit<ToolRouterOptions, "unlockedTools"> = {},
  ) {}

  getDefinitions(query: string): ToolSelectionResult {
    if (!this.dirty && this.cachedSelection) {
      return this.cachedSelection;
    }
    this.cachedSelection = selectTools(query, this.allTools, {
      ...this.options,
      unlockedTools: this.unlocked,
    });
    this.dirty = false;
    return this.cachedSelection;
  }

  unlock(names: readonly string[]): boolean {
    let added = false;
    for (const n of names) {
      if (!this.unlocked.has(n)) {
        this.unlocked.add(n);
        added = true;
      }
    }
    if (added) this.dirty = true;
    return added;
  }

  getUnlockedNames(): string[] {
    return [...this.unlocked].sort();
  }
}
