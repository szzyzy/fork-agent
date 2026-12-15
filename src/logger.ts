/**
 * 零第三方依赖统一结构化日志内核（src/logger.ts）
 *
 * 设计原则：
 * 1. 严格协议安全：所有诊断日志一律写往 stderr（绝不写 stdout），杜绝污染 --rpc (JSON-RPC) 与 -o json 输出流；
 * 2. 级别可控：支持 debug / info / warn / error / silent（通过 FORKAGENT_LOG_LEVEL 或 configureLogger 动态配置）；
 * 3. 自动脱敏：输出到终端或 JSONL 日志文件前自动剥离 API Key / Token / URL 凭据 / 私钥；
 * 4. 模块作用域：createLogger("hook") / log.child("sub") 统一带 [LEVEL][scope] 前缀，支持可选 JSONL 文件落盘与大小轮转；
 * 5. 零向上依赖：位于 src/ 根层，供 llm/、tools/、session/、snapshot/、agent/、plugin/、cli/、rpc/ 无环复用。
 */

import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

export interface LogRecord {
  ts: string;
  level: Exclude<LogLevel, "silent">;
  scope: string;
  msg: string;
  meta?: Record<string, unknown>;
}

export type LogSink = (record: LogRecord, formatted: string) => void;

export interface LoggerConfig {
  level?: LogLevel;
  /** 可选 JSONL 文件落盘路径（也支持环境变量 FORKAGENT_LOG_FILE） */
  filePath?: string | null;
  /** 单日志文件最大字节数，超过后自动轮转为 .1（默认 5MB） */
  maxFileBytes?: number;
  /** 可选自定义输出槽（单测或自定义 UI/RPC 转发使用；null 恢复默认 stderr） */
  sink?: LogSink | null;
  /** 是否允许终端彩色输出（默认按 stderr.isTTY 自动判定） */
  color?: boolean;
}

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 50,
};

const LEVEL_TAG: Record<Exclude<LogLevel, "silent">, string> = {
  debug: "DEBUG",
  info: "INFO",
  warn: "WARN",
  error: "ERROR",
};

const LEVEL_COLOR: Record<Exclude<LogLevel, "silent">, string> = {
  debug: "\x1b[90m",
  info: "\x1b[36m",
  warn: "\x1b[33m",
  error: "\x1b[31m",
};

const ANSI_RESET = "\x1b[0m";
const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;

export function parseLogLevel(raw: string | undefined, fallback: LogLevel = "warn"): LogLevel {
  const norm = raw?.trim().toLowerCase();
  if (norm && norm in LEVEL_RANK) {
    return norm as LogLevel;
  }
  return fallback;
}

/**
 * 脱敏日志文本中的常见敏感密钥与凭据，防止日志落盘或终端回显泄露
 */
export function redactLogText(text: string): string {
  return text
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "<REDACTED_PRIVATE_KEY>",
    )
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, "<REDACTED_KEY>")
    .replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, "<REDACTED_GOOGLE_KEY>")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "<REDACTED_TOKEN>")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "<REDACTED_TOKEN>")
    .replace(/\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi, "Bearer <REDACTED_TOKEN>")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "<REDACTED_AWS_KEY>")
    .replace(/(https?:\/\/)([^/\s:@"'`]+):([^/\s@"'`]+)@/gi, "$1<REDACTED_CRED>@");
}

function redactMeta(
  meta: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (/(api[_-]?key|token|secret|password|authorization)/i.test(k)) {
      out[k] = "<REDACTED>";
      continue;
    }
    out[k] = typeof v === "string" ? redactLogText(v) : v;
  }
  return out;
}

interface InternalLoggerState {
  level: LogLevel;
  filePath: string | null;
  maxFileBytes: number;
  sink: LogSink | null;
  color: boolean | undefined;
}

const state: InternalLoggerState = {
  level: parseLogLevel(process.env.FORKAGENT_LOG_LEVEL, "warn"),
  filePath: process.env.FORKAGENT_LOG_FILE?.trim() || null,
  maxFileBytes: DEFAULT_MAX_FILE_BYTES,
  sink: null,
  color: undefined,
};

export function configureLogger(cfg: LoggerConfig): void {
  if (cfg.level !== undefined) state.level = cfg.level;
  if (cfg.filePath !== undefined) state.filePath = cfg.filePath?.trim() || null;
  if (cfg.maxFileBytes !== undefined && cfg.maxFileBytes >= 1024) {
    state.maxFileBytes = cfg.maxFileBytes;
  }
  if (cfg.sink !== undefined) state.sink = cfg.sink;
  if (cfg.color !== undefined) state.color = cfg.color;
}

export function getLoggerLevel(): LogLevel {
  return state.level;
}

export function resetLoggerConfig(): void {
  state.level = parseLogLevel(process.env.FORKAGENT_LOG_LEVEL, "warn");
  state.filePath = process.env.FORKAGENT_LOG_FILE?.trim() || null;
  state.maxFileBytes = DEFAULT_MAX_FILE_BYTES;
  state.sink = null;
  state.color = undefined;
}

function writeToFileSink(record: LogRecord): void {
  if (!state.filePath) return;
  try {
    mkdirSync(dirname(state.filePath), { recursive: true });
    if (existsSync(state.filePath)) {
      const st = statSync(state.filePath);
      if (st.size >= state.maxFileBytes) {
        renameSync(state.filePath, `${state.filePath}.1`);
      }
    }
    appendFileSync(state.filePath, `${JSON.stringify(record)}\n`, "utf-8");
  } catch {
    // 日志文件落盘异常绝不反向影响主业务流程
  }
}

function formatStderrLine(record: LogRecord): string {
  const useColor = state.color ?? Boolean(process.stderr?.isTTY);
  const tag = `[${LEVEL_TAG[record.level]}][${record.scope}]`;
  const coloredTag = useColor ? `${LEVEL_COLOR[record.level]}${tag}${ANSI_RESET}` : tag;
  const metaSuffix =
    record.meta && Object.keys(record.meta).length > 0
      ? ` ${JSON.stringify(record.meta)}`
      : "";
  return `${coloredTag} ${record.msg}${metaSuffix}`;
}

export interface Logger {
  readonly scope: string;
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
  child(subScope: string): Logger;
}

export function createLogger(scope: string): Logger {
  const cleanScope = scope.trim() || "app";

  const emit = (
    level: Exclude<LogLevel, "silent">,
    msg: string,
    meta?: Record<string, unknown>,
  ): void => {
    if (LEVEL_RANK[level] < LEVEL_RANK[state.level]) return;
    const record: LogRecord = {
      ts: new Date().toISOString(),
      level,
      scope: cleanScope,
      msg: redactLogText(msg),
      ...(meta ? { meta: redactMeta(meta) } : {}),
    };
    const formatted = formatStderrLine(record);
    writeToFileSink(record);

    if (state.sink) {
      try {
        state.sink(record, formatted);
      } catch {
        // 忽略自定义槽异常
      }
      return;
    }

    try {
      process.stderr.write(`${formatted}\n`);
    } catch {
      // 忽略管道已关闭异常
    }
  };

  return {
    scope: cleanScope,
    debug: (msg, meta) => emit("debug", msg, meta),
    info: (msg, meta) => emit("info", msg, meta),
    warn: (msg, meta) => emit("warn", msg, meta),
    error: (msg, meta) => emit("error", msg, meta),
    child: (subScope) => createLogger(`${cleanScope}:${subScope.trim()}`),
  };
}

export const logger = createLogger("forkagent");
