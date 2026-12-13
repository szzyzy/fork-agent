import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { runAgentLoop } from "../agent/loop.ts";
import { loadConfig, type AppConfig, type LoadConfigOverrides } from "../config.ts";
import { OpenAICompatClient } from "../llm/openai-client.ts";
import type { LLMClient, Message, ModelInfo } from "../llm/types.ts";
import type { ToolRegistry } from "../tools/types.ts";

const ANSI = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  magenta: "\x1b[35m",
  red: "\x1b[31m",
};

/** 终端展示辅助：把工具参数压缩为可读的一行摘要 */
function formatToolArgsPreview(rawArgs: string): string {
  const singleLine = rawArgs.replace(/\s+/g, " ").trim();
  return singleLine.length > 100
    ? `${singleLine.slice(0, 100)}...`
    : singleLine;
}

/** 终端展示辅助：把工具输出折叠为前 2 行预览 */
function formatToolOutputPreview(text: string): string {
  const lines = text.split(/\r?\n/);
  const preview = lines.slice(0, 2).join(" | ");
  const clipped = preview.length > 120 ? `${preview.slice(0, 120)}...` : preview;
  return lines.length > 2 ? `${clipped} (共 ${lines.length} 行)` : clipped;
}

/**
 * 订阅 AgentLoop 事件流并渲染到终端（同时服务于 REPL 和 -p 单次执行模式）
 */
export async function runAgentTurn(options: {
  client: LLMClient;
  model: string;
  messages: Message[];
  tools: ToolRegistry;
  cwd: string;
  maxSteps: number;
  showMeta?: boolean;
}): Promise<void> {
  let inReasoning = false;
  let wroteTextInStep = false;
  let totalPrompt = 0;
  let totalCompletion = 0;
  let hasUsage = false;

  for await (const event of runAgentLoop(options)) {
    switch (event.type) {
      case "step_start":
        wroteTextInStep = false;
        break;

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
        if (!wroteTextInStep) {
          wroteTextInStep = true;
          output.write(`${ANSI.cyan}bot>${ANSI.reset} `);
        }
        output.write(event.text);
        break;

      case "tool_call_start":
        if (inReasoning) {
          inReasoning = false;
          output.write(`${ANSI.reset}\n`);
        }
        if (wroteTextInStep) {
          output.write("\n");
          wroteTextInStep = false;
        }
        output.write(
          `${ANSI.magenta}⚙ [${event.call.name}]${ANSI.reset} ${ANSI.dim}${formatToolArgsPreview(event.call.arguments)}${ANSI.reset}\n`,
        );
        break;

      case "tool_call_end": {
        const badge = event.result.isError
          ? `${ANSI.red}✗${ANSI.reset}`
          : `${ANSI.green}✓${ANSI.reset}`;
        const preview = formatToolOutputPreview(event.result.output);
        output.write(
          `  ${badge} ${ANSI.dim}(${event.durationMs}ms) ${preview}${ANSI.reset}\n`,
        );
        break;
      }

      case "usage":
        hasUsage = true;
        totalPrompt += event.usage.promptTokens;
        totalCompletion += event.usage.completionTokens;
        break;

      case "done":
        if (inReasoning) {
          output.write(ANSI.reset);
        }
        if (wroteTextInStep) {
          output.write("\n");
        }
        if (event.hitMaxSteps) {
          output.write(
            `${ANSI.yellow}[提示] 已达到最大步数上限 (${options.maxSteps})，本轮提前结束。${ANSI.reset}\n`,
          );
        }
        if (options.showMeta) {
          const tokenInfo = hasUsage
            ? ` | tokens: in=${totalPrompt} out=${totalCompletion}`
            : "";
          output.write(
            `${ANSI.dim}[steps=${event.steps}${tokenInfo}]${ANSI.reset}\n`,
          );
        }
        break;
    }
  }
}

/**
 * 交互式终端 REPL（Stage 2：接入事件驱动 AgentLoop + 核心 4 工具）
 */
