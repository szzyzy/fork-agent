import { completeText } from "../llm/complete.ts";
import { isFastModelFatallyUnhealthy } from "../llm/health.ts";
import type { LLMClient } from "../llm/types.ts";

export type ErrorDiagnosisCategory =
  | "auth"
  | "network"
  | "rate_limit"
  | "quota"
  | "context_overflow"
  | "model_not_found"
  | "config"
  | "tool_error"
  | "runtime"
  | "unknown";

export type ErrorStage =
  | "turn"
  | "slash_command"
  | "goal"
  | "workflow"
  | "headless"
  | "rpc"
  | "uncaught";

export interface ErrorDiagnosis {
  category: ErrorDiagnosisCategory;
  rootCause: string;
  suggestions: string[];
  analyzedBy: "fast-model" | "rule";
  recoverable: boolean;
  rawMessage: string;
}

interface RuleDiagnosisSpec {
  category: ErrorDiagnosisCategory;
  pattern: RegExp;
  /** 网络/认证/限流/余额类错误不应再调小脑，避免二次雪崩 */
  skipFastModel: boolean;
  rootCause: string;
  suggestions: string[];
}

const RULE_DIAGNOSIS_TABLE: RuleDiagnosisSpec[] = [
  {
    category: "auth",
    pattern: /\b(401|403)\b|invalid[_\s-]?api[_\s-]?key|unauthorized|authentication|鉴权失败/i,
    skipFastModel: true,
    rootCause: "模型 API 鉴权失败（API Key 无效、过期或无权限访问目标模型）。",
    suggestions: [
      "运行 `/doctor` 检查当前生效的 Provider 与密钥配置",
      "运行 `/init` 或 `/provider` 更新正确的 API Key",
    ],
  },
  {
    category: "quota",
    pattern: /\b402\b|insufficient[_\s-]?(balance|quota|funds)|billing|credit|余额不足/i,
    skipFastModel: true,
    rootCause: "当前模型账户余额或配额不足，请求被服务端拒绝。",
    suggestions: [
      "检查服务商控制台余额，或用 `/model` 切换到其他可用提供商/本地 Ollama 模型",
    ],
  },
  {
    category: "rate_limit",
    pattern:
      /\b(429|529)\b|rate[_\s-]?limit|too many requests|throttl|overloaded_error|server is overloaded|限流/i,
    skipFastModel: true,
    rootCause: "触发模型服务商速率限流或集群过载保护（HTTP 429 / 529）。",
    suggestions: [
      "稍候数秒重试，或在 `forkagent.yml` 配置 `routing.fallback_models` 自动容灾切换",
    ],
  },
  {
    category: "network",
    pattern:
      /\b(408|499)\b|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|fetch failed|Unable to connect|socket hang up|network|超时|timed out/i,
    skipFastModel: true,
    rootCause: "无法连接到模型网关或请求网络超时。",
    suggestions: [
      "检查网络连接、代理设置与 `base_url` 是否可达",
      "输入 `/doctor` 核对当前配置，或切换备用 Provider",
    ],
  },
  {
    category: "context_overflow",
    pattern:
      /context[_\s-]?length|maximum context|too many tokens|token limit|exceeds.*(?:context|maximum number of tokens)|prompt is too long|input length.*exceed|request_too_large|\b413\b.*(?:too large|entity|payload)|payload too large/i,
    skipFastModel: false,
    rootCause: "当前对话上下文或请求体超出模型窗口上限。",
    suggestions: [
      "输入 `/compact` 立即无损压缩历史上下文后重试",
      "或输入 `/fork` / `/new` 开启更轻量的分支",
    ],
  },
  {
    category: "model_not_found",
    pattern: /model.*not found|does not exist|\b404\b.*model|unknown model|未知模型/i,
    skipFastModel: false,
    rootCause: "当前请求的模型 ID 在目标网关中不存在或已下线。",
    suggestions: [
      "输入 `/model` 查看网关实时可用模型列表并重新选择",
    ],
  },
  {
    category: "config",
    pattern: /forkagent\.yml|provider\.yml|yaml|尚未配置|配置.*失败/i,
    skipFastModel: false,
    rootCause: "配置文件解析异常或缺少必要配置项。",
    suggestions: [
      "运行 `/doctor` 定位缺失或格式错误的配置项",
      "运行 `/init` 重新生成标准配置",
    ],
  },
];

export function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

function extractCompactStack(err: unknown): string {
  if (!(err instanceof Error) || !err.stack) return "";
  return err.stack
    .split(/\r?\n/)
    .slice(0, 6)
    .join("\n")
    .slice(0, 600);
}

/**
 * 纯函数 0ms 本地规则快诊（供同步路径及小脑不可用/降级时兜底）
 */
export function classifyErrorByRules(err: unknown): {
  diagnosis: ErrorDiagnosis;
  skipFastModel: boolean;
} {
  const rawMessage = extractErrorMessage(err);
  for (const rule of RULE_DIAGNOSIS_TABLE) {
    if (rule.pattern.test(rawMessage)) {
      return {
        skipFastModel: rule.skipFastModel,
        diagnosis: {
          category: rule.category,
          rootCause: rule.rootCause,
          suggestions: rule.suggestions,
          analyzedBy: "rule",
          recoverable: true,
          rawMessage,
        },
      };
    }
  }
  return {
    skipFastModel: false,
    diagnosis: {
      category: "runtime",
      rootCause: rawMessage.slice(0, 180) || "发生未预期运行时异常",
      suggestions: [
        "会话保持运行未退出，可直接调整输入后重试",
        "输入 `/doctor` 检查环境或 `/undo` 回滚最近变更",
      ],
      analyzedBy: "rule",
      recoverable: true,
      rawMessage,
    },
  };
}

