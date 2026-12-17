import type { BudgetConfig } from "../agent/budget-guard.ts";
import type { IntentGateMode } from "../agent/intent-gate.ts";
import type { RoutingConfig, RoutingMode } from "../agent/model-router.ts";
import type { PermissionRulesConfig } from "../agent/permission.ts";
import type { SkillRouterMode } from "../agent/skill-router.ts";
import type { SkillMeta } from "../agent/skills.ts";
import type { WriteGuardMode } from "../agent/turn-posture.ts";
import type { ModelPricing } from "../llm/pricing.ts";
import type {
  PromptCacheConfig,
  PromptCacheTtlSetting,
} from "../llm/prompt-cache.ts";
import type { ProviderConfig } from "../llm/protocols/types.ts";
import type {
  ReasoningEffort,
  ReasoningEffortSetting,
} from "../llm/types.ts";
import type { McpServerConfig } from "../mcp/types.ts";
import type { MemoryConfig, MemoryProviderKind } from "../memory/types.ts";
import type {
  DlpConfig,
  DlpCustomRuleConfig,
  DlpMode,
} from "../security/types.ts";
import type { SubagentConfigEntry } from "../subagent/types.ts";
import type {
  ExecBackendName,
  ShellSandboxConfig,
} from "../tools/exec-backend.ts";
import type { YamlValue } from "./yaml.ts";