export async function startRepl(
  initialClient: LLMClient,
  initialConfig: AppConfig,
  tools: ToolRegistry,
  reloadOverrides?: LoadConfigOverrides,
): Promise<void> {
  let client = initialClient;
  let config = initialConfig;
  let currentModel = config.model;
  let currentFastModel = config.fastModel;
  const messages: Message[] = [
    { role: "system", content: config.systemPrompt },
  ];

  console.log(
    `${ANSI.cyan}ForkAgent v0.2 (Stage 2: Agent Loop + 4 Core Tools)${ANSI.reset}`,
  );
  console.log(
    `${ANSI.dim}Brain: ${currentModel} | Fast: ${currentFastModel} | Endpoint: ${config.baseUrl}${ANSI.reset}`,
  );
  console.log(
    `${ANSI.dim}CWD: ${config.cwd} | Tools: ${tools.list().map((t) => t.definition.name).join(", ")}${ANSI.reset}`,
  );
  console.log(
    `${ANSI.dim}输入任务开始对话；内置命令: /help /config /refresh /models /model /fast-model /tools /clear /history /exit${ANSI.reset}\n`,
  );

  let cachedModels: ModelInfo[] = [];
  const rl = readline.createInterface({ input, output });

  try {
    while (true) {
      let line: string;
      try {
        line = await rl.question(`${ANSI.green}you>${ANSI.reset} `);
      } catch {
        break;
      }

      const trimmed = line.trim();
      if (!trimmed) continue;

      if (trimmed.startsWith("/")) {
        const shouldExit = await handleSlashCommand(trimmed, {
          getClient: () => client,
          getConfig: () => config,
          messages,
          tools,
          getModel: () => currentModel,
          setModel: (m) => {
            currentModel = m;
          },
          getFastModel: () => currentFastModel,
          setFastModel: (m) => {
            currentFastModel = m;
          },
          getCachedModels: () => cachedModels,
          setCachedModels: (list) => {
            cachedModels = list;
          },
          reload: () => {
            const prev = {
              baseUrl: config.baseUrl,
              model: currentModel,
              fastModel: currentFastModel,
              maxSteps: config.maxSteps,
              systemPrompt: config.systemPrompt,
            };
            const next = loadConfig({
              cwd: config.cwd,
              configPath: reloadOverrides?.configPath,
            });
            config = next;
            currentModel = next.model;
            currentFastModel = next.fastModel;
            client = new OpenAICompatClient({
              apiKey: next.apiKey,
              baseUrl: next.baseUrl,
            });
            cachedModels = [];
            // 热更新当前会话的 system prompt，不清空已有对话历史
            if (messages[0]?.role === "system") {
              messages[0] = { role: "system", content: next.systemPrompt };
            }
            const changes: string[] = [];
            if (prev.baseUrl !== next.baseUrl) {
              changes.push(`base_url: ${prev.baseUrl} -> ${next.baseUrl}`);
            }
            if (prev.model !== next.model) {
              changes.push(`model: ${prev.model} -> ${next.model}`);
            }
            if (prev.fastModel !== next.fastModel) {
              changes.push(`fast_model: ${prev.fastModel} -> ${next.fastModel}`);
            }
            if (prev.maxSteps !== next.maxSteps) {
              changes.push(`max_steps: ${prev.maxSteps} -> ${next.maxSteps}`);
            }
            if (prev.systemPrompt !== next.systemPrompt) {
              changes.push("system_prompt: 已更新（保留当前对话历史）");
            }
            return { files: next.configFiles, changes };
          },
        });
        if (shouldExit) break;
        continue;
      }

      const checkpointLen = messages.length;
      messages.push({ role: "user", content: trimmed });

      try {
        await runAgentTurn({
          client,
          model: currentModel,
          messages,
          tools,
          cwd: config.cwd,
          maxSteps: config.maxSteps,
          showMeta: true,
        });
      } catch (err) {
        // 请求异常时回滚到本轮开始前的消息快照，避免上下文残留半截 tool_calls
        messages.length = checkpointLen;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`\n${ANSI.red}[错误] ${msg}${ANSI.reset}`);
      }
      output.write("\n");
    }
  } finally {
    rl.close();
  }
}

