import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  formatLocalDate,
  getDailyLogDir,
  getLoggerDir,
  type LogRecord,
} from "../../logger.ts";
import { formatStorageBytes, getGlobalDataPath } from "../../paths.ts";
import { ANSI } from "../turn-runner.ts";
import type { ParsedSlashInput, SlashCommandContext } from "./types.ts";

const DEFAULT_TAIL_LINES = 30;
const MAX_TAIL_LINES = 200;

const LEVEL_COLOR: Record<string, string> = {
  debug: ANSI.dim,
  info: ANSI.cyan,
  warn: ANSI.yellow,
  error: ANSI.red,
};

function resolveActiveLogRoot(): string {
  return getLoggerDir() || getGlobalDataPath("logs");
}

function listAvailableLogFiles(dayDir: string): string[] {
  if (!existsSync(dayDir)) return [];
  try {
    return readdirSync(dayDir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort();
  } catch {
    return [];
  }
}

function formatLogRecordLine(rawLine: string): string {
  try {
    const rec = JSON.parse(rawLine) as LogRecord;
    const time = rec.ts ? rec.ts.slice(11, 19) : "";
    const color = LEVEL_COLOR[rec.level] ?? "";
    const lvl = rec.level.toUpperCase().padEnd(5);
    const metaStr =
      rec.meta && Object.keys(rec.meta).length > 0
        ? ` ${ANSI.dim}${JSON.stringify(rec.meta).slice(0, 140)}${ANSI.reset}`
        : "";
    return `  ${ANSI.dim}${time}${ANSI.reset} ${color}${lvl}${ANSI.reset} ${ANSI.dim}[${rec.scope}]${ANSI.reset} ${rec.msg}${metaStr}`;
  } catch {
    return `  ${ANSI.dim}${rawLine.slice(0, 180)}${ANSI.reset}`;
  }
}

function resolveLogTargetFile(
  dayDir: string,
  target: string,
): { filePath: string; filterErrorsOnly: boolean } | null {
  const fixedMap: Record<string, { file: string; filterErrorsOnly: boolean }> = {
    today: { file: "forkagent.jsonl", filterErrorsOnly: false },
    all: { file: "forkagent.jsonl", filterErrorsOnly: false },
    errors: { file: "forkagent.jsonl", filterErrorsOnly: true },
    agent: { file: "agent.jsonl", filterErrorsOnly: false },
    sub: { file: "subagent.jsonl", filterErrorsOnly: false },
    subagent: { file: "subagent.jsonl", filterErrorsOnly: false },
  };
  const preset = fixedMap[target.toLowerCase()];
  if (preset) {
    return { filePath: join(dayDir, preset.file), filterErrorsOnly: preset.filterErrorsOnly };
  }

  const files = listAvailableLogFiles(dayDir);
  const exact = files.find((f) => f === target || f === `${target}.jsonl`);
  if (exact) return { filePath: join(dayDir, exact), filterErrorsOnly: false };

  const lower = target.toLowerCase();
  const prefix = files.find((f) => f.toLowerCase().startsWith(lower));
  if (prefix) return { filePath: join(dayDir, prefix), filterErrorsOnly: false };

  const contains = files.find((f) => f.toLowerCase().includes(lower));
  if (contains) return { filePath: join(dayDir, contains), filterErrorsOnly: false };

  return null;
}

function handleLogsList(logRoot: string, dayDir: string): boolean {
  const dates = existsSync(logRoot)
    ? readdirSync(logRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name))
        .map((d) => d.name)
        .sort()
        .reverse()
    : [];
  const todayFiles = listAvailableLogFiles(dayDir);

  console.log(`\n${ANSI.bold}日志目录${ANSI.reset} ${ANSI.dim}— ${logRoot}${ANSI.reset}`);
  console.log(`  可用日期 (${dates.length} 天): ${dates.length > 0 ? dates.join(" · ") : "(暂无)"}`);
  console.log(`  今日文件 (${formatLocalDate()}):`);
  if (todayFiles.length === 0) {
    console.log(`    ${ANSI.dim}(今日尚无日志写入)${ANSI.reset}`);
  } else {
    for (const f of todayFiles) {
      const size = (() => {
        try {
          return formatStorageBytes(statSync(join(dayDir, f)).size);
        } catch {
          return "0 B";
        }
      })();
      console.log(`    - ${ANSI.cyan}${f.padEnd(32)}${ANSI.reset} ${size}`);
    }
  }
  console.log(
    `${ANSI.dim}\n用法: /logs [today|errors|agent|sub|<文件名前缀>] [条数]${ANSI.reset}\n`,
  );
  return false;
}

export async function handleLogsSlashCommand(
  { cmd, arg }: ParsedSlashInput,
  _ctx: SlashCommandContext,
): Promise<boolean | null> {
  if (cmd !== "/logs") return null;

  const logRoot = resolveActiveLogRoot();
  const dayDir = getDailyLogDir(logRoot) ?? join(logRoot, formatLocalDate());
  const parts = arg.trim() ? arg.trim().split(/\s+/) : [];
  const first = parts[0] ?? "today";

  if (first === "list") {
    return handleLogsList(logRoot, dayDir);
  }

  let target = first;
  let limit = DEFAULT_TAIL_LINES;
  if (/^\d+$/.test(first)) {
    target = "today";
    limit = Math.min(MAX_TAIL_LINES, Math.max(1, Number(first)));
  } else if (parts[1] && /^\d+$/.test(parts[1])) {
    limit = Math.min(MAX_TAIL_LINES, Math.max(1, Number(parts[1])));
  }

  const resolved = resolveLogTargetFile(dayDir, target);
  if (!resolved || !existsSync(resolved.filePath)) {
    console.log(
      `${ANSI.yellow}⚠ 未找到匹配日志 "${target}"（目录: ${dayDir}）。可执行 /logs list 查看今日日志文件。${ANSI.reset}\n`,
    );
    return false;
  }

  const rawLines = readFileSync(resolved.filePath, "utf-8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const filtered = resolved.filterErrorsOnly
    ? rawLines.filter((l) => {
        try {
          const rec = JSON.parse(l) as LogRecord;
          return rec.level === "warn" || rec.level === "error";
        } catch {
          return false;
        }
      })
    : rawLines;
  const shown = filtered.slice(-limit);

  console.log(
    `\n${ANSI.bold}日志查看 (${target}${resolved.filterErrorsOnly ? " · warn/error" : ""} · 最近 ${shown.length}/${filtered.length} 条)${ANSI.reset} ${ANSI.dim}— ${resolved.filePath}${ANSI.reset}`,
  );
  if (shown.length === 0) {
    console.log(`  ${ANSI.dim}(无匹配日志记录)${ANSI.reset}`);
  } else {
    for (const line of shown) {
      console.log(formatLogRecordLine(line));
    }
  }
  console.log("");
  return false;
}
