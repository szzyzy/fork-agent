import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { stdin as input, stdout as output } from "node:process";
import * as readline from "node:readline/promises";
import { getForkAgentHome } from "../embedded-assets.ts";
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
}

export function getGlobalConfigPath(): string {
  return join(getForkAgentHome(), "config.yml");
}

/**
 * 纯函数：生成整洁带注释的 ForkAgent YAML 配置文件内容
 */
export function generateInitConfigYaml(cfg: InitConfigInput): string {
  const lines = [
    "# ForkAgent 配置文件（由 --init / /init 向导生成，修改保存即自动热生效）",
    "# 优先级：CLI 参数 > 环境变量 (LLM_*) > 项目 forkagent.local.yml > 项目 forkagent.yml > 全局 ~/.forkagent/config.yml",
    "",
    "llm:",
    `  base_url: ${JSON.stringify(cfg.baseUrl.trim())}`,
    `  api_key: ${JSON.stringify(cfg.apiKey.trim())}`,
    '  client_name: "ForkAgent"',
    `  model: ${JSON.stringify(cfg.model.trim())}`,
    `  fast_model: ${JSON.stringify(cfg.fastModel.trim())}`,
  ];
  if (cfg.theme?.trim()) {
    lines.push("", "ui:", `  theme: ${cfg.theme.trim()}`);
  }
  return `${lines.join("\n")}\n`;
}

export function writeInitConfigFile(
  targetPath: string,
  cfg: InitConfigInput,
): string {
  const abs = resolve(targetPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, generateInitConfigYaml(cfg), "utf-8");
  return abs;
}

async function askLineWithDefault(
  rl: readline.Interface,
  label: string,
  defaultValue: string,
): Promise<string> {
  const hint = defaultValue ? ` \x1b[2m(默认: ${defaultValue})\x1b[0m` : "";
  const ans = (await rl.question(`  ${label}${hint}: `)).trim();
  return ans || defaultValue;
}

/**
 * 运行交互式开箱配置向导（支持 --init 与 REPL 内 /init；非 TTY 环境自动生成默认全局模板）
 */
export async function runInitWizard(options?: {
  cwd?: string;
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
      console.log(`✓ 已初始化全局默认配置文件: ${globalPath}`);
      console.log("  请编辑填入你的 api_key 后直接运行 forkagent。");
      return { saved: true, filePath: globalPath };
    }
    console.log(`全局配置文件已存在: ${globalPath}`);
    return { saved: false, filePath: globalPath };
  }

  console.log("\n\x1b[36m╭─ ✦ ForkAgent 首次配置向导 (--init)\x1b[0m");
  console.log("\x1b[36m╰─\x1b[0m \x1b[2m支持任意 OpenAI 兼容网关，随时可再次运行 /init 修改\x1b[0m\n");

  const scopePick = await promptInteractiveChoice({
    question: "配置文件保存到哪里？",
    options: [
      {
        label: `全局配置 (${globalPath})`,
        description: "推荐：跨所有项目目录生效，一次配置到处可用",
      },
      {
        label: `当前项目私有配置 (${localPath})`,
        description: "仅当前目录生效，且已被 .gitignore 忽略不会误提交密钥",
      },
    ],
    allowCustom: false,
  });
  if (scopePick.cancelled) {
    console.log("\x1b[2m已取消配置向导。\x1b[0m\n");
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

  const rl = readline.createInterface({ input, output });
  try {
    const baseUrl = await askLineWithDefault(rl, "API Base URL", preset.baseUrl);
    const apiKey = await askLineWithDefault(
      rl,
      "API Key",
      preset.defaultApiKey || process.env.LLM_API_KEY || "",
    );
    const model = await askLineWithDefault(rl, "大脑模型 (主力推理/写码)", preset.model);
    const fastModel = await askLineWithDefault(
      rl,
      "小脑模型 (命名/路由/压缩/评审)",
      preset.fastModel,
    );

    const written = writeInitConfigFile(targetPath, {
      baseUrl,
      apiKey: apiKey || "YOUR_API_KEY",
      model,
      fastModel,
    });
    console.log(`\n\x1b[32m✓ 配置已写入:\x1b[0m \x1b[36m${written}\x1b[0m`);
    if (!apiKey && preset.needsKey) {
      console.log(
        "\x1b[33m提示: 你尚未填写 API Key，稍后可编辑该文件或设置环境变量 LLM_API_KEY。\x1b[0m",
      );
    }
    console.log();
    return { saved: true, filePath: written };
  } finally {
    rl.close();
  }
}
