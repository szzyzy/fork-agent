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

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { redactText, redactValueRecursive } from "./security/redactor.ts";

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
  /** 可选日志目录（CLI --log=<dir> 或 FORKAGENT_LOG_DIR，默认 .forkagent/logs）：按天建 YYYY-MM-DD 子目录并分流写入 */
  logDir?: string | null;
  /** 按天日志保留天数（默认 7 天，过期自动清理；也支持环境变量 FORKAGENT_LOG_RETENTION_DAYS） */
  retentionDays?: number;
  /** 可选文件落盘最低级别（启用 logDir 且未显式指定时默认 info，避免污染 stderr 的同时完整记录运行轨迹） */
  fileLevel?: LogLevel | null;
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
export const DEFAULT_LOG_RETENTION_DAYS = 7;
const DATE_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;

export function formatLocalDate(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function parseRetentionDays(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 365 ? n : DEFAULT_LOG_RETENTION_DAYS;
}

/**
 * 清理 logDir 下超过保留天数的 YYYY-MM-DD 日期日志目录（保留含今天在内的最近 retentionDays 天），
 * 绝不误删非日期命名的文件或目录。返回已删除的目录名列表。
 */
export function pruneExpiredLogDirs(
  logDir: string,
  retentionDays: number = DEFAULT_LOG_RETENTION_DAYS,
  now: Date = new Date(),
): string[] {
  if (!logDir || !existsSync(logDir)) return [];
  const keepDays = Math.max(1, Math.floor(retentionDays));
  const cutoffDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (keepDays - 1));
  const cutoffStr = formatLocalDate(cutoffDate);
  const removed: string[] = [];
  try {
    for (const entry of readdirSync(logDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !DATE_DIR_RE.test(entry.name)) continue;
      if (entry.name < cutoffStr) {
        rmSync(join(logDir, entry.name), { recursive: true, force: true });
        removed.push(entry.name);
      }
    }
  } catch {
    // 清理异常不影响主流程
  }
  return removed;
}

export function parseLogLevel(raw: string | undefined, fallback: LogLevel = "warn"): LogLevel {
  const norm = raw?.trim().toLowerCase();
  if (norm && norm in LEVEL_RANK) {
    return norm as LogLevel;
  }
  return fallback;
}

/**
 * 脱敏日志文本中的常见敏感密钥与凭据，防止日志落盘或终端回显泄露（统一复用 src/security/redactor.ts）
 */
export function redactLogText(text: string): string {
  return redactText(text, undefined, "angle");
}

function redactMeta(
  meta: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  return redactValueRecursive(meta, undefined, 0, new WeakSet<object>(), "angle") as Record<
    string,
    unknown
  >;
}

interface InternalLoggerState {
  level: LogLevel;
  filePath: string | null;
  logDir: string | null;
  retentionDays: number;
  lastPrunedKey: string | null;
  fileLevel: LogLevel | null;
  maxFileBytes: number;
  sink: LogSink | null;
  color: boolean | undefined;
  projectId: string | null;
  sessionId: string | null;
}

function resolveOptionalDir(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  return trimmed ? resolve(trimmed) : null;
}

function isSubagentScope(scope: string): boolean {
  return scope === "subagent" || scope.startsWith("subagent:");
}

const GENERIC_SUBAGENT_SUFFIXES = new Set(["loop", "runner", "plugin"]);

/**
 * 从 subagent 作用域提取独立日志文件名标识（如 "subagent:coder:sub_1:loop" -> "coder-sub_1"），
 * 仅对携带具体子代理名/运行 ID 的作用域生成独立文件 <logDir>/sub_<slug>.jsonl。
 */
export function extractSubagentLogSlug(scope: string): string | null {
  if (!scope.startsWith("subagent:")) return null;
  const parts = scope
    .slice("subagent:".length)
    .split(":")
    .map((p) => p.trim())
    .filter(Boolean);
  while (parts.length > 0 && GENERIC_SUBAGENT_SUFFIXES.has(parts[parts.length - 1]!.toLowerCase())) {
    parts.pop();
  }
  if (parts.length === 0) return null;
  const slug = parts
    .join("-")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return slug || null;
}

const state: InternalLoggerState = {
  level: parseLogLevel(process.env.FORKAGENT_LOG_LEVEL, "warn"),
  filePath: process.env.FORKAGENT_LOG_FILE?.trim() || null,
  logDir: resolveOptionalDir(process.env.FORKAGENT_LOG_DIR),
  retentionDays: parseRetentionDays(process.env.FORKAGENT_LOG_RETENTION_DAYS),
  lastPrunedKey: null,
  fileLevel: null,
  maxFileBytes: DEFAULT_MAX_FILE_BYTES,
  sink: null,
  color: undefined,
  projectId: process.env.FORKAGENT_PROJECT_ID?.trim() || null,
  sessionId: process.env.FORKAGENT_SESSION_ID?.trim() || null,
};

export function setLoggerContext(patch: {
  projectId?: string | null;
  sessionId?: string | null;
}): void {
  if (patch.projectId !== undefined) {
    state.projectId = patch.projectId?.trim() || null;
    if (state.projectId) process.env.FORKAGENT_PROJECT_ID = state.projectId;
    else delete process.env.FORKAGENT_PROJECT_ID;
  }
  if (patch.sessionId !== undefined) {
    state.sessionId = patch.sessionId?.trim() || null;
    if (state.sessionId) process.env.FORKAGENT_SESSION_ID = state.sessionId;
    else delete process.env.FORKAGENT_SESSION_ID;
  }
}

export function getLoggerContext(): { projectId: string | null; sessionId: string | null } {
  return { projectId: state.projectId, sessionId: state.sessionId };
}

