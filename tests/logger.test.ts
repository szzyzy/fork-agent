import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configureLogger,
  createLogger,
  getLoggerLevel,
  parseLogLevel,
  redactLogText,
  resetLoggerConfig,
  type LogRecord,
} from "../src/logger.ts";

const tempDirs: string[] = [];

afterEach(() => {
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
});
