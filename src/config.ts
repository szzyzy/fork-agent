import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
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
} from "./agent/model-router.ts";
import {
  discoverSkills,
  formatSkillsIndex,
} from "./agent/skills.ts";
import { DEFAULT_THEME_NAME, loadTheme } from "./cli/theme.ts";
import {
  DEFAULT_USER_NAME,
  loadModelCapabilitiesCache,
  loadUserPreferences,
} from "./config/preferences.ts";
import { MultiProviderLLMClient } from "./llm/multi-client.ts";
import {
  DEFAULT_PROMPT_CACHE_CONFIG,
  type PromptCacheConfig,
} from "./llm/prompt-cache.ts";
import type { ModelPricing } from "./llm/pricing.ts";
import type { ProviderConfig } from "./llm/protocols/types.ts";
import {
  parseReasoningEffortSetting,
  type LLMClient,
  type ReasoningEffortSetting,
} from "./llm/types.ts";
import { UserProfileStore } from "./memory/profile-store.ts";
import {
  DEFAULT_TRUSTED_MCP_SERVERS,
  UNTRUSTED_DATA_SYSTEM_RULE,
} from "./security/injection-detector.ts";
import { DEFAULT_DLP_CONFIG } from "./security/types.ts";
import {
  DEFAULT_SHELL_SANDBOX_CONFIG,
  type ExecBackendName,
} from "./tools/exec-backend.ts";
import type { MemoryConfig } from "./memory/types.ts";
import {
  isPlaceholderApiKey,
  maskApiKey,
  type AppConfig,
  type LoadConfigOverrides,
  type YamlConfigShape,
} from "./config/types.ts";
import {
  expandEnvRefs,
  getGlobalProviderFilePath,
  getLegacyHyphenProviderFilePath,
  mergeYamlConfigs,
  readYamlFile,
} from "./config/yaml-loader.ts";

export {
  getGlobalProviderFilePath,
  isPlaceholderApiKey,
  maskApiKey,
  type AppConfig,
  type LoadConfigOverrides,
};

const DEFAULT_BASE_URL = "https://api.deepseek.com/v1";
const DEFAULT_CLIENT_NAME = "ForkAgent";
const DEFAULT_MODEL = "deepseek-chat";
const DEFAULT_FAST_MODEL = "deepseek-chat";
const DEFAULT_MAX_STEPS = 50;
const DEFAULT_SKILL_ROUTER_MODE: SkillRouterMode = "auto";
const DEFAULT_SKILL_ROUTER_THRESHOLD = 15;
const DEFAULT_SKILL_MAX_SELECTED = 3;
const DEFAULT_SESSION_RETENTION_DAYS = 3;
const DEFAULT_PLAN_RETENTION_DAYS = 3;
const DEFAULT_CONTEXT_MAX_TOKENS = 64_000;
const DEFAULT_CONTEXT_COMPACT_THRESHOLD = 0.75;
const DEFAULT_CONTEXT_KEEP_RECENT = 6;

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
  const toolBudget = yamlCfg.llm?.tool_budget ?? 12;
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

  const baseSystemPrompt =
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
  const systemPrompt = baseSystemPrompt.includes("<untrusted")
    ? baseSystemPrompt
    : `${baseSystemPrompt}\n\n${UNTRUSTED_DATA_SYSTEM_RULE}`;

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
    toolBudget,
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
    quarantinedReader: yamlCfg.security?.quarantined_reader === true,
    trustedMcpServers:
      yamlCfg.security?.trusted_mcp_servers &&
      yamlCfg.security.trusted_mcp_servers.length > 0
        ? yamlCfg.security.trusted_mcp_servers
        : [...DEFAULT_TRUSTED_MCP_SERVERS],
    shellSandbox: {
      backend:
        (yamlCfg.tools?.shell?.backend as ExecBackendName | undefined) ??
        DEFAULT_SHELL_SANDBOX_CONFIG.backend,
      network:
        yamlCfg.tools?.shell?.network ?? DEFAULT_SHELL_SANDBOX_CONFIG.network,
      allowedDomains:
        yamlCfg.tools?.shell?.allowed_domains ??
        DEFAULT_SHELL_SANDBOX_CONFIG.allowedDomains,
      dockerImage: yamlCfg.tools?.shell?.docker_image,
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
