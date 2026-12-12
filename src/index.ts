import { loadConfig } from "./config.ts";
import { OpenAICompatClient } from "./llm/openai-client.ts";
import { createBuiltinRegistry } from "./tools/builtin.ts";
import { runAgentTurn, startRepl } from "./cli/repl.ts";

interface CliArgs {
  printPrompt: string | null;
  model?: string;
  help: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const result: CliArgs = { printPrompt: null, help: false };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      result.help = true;
    } else if (arg === "-p" || arg === "--print") {
      result.printPrompt = argv[i + 1] ?? "";
      i++;
    } else if (arg === "-m" || arg === "--model") {
      result.model = argv[i + 1];
      i++;
    }
  }

  return result;
}

function printUsage(): void {
  console.log(`ForkAgent - 从零实现的 CLI Agent (Bun + TypeScript)

用法:
  bun run src/index.ts                   启动交互式 Agent REPL
  bun run src/index.ts -p "你的任务"      单次执行模式（Print Mode，完整支持工具调用）
  bun run src/index.ts -m <model>        临时覆盖模型名称
  bun run src/index.ts --help            显示帮助

环境变量（支持在项目根目录 .env 配置）:
  LLM_API_KEY   / OPENAI_API_KEY         API 密钥
  LLM_BASE_URL  / OPENAI_BASE_URL        兼容接口地址（默认 https://api.openai.com/v1）
  LLM_MODEL     / OPENAI_MODEL           模型名称（默认 gpt-4o-mini）
  LLM_MAX_STEPS                          单轮最大工具循环步数（默认 15）`);
}

async function main(): Promise<void> {
  const args = parseArgs(Bun.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  const config = loadConfig({ model: args.model });
  const client = new OpenAICompatClient({
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
  });
  const tools = createBuiltinRegistry();

  if (args.printPrompt !== null) {
    if (!args.printPrompt.trim()) {
      console.error("错误: -p / --print 需要提供提示词内容。");
      process.exit(1);
    }
    await runAgentTurn({
      client,
      model: config.model,
      messages: [
        { role: "system", content: config.systemPrompt },
        { role: "user", content: args.printPrompt },
      ],
      tools,
      cwd: config.cwd,
      maxSteps: config.maxSteps,
    });
    return;
  }

  await startRepl(client, config, tools);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
