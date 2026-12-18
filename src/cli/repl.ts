import { getProjectDataDir } from "../paths.ts";
import process, { stdin as input, stdout as output } from "node:process";
import { discoverWorkflows } from "../agent/patterns/workflow.ts";
import { listPlans } from "../agent/plan-store.ts";
import { listPromptProfiles } from "../agent/prompt.ts";
import { DEFAULT_USER_NAME } from "../config/preferences.ts";
import { EMBEDDED_VERSION } from "../embedded-assets.ts";
import { getModelSupportedReasoningLevels } from "../llm/types.ts";
import { SessionTree } from "../session/tree.ts";
import type { SubagentManager } from "../subagent/runner.ts";
import { promptInteractiveChoice } from "./choice-picker.ts";
import { loadImageFileAsAttachment, readSystemClipboard } from "./clipboard.ts";
import { runInitWizard } from "./init-wizard.ts";
import { appendInputHistory } from "./input-history.ts";
import { closeInteractiveInput, readInteractiveInput } from "./prompt-input.ts";
import { dispatchReplSlashCommand } from "./repl-slash-bridge.ts";
import { ReplSessionState, type StartReplOptions } from "./repl-state.ts";
import { executeReplUserTurn } from "./repl-turn-pipeline.ts";
import { getActiveTheme as T, listThemes } from "./theme.ts";
import { ANSI, printSessionReplay } from "./turn-runner.ts";
import { renderDashboardHeader, resolveDashboardWidth } from "./ui-dashboard.ts";
import { getUpdateNoticeAndScheduleCheck } from "./updater.ts";

export { runAgentTurn } from "./turn-runner.ts";
export type { StartReplOptions } from "./repl-state.ts";

function printStartupBanner(state: ReplSessionState): void {
  const { colors: bc, icons: bi, name: activeThemeName } = T();
  const width = resolveDashboardWidth();
  const titleLeft = `${bc.primary}${bc.bold}${bi.assistant} ForkAgent${bc.reset} ${bc.muted}v${EMBEDDED_VERSION}${bc.reset}`;
  const rightMeta = [
    state.cachedGitBranch ? `${bc.secondary}⎇ ${state.cachedGitBranch}${bc.reset}` : "",
    `${bc.muted}${activeThemeName}${bc.reset}`,
    `${bc.muted}${state.config.promptName}${bc.reset}`,
  ]
    .filter(Boolean)
    .join(` ${bc.muted}·${bc.reset} `);

  console.log("");
  console.log(renderDashboardHeader(titleLeft, rightMeta, width));
  console.log(`  ${bc.muted}${"─".repeat(width)}${bc.reset}`);

  const modelStatusLine = state.config.llmConfigured
    ? `${bc.primary}${bi.model} ${state.currentModel}${bc.reset} ${bc.muted}· 小脑 ${state.currentFastModel}${bc.reset}`
    : `${bc.warning}⚠ 尚未配置模型（${state.config.llmMissingReason ?? "请运行 /init"}）${bc.reset}`;
  const sessionTitle = state.session.title ? ` · ${state.session.title}` : "";
  const sessionMeta = `${bc.muted}会话 ${state.session.sessionId}${sessionTitle} · ${state.session.getNodeCount()} 节点 · ${state.session.headId ?? "root"}${bc.reset}`;

  console.log(`  ${modelStatusLine}`);
  console.log(`  ${sessionMeta}`);
  console.log(
    `  ${bc.muted}/ 命令 · $ 技能 · @ 文件 · Ctrl+R 搜历史 · /theme 换肤 · Ctrl+C 退出${bc.reset}`,
  );
  const updateNotice = getUpdateNoticeAndScheduleCheck();
  if (updateNotice) {
    console.log(`  ${bc.warning}${updateNotice}${bc.reset}`);
  }
  console.log();
}

async function maybeGuideFirstRunInit(state: ReplSessionState): Promise<void> {
  if (state.config.llmConfigured) {
    state.prefetchGatewayModels();
    return;
  }
  if (input.isTTY && output.isTTY) {
    const startPick = await promptInteractiveChoice({
      question: "检测到尚未配置大模型服务商，是否立即运行快速配置向导？",
      options: [
        {
          label: "立即配置大模型 (推荐)",
          description: "支持 DeepSeek / Anthropic / OpenAI / Gemini / Ollama 等",
        },
        {
          label: "先进入终端体验",
          description: "可先用 /help /doctor /pattern workflow，稍后输入 /init 配置",
        },
      ],
      allowCustom: false,
    });
    if (!startPick.cancelled && startPick.selectedIndex === 0) {
      const wiz = await runInitWizard({
        cwd: state.config.cwd,
        autoTriggered: true,
      });
      if (wiz.saved) {
        state.applyFreshConfig();
        if (state.config.llmConfigured) {
          console.log(
            `${ANSI.green}✓ 模型配置已生效${ANSI.reset} ${ANSI.dim}(Brain: ${state.currentModel} | Fast: ${state.currentFastModel})${ANSI.reset}\n`,
          );
        }
      }
    }
    return;
  }
  console.log(
    `${ANSI.yellow}💡 提示：输入 /init 启动配置向导，或配置环境变量 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL。${ANSI.reset}\n`,
  );
}

/**
 * 交互式 REPL 薄入口编排壳（State Context + Adapter + Pipeline 架构，严格控制在 500 行内）
 */
