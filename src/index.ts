#!/usr/bin/env bun
import {
  classifyErrorByRules,
  formatErrorDiagnosisLines,
} from "./agent/error-analyzer.ts";
import { parseArgs, printUsage } from "./cli/args.ts";
import { bootstrapRuntime, dispatchRunMode } from "./cli/bootstrap.ts";
import { dispatchEarlyCommand } from "./cli/entry-commands.ts";
import { loadTheme, NO_THEME_NAME, setActiveTheme } from "./cli/theme.ts";
import { loadConfig } from "./config.ts";
import { createLogger } from "./logger.ts";

const log = createLogger("cli");

async function main(): Promise<void> {
  const args = parseArgs(Bun.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  const config = loadConfig({
    model: args.model,
    fastModel: args.fastModel,
    reasoningEffort: args.reasoningEffort,
    prompt: args.promptProfile,
    theme: args.noTheme ? NO_THEME_NAME : args.theme,
    configPath: args.configPath,
  });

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