function ensurePrunedForToday(dir: string, today: string): void {
  const key = `${dir}|${today}|${state.retentionDays}`;
  if (state.lastPrunedKey === key) return;
  state.lastPrunedKey = key;
  pruneExpiredLogDirs(dir, state.retentionDays);
}

export function configureLogger(cfg: LoggerConfig): void {
  if (cfg.level !== undefined) state.level = cfg.level;
  if (cfg.filePath !== undefined) state.filePath = cfg.filePath?.trim() || null;
  if (cfg.retentionDays !== undefined && Number.isInteger(cfg.retentionDays) && cfg.retentionDays >= 1) {
    state.retentionDays = cfg.retentionDays;
    state.lastPrunedKey = null;
  }
  if (cfg.logDir !== undefined) {
    state.logDir = resolveOptionalDir(cfg.logDir);
    state.lastPrunedKey = null;
    if (state.logDir) {
      const today = formatLocalDate();
      try {
        mkdirSync(join(state.logDir, today), { recursive: true });
      } catch {
        // 忽略目录预创建失败，后续落盘时仍会安全兜底
      }
      ensurePrunedForToday(state.logDir, today);
      process.env.FORKAGENT_LOG_DIR = state.logDir;
    } else {
      delete process.env.FORKAGENT_LOG_DIR;
    }
  }
  if (cfg.fileLevel !== undefined) state.fileLevel = cfg.fileLevel;
  if (cfg.maxFileBytes !== undefined && cfg.maxFileBytes >= 1024) {
    state.maxFileBytes = cfg.maxFileBytes;
  }
  if (cfg.sink !== undefined) state.sink = cfg.sink;
  if (cfg.color !== undefined) state.color = cfg.color;
}

export function getLoggerLevel(): LogLevel {
  return state.level;
}

export function getLoggerDir(): string | null {
  return state.logDir;
}

export function getDailyLogDir(baseDir: string | null = state.logDir, now: Date = new Date()): string | null {
  return baseDir ? join(baseDir, formatLocalDate(now)) : null;
}

export function getLoggerFilePath(): string | null {
  return state.filePath;
}

export function resetLoggerConfig(): void {
  state.level = parseLogLevel(process.env.FORKAGENT_LOG_LEVEL, "warn");
  state.filePath = process.env.FORKAGENT_LOG_FILE?.trim() || null;
  state.logDir = resolveOptionalDir(process.env.FORKAGENT_LOG_DIR);
  state.retentionDays = parseRetentionDays(process.env.FORKAGENT_LOG_RETENTION_DAYS);
  state.lastPrunedKey = null;
  state.fileLevel = null;
  state.maxFileBytes = DEFAULT_MAX_FILE_BYTES;
  state.sink = null;
  state.color = undefined;
  state.projectId = process.env.FORKAGENT_PROJECT_ID?.trim() || null;
  state.sessionId = process.env.FORKAGENT_SESSION_ID?.trim() || null;
}

function appendJsonlFile(targetPath: string, line: string): void {
  try {
    mkdirSync(dirname(targetPath), { recursive: true });
    if (existsSync(targetPath)) {
      const st = statSync(targetPath);
      if (st.size >= state.maxFileBytes) {
        renameSync(targetPath, `${targetPath}.1`);
      }
    }
    appendFileSync(targetPath, line, "utf-8");
  } catch {
    // 日志文件落盘异常绝不反向影响主业务流程
  }
}

function writeToFileSink(record: LogRecord): void {
  if (!state.filePath && !state.logDir) return;
  const line = `${JSON.stringify(record)}\n`;
  if (state.filePath) {
    appendJsonlFile(state.filePath, line);
  }
  if (state.logDir) {
    const today = formatLocalDate();
    ensurePrunedForToday(state.logDir, today);
    const dayDir = join(state.logDir, today);
    const inheritedSubScope = process.env.FORKAGENT_LOG_SCOPE?.trim();
    const effectiveScope =
      !isSubagentScope(record.scope) && inheritedSubScope && isSubagentScope(inheritedSubScope)
        ? inheritedSubScope
        : record.scope;
    const channel = isSubagentScope(effectiveScope) ? "subagent.jsonl" : "agent.jsonl";
    appendJsonlFile(join(dayDir, channel), line);
    const subSlug = extractSubagentLogSlug(effectiveScope);
    if (subSlug) {
      appendJsonlFile(join(dayDir, `sub_${subSlug}.jsonl`), line);
    }
    appendJsonlFile(join(dayDir, "forkagent.jsonl"), line);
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
    const shouldWriteStderr = LEVEL_RANK[level] >= LEVEL_RANK[state.level];
    const effectiveFileLevel: LogLevel =
      state.fileLevel ??
      (state.logDir
        ? LEVEL_RANK[state.level] < LEVEL_RANK.info
          ? state.level
          : "info"
        : state.level);
    const shouldWriteFile =
      Boolean(state.filePath || state.logDir) &&
      LEVEL_RANK[level] >= LEVEL_RANK[effectiveFileLevel];
    if (!shouldWriteStderr && !shouldWriteFile) return;

    const contextMeta: Record<string, unknown> = {};
    if (state.projectId) contextMeta.projectId = state.projectId;
    if (state.sessionId) contextMeta.sessionId = state.sessionId;
    const mergedMeta =
      meta || Object.keys(contextMeta).length > 0
        ? { ...contextMeta, ...(meta ?? {}) }
        : undefined;

    const record: LogRecord = {
      ts: new Date().toISOString(),
      level,
      scope: cleanScope,
      msg: redactLogText(msg),
      ...(mergedMeta ? { meta: redactMeta(mergedMeta) } : {}),
    };
    if (shouldWriteFile) {
      writeToFileSink(record);
    }
    if (!shouldWriteStderr) return;

    const formatted = formatStderrLine(record);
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
