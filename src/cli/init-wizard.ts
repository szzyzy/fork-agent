import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { stdin as input, stdout as output } from "node:process";
import * as readline from "node:readline/promises";
import {
  DEFAULT_USER_NAME,
  loadUserPreferences,
  saveUserPreferences,
} from "../config/preferences.ts";
import { getForkAgentHome } from "../embedded-assets.ts";
import { OpenAICompatClient } from "../llm/openai-client.ts";
import { promptInteractiveChoice } from "./choice-picker.ts";

export interface ProviderPreset {
  id: string;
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
    label: "DeepSeek 官方 API (api.deepseek.com)",
    baseUrl: "https://api.deepseek.com/v1",
    defaultApiKey: "",
    model: "deepseek-chat",
    fastModel: "deepseek-chat",
    needsKey: true,
  },
  {
    id: "openrouter",
    label: "OpenRouter 多模型网关 (Claude / GPT / Gemini / DeepSeek)",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultApiKey: "",
    model: "anthropic/claude-sonnet-4",
    fastModel: "google/gemini-2.5-flash",
    needsKey: true,
  },
  {
    id: "openai",
    label: "OpenAI 官方 API (api.openai.com)",
    baseUrl: "https://api.openai.com/v1",
    defaultApiKey: "",
    model: "gpt-4.1",
    fastModel: "gpt-4.1-mini",
    needsKey: true,
  },
  {
    id: "ollama",
    label: "Ollama 本地离线模型 (127.0.0.1:11434，免 API Key)",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultApiKey: "ollama",
    model: "qwen2.5-coder:14b",
    fastModel: "qwen2.5-coder:7b",
    needsKey: false,
  },
  {
    id: "magpie",
    label: "Magpie / 本地聚合网关 (127.0.0.1:3425)",
    baseUrl: "http://127.0.0.1:3425/v1",
    defaultApiKey: "magpie",
    model: "auto/deepseek-v4.1-flash",
    fastModel: "auto/deepseek-v4.1-flash",
    needsKey: false,
  },
  {
    id: "custom",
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
  baseUrl: string,
  apiKey: string,
  timeoutMs = 3500,
): Promise<string[]> {
  try {
    const client = new OpenAICompatClient({
      baseUrl,
      apiKey: apiKey || "local",
      clientName: "ForkAgent",
    });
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
  const globalPath = getGlobalConfigPath();
  const localPath = join(cwd, "forkagent.local.yml");

  if (!input.isTTY || !output.isTTY) {
    if (!existsSync(globalPath)) {
      writeInitConfigFile(globalPath, {
        baseUrl: process.env.LLM_BASE_URL || "https://api.deepseek.com/v1",
        apiKey: process.env.LLM_API_KEY || "YOUR_API_KEY",
        model: process.env.LLM_MODEL || "deepseek-chat",
        fastModel: process.env.LLM_FAST_MODEL || "deepseek-chat",
      });
      console.log(`✓ 已初始化全局默认配置文件: ${globalPath} (权限 600)`);
      console.log("  请编辑填入你的 api_key 后直接运行 forkagent。");
      return { saved: true, filePath: globalPath };
    }
    console.log(`全局配置文件已存在: ${globalPath}`);
    return { saved: false, filePath: globalPath };
  }

  const bannerTitle = options?.autoTriggered
    ? "👋 欢迎使用 ForkAgent！快速配置大模型"
    : "✦ ForkAgent 模型与网关配置向导 (--init)";
  console.log(`\n\x1b[36m╭─ ${bannerTitle}\x1b[0m`);
  console.log(
    "\x1b[36m╰─\x1b[0m \x1b[2m个人密钥严格物理隔离（权限 600，不写入项目公共 forkagent.yml），随时可用 /init 修改\x1b[0m\n",
  );

  const scopePick = await promptInteractiveChoice({
    question: "配置隔离存储位置：",
    options: [
      {
        label: `全局个人配置 (${globalPath})`,
        description: "推荐：跨电脑所有项目通用，与代码仓库彻底物理隔离",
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
  const targetPath = scopePick.selectedIndex === 1 ? localPath : globalPath;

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
    liveModels = await probeGatewayModels(baseUrl, apiKey);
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

  const written = writeInitConfigFile(targetPath, {
    baseUrl,
    apiKey: apiKey || (preset.needsKey ? "YOUR_API_KEY" : "local"),
    model,
    fastModel,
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