export interface AppConfig {
  apiKey: string;
  baseUrl: string;
  /** 上报给网关（Magpie / OpenRouter）的客户端名（User-Agent / X-Title），默认 ForkAgent */
  clientName: string;
  /** 大脑模型：负责主 AgentLoop 推理、工具调用与代码修改 */
  model: string;
  /** 小脑模型：负责后台轻量任务（起标题、上下文压缩、记忆提炼、预检等） */
  fastModel: string;
  /** 是否已完成有效的大模型与凭据配置（false 时在启动与发消息前触发快速引导） */
  llmConfigured: boolean;
  /** 未完成配置时的具体提示原因 */
  llmMissingReason?: string;
  /** 当前生效的大模型配置来源（如 "~/.forkagent/config.yml" / "forkagent.local.yml" / "环境变量"） */
  llmSource: string;
  /** 已配置的多提供商映射（按名称索引，支持大脑/小脑跨厂商与跨协议混搭） */
  providers: Record<string, ProviderConfig>;
  /** 默认提供商名称（模型不带 `<provider>/` 前缀时路由至此） */
  defaultProvider: string;
  cwd: string;
  maxSteps: number;
  systemPrompt: string;
  /** 当前启用的 Prompt 预设名（如 coding / research / review） */
  promptName: string;
  /** 当前使用的 Markdown System Prompt 模板路径 */
  promptTemplateFile: string;
  /** 自动发现并加载到的 AGENTS.md 文件列表 */
  agentsMdFiles: string[];
  /** 合并后的 AGENTS.md 文本块（热切换 Prompt 预设时继续保留） */
  agentsMdContent?: string;
  /** 自动发现的 Skills 列表 */
  skills: SkillMeta[];
  /** 静态模式下的 Skills 索引文本块（小脑路由激活时为 undefined，避免撑爆 System Prompt） */
  skillsIndex?: string;
  /** 来自 ~/.forkagent/USER.md 的用户画像文本块（热切换 Prompt 预设与会话还原时保留） */
  userProfileBlock?: string;
  /** 小脑技能路由模式 */
  skillRouterMode: SkillRouterMode;
  /** 意图清晰度门禁模式（auto=智能分档 / off=关闭 / strict=严格对齐，默认 auto） */
  intentGateMode: IntentGateMode;
  /** 防越权写护栏模式（auto=强讨论硬裁剪+边界句弹窗 / ask=讨论态一律弹窗 / off=关闭，默认 auto） */
  writeGuardMode: WriteGuardMode;
  /** 用户可控思考级别档位（兜底/CLI 覆盖；优先按 modelReasoning[model] 生效） */
  reasoningEffort: ReasoningEffortSetting;
  /** 按模型 ID 固定的思考级别映射（如 { "auto/glm-5.4": "high", "auto/deepseek-v4-pro": "xhigh" }） */
  modelReasoning: Record<string, ReasoningEffortSetting>;
  /** 成本与延迟双控路由配置（快慢车道分流、推理档位、工具裁剪与容灾备胎链） */
  routing: RoutingConfig;
  /** 每日费用与单轮 Token 预算熔断配置（默认不限制，按需开启） */
  budget: BudgetConfig;
  /** 可选自定义模型单价覆盖表（USD / 1M tokens） */
  pricing: Record<string, ModelPricing>;
  /** auto 模式下触发小脑路由的技能数阈值 */
  skillRouterThreshold: number;
  /** 每轮最多装配的技能数 */
  skillMaxSelected: number;
  /** 被禁用的技能名列表 */
  disabledSkills: string[];
  /** 额外外部技能扫描目录（来自 forkagent.yml 的 skills.extra_dirs，支持 ~ 与软链） */
  skillExtraDirs: string[];
  /** 历史会话保留天数（默认 3 天） */
  sessionRetentionDays: number;
  /** Plan 方案文件保留天数（未理睬/已拒绝方案超时自动清理，默认 3 天） */
  planRetentionDays: number;
  /** 单轮按需注入工具 Schema 预算（默认 12，来自 llm.tool_budget；<=0 表示全量注入） */
  toolBudget: number;
  /** 上下文 Token 预算上限（默认 64000） */
  contextMaxTokens: number;
  /** 自动触发小脑压缩的预算占比阈值（默认 0.75） */
  contextCompactThreshold: number;
  /** 压缩时原样保留的最近消息条数（默认 6） */
  contextKeepRecent: number;
  /** Prompt Cache 生命周期与多模型保活配置（forkagent.yml 的 prompt_cache） */
  promptCache: PromptCacheConfig;
  /** 被禁用的上下文 Hook 名称列表 */
  disabledHooks: string[];
  /** 声明式工具权限规则（forkagent.yml 的 permissions.allow / permissions.deny） */
  permissions: PermissionRulesConfig;
  /** 统一脱敏与防外泄网关配置（forkagent.yml 的 security.dlp） */
  dlp: DlpConfig;
  /** 高敏隔离阅读模式：外部内容先交无工具小脑提纯摘要（forkagent.yml 的 security.quarantined_reader） */
  quarantinedReader: boolean;
  /** 可信本地 MCP 服务白名单（不包裹 <untrusted>，默认 ["shared-memory"]） */
  trustedMcpServers: string[];
  /** Shell 执行隔离后端配置（forkagent.yml 的 tools.shell） */
  shellSandbox: ShellSandboxConfig;
  /** 被禁用的插件名称列表 */
  disabledPlugins: string[];
  /** 插件专属配置映射（来自 forkagent.yml 的 plugins.<name> 对象，透传给 ctx.config） */
  pluginConfigs: Record<string, Record<string, YamlValue>>;
  /** MCP stdio/HTTP Server 配置（来自 forkagent.yml 的 mcp.servers） */
  mcpServers: Record<string, McpServerConfig>;
  /** 记忆与用户画像组件配置（支持 sqlite / mcp 切换、~/.forkagent/USER.md 与小脑自动蒸馏） */
  memory: MemoryConfig;
  /** Subagent 自定义/覆盖配置（来自 forkagent.yml 的 subagents，支持 native 与外部 cli） */
  subagents: Record<string, SubagentConfigEntry>;
  /** 终端 UI 主题名（如 tokyo-night / catppuccin / dracula / minimal） */
  themeName: string;
  /** 当前主题 YAML 文件路径（用于自动热更新） */
  themeFile?: string;
  /** 用户显示称呼（聊天提示符与所有会话记录显示名，默认 "you"，跨所有会话全局记忆） */
  userName: string;
  /** 附加自定义指令（热切换 Prompt 预设时继续保留） */
  extraInstructions?: string;
  /** 可选：GitHub 开源仓库名（如 owner/fork-agent），用于 GitHub Releases 自动升级 */
  updateGithubRepo?: string;
  /** 实际加载到的 YAML 配置文件路径（方便 /config 排查） */
  configFiles: string[];
}