async function handleSlashCommand(
  inputText: string,
  ctx: {
    getClient: () => LLMClient;
    getConfig: () => AppConfig;
    messages: Message[];
    tools: ToolRegistry;
    getModel: () => string;
    setModel: (m: string) => void;
    getFastModel: () => string;
    setFastModel: (m: string) => void;
    getCachedModels: () => ModelInfo[];
    setCachedModels: (list: ModelInfo[]) => void;
    reload: () => { files: string[]; changes: string[] };
  },
): Promise<boolean> {
  const [cmd, ...rest] = inputText.split(/\s+/);
  const arg = rest.join(" ").trim();

  switch (cmd) {
    case "/exit":
    case "/quit":
      console.log("Bye!");
      return true;

    case "/clear":
      ctx.messages.length = 0;
      ctx.messages.push({
        role: "system",
        content: ctx.getConfig().systemPrompt,
      });
      console.log(`${ANSI.yellow}已清空当前对话上下文。${ANSI.reset}\n`);
      return false;

    case "/refresh":
    case "/reload":
      try {
        const { files, changes } = ctx.reload();
        const fileText =
          files.length > 0 ? files.join(", ") : "(内置默认/环境变量)";
        console.log(
          `${ANSI.green}已热重载配置${ANSI.reset} ${ANSI.dim}[${fileText}]${ANSI.reset}`,
        );
        if (changes.length === 0) {
          console.log(`${ANSI.dim}  (无字段变化)${ANSI.reset}\n`);
        } else {
          for (const line of changes) {
            console.log(`  - ${ANSI.yellow}${line}${ANSI.reset}`);
          }
          console.log();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(
          `${ANSI.red}[重载失败，保留原配置] ${msg}${ANSI.reset}\n`,
        );
      }
      return false;

    case "/models": {
      const client = ctx.getClient();
      if (!client.listModels) {
        console.log(`${ANSI.yellow}当前客户端不支持列出模型。${ANSI.reset}\n`);
        return false;
      }
      try {
        const models = await client.listModels();
        ctx.setCachedModels(models);
        if (models.length === 0) {
          console.log(`${ANSI.yellow}网关未返回可用模型。${ANSI.reset}\n`);
          return false;
        }
        console.log(`${ANSI.dim}可用模型 (${models.length})，可用 /model <序号|id> 切换:${ANSI.reset}`);
        for (const [i, m] of models.entries()) {
          const currentMark = m.id === ctx.getModel() ? `${ANSI.green}*${ANSI.reset}` : " ";
          const flags = [
            m.supportsTools ? "tools" : "",
            m.supportsReasoning ? "reasoning" : "",
          ]
            .filter(Boolean)
            .join(",");
          const extra = m.label ? ` (${m.label})` : "";
          const flagText = flags ? ` [${flags}]` : "";
          console.log(
            ` ${currentMark} [${i + 1}] ${ANSI.cyan}${m.id}${ANSI.reset}${ANSI.dim}${extra}${flagText}${ANSI.reset}`,
          );
        }
        console.log();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[错误] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/model":
      if (!arg) {
        console.log(`${ANSI.dim}当前大脑模型: ${ctx.getModel()}${ANSI.reset}\n`);
      } else {
        const idx = /^\d+$/.test(arg) ? Number(arg) - 1 : -1;
        const cached = ctx.getCachedModels();
        const resolved =
          idx >= 0 && idx < cached.length ? cached[idx]!.id : arg;
        ctx.setModel(resolved);
        console.log(`${ANSI.yellow}已切换大脑模型为: ${resolved}${ANSI.reset}\n`);
      }
      return false;

    case "/fast-model":
      if (!arg) {
        console.log(`${ANSI.dim}当前小脑模型: ${ctx.getFastModel()}${ANSI.reset}\n`);
      } else {
        const idx = /^\d+$/.test(arg) ? Number(arg) - 1 : -1;
        const cached = ctx.getCachedModels();
        const resolved =
          idx >= 0 && idx < cached.length ? cached[idx]!.id : arg;
        ctx.setFastModel(resolved);
        console.log(`${ANSI.yellow}已切换小脑模型为: ${resolved}${ANSI.reset}\n`);
      }
      return false;

    case "/config": {
      const cfg = ctx.getConfig();
      const files =
        cfg.configFiles.length > 0
          ? cfg.configFiles.join(", ")
          : "(未加载 YAML 文件，使用内置默认/环境变量)";
      console.log(
        [
          `${ANSI.dim}当前生效配置:${ANSI.reset}`,
          `  配置文件:   ${files}`,
          `  Endpoint:   ${cfg.baseUrl}`,
          `  大脑模型:   ${ctx.getModel()}`,
          `  小脑模型:   ${ctx.getFastModel()}`,
          `  最大步数:   ${cfg.maxSteps}`,
          `  工作目录:   ${cfg.cwd}`,
          "",
        ].join("\n"),
      );
      return false;
    }

    case "/tools":
      console.log(`${ANSI.dim}已注册工具 (${ctx.tools.list().length}):${ANSI.reset}`);
      for (const tool of ctx.tools.list()) {
        console.log(
          `  - ${ANSI.magenta}${tool.definition.name}${ANSI.reset}: ${tool.definition.description}`,
        );
      }
      console.log();
      return false;

    case "/history":
      console.log(
        `${ANSI.dim}当前消息数: ${ctx.messages.length}（含 system）${ANSI.reset}`,
      );
      for (const [i, m] of ctx.messages.entries()) {
        if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
          const names = m.toolCalls.map((c) => c.name).join(", ");
          const textPart = m.content ? ` ${m.content.slice(0, 40)}` : "";
          console.log(`  [${i}] assistant (calls: ${names}):${textPart}`);
        } else if (m.role === "tool") {
          const preview = m.content.replace(/\s+/g, " ").slice(0, 55);
          console.log(`  [${i}] tool(${m.name}): ${preview}`);
        } else {
          const preview = m.content.replace(/\s+/g, " ").slice(0, 60);
          console.log(`  [${i}] ${m.role}: ${preview}`);
        }
      }
      console.log();
      return false;

    case "/help":
      console.log(
        [
          "内置命令：",
          "  /help                 查看帮助",
          "  /config               查看当前生效的配置与加载的 YAML 文件",
          "  /refresh              刷新配置（热重载 forkagent.yml，不重启、保留对话，兼容 /reload）",
          "  /models               从 Magpie/网关动态拉取可用模型列表",
          "  /model [id|序号]     查看或切换大脑模型（主循环推理/工具编排）",
          "  /fast-model [id|序号] 查看或切换小脑模型（后台命名/压缩/记忆提炼）",
          "  /tools            查看已注册工具列表",
          "  /clear            清空对话上下文",
          "  /history          查看当前发送给 LLM 的完整 messages（含 tool 调用）",
          "  /exit             退出 ForkAgent",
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
