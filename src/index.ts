import { join } from "node:path";
import { listPromptProfiles } from "./agent/prompt.ts";
import {
  extractInlineSkillMentions,
  formatAssembledSkillsForTurn,
  routeSkillsWithFastModel,
  shouldUseSkillRouter,
} from "./agent/skill-router.ts";
import { loadConfig } from "./config.ts";
import { OpenAICompatClient } from "./llm/openai-client.ts";
import { SessionTree } from "./session/tree.ts";
import { createBuiltinRegistry } from "./tools/builtin.ts";
import { runAgentTurn, startRepl } from "./cli/repl.ts";

interface CliArgs {
  printPrompt: string | null;
  model?: string;
  fastModel?: string;
  promptProfile?: string;
  configPath?: string;
  listModels: boolean;
  listPrompts: boolean;
  listSkills: boolean;
  listSessions: boolean;
  resumeTarget?: string | true;
  help: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const result: CliArgs = {
    printPrompt: null,
    listModels: false,
    listPrompts: false,
    listSkills: false,
    listSessions: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      result.help = true;
    } else if (arg === "--models") {
      result.listModels = true;
    } else if (arg === "--prompts") {
      result.listPrompts = true;
    } else if (arg === "--skills") {
      result.listSkills = true;
    } else if (arg === "--sessions") {
      result.listSessions = true;
    } else if (arg === "--resume" || arg === "-r") {
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        result.resumeTarget = next;
        i++;
      } else {
        result.resumeTarget = true;
      }
    } else if (arg === "-p" || arg === "--print") {
      result.printPrompt = argv[i + 1] ?? "";
      i++;
    } else if (arg === "-m" || arg === "--model") {
      result.model = argv[i + 1];
      i++;
    } else if (arg === "--fast-model") {
      result.fastModel = argv[i + 1];
      i++;
    } else if (arg === "--prompt") {
      result.promptProfile = argv[i + 1];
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
  bun run src/index.ts                   启动交互式 Agent REPL（自动创建树形 JSONL 会话）
  bun run src/index.ts --resume [id]     恢复最近一次或指定 ID 前缀的历史会话（简写 -r）
  bun run src/index.ts --sessions        列出 .forkagent/sessions/ 下所有历史会话
  bun run src/index.ts -p "你的任务"      单次执行模式（Print Mode，完整支持工具调用）
  bun run src/index.ts --prompt <name>   选择 Prompt 预设（如 coding / research / review 或 .md 路径）
  bun run src/index.ts --prompts         列出 prompts/*.md 全部可用角色预设
  bun run src/index.ts --skills          列出已自动发现的 Skills（渐进式披露索引）
  bun run src/index.ts -c <path>         指定自定义 YAML 配置文件路径
  bun run src/index.ts -m <model>        临时覆盖大脑模型（如 auto/glm-5.4）
  bun run src/index.ts --fast-model <m>  临时覆盖小脑模型（如 auto/deepseek-v4.1-flash）
  bun run src/index.ts --models          列出 Magpie / 网关当前可用模型
  bun run src/index.ts --help            显示帮助

配置文件（零依赖手写 YAML 解析器，优先级：CLI > 环境变量 > forkagent.local.yml > forkagent.yml）:
  forkagent.yml                          项目主配置（修改保存后自动热更新）
  prompts/*.md                           多套 Markdown System Prompt 预设（新建即自动发现）`);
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
    prompt: args.promptProfile,
    configPath: args.configPath,
  });

  if (args.listPrompts) {
    const profiles = listPromptProfiles(config.cwd);
    console.log(`可用 Prompt 预设 (${profiles.length}):\n`);
    for (const p of profiles) {
      const mark = p.name === config.promptName ? "*" : " ";
      console.log(` ${mark} ${p.name} — ${p.summary} (${p.filePath})`);
    }
    return;
  }

  if (args.listSkills) {
    console.log(`已发现 Skills (${config.skills.length}):\n`);
    for (const s of config.skills) {
      console.log(`  - ${s.name} [${s.source}] — ${s.description}`);
      console.log(`    ${s.filePath}`);
    }
    return;
  }

  const sessionsDir = join(config.cwd, ".forkagent", "sessions");

  if (args.listSessions) {
    const list = SessionTree.listSessions(sessionsDir);
    if (list.length === 0) {
      console.log("暂无历史会话。");
      return;
    }
    console.log(`历史会话 (${list.length}) — 目录: ${sessionsDir}\n`);
    for (const s of list) {
      console.log(
        `  ${s.sessionId}  ${s.title}  (nodes=${s.nodeCount}, branches=${s.branchCount})`,
      );
    }
    return;
  }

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

    let userContent = args.printPrompt;
    const inlineMentions = extractInlineSkillMentions(
      args.printPrompt,
      config.skills,
    );
    if (inlineMentions.length > 0) {
      console.log(
        `\x1b[2m⚡ [行内挂载技能] ${inlineMentions.map((s) => s.name).join(", ")}\x1b[0m`,
      );
      userContent = formatAssembledSkillsForTurn(
        inlineMentions,
        args.printPrompt,
      );
    } else if (
      shouldUseSkillRouter(
        config.skills.length,
        config.skillRouterMode,
        config.skillRouterThreshold,
      )
    ) {
      const routed = await routeSkillsWithFastModel({
        client,
        fastModel: config.fastModel,
        skills: config.skills,
        userQuery: args.printPrompt,
        maxSelected: config.skillMaxSelected,
      });
      if (routed.selected.length > 0) {
        console.log(
          `\x1b[2m🧠 [小脑装配技能] ${routed.selected.map((s) => s.name).join(", ")} (${routed.durationMs}ms)\x1b[0m`,
        );
        userContent = formatAssembledSkillsForTurn(
          routed.selected,
          args.printPrompt,
        );
      }
    }

    await runAgentTurn({
      client,
      model: config.model,
      messages: [
        { role: "system", content: config.systemPrompt },
        { role: "user", content: userContent },
      ],
      tools,
      cwd: config.cwd,
      maxSteps: config.maxSteps,
    });
    return;
  }

  let session: SessionTree;
  if (args.resumeTarget) {
    const query =
      typeof args.resumeTarget === "string" ? args.resumeTarget : undefined;
    const found = SessionTree.findSession(sessionsDir, query);
    if (!found) {
      console.error(
        `未找到可恢复的会话${query ? `: ${query}` : ""}（用 --sessions 查看列表）。`,
      );
      process.exit(1);
    }
    session = SessionTree.load(found.filePath);
  } else {
    session = SessionTree.create(sessionsDir, config.cwd);
  }

  await startRepl({
    client,
    config,
    tools,
    session,
    sessionsDir,
    reloadOverrides: {
      configPath: args.configPath,
      prompt: args.promptProfile,
    },
  });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
