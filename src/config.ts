import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { getForkAgentHome } from "./embedded-assets.ts";
import {
  discoverAgentsMdFiles,
  formatAgentsMdBlock,
} from "./agent/agents-md.ts";
import {
  buildSystemPrompt,
  DEFAULT_PROMPT_PROFILE,
  resolvePromptTemplatePath,
} from "./agent/prompt.ts";
import {
  shouldUseSkillRouter,
  type SkillRouterMode,
} from "./agent/skill-router.ts";
import type { IntentGateMode } from "./agent/intent-gate.ts";
import {
  DEFAULT_WRITE_GUARD_MODE,
  parseWriteGuardMode,
  type WriteGuardMode,
} from "./agent/turn-posture.ts";
import {
  DEFAULT_BUDGET_CONFIG,
  type BudgetConfig,
} from "./agent/budget-guard.ts";
import {
  DEFAULT_ROUTING_CONFIG,
  type RoutingConfig,
  type RoutingMode,
} from "./agent/model-router.ts";
import {
  discoverSkills,
  formatSkillsIndex,
  type SkillMeta,
} from "./agent/skills.ts";
import { DEFAULT_THEME_NAME, loadTheme } from "./cli/theme.ts";
import {
  DEFAULT_USER_NAME,
  loadModelCapabilitiesCache,
  loadUserPreferences,
} from "./config/preferences.ts";
import { parseYaml, type YamlValue } from "./config/yaml.ts";
import { MultiProviderLLMClient } from "./llm/multi-client.ts";
import {
  DEFAULT_PROMPT_CACHE_CONFIG,
  parsePromptCacheTtlSetting,
  type PromptCacheConfig,
  type PromptCacheTtlSetting,
} from "./llm/prompt-cache.ts";
import type { ModelPricing } from "./llm/pricing.ts";
import type { ProviderConfig } from "./llm/protocols/types.ts";
import {
  parseReasoningEffortSetting,
  type LLMClient,
  type ReasoningEffort,
  type ReasoningEffortSetting,
} from "./llm/types.ts";
import { UserProfileStore } from "./memory/profile-store.ts";
import {
  DEFAULT_DLP_CONFIG,
  type DlpConfig,
  type DlpCustomRuleConfig,
  type DlpMode,
} from "./security/types.ts";
import type { PermissionRulesConfig } from "./agent/permission.ts";
import type { MemoryConfig, MemoryProviderKind } from "./memory/types.ts";
import type { McpServerConfig } from "./mcp/types.ts";
import type { SubagentConfigEntry } from "./subagent/types.ts";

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

const DEFAULT_BASE_URL = "https://api.deepseek.com/v1";
const DEFAULT_CLIENT_NAME = "ForkAgent";
const DEFAULT_MODEL = "deepseek-chat";
const DEFAULT_FAST_MODEL = "deepseek-chat";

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
const DEFAULT_MAX_STEPS = 50;
const DEFAULT_SKILL_ROUTER_MODE: SkillRouterMode = "auto";
const DEFAULT_SKILL_ROUTER_THRESHOLD = 15;
const DEFAULT_SKILL_MAX_SELECTED = 3;
const DEFAULT_SESSION_RETENTION_DAYS = 3;
const DEFAULT_PLAN_RETENTION_DAYS = 3;
const DEFAULT_CONTEXT_MAX_TOKENS = 64_000;
const DEFAULT_CONTEXT_COMPACT_THRESHOLD = 0.75;
const DEFAULT_CONTEXT_KEEP_RECENT = 6;

interface YamlProviderEntry {
  api?: string;
  base_url?: string;
  api_key?: string;
  client_name?: string;
  headers?: Record<string, string>;
  model?: string;
  fast_model?: string;
}

