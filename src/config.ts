export interface AppConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  cwd: string;
  maxSteps: number;
  systemPrompt: string;
}

const DEFAULT_BASE_URL = "http://127.0.0.1:3425/v1";
const DEFAULT_MODEL = "auto/deepseek-v4.1-flash";
const DEFAULT_MAX_STEPS = 15;

export function buildDefaultSystemPrompt(cwd: string): string {
  return [
    "你是 ForkAgent，一个运行在终端里的务实 Coding Agent。",
    `当前工作目录: ${cwd}`,
    "",
    "工具使用原则：",
    "1. 需要了解代码或文件时，先用 read 读取，不要凭空猜测内容。",
    "2. 修改已有文件优先用 edit 做局部精准替换；创建新文件或整文件重写再用 write。",
    "3. 需要搜索、运行测试或执行命令时使用 bash，保持命令简洁并及时检查退出码。",
    "4. 如果工具返回错误，分析原因后自行修正参数重试，再给出清晰简洁的最终答复。",
  ].join("\n");
}

/**
 * 从环境变量加载配置（Bun 启动时会自动读取当前目录的 .env 文件）。
 * 优先读取 LLM_*，兼容常见的 OPENAI_* 命名。
 */
export function loadConfig(overrides?: { model?: string; cwd?: string }): AppConfig {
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
  const cwd = overrides?.cwd || process.cwd();
  const maxSteps = Number(process.env.LLM_MAX_STEPS) || DEFAULT_MAX_STEPS;

  return {
    apiKey,
    baseUrl,
    model,
    cwd,
    maxSteps,
    systemPrompt: process.env.LLM_SYSTEM_PROMPT || buildDefaultSystemPrompt(cwd),
  };
}