export async function startRepl(opts: StartReplOptions): Promise<void> {
  const state = new ReplSessionState(opts);

  printStartupBanner(state);
  await maybeGuideFirstRunInit(state);

  if (state.session.getNodeCount() > 0) {
    printSessionReplay(
      state.session.getActiveMessages(state.config.systemPrompt),
      state.copyBuffer,
      20,
      state.config.userName,
    );
  }

  state.refreshStatusMetrics();
  state.bottomDock.attach();

  const onUncaughtRuntimeError = (err: unknown) => {
    void state.reportRuntimeError(err, "uncaught", "后台异步任务异常");
  };
  process.on("uncaughtException", onUncaughtRuntimeError);
  process.on("unhandledRejection", onUncaughtRuntimeError);

  try {
    while (true) {
      try {
        const { colors: pc, icons: pi } = T();
        const headTag = state.session.headId
          ? `${pc.muted}@${state.session.headId}${pc.reset}`
          : "";
        const debugTag = state.debugMode
          ? `${pc.warning}[DEBUG] ${pc.reset}`
          : "";
        state.refreshStatusMetrics();
        state.bottomDock.refresh();

        const displayUser = state.config.userName || DEFAULT_USER_NAME;
        const inputResult = await readInteractiveInput({
          prompt: `${debugTag}${pc.user}${pi.user} ${displayUser}${headTag}${pc.user}>${pc.reset} `,
          placeholder: "输入消息 · / 命令 · @ 文件 · Ctrl+R 搜历史 · Shift+Enter 换行",
          history: state.inputHistory,
          readClipboard: async () => {
            const clip = await readSystemClipboard(state.config.cwd);
            if (clip.kind === "image") {
              return { kind: "image", image: clip.attachment };
            }
            if (clip.kind === "text") {
              return { kind: "text", text: clip.text };
            }
            return null;
          },
          resolveDroppedImage: (rawText) =>
            loadImageFileAsAttachment(rawText, state.config.cwd),
          statusLine: (cols) => state.renderCurrentStatusBar(cols),
          completionCtx: {
            getPromptProfiles: () => listPromptProfiles(state.config.cwd),
            getSkills: () => state.config.skills,
            rankSkills: (skills, q) => state.adaptiveLearner.rankSkills(skills, q),
            getCachedModels: () => state.getEffectiveModelsList(),
            getCurrentModel: () => state.currentModel,
            getCurrentFastModel: () => state.currentFastModel,
            getCurrentTheme: () => state.config.themeName,
            getCurrentPrompt: () => state.config.promptName,
            getCurrentProvider: () => state.config.defaultProvider,
            getCurrentPattern: () => state.activePatternName,
            getCurrentMode: () => state.permissionMode,
            getPermissionRules: () => state.permissionHook.getRules(),
            getCurrentReasoning: () => state.getCurrentReasoningEffort(),
            getModelReasoningLevels: () =>
              getModelSupportedReasoningLevels(
                state.buildModelCapabilitiesMap()[state.currentModel],
              ),
            getCurrentGate: () => state.config.intentGateMode,
            getSessions: () => SessionTree.listSessions(opts.sessionsDir),
            getCopyableBlocks: () => state.copyBuffer.list(),
            getThemes: () => listThemes(state.config.cwd),
            getPlugins: () => opts.plugins.list(),
            getPluginCommands: () => opts.plugins.listCommands(),
            getSubagents: () =>
              opts.plugins
                .getService<SubagentManager>("subagent")
                ?.listStatuses() ?? [],
            getPatterns: () => state.patternRegistry.list(),
            getWorkflows: () => discoverWorkflows(state.config.cwd),
            getPlans: () =>
              listPlans(
                getProjectDataDir(state.config.cwd, "plans"),
                state.config.planRetentionDays,
              ),
            getCheckoutTargets: () => state.session.listCheckoutCandidates(),
            getSnapshots: () => state.snapshotManager.list(),
            getProviders: () => Object.values(state.config.providers),
            getRecentCommands: () => state.recentCommands,
            getCommandStats: () => state.commandStats,
            getSituation: () => {
              const maxTok = state.getEffectiveContextMaxTokens();
              return {
                llmConfigured: state.config.llmConfigured,
                inPlanMode: state.permissionMode === "plan",
                hasPendingPlan: Boolean(state.currentPlanFile),
                contextRatio:
                  maxTok > 0 ? state.cachedContextUsedTokens / maxTok : 0,
                snapshotCount: state.snapshotManager.list().length,
                nodeCount: state.session.getNodeCount(),
                hasHistorySessions:
                  SessionTree.listSessions(opts.sessionsDir).length > 1,
              };
            },
            getCwd: () => state.config.cwd,
          },
        });

        if (inputResult === null) {
          await state.printSessionExitSummary();
          break;
        }

        const trimmed = inputResult.text.trim();
        if (!trimmed) continue;

        appendInputHistory(state.config.cwd, trimmed, state.inputHistory);
        state.autoReloadIfChanged();

        let userInput = trimmed;
        let oneShotPattern = undefined;
        let oneShotPatternArgs = undefined;

        if (trimmed.startsWith("/")) {
          const res = await dispatchReplSlashCommand(trimmed, state);
          if (res.action === "exit") {
            await state.printSessionExitSummary();
            break;
          }
          if (res.action === "continue") continue;
          userInput = res.userInput;
          oneShotPattern = res.oneShotPattern;
          oneShotPatternArgs = res.oneShotPatternArgs;
        }

        await executeReplUserTurn(
          {
            trimmed,
            userInput,
            pendingImages: inputResult.images,
            oneShotPattern,
            oneShotPatternArgs,
          },
          state,
        );
      } catch (loopErr) {
        await state.reportRuntimeError(
          loopErr,
          "slash_command",
          "REPL 交互循环异常",
        );
      }
    }
  } finally {
    process.off("uncaughtException", onUncaughtRuntimeError);
    process.off("unhandledRejection", onUncaughtRuntimeError);
    closeInteractiveInput();
    state.dispose();
  }
}
