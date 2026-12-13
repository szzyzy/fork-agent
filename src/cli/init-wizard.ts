import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { stdin as input, stdout as output } from "node:process";
import * as readline from "node:readline/promises";
import {
  DEFAULT_USER_NAME,
  loadUserPreferences,
  saveUserPreferences,
} from "../config/preferences.ts";
import { parseYaml, type YamlValue } from "../config/yaml.ts";
import { getForkAgentHome } from "../embedded-assets.ts";
import { defaultProtocolRegistry } from "../llm/protocols/registry.ts";
import { promptInteractiveChoice } from "./choice-picker.ts";

export interface ProviderPreset {
  id: string;
  api: "openai" | "anthropic" | "gemini";
  label: string;
  baseUrl: string;
  defaultApiKey: string;
  model: string;
  fastModel: string;
  needsKey: boolean;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "deepseek",
    api: "openai",
    label: "DeepSeek 官方 API (api.deepseek.com · OpenAI 协议)",
    baseUrl: "https://api.deepseek.com/v1",
    defaultApiKey: "",
    model: "deepseek-chat",
    fastModel: "deepseek-chat",
    needsKey: true,
  },
  {
    id: "anthropic",
    api: "anthropic",
    label: "Anthropic 官方 API (Claude · 原生 Messages 协议，按需懒加载)",
    baseUrl: "https://api.anthropic.com/v1",
    defaultApiKey: "",
    model: "claude-sonnet-4-20250514",
    fastModel: "claude-3-5-haiku-20241022",
    needsKey: true,
  },
  {
    id: "gemini",
    api: "gemini",
    label: "Google Gemini 官方 API (原生 Gemini 协议，按需懒加载)",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultApiKey: "",
    model: "gemini-2.5-pro",
    fastModel: "gemini-2.5-flash",
    needsKey: true,
  },
  {
    id: "openrouter",
    api: "openai",
    label: "OpenRouter 多模型网关 (Claude / GPT / Gemini / DeepSeek)",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultApiKey: "",
    model: "anthropic/claude-sonnet-4",
    fastModel: "google/gemini-2.5-flash",
    needsKey: true,
  },
  {
    id: "openai",
    api: "openai",
    label: "OpenAI 官方 API (api.openai.com)",
    baseUrl: "https://api.openai.com/v1",
    defaultApiKey: "",
    model: "gpt-4.1",
    fastModel: "gpt-4.1-mini",
    needsKey: true,
  },
  {
    id: "ollama",
    api: "openai",
    label: "Ollama 本地离线模型 (127.0.0.1:11434，免 API Key)",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultApiKey: "ollama",
    model: "qwen2.5-coder:14b",
    fastModel: "qwen2.5-coder:7b",
    needsKey: false,
  },
  {
    id: "magpie",
    api: "openai",
    label: "Magpie / 本地聚合网关 (127.0.0.1:3425)",
    baseUrl: "http://127.0.0.1:3425/v1",
    defaultApiKey: "magpie",
    model: "auto/deepseek-v4.1-flash",
    fastModel: "auto/deepseek-v4.1-flash",
    needsKey: false,
  },
  {
    id: "custom",
    api: "openai",
    label: "自定义 OpenAI 兼容网关 (vLLM / OneAPI / LiteLLM / 企业内网)",
    baseUrl: "http://127.0.0.1:8000/v1",
    defaultApiKey: "",
    model: "gpt-4o",
    fastModel: "gpt-4o-mini",
    needsKey: true,
  },
];

export interface InitConfigInput {
  baseUrl: string;
  apiKey: string;
  model: string;
  fastModel: string;
  theme?: string;
  userName?: string;
}

export function getGlobalConfigPath(): string {
  return join(getForkAgentHome(), "config.yml");
}

export function getGlobalProviderConfigPath(): string {
  return join(getForkAgentHome(), "provider.yml");
}

/**
 * 纯函数：生成整洁带注释的 ForkAgent 私有配置 YAML（绝不混入仓库公共 forkagent.yml）
 */
