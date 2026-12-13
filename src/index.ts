import { loadConfig } from "./config.ts";
import { OpenAICompatClient } from "./llm/openai-client.ts";
import { createBuiltinRegistry } from "./tools/builtin.ts";
import { runAgentTurn, startRepl } from "./cli/repl.ts";

interface CliArgs {
  printPrompt: string | null;
  model?: string;
  fastModel?: string;
  configPath?: string;
  listModels: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const result: CliArgs = { printPrompt: null, listModels: false, help: false };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      result.help = true;
    } else if (arg === "--models") {
      result.listModels = true;
    } else if (arg === "-p" || arg === "--print") {
      result.printPrompt = argv[i + 1] ?? "";
      i++;
    } else if (arg === "-m" || arg === "--model") {
      result.model = argv[i + 1];
      i++;
    } else if (arg === "--fast-model") {
      result.fastModel = argv[i + 1];
      i++;
    } else if (arg === "-c" || arg === "--config") {
      result.configPath = argv[i + 1];
      i++;
    }
  }

  return result;
}

function printUsage(): void {
  console.log(`ForkAgent - 从零实现的 CLI Agent (Bun + TypeScript)

用法:
  bun run src/index.ts                   启动交互式 Agent REPL（读取 forkagent.yml）
  bun run src/index.ts -p "你的任务"      单次执行模式（Print Mode，完整支持工具调用）
  bun run src/index.ts -c <path>         指定自定义 YAML 配置文件路径
  bun run src/index.ts -m <model>        临时覆盖大脑模型（如 auto/glm-5.4）
  bun run src/index.ts --fast-model <m>  临时覆盖小脑模型（如 auto/deepseek-v4.1-flash）
  bun run src/index.ts --models          列出 Magpie / 网关当前可用模型
  bun run src/index.ts --help            显示帮助

配置文件（零依赖手写 YAML 解析器，优先级：CLI > 环境变量 > forkagent.local.yml > forkagent.yml）:
  forkagent.yml                          项目主配置（默认直连本地 Magpie :3425）
  forkagent.local.yml                    本机私人覆盖配置（已被 .gitignore 忽略）`);
}

async function main(): Promise<void> {
  const args = parseArgs(Bun.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  const config = loadConfig({
    model: args.model,
    fastModel: args.fastModel,
    configPath: args.configPath,
  });
  const client = new OpenAICompatClient({
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
  });

  if (args.listModels) {
    const models = await client.listModels();
    console.log(`Endpoint: ${config.baseUrl} (${models.length} 个模型)\n`);
    for (const m of models) {
      const mark = m.id === config.model ? "*" : " ";
      const label = m.label ? ` — ${m.label}` : "";
      console.log(` ${mark} ${m.id}${label}`);
    }
    return;
  }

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

  await startRepl(client, config, tools, { configPath: args.configPath });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
