import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/cli/args.ts";
import {
  configureLogger,
  createLogger,
  formatLocalDate,
  getDailyLogDir,
  getLoggerDir,
  getLoggerLevel,
  parseLogLevel,
  pruneExpiredLogDirs,
  redactLogText,
  resetLoggerConfig,
  setLoggerContext,
  type LogRecord,
} from "../src/logger.ts";

const tempDirs: string[] = [];

beforeEach(() => {
  delete process.env.FORKAGENT_LOG_DIR;
  delete process.env.FORKAGENT_PROJECT_ID;
  delete process.env.FORKAGENT_SESSION_ID;
  delete process.env.FORKAGENT_LOG_SCOPE;
  resetLoggerConfig();
});

afterEach(() => {
  delete process.env.FORKAGENT_LOG_DIR;
  delete process.env.FORKAGENT_PROJECT_ID;
  delete process.env.FORKAGENT_SESSION_ID;
  delete process.env.FORKAGENT_LOG_SCOPE;
  resetLoggerConfig();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("统一零依赖日志内核 (src/logger.ts)", () => {
  test("级别过滤与 child 作用域前缀按表驱动生效", () => {
    expect(parseLogLevel("DEBUG")).toBe("debug");
    expect(parseLogLevel("invalid", "warn")).toBe("warn");

    const records: LogRecord[] = [];
    const lines: string[] = [];
    configureLogger({
      level: "info",
      color: false,
      sink: (rec, formatted) => {
        records.push(rec);
        lines.push(formatted);
      },
    });
    expect(getLoggerLevel()).toBe("info");

    const log = createLogger("mcp").child("stdio");
    log.debug("should be dropped");
    log.info("connected", { tools: 3 });
    log.warn("slow response");
    log.error("crashed");

    expect(records.map((r) => r.level)).toEqual(["info", "warn", "error"]);
    expect(records[0]?.scope).toBe("mcp:stdio");
    expect(lines[0]).toBe('[INFO][mcp:stdio] connected {"tools":3}');

    configureLogger({ level: "silent" });
    log.error("must not emit when silent");
    expect(records).toHaveLength(3);
  });

  test("自动脱敏消息正文与结构化 meta 中的密钥/凭据", () => {
    const captured: LogRecord[] = [];
    configureLogger({
      level: "debug",
      color: false,
      sink: (rec) => captured.push(rec),
    });

    const log = createLogger("auth");
    log.error(
      "fail with sk-1234567890abcdef123456 and AIzaSyDummyGoogleKey1234567890abcd at https://u:p4ss@git.example.com",
      { apiKey: "secret-key", token: "tok-123", url: "https://a:b@host.local" },
    );

    expect(captured).toHaveLength(1);
    const rec = captured[0]!;
    expect(rec.msg).not.toContain("sk-123456");
    expect(rec.msg).not.toContain("AIzaSyDummy");
    expect(rec.msg).not.toContain("p4ss");
    expect(rec.msg).toContain("<REDACTED_KEY>");
    expect(rec.msg).toContain("<REDACTED_GOOGLE_KEY>");
    expect(rec.msg).toContain("https://<REDACTED_CRED>@git.example.com");
    expect(rec.meta?.apiKey).toBe("<REDACTED>");
    expect(rec.meta?.token).toBe("<REDACTED>");
    expect(rec.meta?.url).toBe("https://<REDACTED_CRED>@host.local");
    expect(redactLogText("Bearer abcdefghijklmnop12345")).toBe("Bearer <REDACTED_TOKEN>");
  });

  test("支持 JSONL 文件落盘与超阈值自动轮转 (.1)", () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-logger-"));
    tempDirs.push(dir);
    const logFile = join(dir, "logs", "forkagent.jsonl");

    configureLogger({
      level: "info",
      filePath: logFile,
      maxFileBytes: 1024,
      sink: () => {},
    });

    const log = createLogger("rotate");
    for (let i = 0; i < 20; i++) {
      log.info(`entry-${i}-${"x".repeat(80)}`);
    }

    expect(existsSync(logFile)).toBe(true);
    expect(existsSync(`${logFile}.1`)).toBe(true);
    const lastLines = readFileSync(logFile, "utf-8").trim().split("\n");
    const parsed = JSON.parse(lastLines[lastLines.length - 1]!) as LogRecord;
    expect(parsed.scope).toBe("rotate");
    expect(parsed.level).toBe("info");
  });

  test("CLI --log=<dir> / --log <dir> 解析与 logDir 自动分流 agent.jsonl / subagent.jsonl / forkagent.jsonl", () => {
    // 1. CLI 参数解析兼容 --flag=value 与空格分隔形式
    const a1 = parseArgs(["--log=./tmp-logs", "--log-level=debug", "--model=auto/glm-5.4"]);
    expect(a1.logDir).toBe("./tmp-logs");
    expect(a1.logLevel).toBe("debug");
    expect(a1.model).toBe("auto/glm-5.4");

    const a2 = parseArgs(["--log", "/var/tmp/fa-logs", "--log-level", "info"]);
    expect(a2.logDir).toBe("/var/tmp/fa-logs");
    expect(a2.logLevel).toBe("info");

    // 2. 配置 logDir：默认 stderr 保持 warn 不刷屏，但文件默认落盘 info 且自动分流
    const dir = mkdtempSync(join(tmpdir(), "forkagent-logdir-"));
    tempDirs.push(dir);
    const targetDir = join(dir, "run-logs");
    const stderrRecords: LogRecord[] = [];
    configureLogger({
      level: "warn",
      logDir: targetDir,
      sink: (rec) => stderrRecords.push(rec),
    });

    expect(getLoggerDir()).toBe(targetDir);
    expect(process.env.FORKAGENT_LOG_DIR).toBe(targetDir);
    const dayDir = getDailyLogDir(targetDir)!;
    expect(dayDir).toBe(join(targetDir, formatLocalDate()));
    expect(existsSync(dayDir)).toBe(true);

    const agentLog = createLogger("agent:loop");
    const coderLog = createLogger("subagent:coder:run_1");
    const coderLoopLog = createLogger("subagent:coder:run_1:loop");
    const reviewerLog = createLogger("subagent:reviewer:run_2");
    agentLog.info("turn_start", { model: "auto/glm-5.4", maxSteps: 50 });
    coderLog.info("subagent_start", { runId: "run_1", agent: "coder" });
    coderLoopLog.info("step_tools", { step: 1, tools: ["write"] });
    reviewerLog.warn("subagent_done", { runId: "run_2", ok: false });

    // stderr 仅收到 warn，未刷出 info
    expect(stderrRecords.map((r) => r.msg)).toEqual(["subagent_done"]);

    const agentLines = readFileSync(join(dayDir, "agent.jsonl"), "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as LogRecord);
    const subLines = readFileSync(join(dayDir, "subagent.jsonl"), "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as LogRecord);
    const coderLines = readFileSync(join(dayDir, "sub_coder-run_1.jsonl"), "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as LogRecord);
    const reviewerLines = readFileSync(join(dayDir, "sub_reviewer-run_2.jsonl"), "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as LogRecord);
    const allLines = readFileSync(join(dayDir, "forkagent.jsonl"), "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as LogRecord);

    expect(agentLines.map((r) => r.msg)).toEqual(["turn_start"]);
    expect(subLines.map((r) => r.msg)).toEqual(["subagent_start", "step_tools", "subagent_done"]);
    expect(coderLines.map((r) => r.msg)).toEqual(["subagent_start", "step_tools"]);
    expect(reviewerLines.map((r) => r.msg)).toEqual(["subagent_done"]);
    expect(allLines.map((r) => r.msg)).toEqual(["turn_start", "subagent_start", "step_tools", "subagent_done"]);
  });

  test("按天保留 7 天并自动清理过期日期目录，不误删非日期目录", () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-logprune-"));
    tempDirs.push(dir);
    const now = new Date(2026, 11, 18, 9, 30, 0); // 2026-12-18
    for (const name of ["2026-12-09", "2026-12-11", "2026-12-12", "2026-12-18", "keep-custom"]) {
      mkdirSync(join(dir, name), { recursive: true });
    }

    const removed = pruneExpiredLogDirs(dir, 7, now);
    expect(removed.sort()).toEqual(["2026-12-09", "2026-12-11"]);
    expect(existsSync(join(dir, "2026-12-09"))).toBe(false);
    expect(existsSync(join(dir, "2026-12-11"))).toBe(false);
    expect(existsSync(join(dir, "2026-12-12"))).toBe(true);
    expect(existsSync(join(dir, "2026-12-18"))).toBe(true);
    expect(existsSync(join(dir, "keep-custom"))).toBe(true);
  });

  test("日志上下文自动注入 projectId / sessionId，且透传 FORKAGENT_LOG_SCOPE 归档至 sub_<agent>-<runId>.jsonl", () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-logctx-"));
    tempDirs.push(dir);
    configureLogger({ level: "warn", logDir: dir, sink: () => {} });
    setLoggerContext({ projectId: "ForkAgent-12345678", sessionId: "sess-abc" });

    // 模拟嵌套 CLI 子进程通过 FORKAGENT_LOG_SCOPE 继承子代理归档文件
    process.env.FORKAGENT_LOG_SCOPE = "subagent:codex:r9";
    const childCliLog = createLogger("cli");
    childCliLog.info("child_started", { step: 1 });

    const dayDir = getDailyLogDir(dir)!;
    const subFile = join(dayDir, "sub_codex-r9.jsonl");
    expect(existsSync(subFile)).toBe(true);
    const rec = JSON.parse(readFileSync(subFile, "utf-8").trim()) as LogRecord;
    expect(rec.meta?.projectId).toBe("ForkAgent-12345678");
    expect(rec.meta?.sessionId).toBe("sess-abc");
    expect(rec.meta?.step).toBe(1);
  });
});