export function generateInitConfigYaml(cfg: InitConfigInput): string {
  const lines = [
    "# ForkAgent 个人大模型与凭据配置（由 --init / /init 向导生成，权限 600 严格隔离）",
    "# 配置分层：项目私有 forkagent.local.yml (git忽略) > 项目公共 forkagent.yml > 用户全局 ~/.forkagent/config.yml",
    "",
    "llm:",
    `  base_url: ${JSON.stringify(cfg.baseUrl.trim())}`,
    `  api_key: ${JSON.stringify(cfg.apiKey.trim())}`,
    '  client_name: "ForkAgent"',
    `  model: ${JSON.stringify(cfg.model.trim())}`,
    `  fast_model: ${JSON.stringify(cfg.fastModel.trim())}`,
  ];
  if (cfg.theme?.trim() || cfg.userName?.trim()) {
    lines.push("", "ui:");
    if (cfg.theme?.trim()) {
      lines.push(`  theme: ${cfg.theme.trim()}`);
    }
    if (cfg.userName?.trim()) {
      lines.push(`  user_name: ${JSON.stringify(cfg.userName.trim())}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * 写入私有配置文件并在类 Unix 系统自动收敛文件权限为 0600（仅当前用户可读写，保护 API Key）
 */
export function writeInitConfigFile(
  targetPath: string,
  cfg: InitConfigInput,
): string {
  const abs = resolve(targetPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, generateInitConfigYaml(cfg), {
    encoding: "utf-8",
    mode: 0o600,
  });
  if (process.platform !== "win32") {
    try {
      chmodSync(abs, 0o600);
    } catch {
      // 忽略特殊文件系统权限错误
    }
  }
  return abs;
}

async function askLineWithDefault(
  label: string,
  defaultValue: string,
): Promise<string> {
  const rl = readline.createInterface({ input, output });
  try {
    const hint = defaultValue ? ` \x1b[2m(默认: ${defaultValue})\x1b[0m` : "";
    const ans = (await rl.question(`  ${label}${hint}: `)).trim();
    return ans || defaultValue;
  } finally {
    rl.close();
  }
}

async function probeGatewayModels(
  api: string,
  baseUrl: string,
  apiKey: string,
  timeoutMs = 3500,
): Promise<string[]> {
  try {
    const adapter = await defaultProtocolRegistry.resolve(api);
    const client = adapter.createClient({
      name: "probe",
      api,
      baseUrl,
      apiKey: apiKey || "local",
      clientName: "ForkAgent",
    });
    if (!client.listModels) return [];
    const list = await Promise.race([
      client.listModels(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("timeout")), timeoutMs),
      ),
    ]);
    return list.map((m) => m.id).filter(Boolean);
  } catch {
    return [];
  }
}

interface StoredProviderYaml {
  api: string;
  base_url: string;
  api_key: string;
  model?: string;
  fast_model?: string;
}

function readExistingMultiConfig(filePath: string): {
  defaultProvider?: string;
  model?: string;
  fastModel?: string;
  providers: Record<string, StoredProviderYaml>;
  theme?: string;
  userName?: string;
} {
  const out: {
    defaultProvider?: string;
    model?: string;
    fastModel?: string;
    providers: Record<string, StoredProviderYaml>;
    theme?: string;
    userName?: string;
  } = { providers: {} };

  if (!existsSync(filePath)) return out;
  try {
    const doc = parseYaml(readFileSync(filePath, "utf-8"));
    const isProviderFile = basename(filePath).toLowerCase() === "provider.yml";
    const llm =
      doc.llm && typeof doc.llm === "object" && !Array.isArray(doc.llm)
        ? (doc.llm as Record<string, YamlValue>)
        : isProviderFile
          ? doc
          : {};
    if (typeof llm.default_provider === "string") {
      out.defaultProvider = llm.default_provider.trim().toLowerCase();
    }
    if (typeof llm.model === "string") out.model = llm.model.trim();
    if (typeof llm.fast_model === "string") out.fastModel = llm.fast_model.trim();

    const provs =
      llm.providers &&
      typeof llm.providers === "object" &&
      !Array.isArray(llm.providers)
        ? (llm.providers as Record<string, YamlValue>)
        : {};
    for (const [k, v] of Object.entries(provs)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const po = v as Record<string, YamlValue>;
      out.providers[k.trim().toLowerCase()] = {
        api: typeof po.api === "string" ? po.api.trim().toLowerCase() : "openai",
        base_url: typeof po.base_url === "string" ? po.base_url.trim() : "",
        api_key: typeof po.api_key === "string" ? po.api_key.trim() : "",
        model: typeof po.model === "string" ? po.model.trim() : undefined,
        fast_model: typeof po.fast_model === "string" ? po.fast_model.trim() : undefined,
      };
    }

    // 兼容旧单提供商文件平滑升级为 providers.default
    if (
      Object.keys(out.providers).length === 0 &&
      typeof llm.base_url === "string" &&
      llm.base_url.trim()
    ) {
      out.providers.default = {
        api: "openai",
        base_url: llm.base_url.trim(),
        api_key: typeof llm.api_key === "string" ? llm.api_key.trim() : "",
      };
    }

    const ui =
      doc.ui && typeof doc.ui === "object" && !Array.isArray(doc.ui)
        ? (doc.ui as Record<string, YamlValue>)
        : {};
    if (typeof ui.theme === "string") out.theme = ui.theme.trim();
    if (typeof ui.user_name === "string") out.userName = ui.user_name.trim();
  } catch {
    // 忽略损坏旧文件
  }
  return out;
}

function writeMultiConfigFile(
  filePath: string,
  state: ReturnType<typeof readExistingMultiConfig>,
): string {
  const abs = resolve(filePath);
  const isProviderFile = basename(abs).toLowerCase() === "provider.yml";
  const indent = isProviderFile ? "" : "  ";
  const lines: string[] = isProviderFile
    ? [
        "# ForkAgent 独立模型提供商与凭据配置（权限 600 严格隔离，支持跨厂商与异构协议按需加载）",
        "# 大脑/小脑支持 `<provider>/<model>` 跨厂商混搭（如 deepseek/deepseek-chat + ollama/qwen2.5-coder:7b）",
        "# 与 config.yml（通用选项）、preferences.yml（主题/称呼）完全解耦",
        "",
      ]
    : [
        "# ForkAgent 个人多提供商大模型配置（权限 600 严格隔离，支持跨厂商与异构协议按需加载）",
        "# 大脑/小脑支持 `<provider>/<model>` 跨厂商混搭（如 deepseek/deepseek-chat + ollama/qwen2.5-coder:7b）",
        "",
        "llm:",
      ];

  if (state.defaultProvider) {
    lines.push(`${indent}default_provider: ${JSON.stringify(state.defaultProvider)}`);
  }
  lines.push(`${indent}client_name: "ForkAgent"`);
  if (state.model) lines.push(`${indent}model: ${JSON.stringify(state.model)}`);
  if (state.fastModel) lines.push(`${indent}fast_model: ${JSON.stringify(state.fastModel)}`);

  const provKeys = Object.keys(state.providers);
  if (provKeys.length > 0) {
    if (isProviderFile) lines.push("");
    lines.push(`${indent}providers:`);
    for (const key of provKeys) {
      const p = state.providers[key]!;
      lines.push(`${indent}  ${key}:`);
      lines.push(`${indent}    api: ${JSON.stringify(p.api || "openai")}`);
      lines.push(`${indent}    base_url: ${JSON.stringify(p.base_url)}`);
      lines.push(`${indent}    api_key: ${JSON.stringify(p.api_key)}`);
      if (p.model) lines.push(`${indent}    model: ${JSON.stringify(p.model)}`);
      if (p.fast_model) lines.push(`${indent}    fast_model: ${JSON.stringify(p.fast_model)}`);
    }
  }

  if (!isProviderFile && (state.theme || state.userName)) {
    lines.push("", "ui:");
    if (state.theme) lines.push(`  theme: ${state.theme}`);
    if (state.userName) lines.push(`  user_name: ${JSON.stringify(state.userName)}`);
  }

  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${lines.join("\n")}\n`, { encoding: "utf-8", mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      chmodSync(abs, 0o600);
    } catch {
      // ignore
    }
  }
  return abs;
}

/**
 * 无损新增或更新指定提供商到配置文件（保留已有其他提供商），默认设为活跃提供商
 */
export function upsertProviderInConfigFile(
  targetPath: string,
  entry: {
    name: string;
    api: string;
    baseUrl: string;
    apiKey: string;
    model?: string;
    fastModel?: string;
    setAsDefault?: boolean;
    userName?: string;
  },
): string {
  const key = entry.name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-") || "custom";
  const state = readExistingMultiConfig(targetPath);
  state.providers[key] = {
    api: (entry.api || "openai").trim().toLowerCase(),
    base_url: entry.baseUrl.trim(),
    api_key: entry.apiKey.trim(),
    model: entry.model?.trim(),
    fast_model: entry.fastModel?.trim(),
  };
  if (entry.setAsDefault !== false || !state.defaultProvider) {
    state.defaultProvider = key;
    if (entry.model?.trim()) {
      state.model = `${key}/${entry.model.trim()}`;
    }
    if (entry.fastModel?.trim()) {
      state.fastModel = `${key}/${entry.fastModel.trim()}`;
    }
  }
  if (entry.userName?.trim()) {
    state.userName = entry.userName.trim();
  }
  return writeMultiConfigFile(targetPath, state);
}

export function setDefaultProviderInConfigFile(
  targetPath: string,
  providerName: string,
): boolean {
  const key = providerName.trim().toLowerCase();
  const state = readExistingMultiConfig(targetPath);
  if (!state.providers[key]) return false;
  state.defaultProvider = key;
  const prov = state.providers[key]!;
  if (prov.model) state.model = `${key}/${prov.model}`;
  if (prov.fast_model) state.fastModel = `${key}/${prov.fast_model}`;
  writeMultiConfigFile(targetPath, state);
  return true;
}

export function removeProviderFromConfigFile(
  targetPath: string,
  providerName: string,
): boolean {
  const key = providerName.trim().toLowerCase();
  const state = readExistingMultiConfig(targetPath);
  if (!state.providers[key]) return false;
  delete state.providers[key];
  if (state.defaultProvider === key) {
    state.defaultProvider = Object.keys(state.providers)[0];
  }
  writeMultiConfigFile(targetPath, state);
  return true;
}

/**
 * 持久化大脑/小脑模型选择到指定配置文件（保留全部已有提供商，并同步记忆对应提供商的默认模型）
 */
export function persistModelInConfigFile(
  targetPath: string,
  patch: { model?: string; fastModel?: string },
): string {
  const state = readExistingMultiConfig(targetPath);

  const syncProviderDefault = (spec: string, field: "model" | "fast_model") => {
    const slash = spec.indexOf("/");
    if (slash > 0) {
      const provKey = spec.slice(0, slash).toLowerCase();
      if (state.providers[provKey]) {
        state.providers[provKey]![field] = spec.slice(slash + 1);
        if (field === "model") state.defaultProvider = provKey;
        return;
      }
    }
    if (state.defaultProvider && state.providers[state.defaultProvider]) {
      state.providers[state.defaultProvider]![field] = spec;
    }
  };

  if (patch.model?.trim()) {
    const m = patch.model.trim();
    state.model = m;
    syncProviderDefault(m, "model");
  }
  if (patch.fastModel?.trim()) {
    const fm = patch.fastModel.trim();
    state.fastModel = fm;
    syncProviderDefault(fm, "fast_model");
  }
  return writeMultiConfigFile(targetPath, state);
}

/**
 * 手术式更新已有 forkagent.local.yml 中的 llm.model / llm.fast_model（不破坏注释与其他配置块）
 */
function syncModelInExistingLocalYaml(
  localPath: string,
  patch: { model?: string; fastModel?: string },
  forceCreate = false,
): boolean {
  if (!existsSync(localPath)) {
    if (!forceCreate) return false;
    persistModelInConfigFile(localPath, patch);
    return true;
  }

  const raw = readFileSync(localPath, "utf-8");
  const parsed = parseYaml(raw);
  const llmObj =
    parsed.llm && typeof parsed.llm === "object" && !Array.isArray(parsed.llm)
      ? (parsed.llm as Record<string, YamlValue>)
      : {};

  // 仅当 forceCreate（--local）或该文件已显式锁定了对应字段时才写入，避免污染无关项目
  const shouldUpdateModel =
    Boolean(patch.model?.trim()) && (forceCreate || typeof llmObj.model === "string");
  const shouldUpdateFast =
    Boolean(patch.fastModel?.trim()) &&
    (forceCreate || typeof llmObj.fast_model === "string");
  if (!shouldUpdateModel && !shouldUpdateFast) return false;

  const lines = raw.split(/\r?\n/);
  const llmIdx = lines.findIndex((l) => /^llm:\s*(#.*)?$/.test(l));
  if (llmIdx < 0) {
    const extra: string[] = ["", "llm:"];
    if (shouldUpdateModel) extra.push(`  model: ${JSON.stringify(patch.model!.trim())}`);
    if (shouldUpdateFast) extra.push(`  fast_model: ${JSON.stringify(patch.fastModel!.trim())}`);
    writeFileSync(localPath, `${raw.trimEnd()}\n${extra.join("\n")}\n`, {
      encoding: "utf-8",
      mode: 0o600,
    });
    return true;
  }

  let llmEnd = lines.length;
  for (let i = llmIdx + 1; i < lines.length; i++) {
    if (/^\S/.test(lines[i]!) && !lines[i]!.trim().startsWith("#")) {
      llmEnd = i;
      break;
    }
  }

  const upsertField = (key: "model" | "fast_model", val: string) => {
    const re = new RegExp(`^(\\s{2})${key}:\\s*.*$`);
    for (let i = llmIdx + 1; i < llmEnd; i++) {
      if (re.test(lines[i]!)) {
        lines[i] = `  ${key}: ${JSON.stringify(val)}`;
        return;
      }
    }
    lines.splice(llmEnd, 0, `  ${key}: ${JSON.stringify(val)}`);
    llmEnd++;
  };

  if (shouldUpdateModel) upsertField("model", patch.model!.trim());
  if (shouldUpdateFast) upsertField("fast_model", patch.fastModel!.trim());

  writeFileSync(localPath, `${lines.join("\n").replace(/\n*$/, "\n")}`, {
    encoding: "utf-8",
    mode: 0o600,
  });
  return true;
}

export type ModelSaveScope = "global" | "local" | "session";

/**
 * 统一持久化模型切换结果：
 * - global（默认）：写入 ~/.forkagent/provider.yml；若当前项目 forkagent.local.yml 锁死了旧模型则同步更新
 * - local（-l/--local）：仅写入当前项目 forkagent.local.yml
 * - session（-s/--session）：仅本会话临时生效，不写盘
 */
export function persistModelSelection(
  cwd: string,
  patch: { model?: string; fastModel?: string },
  scope: ModelSaveScope = "global",
): { savedPaths: string[]; syncedLocal: boolean } {
  if (scope === "session") {
    return { savedPaths: [], syncedLocal: false };
  }
  const localPath = join(cwd, "forkagent.local.yml");
  if (scope === "local") {
    syncModelInExistingLocalYaml(localPath, patch, true);
    return { savedPaths: [localPath], syncedLocal: true };
  }

  const globalProviderPath = getGlobalProviderConfigPath();
  persistModelInConfigFile(globalProviderPath, patch);
  const syncedLocal = syncModelInExistingLocalYaml(localPath, patch, false);
  return {
    savedPaths: syncedLocal ? [globalProviderPath, localPath] : [globalProviderPath],
    syncedLocal,
  };
}

async function pickOrInputModel(params: {
  title: string;
  defaultModel: string;
  liveModels: string[];
}): Promise<string | null> {
  if (params.liveModels.length === 0) {
    return askLineWithDefault(params.title, params.defaultModel);
  }

  const ordered = [
    ...(params.defaultModel ? [params.defaultModel] : []),
    ...params.liveModels.filter((id) => id !== params.defaultModel),
  ].slice(0, 10);

  const pick = await promptInteractiveChoice({
    question: `${params.title}（已从网关自动拉取候选，可上下选或自定义输入）：`,
    options: ordered.map((id, idx) => ({
      label: id,
      description:
        idx === 0 && id === params.defaultModel ? "推荐默认模型" : "网关可用模型",
    })),
    allowCustom: true,
  });
  if (pick.cancelled) return null;
  if (pick.isCustom && pick.answer.trim()) return pick.answer.trim();
  const chosen = ordered[pick.selectedIndex ?? 0];
  return chosen || params.defaultModel;
}

/**
 * 运行交互式开箱配置向导（支持首次启动自动引导、--init 与 REPL 内 /init）
 */
export async function runInitWizard(options?: {
  cwd?: string;
  autoTriggered?: boolean;
}): Promise<{ saved: boolean; filePath?: string }> {
  const cwd = options?.cwd ?? process.cwd();
  const globalProviderPath = getGlobalProviderConfigPath();
  const localPath = join(cwd, "forkagent.local.yml");

  if (!input.isTTY || !output.isTTY) {
    if (!existsSync(globalProviderPath)) {
      upsertProviderInConfigFile(globalProviderPath, {
        name: "deepseek",
        api: "openai",
        baseUrl: process.env.LLM_BASE_URL || "https://api.deepseek.com/v1",
        apiKey: process.env.LLM_API_KEY || "YOUR_API_KEY",
        model: process.env.LLM_MODEL || "deepseek-chat",
        fastModel: process.env.LLM_FAST_MODEL || "deepseek-chat",
        setAsDefault: true,
      });
      console.log(`✓ 已初始化全局提供商配置文件: ${globalProviderPath} (权限 600)`);
      console.log("  请编辑填入你的 api_key 后直接运行 forkagent。");
      return { saved: true, filePath: globalProviderPath };
    }
    console.log(`全局提供商配置文件已存在: ${globalProviderPath}`);
    return { saved: false, filePath: globalProviderPath };
  }

  const bannerTitle = options?.autoTriggered
    ? "👋 欢迎使用 ForkAgent！快速配置大模型"
    : "✦ ForkAgent 模型与网关配置向导 (--init)";
  console.log(`\n\x1b[36m╭─ ${bannerTitle}\x1b[0m`);
  console.log(
    "\x1b[36m╰─\x1b[0m \x1b[2m个人提供商与密钥独立存放在 provider.yml（权限 600，不写入项目公共 forkagent.yml），随时可用 /init 或 /provider 修改\x1b[0m\n",
  );

  const scopePick = await promptInteractiveChoice({
    question: "配置隔离存储位置：",
    options: [
      {
        label: `全局提供商配置 (${globalProviderPath})`,
        description: "推荐：独立 provider.yml 跨电脑所有项目通用，与业务配置和仓库彻底隔离",
      },
      {
        label: `当前项目私有覆盖 (${localPath})`,
        description: "仅当前项目生效（已被 .gitignore 忽略，不会误提交到 Git）",
      },
    ],
    allowCustom: false,
  });
  if (scopePick.cancelled) {
    console.log("\x1b[2m已跳过配置向导（随时可输入 /init 重新打开）。\x1b[0m\n");
    return { saved: false };
  }
  const targetPath = scopePick.selectedIndex === 1 ? localPath : globalProviderPath;

  const providerPick = await promptInteractiveChoice({
    question: "选择你的大模型服务商 / 网关：",
    options: PROVIDER_PRESETS.map((p) => ({
      label: p.label,
      description: `默认大脑: ${p.model} · 小脑: ${p.fastModel}`,
    })),
    allowCustom: false,
  });
  if (providerPick.cancelled) {
    console.log("\x1b[2m已取消配置向导。\x1b[0m\n");
    return { saved: false };
  }
  const preset =
    PROVIDER_PRESETS[providerPick.selectedIndex ?? 0] ?? PROVIDER_PRESETS[0]!;

  const baseUrl = await askLineWithDefault("API Base URL", preset.baseUrl);
  const apiKey = await askLineWithDefault(
    "API Key",
    preset.defaultApiKey || process.env.LLM_API_KEY || "",
  );

  let liveModels: string[] = [];
  if (apiKey || !preset.needsKey) {
    output.write("  \x1b[2m正在探测网关可用模型清单...\x1b[0m\r");
    liveModels = await probeGatewayModels(preset.api, baseUrl, apiKey);
    output.write("\x1b[2K");
    if (liveModels.length > 0) {
      console.log(`  \x1b[32m✓ 已从网关拉取到 ${liveModels.length} 个可用模型\x1b[0m\n`);
    }
  }

  const model = await pickOrInputModel({
    title: "大脑模型 (主力推理/写码)",
    defaultModel: preset.model,
    liveModels,
  });
  if (!model) {
    console.log("\x1b[2m已取消配置向导。\x1b[0m\n");
    return { saved: false };
  }

  const fastModel = await pickOrInputModel({
    title: "小脑模型 (命名/路由/压缩/评审)",
    defaultModel: liveModels.includes(preset.fastModel) ? preset.fastModel : model,
    liveModels,
  });
  if (!fastModel) {
    console.log("\x1b[2m已取消配置向导。\x1b[0m\n");
    return { saved: false };
  }

  const existingPrefs = loadUserPreferences();
  const rawUserName = await askLineWithDefault(
    "你的显示称呼 (提示符与所有会话显示名，随时可用 /name 修改)",
    existingPrefs.userName || DEFAULT_USER_NAME,
  );
  const userName = rawUserName.trim().slice(0, 24) || DEFAULT_USER_NAME;
  saveUserPreferences({ userName });

  const written = upsertProviderInConfigFile(targetPath, {
    name: preset.id,
    api: preset.api,
    baseUrl,
    apiKey: apiKey || (preset.needsKey ? "YOUR_API_KEY" : "local"),
    model,
    fastModel,
    setAsDefault: true,
    userName,
  });
  console.log(`\n\x1b[32m✓ 配置已安全写入 (权限 600):\x1b[0m \x1b[36m${written}\x1b[0m`);
  if (!apiKey && preset.needsKey) {
    console.log(
      "\x1b[33m⚠ 你尚未填写有效 API Key，对话前请再次运行 /init 或编辑该文件填入密钥。\x1b[0m",
    );
  }
  console.log();
  return { saved: true, filePath: written };
}