interface YamlConfigShape {
  llm?: {
    base_url?: string;
    api_key?: string;
    client_name?: string;
    model?: string;
    fast_model?: string;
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
  pricing?: Record<string, ModelPricing>;
}

function asObject(val: YamlValue | undefined): Record<string, YamlValue> {
  if (typeof val === "object" && val !== null && !Array.isArray(val)) {
    return val;
  }
  return {};
}

function asString(val: YamlValue | undefined): string | undefined {
  return typeof val === "string" && val.trim() !== "" ? val.trim() : undefined;
}

function asNumber(val: YamlValue | undefined): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function asStringRecord(
  val: YamlValue | undefined,
): Record<string, string> | undefined {
  if (typeof val !== "object" || val === null || Array.isArray(val)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function asStringArray(val: YamlValue | undefined): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  return val
    .filter((x): x is string => typeof x === "string" && x.trim() !== "")
    .map((x) => x.trim());
}

function asRouterMode(val: YamlValue | undefined): SkillRouterMode | undefined {
  if (val === "auto" || val === "always" || val === "off") return val;
  return undefined;
}

function expandEnvRefs(val: string | undefined): string {
  if (!val) return "";
  return val.replace(/\$\{([A-Z0-9_]+)\}/g, (_m, name: string) => process.env[name] ?? "");
}

export function getGlobalProviderFilePath(): string {
  return join(getForkAgentHome(), "provider.yml");
}

function getLegacyHyphenProviderFilePath(): string | undefined {
  if (process.env.FORKAGENT_HOME?.trim()) return undefined;
  return join(homedir(), ".fork-agent", "provider.yml");
}

function parseProviderEntries(
  rawProviders: Record<string, YamlValue>,
): Record<string, YamlProviderEntry> {
  const parsedProviders: Record<string, YamlProviderEntry> = {};
  for (const [provName, provVal] of Object.entries(rawProviders)) {
    const obj = asObject(provVal);
    const key = provName.trim().toLowerCase();
    if (!key) continue;
    const base_url = asString(obj.base_url);
    const api = asString(obj.api);
    const api_key = asString(obj.api_key);
    const headers = asStringRecord(obj.headers);
    if (!base_url && !api && !api_key) continue;
    parsedProviders[key] = {
      api: api?.trim().toLowerCase(),
      base_url: base_url?.trim(),
      api_key: api_key?.trim(),
      client_name: asString(obj.client_name)?.trim(),
      headers,
      model: asString(obj.model)?.trim(),
      fast_model: asString(obj.fast_model)?.trim(),
    };
  }
  return parsedProviders;
}

function readYamlFile(filePath: string): YamlConfigShape {
  const text = readFileSync(filePath, "utf-8");
  const parsed = parseYaml(text);
  const isProviderFile = basename(filePath).toLowerCase() === "provider.yml";
  const llmObj =
    isProviderFile && !parsed.llm
      ? parsed
      : asObject(parsed.llm);
  const agentObj = asObject(parsed.agent);
  const skillsObj = asObject(parsed.skills);
  const sessionObj = asObject(parsed.session);
  const contextObj = asObject(parsed.context);
  const promptCacheObj = asObject(parsed.prompt_cache);
  const hooksObj = asObject(parsed.hooks);
  const permissionsObj = asObject(parsed.permissions);
  const pluginsObj = asObject(parsed.plugins);
  const mcpObj = asObject(parsed.mcp);
  const memoryObj = asObject(parsed.memory);
  const subagentsObj = asObject(parsed.subagents);
  const uiObj = asObject(parsed.ui);
  const updateObj = asObject(parsed.update);
  const routingObj = asObject(parsed.routing);
  const budgetObj = asObject(parsed.budget);
  const securityObj = asObject(parsed.security);
  const dlpObj = asObject(securityObj.dlp);
  const pricingObj = asObject(parsed.pricing);

  const parseDlpMode = (v: YamlValue | undefined): DlpMode | undefined => {
    const s = asString(v)?.toLowerCase();
    if (s === "off" || s === "redact" || s === "block" || s === "reversible") {
      return s;
    }
    return undefined;
  };

  const dlpCustomRules: DlpCustomRuleConfig[] = [];
  if (Array.isArray(dlpObj.custom_rules)) {
    for (const item of dlpObj.custom_rules) {
      const rObj = asObject(item);
      const id = asString(rObj.id);
      const pattern = asString(rObj.pattern);
      if (!id || !pattern) continue;
      dlpCustomRules.push({
        id,
        label: asString(rObj.label) ?? id,
        pattern,
        flags: asString(rObj.flags),
        replacement: asString(rObj.replacement),
        enabled: typeof rObj.enabled === "boolean" ? rObj.enabled : true,
      });
    }
  }

  const parseReasoning = (v: YamlValue | undefined): ReasoningEffort | undefined => {
    const s = asString(v);
    return parseReasoningEffortSetting(s);
  };

  const modelReasoningMap: Record<string, ReasoningEffortSetting> = {};
  const rawModelReasoningObj = asObject(llmObj.model_reasoning);
  for (const [mId, val] of Object.entries(rawModelReasoningObj)) {
    const parsedLvl = parseReasoningEffortSetting(asString(val));
    if (mId.trim() && parsedLvl) {
      modelReasoningMap[mId.trim()] = parsedLvl;
    }
  }

  const pricingMap: Record<string, ModelPricing> = {};
  for (const [modelKey, val] of Object.entries(pricingObj)) {
    const pObj = asObject(val);
    const inputPer1M = asNumber(pObj.input_per_1m ?? pObj.inputPer1M);
    const outputPer1M = asNumber(pObj.output_per_1m ?? pObj.outputPer1M);
    if (inputPer1M !== undefined && outputPer1M !== undefined) {
      pricingMap[modelKey] = { inputPer1M, outputPer1M };
    }
  }

  const pluginConfigs: Record<string, Record<string, YamlValue>> = {};
  for (const [k, v] of Object.entries(pluginsObj)) {
    if (k === "disabled") continue;
    if (typeof v === "object" && v !== null && !Array.isArray(v)) {
      pluginConfigs[k] = v;
    }
  }

  const mcpServers: Record<string, McpServerConfig> = {};
  const rawMcpServers = asObject(mcpObj.servers);
  for (const [srvName, srvVal] of Object.entries(rawMcpServers)) {
    const obj = asObject(srvVal);
    const command = asString(obj.command);
    const url = asString(obj.url);
    if (!command && !url) continue;
    const rawTransport = asString(obj.transport);
    mcpServers[srvName] = {
      transport:
        rawTransport === "http" || rawTransport === "stdio"
          ? rawTransport
          : url
            ? "http"
            : "stdio",
      command,
      args: asStringArray(obj.args) ?? [],
      env: asStringRecord(obj.env),
      url,
      headers: asStringRecord(obj.headers),
      stateless: typeof obj.stateless === "boolean" ? obj.stateless : undefined,
      lazy: typeof obj.lazy === "boolean" ? obj.lazy : undefined,
      timeoutMs: asNumber(obj.timeout_ms),
    };
  }

  const subagents: Record<string, SubagentConfigEntry> = {};
  for (const [agentName, agentVal] of Object.entries(subagentsObj)) {
    const obj = asObject(agentVal);
    const rawBackend = asString(obj.backend);
    const rawInputMode = asString(obj.input_mode);
    const rawOutputMode = asString(obj.output_mode);
    const entry: SubagentConfigEntry = {};

    const description = asString(obj.description);
    if (description) entry.description = description;
    if (rawBackend === "native" || rawBackend === "cli") {
      entry.backend = rawBackend;
    }
    const promptProfile = asString(obj.prompt);
    if (promptProfile) entry.promptProfile = promptProfile;
    const systemPrompt = asString(obj.system_prompt);
    if (systemPrompt) entry.systemPrompt = systemPrompt;
    const model = asString(obj.model);
    if (model) entry.model = model;
    const tools = asStringArray(obj.tools);
    if (tools) entry.tools = tools;
    const maxSteps = asNumber(obj.max_steps);
    if (maxSteps !== undefined) entry.maxSteps = maxSteps;
    const command = asString(obj.command);
    if (command) entry.command = command;
    const args = asStringArray(obj.args);
    if (args) entry.args = args;
    if (rawInputMode === "arg" || rawInputMode === "stdin") {
      entry.inputMode = rawInputMode;
    }
    if (rawOutputMode === "text" || rawOutputMode === "json") {
      entry.outputMode = rawOutputMode;
    }
    const env = asStringRecord(obj.env);
    if (env) entry.env = env;
    if (typeof obj.worktree === "boolean") entry.worktree = obj.worktree;
    const timeoutMs = asNumber(obj.timeout_ms);
    if (timeoutMs !== undefined) entry.timeoutMs = timeoutMs;

    if (Object.keys(entry).length > 0) {
      subagents[agentName] = entry;
    }
  }

  const parsedProviders = parseProviderEntries(asObject(llmObj.providers));

  return {
    llm: {
      base_url: asString(llmObj.base_url),
      api_key: asString(llmObj.api_key),
      client_name: asString(llmObj.client_name),
      model: asString(llmObj.model),
      fast_model: asString(llmObj.fast_model),
      reasoning_effort: parseReasoningEffortSetting(
        asString(llmObj.reasoning_effort),
      ),
      model_reasoning:
        Object.keys(modelReasoningMap).length > 0
          ? modelReasoningMap
          : undefined,
      default_provider: asString(llmObj.default_provider)?.trim().toLowerCase(),
      providers:
        Object.keys(parsedProviders).length > 0 ? parsedProviders : undefined,
    },
    agent: {
      max_steps: asNumber(agentObj.max_steps),
      prompt: asString(agentObj.prompt),
      system_prompt_file: asString(agentObj.system_prompt_file),
      system_prompt: asString(agentObj.system_prompt),
      extra_instructions: asString(agentObj.extra_instructions),
      intent_gate:
        agentObj.intent_gate === "auto" ||
        agentObj.intent_gate === "off" ||
        agentObj.intent_gate === "strict"
          ? agentObj.intent_gate
          : undefined,
      write_guard: parseWriteGuardMode(agentObj.write_guard),
    },
    skills: {
      router: asRouterMode(skillsObj.router),
      router_threshold: asNumber(skillsObj.router_threshold),
      max_selected: asNumber(skillsObj.max_selected),
      disabled: asStringArray(skillsObj.disabled),
      extra_dirs: asStringArray(skillsObj.extra_dirs),
    },
    session: {
      retention_days: asNumber(sessionObj.retention_days),
      plan_retention_days: asNumber(sessionObj.plan_retention_days),
    },
    context: {
      max_tokens: asNumber(contextObj.max_tokens),
      compact_threshold: asNumber(contextObj.compact_threshold),
      keep_recent_messages: asNumber(contextObj.keep_recent_messages),
    },
    prompt_cache: {
      ttl:
        promptCacheObj.ttl !== undefined
          ? parsePromptCacheTtlSetting(promptCacheObj.ttl)
          : undefined,
      keepalive:
        typeof promptCacheObj.keepalive === "boolean"
          ? promptCacheObj.keepalive
          : undefined,
      max_idle_warms: asNumber(promptCacheObj.max_idle_warms),
      min_warm_tokens: asNumber(promptCacheObj.min_warm_tokens),
    },
    hooks: {
      disabled: asStringArray(hooksObj.disabled),
    },
    permissions: {
      allow: asStringArray(permissionsObj.allow),
      deny: asStringArray(permissionsObj.deny),
    },
    plugins: {
      disabled: asStringArray(pluginsObj.disabled),
      configs: pluginConfigs,
    },
    mcp: {
      servers: mcpServers,
    },
    memory: {
      provider:
        memoryObj.provider === "mcp" || memoryObj.provider === "sqlite"
          ? memoryObj.provider
          : undefined,
      mcp_server: asString(memoryObj.mcp_server),
      profile_path: asString(memoryObj.profile_path),
      auto_distill:
        typeof memoryObj.auto_distill === "boolean"
          ? memoryObj.auto_distill
          : undefined,
      max_inject: asNumber(memoryObj.max_inject),
    },
    subagents,
    ui: {
      theme: asString(uiObj.theme),
      user_name: asString(uiObj.user_name),
    },
    update: {
      github_repo: asString(updateObj.github_repo),
    },
    routing: {
      mode:
        routingObj.mode === "auto" || routingObj.mode === "off"
          ? routingObj.mode
          : undefined,
      fast_reasoning: parseReasoning(routingObj.fast_reasoning),
      slow_reasoning: parseReasoning(routingObj.slow_reasoning),
      fast_max_steps: asNumber(routingObj.fast_max_steps),
      slow_max_steps: asNumber(routingObj.slow_max_steps),
      fallback_models: asStringArray(routingObj.fallback_models),
      fast_fallback_models: asStringArray(routingObj.fast_fallback_models),
      readonly_tool_trim:
        typeof routingObj.readonly_tool_trim === "boolean"
          ? routingObj.readonly_tool_trim
          : undefined,
      classifier_timeout_ms: asNumber(routingObj.classifier_timeout_ms),
      confidence_threshold: asNumber(routingObj.confidence_threshold),
    },
    budget: {
      daily_usd: asNumber(budgetObj.daily_usd),
      warn_ratio: asNumber(budgetObj.warn_ratio),
      max_tokens_per_turn: asNumber(budgetObj.max_tokens_per_turn),
      cooldown_minutes: asNumber(budgetObj.cooldown_minutes),
    },
    security: {
      dlp: {
        enabled: typeof dlpObj.enabled === "boolean" ? dlpObj.enabled : undefined,
        mode: parseDlpMode(dlpObj.mode),
        pii: typeof dlpObj.pii === "boolean" ? dlpObj.pii : undefined,
        scan_env_files:
          typeof dlpObj.scan_env_files === "boolean" ? dlpObj.scan_env_files : undefined,
        llm_guard: typeof dlpObj.llm_guard === "boolean" ? dlpObj.llm_guard : undefined,
        persist_guard:
          typeof dlpObj.persist_guard === "boolean" ? dlpObj.persist_guard : undefined,
        outbound_block:
          typeof dlpObj.outbound_block === "boolean" ? dlpObj.outbound_block : undefined,
        entropy_detection:
          typeof dlpObj.entropy_detection === "boolean"
            ? dlpObj.entropy_detection
            : undefined,
        audit_file: asString(dlpObj.audit_file),
        allowlist: asStringArray(dlpObj.allowlist),
        disabled_rules: asStringArray(dlpObj.disabled_rules),
        custom_rules: dlpCustomRules.length > 0 ? dlpCustomRules : undefined,
      },
    },
    pricing: Object.keys(pricingMap).length > 0 ? pricingMap : undefined,
  };
}

function mergeYamlConfigs(
  base: YamlConfigShape,
  override: YamlConfigShape,
): YamlConfigShape {
  const mergedPluginConfigs: Record<string, Record<string, YamlValue>> = {
    ...(base.plugins?.configs ?? {}),
  };
  for (const [k, v] of Object.entries(override.plugins?.configs ?? {})) {
    mergedPluginConfigs[k] = { ...(mergedPluginConfigs[k] ?? {}), ...v };
  }

  const mergedProviders: Record<string, YamlProviderEntry> = {
    ...(base.llm?.providers ?? {}),
  };
  for (const [k, v] of Object.entries(override.llm?.providers ?? {})) {
    mergedProviders[k] = { ...(mergedProviders[k] ?? {}), ...v };
  }

  return {
    llm: {
      base_url: override.llm?.base_url ?? base.llm?.base_url,
      api_key: override.llm?.api_key ?? base.llm?.api_key,
      client_name: override.llm?.client_name ?? base.llm?.client_name,
      model: override.llm?.model ?? base.llm?.model,
      fast_model: override.llm?.fast_model ?? base.llm?.fast_model,
      reasoning_effort:
        override.llm?.reasoning_effort ?? base.llm?.reasoning_effort,
      model_reasoning:
        base.llm?.model_reasoning || override.llm?.model_reasoning
          ? {
              ...(base.llm?.model_reasoning ?? {}),
              ...(override.llm?.model_reasoning ?? {}),
            }
          : undefined,
      default_provider:
        override.llm?.default_provider ?? base.llm?.default_provider,
      providers:
        Object.keys(mergedProviders).length > 0 ? mergedProviders : undefined,
    },
    agent: {
      max_steps: override.agent?.max_steps ?? base.agent?.max_steps,
      prompt: override.agent?.prompt ?? base.agent?.prompt,
      system_prompt_file:
        override.agent?.system_prompt_file ?? base.agent?.system_prompt_file,
      system_prompt: override.agent?.system_prompt ?? base.agent?.system_prompt,
      extra_instructions:
        override.agent?.extra_instructions ?? base.agent?.extra_instructions,
      intent_gate: override.agent?.intent_gate ?? base.agent?.intent_gate,
      write_guard: override.agent?.write_guard ?? base.agent?.write_guard,
    },
    skills: {
      router: override.skills?.router ?? base.skills?.router,
      router_threshold:
        override.skills?.router_threshold ?? base.skills?.router_threshold,
      max_selected: override.skills?.max_selected ?? base.skills?.max_selected,
      disabled: override.skills?.disabled ?? base.skills?.disabled,
      extra_dirs:
        base.skills?.extra_dirs && override.skills?.extra_dirs
          ? Array.from(
              new Set([
                ...base.skills.extra_dirs,
                ...override.skills.extra_dirs,
              ]),
            )
          : (override.skills?.extra_dirs ?? base.skills?.extra_dirs),
    },
    session: {
      retention_days:
        override.session?.retention_days ?? base.session?.retention_days,
      plan_retention_days:
        override.session?.plan_retention_days ??
        base.session?.plan_retention_days,
    },
    context: {
      max_tokens: override.context?.max_tokens ?? base.context?.max_tokens,
      compact_threshold:
        override.context?.compact_threshold ?? base.context?.compact_threshold,
      keep_recent_messages:
        override.context?.keep_recent_messages ??
        base.context?.keep_recent_messages,
    },
    prompt_cache: {
      ttl: override.prompt_cache?.ttl ?? base.prompt_cache?.ttl,
      keepalive: override.prompt_cache?.keepalive ?? base.prompt_cache?.keepalive,
      max_idle_warms:
        override.prompt_cache?.max_idle_warms ?? base.prompt_cache?.max_idle_warms,
      min_warm_tokens:
        override.prompt_cache?.min_warm_tokens ?? base.prompt_cache?.min_warm_tokens,
    },
    hooks: {
      disabled: override.hooks?.disabled ?? base.hooks?.disabled,
    },
    permissions: {
      allow: override.permissions?.allow ?? base.permissions?.allow,
      deny: override.permissions?.deny ?? base.permissions?.deny,
    },
    plugins: {
      disabled: override.plugins?.disabled ?? base.plugins?.disabled,
      configs: mergedPluginConfigs,
    },
    mcp: {
      servers: {
        ...(base.mcp?.servers ?? {}),
        ...(override.mcp?.servers ?? {}),
      },
    },
    memory: {
      provider: override.memory?.provider ?? base.memory?.provider,
      mcp_server: override.memory?.mcp_server ?? base.memory?.mcp_server,
      profile_path: override.memory?.profile_path ?? base.memory?.profile_path,
      auto_distill: override.memory?.auto_distill ?? base.memory?.auto_distill,
      max_inject: override.memory?.max_inject ?? base.memory?.max_inject,
    },
    subagents: (() => {
      const merged: Record<string, SubagentConfigEntry> = {
        ...(base.subagents ?? {}),
      };
      for (const [k, v] of Object.entries(override.subagents ?? {})) {
        merged[k] = { ...(merged[k] ?? {}), ...v };
      }
      return merged;
    })(),
    ui: {
      theme: override.ui?.theme ?? base.ui?.theme,
      user_name: override.ui?.user_name ?? base.ui?.user_name,
    },
    update: {
      github_repo: override.update?.github_repo ?? base.update?.github_repo,
    },
    routing: {
      mode: override.routing?.mode ?? base.routing?.mode,
      fast_reasoning:
        override.routing?.fast_reasoning ?? base.routing?.fast_reasoning,
      slow_reasoning:
        override.routing?.slow_reasoning ?? base.routing?.slow_reasoning,
      fast_max_steps:
        override.routing?.fast_max_steps ?? base.routing?.fast_max_steps,
      slow_max_steps:
        override.routing?.slow_max_steps ?? base.routing?.slow_max_steps,
      fallback_models:
        override.routing?.fallback_models ?? base.routing?.fallback_models,
      fast_fallback_models:
        override.routing?.fast_fallback_models ??
        base.routing?.fast_fallback_models,
      readonly_tool_trim:
        override.routing?.readonly_tool_trim ??
        base.routing?.readonly_tool_trim,
      classifier_timeout_ms:
        override.routing?.classifier_timeout_ms ??
        base.routing?.classifier_timeout_ms,
      confidence_threshold:
        override.routing?.confidence_threshold ??
        base.routing?.confidence_threshold,
    },
    budget: {
      daily_usd: override.budget?.daily_usd ?? base.budget?.daily_usd,
      warn_ratio: override.budget?.warn_ratio ?? base.budget?.warn_ratio,
      max_tokens_per_turn:
        override.budget?.max_tokens_per_turn ??
        base.budget?.max_tokens_per_turn,
      cooldown_minutes:
        override.budget?.cooldown_minutes ?? base.budget?.cooldown_minutes,
    },
    security: {
      dlp: {
        enabled: override.security?.dlp?.enabled ?? base.security?.dlp?.enabled,
        mode: override.security?.dlp?.mode ?? base.security?.dlp?.mode,
        pii: override.security?.dlp?.pii ?? base.security?.dlp?.pii,
        scan_env_files:
          override.security?.dlp?.scan_env_files ??
          base.security?.dlp?.scan_env_files,
        llm_guard:
          override.security?.dlp?.llm_guard ?? base.security?.dlp?.llm_guard,
        persist_guard:
          override.security?.dlp?.persist_guard ??
          base.security?.dlp?.persist_guard,
        outbound_block:
          override.security?.dlp?.outbound_block ??
          base.security?.dlp?.outbound_block,
        entropy_detection:
          override.security?.dlp?.entropy_detection ??
          base.security?.dlp?.entropy_detection,
        audit_file:
          override.security?.dlp?.audit_file ?? base.security?.dlp?.audit_file,
        allowlist:
          override.security?.dlp?.allowlist ?? base.security?.dlp?.allowlist,
        disabled_rules:
          override.security?.dlp?.disabled_rules ??
          base.security?.dlp?.disabled_rules,
        custom_rules:
          override.security?.dlp?.custom_rules ??
          base.security?.dlp?.custom_rules,
      },
    },
    pricing: {
      ...(base.pricing ?? {}),
      ...(override.pricing ?? {}),
    },
  };
}

/**
 * 计算配置文件指纹（路径 + mtimeMs + size），用于 REPL 无感检测文件变更并自动热重载。
 * 相比 fs.watch：耗时 <0.1ms、不会在用户输入时打乱终端提示符，且兼容编辑器原子保存（rename）。
 */
export function getConfigFingerprint(
  cwd: string,
  configPath?: string,
  promptTemplateFile?: string,
  themeFile?: string,
): string {
  const globalCfgPath = join(getForkAgentHome(), "config.yml");
  const globalProviderPath = getGlobalProviderFilePath();
  const legacyProviderPath = getLegacyHyphenProviderFilePath();
  const candidates = configPath
    ? [resolve(cwd, configPath)]
    : [
        globalCfgPath,
        ...(legacyProviderPath ? [legacyProviderPath] : []),
        globalProviderPath,
        resolve(cwd, "forkagent.yml"),
        resolve(cwd, "forkagent.local.yml"),
      ];

  const resolvedPrompt = promptTemplateFile
    ? resolve(cwd, promptTemplateFile)
    : resolvePromptTemplatePath(cwd, DEFAULT_PROMPT_PROFILE).filePath;
  candidates.push(resolvedPrompt);
  if (themeFile) {
    candidates.push(themeFile);
  }

  // 把自动发现的 AGENTS.md 和 Skills 也纳入指纹，改完保存即自动热更新
  for (const f of discoverAgentsMdFiles(cwd)) {
    candidates.push(f.path);
  }
  for (const s of discoverSkills(cwd)) {
    candidates.push(s.filePath);
  }

  return candidates
    .map((p) => {
      try {
        const st = statSync(p);
        return `${p}:${st.mtimeMs}:${st.size}`;
      } catch {
        return `${p}:missing`;
      }
    })
    .join("|");
}

/**
 * 加载配置（优先级：CLI 参数 > 环境变量 > forkagent.local.yml > forkagent.yml > 内置默认值）
 */
export function loadConfig(overrides?: LoadConfigOverrides): AppConfig {
  const cwd = overrides?.cwd || process.cwd();
  const configFiles: string[] = [];
  let yamlCfg: YamlConfigShape = {};
  let localThemeOverride: string | undefined;
  let localUserNameOverride: string | undefined;
  let yamlModelSource: string | undefined;

  if (overrides?.configPath) {
    const absPath = resolve(cwd, overrides.configPath);
    if (!existsSync(absPath)) {
      throw new Error(`指定的配置文件不存在: ${absPath}`);
    }
    yamlCfg = readYamlFile(absPath);
    if (yamlCfg.llm?.model || yamlCfg.llm?.base_url) {
      yamlModelSource = absPath;
    }
    configFiles.push(absPath);
  } else {
    const globalCfgPath = join(getForkAgentHome(), "config.yml");
    const globalProviderPath = getGlobalProviderFilePath();
    const legacyProviderPath = getLegacyHyphenProviderFilePath();
    const layeredCandidates: Array<{ path: string; isLocalOverride?: boolean }> = [
      ...(overrides?.includeGlobal === false
        ? []
        : [
            { path: globalCfgPath },
            ...(legacyProviderPath ? [{ path: legacyProviderPath }] : []),
            { path: globalProviderPath },
          ]),
      { path: resolve(cwd, "forkagent.yml") },
      { path: resolve(cwd, "forkagent.local.yml"), isLocalOverride: true },
    ];
    for (const item of layeredCandidates) {
      if (existsSync(item.path)) {
        const parsedFile = readYamlFile(item.path);
        if (item.isLocalOverride && parsedFile.ui?.theme) {
          localThemeOverride = parsedFile.ui.theme;
        }
        if (item.isLocalOverride && parsedFile.ui?.user_name) {
          localUserNameOverride = parsedFile.ui.user_name;
        }
        if (
          parsedFile.llm?.model ||
          parsedFile.llm?.base_url ||
          parsedFile.llm?.api_key ||
          (parsedFile.llm?.providers && Object.keys(parsedFile.llm.providers).length > 0)
        ) {
          yamlModelSource = item.path;
        }
        yamlCfg = mergeYamlConfigs(yamlCfg, parsedFile);
        configFiles.push(item.path);
      }
    }
  }

  const clientName =
    process.env.LLM_CLIENT_NAME ||
    yamlCfg.llm?.client_name ||
    DEFAULT_CLIENT_NAME;

  // 组装多提供商映射（兼容旧单提供商 llm.base_url/api_key 与新 llm.providers.<name>）
  const providers: Record<string, ProviderConfig> = {};
  for (const [pName, pEntry] of Object.entries(yamlCfg.llm?.providers ?? {})) {
    const pApi = pEntry.api || "openai";
    const defaultApiBase =
      pApi === "anthropic"
        ? "https://api.anthropic.com/v1"
        : pApi === "gemini"
          ? "https://generativelanguage.googleapis.com/v1beta"
          : DEFAULT_BASE_URL;
    const pBaseUrl = (pEntry.base_url || defaultApiBase).replace(/\/+$/, "");
    const pIsLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(pBaseUrl);
    const expandedKey = expandEnvRefs(pEntry.api_key).trim();
    const expandedHeaders: Record<string, string> | undefined = pEntry.headers
      ? Object.fromEntries(
          Object.entries(pEntry.headers).map(([hk, hv]) => [hk, expandEnvRefs(hv)]),
        )
      : undefined;
    providers[pName] = {
      name: pName,
      api: pApi,
      baseUrl: pBaseUrl,
      apiKey: expandedKey || (pIsLocal ? "local" : ""),
      clientName: pEntry.client_name || clientName,
      headers: expandedHeaders,
      defaultModel: pEntry.model,
      fastModel: pEntry.fast_model,
    };
  }

  const envBaseUrl = process.env.LLM_BASE_URL || process.env.OPENAI_BASE_URL;
  const envApiKey = process.env.LLM_API_KEY || process.env.OPENAI_API_KEY;
  const hasTopLevelLlm = Boolean(
    envBaseUrl || envApiKey || yamlCfg.llm?.base_url || yamlCfg.llm?.api_key,
  );
  const hasNamedProviders = Object.keys(providers).length > 0;

  let defaultProvider =
    yamlCfg.llm?.default_provider && providers[yamlCfg.llm.default_provider]
      ? yamlCfg.llm.default_provider
      : Object.keys(providers)[0] ?? "default";

  if (!hasNamedProviders || (hasTopLevelLlm && !yamlCfg.llm?.default_provider)) {
    const rawTopUrl = envBaseUrl || yamlCfg.llm?.base_url || DEFAULT_BASE_URL;
    const topUrl = rawTopUrl.replace(/\/+$/, "");
    const topIsLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(topUrl);
    const topKey = expandEnvRefs(envApiKey || yamlCfg.llm?.api_key || "").trim();
    providers.default = {
      name: "default",
      api: "openai",
      baseUrl: topUrl,
      apiKey: topKey || (topIsLocal ? "local" : ""),
      clientName,
    };
    if (!hasNamedProviders || hasTopLevelLlm) {
      defaultProvider = "default";
    }
  }

  const activeDefaultProv = providers[defaultProvider]!;
  const baseUrl = activeDefaultProv.baseUrl;
  const apiKey = activeDefaultProv.apiKey;

  const envModel = process.env.LLM_MODEL || process.env.OPENAI_MODEL;
  const explicitModel =
    overrides?.model?.trim() ||
    envModel?.trim() ||
    yamlCfg.llm?.model?.trim() ||
    activeDefaultProv.defaultModel?.trim() ||
    "";
  const model = explicitModel || DEFAULT_MODEL;

  const fastModel =
    overrides?.fastModel?.trim() ||
    process.env.LLM_FAST_MODEL?.trim() ||
    yamlCfg.llm?.fast_model?.trim() ||
    activeDefaultProv.fastModel?.trim() ||
    explicitModel ||
    DEFAULT_FAST_MODEL;

  const modelSlash = model.indexOf("/");
  const routedProvName =
    modelSlash > 0 && providers[model.slice(0, modelSlash).toLowerCase()]
      ? model.slice(0, modelSlash).toLowerCase()
      : defaultProvider;
  const targetProv = providers[routedProvName] ?? activeDefaultProv;
  const targetIsLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(
    targetProv.baseUrl,
  );

  const llmSource = overrides?.model
    ? "CLI 参数 (-m)"
    : envModel || envApiKey || envBaseUrl
      ? "环境变量 (LLM_*/OPENAI_*)"
      : yamlModelSource ?? "未配置";

  const hasValidCredentials =
    targetIsLocal || !isPlaceholderApiKey(targetProv.apiKey);
  const llmConfigured = Boolean(explicitModel) && hasValidCredentials;
  const llmMissingReason = !explicitModel
    ? "尚未配置大模型服务商与模型"
    : !hasValidCredentials
      ? `尚未为提供商 [${targetProv.name}] (${targetProv.baseUrl}) 配置有效的 API Key`
      : undefined;

  const maxSteps =
    Number(process.env.LLM_MAX_STEPS) ||
    yamlCfg.agent?.max_steps ||
    DEFAULT_MAX_STEPS;

  const promptSpec =
    overrides?.prompt ||
    process.env.LLM_PROMPT ||
    yamlCfg.agent?.prompt ||
    yamlCfg.agent?.system_prompt_file ||
    DEFAULT_PROMPT_PROFILE;

  const resolvedPrompt = resolvePromptTemplatePath(cwd, promptSpec);
  const extraInstructions = yamlCfg.agent?.extra_instructions;
  const discoveredAgents = discoverAgentsMdFiles(cwd);
  const agentsMdFiles = discoveredAgents.map((f) => f.path);
  const agentsMdContent = formatAgentsMdBlock(discoveredAgents);

  const disabledSkills = yamlCfg.skills?.disabled ?? [];
  const skillExtraDirs = Array.isArray(yamlCfg.skills?.extra_dirs)
    ? yamlCfg.skills.extra_dirs.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];
  const sessionRetentionDays =
    yamlCfg.session?.retention_days ?? DEFAULT_SESSION_RETENTION_DAYS;
  const planRetentionDays =
    yamlCfg.session?.plan_retention_days ?? DEFAULT_PLAN_RETENTION_DAYS;
  const contextMaxTokens =
    yamlCfg.context?.max_tokens ?? DEFAULT_CONTEXT_MAX_TOKENS;
  const contextCompactThreshold =
    yamlCfg.context?.compact_threshold ?? DEFAULT_CONTEXT_COMPACT_THRESHOLD;
  const contextKeepRecent =
    yamlCfg.context?.keep_recent_messages ?? DEFAULT_CONTEXT_KEEP_RECENT;
  const promptCache: PromptCacheConfig = {
    ttl: yamlCfg.prompt_cache?.ttl ?? DEFAULT_PROMPT_CACHE_CONFIG.ttl,
    keepalive:
      yamlCfg.prompt_cache?.keepalive ?? DEFAULT_PROMPT_CACHE_CONFIG.keepalive,
    maxIdleWarms: Math.max(
      0,
      Math.floor(
        yamlCfg.prompt_cache?.max_idle_warms ??
          DEFAULT_PROMPT_CACHE_CONFIG.maxIdleWarms,
      ),
    ),
    minWarmTokens: Math.max(
      0,
      Math.floor(
        yamlCfg.prompt_cache?.min_warm_tokens ??
          DEFAULT_PROMPT_CACHE_CONFIG.minWarmTokens,
      ),
    ),
  };
  const disabledHooks = yamlCfg.hooks?.disabled ?? [];
  const disabledPlugins = yamlCfg.plugins?.disabled ?? [];
  const pluginConfigs = yamlCfg.plugins?.configs ?? {};
  const mcpServers = yamlCfg.mcp?.servers ?? {};
  const memory: MemoryConfig = {
    provider: yamlCfg.memory?.provider ?? "sqlite",
    mcpServer: yamlCfg.memory?.mcp_server?.trim() || "shared-memory",
    profilePath: yamlCfg.memory?.profile_path?.trim() || undefined,
    autoDistill: yamlCfg.memory?.auto_distill ?? true,
    maxInject: yamlCfg.memory?.max_inject ?? 10,
  };
  const userProfileBlock = new UserProfileStore(memory.profilePath).formatPromptBlock();
  const subagents = yamlCfg.subagents ?? {};
  const userPrefs = loadUserPreferences();
  const userName =
    (
      process.env.FORKAGENT_USER_NAME ||
      localUserNameOverride ||
      userPrefs.userName ||
      yamlCfg.ui?.user_name ||
      DEFAULT_USER_NAME
    ).trim() || DEFAULT_USER_NAME;
  // 主题优先级：CLI --theme > 环境变量 > forkagent.local.yml > 全局偏好 ~/.forkagent/preferences.yml > forkagent.yml > 默认
  const themeSpec =
    overrides?.theme ||
    process.env.FORKAGENT_THEME ||
    localThemeOverride ||
    userPrefs.theme ||
    yamlCfg.ui?.theme ||
    DEFAULT_THEME_NAME;
  let themeName = themeSpec;
  let themeFile: string | undefined;
  try {
    const resolvedTheme = loadTheme(cwd, themeSpec);
    themeName = resolvedTheme.name;
    themeFile = resolvedTheme.filePath;
  } catch {
    // 主题不存在时回退默认名，启动阶段再按需提示
  }
  const skills = discoverSkills(cwd, {
    disabled: disabledSkills,
    extraDirs: skillExtraDirs,
  });
  const skillRouterMode = yamlCfg.skills?.router ?? DEFAULT_SKILL_ROUTER_MODE;
  const skillRouterThreshold =
    yamlCfg.skills?.router_threshold ?? DEFAULT_SKILL_ROUTER_THRESHOLD;
  const skillMaxSelected =
    yamlCfg.skills?.max_selected ?? DEFAULT_SKILL_MAX_SELECTED;
  const intentGateMode: IntentGateMode =
    yamlCfg.agent?.intent_gate === "off" ||
    yamlCfg.agent?.intent_gate === "strict"
      ? yamlCfg.agent.intent_gate
      : "auto";
  const writeGuardMode: WriteGuardMode =
    parseWriteGuardMode(yamlCfg.agent?.write_guard) ?? DEFAULT_WRITE_GUARD_MODE;
  const reasoningEffort: ReasoningEffortSetting =
    overrides?.reasoningEffort ??
    parseReasoningEffortSetting(process.env.LLM_REASONING_EFFORT) ??
    yamlCfg.llm?.reasoning_effort ??
    userPrefs.reasoningEffort ??
    "auto";
  const modelReasoning: Record<string, ReasoningEffortSetting> = {
    ...(userPrefs.modelReasoning ?? {}),
    ...(yamlCfg.llm?.model_reasoning ?? {}),
    ...(overrides?.reasoningEffort ? { [model]: overrides.reasoningEffort } : {}),
  };
  const routing: RoutingConfig = {
    mode: yamlCfg.routing?.mode ?? DEFAULT_ROUTING_CONFIG.mode,
    fastReasoning:
      yamlCfg.routing?.fast_reasoning ?? DEFAULT_ROUTING_CONFIG.fastReasoning,
    slowReasoning:
      yamlCfg.routing?.slow_reasoning ?? DEFAULT_ROUTING_CONFIG.slowReasoning,
    fastMaxSteps:
      yamlCfg.routing?.fast_max_steps ?? DEFAULT_ROUTING_CONFIG.fastMaxSteps,
    slowMaxSteps: yamlCfg.routing?.slow_max_steps ?? maxSteps,
    fallbackModels: yamlCfg.routing?.fallback_models ?? [],
    fastFallbackModels: yamlCfg.routing?.fast_fallback_models ?? [],
    readonlyToolTrim:
      yamlCfg.routing?.readonly_tool_trim ??
      DEFAULT_ROUTING_CONFIG.readonlyToolTrim,
    classifierTimeoutMs:
      yamlCfg.routing?.classifier_timeout_ms ??
      DEFAULT_ROUTING_CONFIG.classifierTimeoutMs,
    confidenceThreshold:
      yamlCfg.routing?.confidence_threshold ??
      DEFAULT_ROUTING_CONFIG.confidenceThreshold,
  };
  const budget: BudgetConfig = {
    dailyUsd: yamlCfg.budget?.daily_usd ?? DEFAULT_BUDGET_CONFIG.dailyUsd,
    warnRatio: yamlCfg.budget?.warn_ratio ?? DEFAULT_BUDGET_CONFIG.warnRatio,
    maxTokensPerTurn:
      yamlCfg.budget?.max_tokens_per_turn ??
      DEFAULT_BUDGET_CONFIG.maxTokensPerTurn,
    cooldownMs:
      yamlCfg.budget?.cooldown_minutes !== undefined
        ? Math.max(0, yamlCfg.budget.cooldown_minutes) * 60 * 1000
        : DEFAULT_BUDGET_CONFIG.cooldownMs,
  };
  const cachedCaps = loadModelCapabilitiesCache();
  const cachedPricing: Record<string, ModelPricing> = {};
  for (const [mId, cap] of Object.entries(cachedCaps)) {
    if (cap.pricing) cachedPricing[mId] = cap.pricing;
  }
  const pricing: Record<string, ModelPricing> = {
    ...cachedPricing,
    ...(yamlCfg.pricing ?? {}),
  };

  // 当小脑路由激活时，不再往 System Prompt 塞全量技能清单，改由每轮小脑动态装配到尾部（省 Token + 保 Prompt Cache）
  const useRouter = shouldUseSkillRouter(
    skills.length,
    skillRouterMode,
    skillRouterThreshold,
  );
  const skillsIndex = useRouter ? undefined : formatSkillsIndex(skills);

  const systemPrompt =
    process.env.LLM_SYSTEM_PROMPT ||
    yamlCfg.agent?.system_prompt ||
    buildSystemPrompt({
      cwd,
      prompt: promptSpec,
      agentsMd: agentsMdContent,
      skillsIndex,
      extraInstructions,
      userProfile: userProfileBlock,
    });

  return {
    apiKey,
    baseUrl,
    clientName,
    model,
    fastModel,
    llmConfigured,
    llmMissingReason,
    llmSource,
    providers,
    defaultProvider,
    cwd,
    maxSteps,
    systemPrompt,
    promptName: resolvedPrompt.name,
    promptTemplateFile: resolvedPrompt.filePath,
    agentsMdFiles,
    agentsMdContent,
    skills,
    skillsIndex,
    userProfileBlock: userProfileBlock || undefined,
    skillRouterMode,
    skillRouterThreshold,
    skillMaxSelected,
    intentGateMode,
    writeGuardMode,
    reasoningEffort,
    modelReasoning,
    routing,
    budget,
    pricing,
    disabledSkills,
    skillExtraDirs,
    sessionRetentionDays,
    planRetentionDays,
    contextMaxTokens,
    contextCompactThreshold,
    contextKeepRecent,
    promptCache,
    disabledHooks,
    permissions: {
      allow: Array.isArray(yamlCfg.permissions?.allow)
        ? yamlCfg.permissions.allow.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : [],
      deny: Array.isArray(yamlCfg.permissions?.deny)
        ? yamlCfg.permissions.deny.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : [],
    },
    dlp: {
      enabled: yamlCfg.security?.dlp?.enabled ?? DEFAULT_DLP_CONFIG.enabled,
      mode: yamlCfg.security?.dlp?.mode ?? DEFAULT_DLP_CONFIG.mode,
      pii: yamlCfg.security?.dlp?.pii ?? DEFAULT_DLP_CONFIG.pii,
      scanEnvFiles:
        yamlCfg.security?.dlp?.scan_env_files ?? DEFAULT_DLP_CONFIG.scanEnvFiles,
      llmGuard: yamlCfg.security?.dlp?.llm_guard ?? DEFAULT_DLP_CONFIG.llmGuard,
      persistGuard:
        yamlCfg.security?.dlp?.persist_guard ?? DEFAULT_DLP_CONFIG.persistGuard,
      outboundBlock:
        yamlCfg.security?.dlp?.outbound_block ?? DEFAULT_DLP_CONFIG.outboundBlock,
      entropyDetection:
        yamlCfg.security?.dlp?.entropy_detection ??
        DEFAULT_DLP_CONFIG.entropyDetection,
      auditFile: yamlCfg.security?.dlp?.audit_file ?? DEFAULT_DLP_CONFIG.auditFile,
      allowlist: yamlCfg.security?.dlp?.allowlist ?? [...DEFAULT_DLP_CONFIG.allowlist],
      disabledRuleIds: yamlCfg.security?.dlp?.disabled_rules ?? [
        ...DEFAULT_DLP_CONFIG.disabledRuleIds,
      ],
      customRules: yamlCfg.security?.dlp?.custom_rules ?? [
        ...DEFAULT_DLP_CONFIG.customRules,
      ],
    },
    disabledPlugins,
    pluginConfigs,
    mcpServers,
    memory,
    subagents,
    themeName,
    themeFile,
    userName,
    extraInstructions,
    updateGithubRepo:
      process.env.FORKAGENT_GITHUB_REPO?.trim() ||
      yamlCfg.update?.github_repo?.trim() ||
      undefined,
    configFiles,
  };
}

/**
 * 基于 AppConfig 构造支持多提供商与异构协议按需懒加载的统一 LLMClient
 */
export function createLLMClientFromConfig(config: AppConfig): LLMClient {
  return new MultiProviderLLMClient({
    providers: config.providers,
    defaultProvider: config.defaultProvider,
    cwd: config.cwd,
  });
}
