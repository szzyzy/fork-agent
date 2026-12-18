#!/usr/bin/env bun
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { getGlobalDataPath, getProjectKey, recordProjectMeta } from "./paths.ts";
import {
  classifyErrorByRules,
  formatErrorDiagnosisLines,
} from "./agent/error-analyzer.ts";
import { parseArgs, printUsage } from "./cli/args.ts";
import { bootstrapRuntime, dispatchRunMode } from "./cli/bootstrap.ts";
import { dispatchEarlyCommand } from "./cli/entry-commands.ts";
import { loadTheme, NO_THEME_NAME, setActiveTheme } from "./cli/theme.ts";
import { loadConfig } from "./config.ts";
import { configureLogger, createLogger, getDailyLogDir, getLoggerDir, setLoggerContext } from "./logger.ts";

const log = createLogger("cli");

async function main(): Promise<void> {
  const args = parseArgs(Bun.argv.slice(2));
  if (args.logDir || args.logLevel) {
    configureLogger({
      ...(args.logDir ? { logDir: resolve(args.logDir) } : {}),
      ...(args.logLevel ? { level: args.logLevel, fileLevel: args.logLevel } : {}),
    });
  }
  if (args.help) {
    printUsage();
    return;
  }

  let resolvedCwd: string | undefined;
  if (args.cwd) {
    resolvedCwd = resolve(args.cwd);
    let isDir = false;
    try {
      isDir = statSync(resolvedCwd).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      throw new Error(`指定的工作区目录不存在或不是目录: ${resolvedCwd}`);
    }
  }

  const config = loadConfig({
    cwd: resolvedCwd,
    model: args.model,
    fastModel: args.fastModel,
    reasoningEffort: args.reasoningEffort,
    prompt: args.promptProfile,
    theme: args.noTheme ? NO_THEME_NAME : args.theme,
    configPath: args.configPath,
  });
  if (args.sandbox) {
    config.shellSandbox.backend = args.sandbox;
  }
  if (args.sandboxNoNetwork) {
    config.shellSandbox.network = false;
  }

  // 默认按天落盘至 ~/.forkagent/logs/YYYY-MM-DD/ 并自动清理 7 天前过期日志
  if (!getLoggerDir()) {
    configureLogger({ logDir: getGlobalDataPath("logs") });
  }
  setLoggerContext({ projectId: getProjectKey(config.cwd) });
  recordProjectMeta(config.cwd);

  if (getLoggerDir()) {
    log.info("cli_start", {
      pid: process.pid,
      cwd: config.cwd,
      model: config.model,
      logDir: getDailyLogDir(),
      mode: args.rpcMode ? "rpc" : args.serveMode ? "serve" : args.printPrompt !== null ? "print" : args.goalPrompt !== null ? "goal" : "repl",
    });
  }

  // 应用终端主题（支持内置 / ~/.forkagent/themes/ / 项目 themes/）
  try {
    setActiveTheme(loadTheme(config.cwd, config.themeName));
  } catch (err) {
    log.warn(
      `[主题警告] ${err instanceof Error ? err.message : String(err)}，已回退默认主题。`,
    );
  }

  // 1. 轻量只读/工具命令（--version / --init / --upgrade / --doc / --sessions / --models 等）
  if (await dispatchEarlyCommand(args, config)) {
    return;
  }

  // 2. 完整运行时装配并按运行模式分发（--rpc / --serve / -p / 交互式 REPL）
  const runtime = await bootstrapRuntime(config);
  await dispatchRunMode(args, runtime);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  log.error(`[启动异常] ${msg}`);
  const { diagnosis } = classifyErrorByRules(err);
  for (const line of formatErrorDiagnosisLines(diagnosis)) {
    log.error(line);
  }
  process.exitCode = 1;
});
