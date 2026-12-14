#!/usr/bin/env bun
import { parseArgs, printUsage } from "./cli/args.ts";
import { bootstrapRuntime, dispatchRunMode } from "./cli/bootstrap.ts";
import { dispatchEarlyCommand } from "./cli/entry-commands.ts";
import { loadTheme, setActiveTheme } from "./cli/theme.ts";
import { loadConfig } from "./config.ts";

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
    theme: args.theme,
    configPath: args.configPath,
  });

  // 应用终端主题（支持内置 / ~/.forkagent/themes/ / 项目 themes/）
  try {
    setActiveTheme(loadTheme(config.cwd, config.themeName));
  } catch (err) {
    console.warn(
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
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
