import { createLogger } from "../logger.ts";
import type { ToolResult } from "../tools/types.ts";
import { classifyErrorByRules, extractErrorMessage } from "./error-analyzer.ts";

const log = createLogger("tool-retry");

export type ToolRetryErrorClass =
  | "rate_limit"
  | "timeout"
  | "connection_reset"
  | "server_error"
  | "process_crashed"
  | "auth"
  | "not_found"
  | "unknown";

export interface ToolRetryEvent {
  type: "tool_retry";
  toolName: string;
  attempt: number;
  maxRetries: number;
  errorClass: ToolRetryErrorClass;
  delayMs: number;
  reconnected: boolean;
  reason: string;
}

interface RetryPolicySpec {
  retryable: boolean;
  maxRetries: number;
  baseDelayMs: number;
  reconnectBeforeRetry?: boolean;
  summaryPrefix: string;
}

/** 表驱动工具层传输异常重试策略（零 if/else 链） */
export const TOOL_RETRY_POLICY: Record<ToolRetryErrorClass, RetryPolicySpec> = {
  rate_limit: {
    retryable: true,
    maxRetries: 3,
    baseDelayMs: 500,
    summaryPrefix: "下游触发限流 (429)",
  },
  timeout: {
    retryable: true,
    maxRetries: 2,
    baseDelayMs: 400,
    summaryPrefix: "工具调用超时",
  },
  connection_reset: {
    retryable: true,
    maxRetries: 2,
    baseDelayMs: 300,
    summaryPrefix: "传输连接被重置",
  },
  server_error: {
    retryable: true,
    maxRetries: 3,
    baseDelayMs: 400,
    summaryPrefix: "下游服务端瞬态错误 (5xx)",
  },
  process_crashed: {
    retryable: true,
    maxRetries: 1,
    baseDelayMs: 250,
    reconnectBeforeRetry: true,
    summaryPrefix: "MCP 子进程异常退出",
  },
  auth: {
    retryable: false,
    maxRetries: 0,
    baseDelayMs: 0,
    summaryPrefix: "鉴权失败 (不可重试)",
  },
  not_found: {
    retryable: false,
    maxRetries: 0,
    baseDelayMs: 0,
    summaryPrefix: "目标资源/工具不存在 (不可重试)",
  },
  unknown: {
    retryable: false,
    maxRetries: 0,
    baseDelayMs: 0,
    summaryPrefix: "工具执行失败",
  },
};

const TRANSPORT_SUB_RULES: Array<{
  errorClass: ToolRetryErrorClass;
  pattern: RegExp;
}> = [
  {
    errorClass: "process_crashed",
    pattern: /EPIPE|broken pipe|process.*(?:crash|exit|closed)|stdio.*closed|子进程.*退出|进程崩溃/i,
  },
  {
    errorClass: "timeout",
    pattern: /ETIMEDOUT|ESOCKETTIMEDOUT|timed?\s*out|deadline exceeded|超时/i,
  },
  {
    errorClass: "connection_reset",
    pattern: /ECONNRESET|ECONNREFUSED|socket hang up|connection closed|network error|fetch failed/i,
  },
  {
    errorClass: "server_error",
    pattern: /\b(500|502|503|504)\b|service unavailable|bad gateway|internal server error|gateway timeout/i,
  },
  {
    errorClass: "not_found",
    pattern: /\b404\b|ENOENT|not found|unknown tool|does not exist|不存在/i,
  },
];

/**
 * 复用 `error-analyzer.ts` 的 `classifyErrorByRules` 分类结果，再细化工具传输层错误类别
 */
export function classifyToolTransportError(errOrText: unknown): ToolRetryErrorClass {
  const raw = extractErrorMessage(errOrText);
  const { diagnosis } = classifyErrorByRules(raw);
  if (diagnosis.category === "rate_limit") return "rate_limit";
  if (diagnosis.category === "auth") return "auth";
  if (diagnosis.category === "model_not_found") return "not_found";

  for (const rule of TRANSPORT_SUB_RULES) {
    if (rule.pattern.test(raw)) return rule.errorClass;
  }
  if (diagnosis.category === "network") return "connection_reset";
  return "unknown";
}

