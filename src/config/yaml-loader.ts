import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { SkillRouterMode } from "../agent/skill-router.ts";
import { parseWriteGuardMode } from "../agent/turn-posture.ts";
import { getForkAgentHome } from "../embedded-assets.ts";
import type { ModelPricing } from "../llm/pricing.ts";
import { parsePromptCacheTtlSetting } from "../llm/prompt-cache.ts";
import {
  parseReasoningEffortSetting,
  type ReasoningEffort,
  type ReasoningEffortSetting,
} from "../llm/types.ts";
import type { McpServerConfig } from "../mcp/types.ts";
import type { DlpCustomRuleConfig, DlpMode } from "../security/types.ts";
import type { SubagentConfigEntry } from "../subagent/types.ts";
import type { YamlConfigShape, YamlProviderEntry } from "./types.ts";
import { parseYaml, type YamlValue } from "./yaml.ts";

export function asObject(val: YamlValue | undefined): Record<string, YamlValue> {
  if (typeof val === "object" && val !== null && !Array.isArray(val)) {
    return val;
  }
  return {};
}

export function asString(val: YamlValue | undefined): string | undefined {
  return typeof val === "string" && val.trim() !== "" ? val.trim() : undefined;
}

export function asNumber(val: YamlValue | undefined): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

export function asStringRecord(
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

export function asStringArray(val: YamlValue | undefined): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  return val
    .filter((x): x is string => typeof x === "string" && x.trim() !== "")
    .map((x) => x.trim());
}

export function asRouterMode(val: YamlValue | undefined): SkillRouterMode | undefined {
  if (val === "auto" || val === "always" || val === "off") return val;
  return undefined;
}

export function expandEnvRefs(val: string | undefined): string {
  if (!val) return "";
  return val.replace(/\$\{([A-Z0-9_]+)\}/g, (_m, name: string) => process.env[name] ?? "");
}

export function getGlobalProviderFilePath(): string {
  return join(getForkAgentHome(), "provider.yml");
}

export function getLegacyHyphenProviderFilePath(): string | undefined {
  if (process.env.FORKAGENT_HOME?.trim()) return undefined;
  return join(homedir(), ".fork-agent", "provider.yml");
}

export function parseProviderEntries(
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

export function readYamlFile(filePath: string): YamlConfigShape {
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
  const toolsObj = asObject(parsed.tools);
  const shellObj = asObject(toolsObj.shell);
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
      tool_budget: asNumber(llmObj.tool_budget),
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
      quarantined_reader:
        typeof securityObj.quarantined_reader === "boolean"
          ? securityObj.quarantined_reader
          : undefined,
      trusted_mcp_servers: asStringArray(securityObj.trusted_mcp_servers),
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
    tools: {
      shell: {
        backend: asString(shellObj.backend) as
          | "auto"
          | "local"
          | "bun-sandbox"
          | "docker"
          | undefined,
        network:
          typeof shellObj.network === "boolean" ? shellObj.network : undefined,
        allowed_domains: asStringArray(shellObj.allowed_domains),
        docker_image: asString(shellObj.docker_image),
      },
    },
    pricing: Object.keys(pricingMap).length > 0 ? pricingMap : undefined,
  };
}

export function mergeYamlConfigs(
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
      tool_budget: override.llm?.tool_budget ?? base.llm?.tool_budget,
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
      quarantined_reader:
        override.security?.quarantined_reader ??
        base.security?.quarantined_reader,
      trusted_mcp_servers:
        override.security?.trusted_mcp_servers ??
        base.security?.trusted_mcp_servers,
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
    tools: {
      shell: {
        backend:
          override.tools?.shell?.backend ?? base.tools?.shell?.backend,
        network:
          override.tools?.shell?.network ?? base.tools?.shell?.network,
        allowed_domains:
          override.tools?.shell?.allowed_domains ??
          base.tools?.shell?.allowed_domains,
        docker_image:
          override.tools?.shell?.docker_image ??
          base.tools?.shell?.docker_image,
      },
    },
    pricing: {
      ...(base.pricing ?? {}),
      ...(override.pricing ?? {}),
    },
  };
}