export interface LoadConfigOverrides {
  model?: string;
  fastModel?: string;
  reasoningEffort?: ReasoningEffortSetting;
  prompt?: string;
  theme?: string;
  cwd?: string;
  configPath?: string;
  includeGlobal?: boolean;
}

export interface YamlProviderEntry {
  api?: string;
  base_url?: string;
  api_key?: string;
  client_name?: string;
  headers?: Record<string, string>;
  model?: string;
  fast_model?: string;
}

export interface YamlConfigShape {
  llm?: {
    base_url?: string;
    api_key?: string;
    client_name?: string;
    model?: string;
    fast_model?: string;
    tool_budget?: number;
    reasoning_effort?: ReasoningEffortSetting;
    model_reasoning?: Record<string, ReasoningEffortSetting>;
    default_provider?: string;
    providers?: Record<string, YamlProviderEntry>;
  };
  agent?: {
    max_steps?: number;
    prompt?: string;
    system_prompt_file?: string;
    system_prompt?: string;
    extra_instructions?: string;
    intent_gate?: IntentGateMode;
    write_guard?: WriteGuardMode;
  };
  skills?: {
    router?: SkillRouterMode;
    router_threshold?: number;
    max_selected?: number;
    disabled?: string[];
    extra_dirs?: string[];
  };
  session?: {
    retention_days?: number;
    plan_retention_days?: number;
  };
  context?: {
    max_tokens?: number;
    compact_threshold?: number;
    keep_recent_messages?: number;
  };
  prompt_cache?: {
    ttl?: PromptCacheTtlSetting;
    keepalive?: boolean;
    max_idle_warms?: number;
    min_warm_tokens?: number;
  };
  hooks?: {
    disabled?: string[];
  };
  permissions?: {
    allow?: string[];
    deny?: string[];
  };
  plugins?: {
    disabled?: string[];
    configs?: Record<string, Record<string, YamlValue>>;
  };
  mcp?: {
    servers?: Record<string, McpServerConfig>;
  };
  memory?: {
    provider?: MemoryProviderKind;
    mcp_server?: string;
    profile_path?: string;
    auto_distill?: boolean;
    max_inject?: number;
  };
  subagents?: Record<string, SubagentConfigEntry>;
  ui?: {
    theme?: string;
    user_name?: string;
  };
  update?: {
    github_repo?: string;
  };
  routing?: {
    mode?: RoutingMode;
    fast_reasoning?: ReasoningEffort;
    slow_reasoning?: ReasoningEffort;
    fast_max_steps?: number;
    slow_max_steps?: number;
    fallback_models?: string[];
    fast_fallback_models?: string[];
    readonly_tool_trim?: boolean;
    classifier_timeout_ms?: number;
    confidence_threshold?: number;
  };
  budget?: {
    daily_usd?: number;
    warn_ratio?: number;
    max_tokens_per_turn?: number;
    cooldown_minutes?: number;
  };
  security?: {
    quarantined_reader?: boolean;
    trusted_mcp_servers?: string[];
    dlp?: {
      enabled?: boolean;
      mode?: DlpMode;
      pii?: boolean;
      scan_env_files?: boolean;
      llm_guard?: boolean;
      persist_guard?: boolean;
      outbound_block?: boolean;
      entropy_detection?: boolean;
      audit_file?: string;
      allowlist?: string[];
      disabled_rules?: string[];
      custom_rules?: DlpCustomRuleConfig[];
    };
  };
  tools?: {
    shell?: {
      backend?: ExecBackendName;
      network?: boolean;
      allowed_domains?: string[];
      docker_image?: string;
    };
  };
  pricing?: Record<string, ModelPricing>;
}

const PLACEHOLDER_API_KEYS = new Set([
  "",
  "your_api_key",
  "sk-your-key",
  "<your-api-key>",
  "changeme",
  "replace_me",
]);

export function isPlaceholderApiKey(key: string | undefined): boolean {
  if (!key) return true;
  return PLACEHOLDER_API_KEYS.has(key.trim().toLowerCase());
}

export function maskApiKey(key: string | undefined): string {
  const trimmed = (key ?? "").trim();
  if (!trimmed || isPlaceholderApiKey(trimmed)) return "(未设置)";
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}****`;
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-3)}`;
}