/** 解析文本/错误信息中的 `Retry-After` 秒数或毫秒提示 */
export function parseRetryAfterMs(text: string): number | null {
  const m = text.match(/retry[-_\s]?after\s*[:=]\s*(\d+(?:\.\d+)?)\s*(ms|s)?/i);
  if (!m?.[1]) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val < 0) return null;
  const unit = (m[2] ?? "s").toLowerCase();
  return Math.min(30_000, Math.round(unit === "ms" ? val : val * 1000));
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface ExecuteToolWithRetryOptions {
  toolName: string;
  run: () => Promise<ToolResult>;
  /** MCP stdio 进程崩溃时的重连回调（例如调用 `client.listTools()` 触发重连） */
  onReconnect?: () => Promise<void>;
  /** 重试事件回调（供 UI / AgentEvent 观测） */
  onRetry?: (event: ToolRetryEvent) => void;
  signal?: AbortSignal;
  /** 可选覆盖基础退避时长（毫秒，便于测试或自定义调优） */
  baseDelayMs?: number;
  /** 可选覆盖最大重试次数 */
  maxRetries?: number;
}

/**
 * 工具层传输异常分类重试包装器（Harness 层确定性重试）：
 * - 可恢复类（429 / 5xx / timeout / connection_reset / process_crashed）按指数退避自动重试并尊重 Retry-After；
 * - 进程崩溃类先触发 `onReconnect` 重连一次再重试；
 * - 不可恢复类（auth / not_found / unknown）不重试，直接返回精简错误摘要。
 */
export async function executeToolWithRetry(
  options: ExecuteToolWithRetryOptions,
): Promise<ToolResult> {
  let attempt = 0;

  while (true) {
    let result: ToolResult;
    try {
      result = await options.run();
    } catch (err) {
      result = { output: extractErrorMessage(err), isError: true };
    }

    if (!result.isError || options.signal?.aborted) {
      return result;
    }

    const errorClass = classifyToolTransportError(result.output);
    const policy = TOOL_RETRY_POLICY[errorClass];
    const maxRetries =
      options.maxRetries !== undefined
        ? Math.min(options.maxRetries, policy.retryable ? options.maxRetries : 0)
        : policy.maxRetries;

    if (!policy.retryable || attempt >= maxRetries) {
      const compact = result.output.replace(/\s+/g, " ").trim().slice(0, 320);
      return {
        isError: true,
        output: attempt > 0
          ? `[${policy.summaryPrefix} · 已重试 ${attempt} 次仍失败] ${compact}`
          : `[${policy.summaryPrefix}] ${compact}`,
      };
    }

    attempt++;
    const retryAfter = parseRetryAfterMs(result.output);
    const baseDelay = options.baseDelayMs ?? policy.baseDelayMs;
    const backoffMs = Math.min(10_000, baseDelay * Math.pow(2, attempt - 1));
    const delayMs = retryAfter !== null && options.baseDelayMs === undefined
      ? retryAfter
      : backoffMs;

    let reconnected = false;
    if (policy.reconnectBeforeRetry && options.onReconnect) {
      try {
        await options.onReconnect();
        reconnected = true;
      } catch (reconnErr) {
        log.warn("MCP 重连尝试失败", {
          tool: options.toolName,
          error: extractErrorMessage(reconnErr),
        });
      }
    }

    const event: ToolRetryEvent = {
      type: "tool_retry",
      toolName: options.toolName,
      attempt,
      maxRetries,
      errorClass,
      delayMs,
      reconnected,
      reason: result.output.slice(0, 160),
    };
    log.warn("工具层传输异常自动重试", { ...event });
    options.onRetry?.(event);

    await sleepAbortable(delayMs, options.signal);
    if (options.signal?.aborted) {
      return { output: "[已中止] 重试等待期间被用户中断", isError: true };
    }
  }
}
