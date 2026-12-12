import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import type { AppConfig } from "../config.ts";
import type { OpenAICompatClient } from "../llm/openai-client.ts";
import type { Message, TokenUsage } from "../llm/types.ts";

const ANSI = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
};

/**
 * 执行单轮流式回复并把内容实时输出到终端。
 * 返回本轮助手生成的完整文本（不含 reasoning_content）。
 */
export async function runSingleTurn(
  client: OpenAICompatClient,
  model: string,
  messages: Message[],
  options: { showMeta?: boolean } = {},
): Promise<{ content: string; usage: TokenUsage | null }> {
  let content = "";
  let inReasoning = false;
  let usage: TokenUsage | null = null;

  for await (const event of client.streamChat({ model, messages })) {
    switch (event.type) {
      case "reasoning_delta":
        if (!inReasoning) {
          inReasoning = true;
          output.write(`${ANSI.dim}[思考] `);
        }
        output.write(event.text);
        break;

      case "text_delta":
        if (inReasoning) {
          inReasoning = false;
          output.write(`${ANSI.reset}\n\n`);
        }
        content += event.text;
        output.write(event.text);
        break;

      case "usage":
        usage = event.usage;
        break;

      case "done":
        if (inReasoning) {
          output.write(ANSI.reset);
        }
        output.write("\n");
        if (options.showMeta && usage) {
          output.write(
            `${ANSI.dim}[tokens: in=${usage.promptTokens} out=${usage.completionTokens} total=${usage.totalTokens}]${ANSI.reset}\n`,
          );
        }
        break;
    }
  }

  return { content, usage };
}

/**
 * 交互式终端 REPL（Stage 1 最小对话循环，后续 Stage 2 会升级为 AgentLoop）
 */
export async function startRepl(
  client: OpenAICompatClient,
  config: AppConfig,
): Promise<void> {
  let currentModel = config.model;
  const messages: Message[] = [
    { role: "system", content: config.systemPrompt },
  ];

  console.log(
    `${ANSI.cyan}ForkAgent v0.1 (Stage 1: Streaming Chat)${ANSI.reset}`,
  );
  console.log(
    `${ANSI.dim}Model: ${currentModel} | Endpoint: ${config.baseUrl}${ANSI.reset}`,
  );
  console.log(
    `${ANSI.dim}输入消息开始对话；内置命令: /help /clear /model <name> /history /exit${ANSI.reset}\n`,
  );

  const rl = readline.createInterface({ input, output });

  try {
    while (true) {
      let line: string;
      try {
        line = await rl.question(`${ANSI.green}you>${ANSI.reset} `);
      } catch {
        // Ctrl+D / stdin 关闭
        break;
      }

      const trimmed = line.trim();
      if (!trimmed) continue;

      if (trimmed.startsWith("/")) {
        const shouldExit = handleSlashCommand(trimmed, {
          messages,
          getModel: () => currentModel,
          setModel: (m) => {
            currentModel = m;
          },
          systemPrompt: config.systemPrompt,
        });
        if (shouldExit) break;
        continue;
      }

      messages.push({ role: "user", content: trimmed });
      output.write(`${ANSI.cyan}bot>${ANSI.reset} `);

      try {
        const { content } = await runSingleTurn(client, currentModel, messages, {
          showMeta: true,
        });
        messages.push({ role: "assistant", content });
      } catch (err) {
        // 请求失败时回滚刚插入的 user 消息，保持上下文干净
        messages.pop();
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`\n${ANSI.red}[错误] ${msg}${ANSI.reset}`);
      }
      output.write("\n");
    }
  } finally {
    rl.close();
  }
}

function handleSlashCommand(
  inputText: string,
  ctx: {
    messages: Message[];
    getModel: () => string;
    setModel: (m: string) => void;
    systemPrompt: string;
  },
): boolean {
  const [cmd, ...rest] = inputText.split(/\s+/);
  const arg = rest.join(" ").trim();

  switch (cmd) {
    case "/exit":
    case "/quit":
      console.log("Bye!");
      return true;

    case "/clear":
      ctx.messages.length = 0;
      ctx.messages.push({ role: "system", content: ctx.systemPrompt });
      console.log(`${ANSI.yellow}已清空当前对话上下文。${ANSI.reset}\n`);
      return false;

    case "/model":
      if (!arg) {
        console.log(`${ANSI.dim}当前模型: ${ctx.getModel()}${ANSI.reset}\n`);
      } else {
        ctx.setModel(arg);
        console.log(`${ANSI.yellow}已切换模型为: ${arg}${ANSI.reset}\n`);
      }
      return false;

    case "/history":
      console.log(
        `${ANSI.dim}当前消息数: ${ctx.messages.length}（含 system）${ANSI.reset}`,
      );
      for (const [i, m] of ctx.messages.entries()) {
        const preview = m.content.replace(/\s+/g, " ").slice(0, 60);
        console.log(`  [${i}] ${m.role}: ${preview}`);
      }
      console.log();
      return false;

    case "/help":
      console.log(
        [
          "内置命令：",
          "  /help           查看帮助",
          "  /clear          清空对话上下文",
          "  /model [name]   查看或切换当前模型",
          "  /history        查看当前发送给 LLM 的 messages 数组",
          "  /exit           退出 ForkAgent",
          "",
        ].join("\n"),
      );
      return false;

    default:
      console.log(
        `${ANSI.yellow}未知命令: ${cmd}，输入 /help 查看可用命令。${ANSI.reset}\n`,
      );
      return false;
  }
}
