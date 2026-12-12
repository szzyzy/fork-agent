export interface AppConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  systemPrompt: string;
}

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_MODEL = "gpt-4o-mini";
const DEFAULT_SYSTEM_PROMPT =
  "你是 ForkAgent，一个简洁、务实、擅长工程与原理拆解的终端 AI 助手。";

/**
 * 从环境变量加载配置（Bun 启动时会自动读取当前目录的 .env 文件）。
 * 优先读取 LLM_*，兼容常见的 OPENAI_* 命名。
 */
export function loadConfig(overrides?: { model?: string }): AppConfig {
  const apiKey = process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || "";
  const rawBaseUrl =
    process.env.LLM_BASE_URL || process.env.OPENAI_BASE_URL || DEFAULT_BASE_URL;
  const model =
    overrides?.model ||
    process.env.LLM_MODEL ||
    process.env.OPENAI_MODEL ||
    DEFAULT_MODEL;

  // 去掉末尾斜杠，避免拼出 .../v1//chat/completions
  const baseUrl = rawBaseUrl.replace(/\/+$/, "");

  return {
    apiKey,
    baseUrl,
    model,
    systemPrompt: process.env.LLM_SYSTEM_PROMPT || DEFAULT_SYSTEM_PROMPT,
  };
}
