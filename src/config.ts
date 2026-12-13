import { buildSystemPrompt } from "./agent/prompt.ts";

export interface AppConfig {
  apiKey: string;
  baseUrl: string;
  /** 大脑模型：负责主 AgentLoop 推理、工具调用与代码修改 */
  model: string;
  /** 小脑模型：负责后台轻量任务（起标题、上下文压缩、记忆提炼、预检等） */
  fastModel: string;
  cwd: string;
  maxSteps: number;
  systemPrompt: string;
}

const DEFAULT_BASE_URL = "http://127.0.0.1:3425/v1";
const DEFAULT_MODEL = "auto/deepseek-v4.1-flash";
const DEFAULT_FAST_MODEL = "auto/deepseek-v4.1-flash";
const DEFAULT_MAX_STEPS = 15;

/**
 * 从环境变量加载配置（Bun 启动时会自动读取当前目录的 .env 文件）。
 * 优先读取 LLM_*，兼容常见的 OPENAI_* 命名；默认直连本地 Magpie :3425。
 */
export function loadConfig(overrides?: {
  model?: string;
  fastModel?: string;
  cwd?: string;
}): AppConfig {
  const rawBaseUrl =
    process.env.LLM_BASE_URL ||
    process.env.OPENAI_BASE_URL ||
    DEFAULT_BASE_URL;
  // 去掉末尾斜杠，避免拼出 .../v1//chat/completions
  const baseUrl = rawBaseUrl.replace(/\/+$/, "");

  const isLocalGateway =
    /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(baseUrl);
  const apiKey =
    process.env.LLM_API_KEY ||
    process.env.OPENAI_API_KEY ||
    (isLocalGateway ? "magpie" : "");

  const model =
    overrides?.model ||
    process.env.LLM_MODEL ||
    process.env.OPENAI_MODEL ||
    DEFAULT_MODEL;
  const fastModel =
    overrides?.fastModel ||
    process.env.LLM_FAST_MODEL ||
    DEFAULT_FAST_MODEL;
  const cwd = overrides?.cwd || process.cwd();
  const maxSteps = Number(process.env.LLM_MAX_STEPS) || DEFAULT_MAX_STEPS;

  return {
    apiKey,
    baseUrl,
    model,
    fastModel,
    cwd,
    maxSteps,
    systemPrompt:
      process.env.LLM_SYSTEM_PROMPT || buildSystemPrompt({ cwd }),
  };
}