export interface AnalyzeErrorOptions {
  error: unknown;
  stage: ErrorStage;
  client?: LLMClient;
  fastModel?: string;
  llmConfigured?: boolean;
  activeModel?: string;
  pattern?: string;
  contextHint?: string;
  /** 小脑分析超时上限（默认 8000ms，超时自动降级本地规则） */
  timeoutMs?: number;
}

let isAnalyzingError = false;

const VALID_CATEGORIES = new Set<ErrorDiagnosisCategory>([
  "auth",
  "network",
  "rate_limit",
  "quota",
  "context_overflow",
  "model_not_found",
  "config",
  "tool_error",
  "runtime",
  "unknown",
]);

function parseFastModelDiagnosisJson(
  rawText: string,
  fallback: ErrorDiagnosis,
): ErrorDiagnosis | null {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as {
      category?: string;
      rootCause?: string;
      suggestions?: unknown;
    };
    const rootCause =
      typeof parsed.rootCause === "string" && parsed.rootCause.trim()
        ? parsed.rootCause.trim().slice(0, 220)
        : "";
    if (!rootCause) return null;
    const cat =
      typeof parsed.category === "string" &&
      VALID_CATEGORIES.has(parsed.category as ErrorDiagnosisCategory)
        ? (parsed.category as ErrorDiagnosisCategory)
        : fallback.category;
    const suggestions = Array.isArray(parsed.suggestions)
      ? parsed.suggestions
          .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
          .map((s) => s.trim().slice(0, 160))
          .slice(0, 3)
      : fallback.suggestions;
    return {
      category: cat,
      rootCause,
      suggestions: suggestions.length > 0 ? suggestions : fallback.suggestions,
      analyzedBy: "fast-model",
      recoverable: true,
      rawMessage: fallback.rawMessage,
    };
  } catch {
    return null;
  }
}

/**
 * 分级错误诊断（绝不抛异常、绝不触发二次雪崩）：
 * 1. 认证/余额/限流/网络类错误 -> 0ms 规则秒判，避免二次调用失败卡死；
 * 2. 其余运行时/工具/协议/配置/上下文异常 -> 自动由小脑（fastModel）快速分析根因与恢复建议；
 * 3. 小脑超时或异常 -> 自动静默降级为本地规则诊断。
 */
export async function analyzeErrorWithFastModel(
  options: AnalyzeErrorOptions,
): Promise<ErrorDiagnosis> {
  const { diagnosis: ruleDiag, skipFastModel } = classifyErrorByRules(
    options.error,
  );

  if (
    isAnalyzingError ||
    skipFastModel ||
    !options.client ||
    !options.fastModel ||
    options.llmConfigured === false ||
    isFastModelFatallyUnhealthy(options.client)
  ) {
    return ruleDiag;
  }

  isAnalyzingError = true;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);

  try {
    const stackSnippet = extractCompactStack(options.error);
    const prompt = [
      "你是 ForkAgent 的小脑故障诊断助手。系统在运行过程中捕获了异常（进程保持存活未退出），请用极简中文分析根因并给出 1~2 条可执行恢复建议。",
      "严格仅输出一个 JSON 对象，不要附加任何解释或 Markdown：",
      '{"category":"context_overflow|model_not_found|config|tool_error|runtime|unknown","rootCause":"一句话根因","suggestions":["可执行建议1","可执行建议2"]}',
      "",
      `发生阶段: ${options.stage}`,
      ...(options.activeModel ? [`当前模型: ${options.activeModel}`] : []),
      ...(options.pattern ? [`执行范式: ${options.pattern}`] : []),
      ...(options.contextHint ? [`附加场景: ${options.contextHint}`] : []),
      `错误信息: ${ruleDiag.rawMessage.slice(0, 500)}`,
      ...(stackSnippet ? [`堆栈节选:\n${stackSnippet}`] : []),
    ].join("\n");

    const res = await completeText({
      client: options.client,
      model: options.fastModel,
      prompt,
      temperature: 0.1,
      maxTokens: 320,
      signal: ac.signal,
    });

    const parsed = parseFastModelDiagnosisJson(res.text, ruleDiag);
    return parsed ?? ruleDiag;
  } catch {
    return ruleDiag;
  } finally {
    clearTimeout(timer);
    isAnalyzingError = false;
  }
}

/** 格式化错误根因诊断报告（纯文本，调用方可自行加颜色） */
export function formatErrorDiagnosisLines(diag: ErrorDiagnosis): string[] {
  const badge =
    diag.analyzedBy === "fast-model"
      ? "🧠 [小脑根因分析]"
      : "⚡ [快速根因诊断]";
  const lines = [
    `${badge} (${diag.category}) ${diag.rootCause}`,
    ...diag.suggestions.map((s, idx) => `   ${idx + 1}. ${s}`),
  ];
  return lines;
}
