import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import process, { stdin as input, stdout as output } from "node:process";
import { compactHistoryWithFastModel } from "../agent/compactor.ts";
import {
  analyzeContextBudget,
  estimateTokens,
  estimateToolsSchemaTokens,
  renderBudgetBar,
} from "../agent/context.ts";
import {
  buildGoalContinuePrompt,
  buildGoalInitialPrompt,
  cleanAllGoals,
  createGoalRecord,
  DEFAULT_GOAL_DONE_RETENTION_HOURS,
  evaluateGoalDoneCriteria,
  hasGoalDoneSignal,
  listGoalRecords,
  parseGoalArgs,
  runGoalVerifyCommand,
  updateGoalRecord,
} from "../agent/goal-runner.ts";
import type { ContextHook, HookManager } from "../agent/hooks.ts";
import { runAgentLoop } from "../agent/loop.ts";
import {
  createDefaultPatternRegistry,
  type PatternRegistry,
} from "../agent/patterns/registry.ts";
import type { AgentPattern } from "../agent/patterns/types.ts";
import { discoverWorkflows } from "../agent/patterns/workflow.ts";
import {
  createPermissionHook,
  type ApprovalDecision,
  type PermissionMode,
} from "../agent/permission.ts";
import {
  cleanAllPlans,
  DEFAULT_DONE_PLAN_RETENTION_HOURS,
  listPlans,
  loadPlan,
  savePlan,
  updatePlanStatus,
} from "../agent/plan-store.ts";
import type { McpService } from "../plugin/mcp-plugin.ts";
import type { PluginKernel } from "../plugin/kernel.ts";
import {
  extractInlineSubagentMentions,
  formatSubagentDirectiveForTurn,
  type SubagentManager,
} from "../subagent/runner.ts";
import {
  extractImageAttachmentsFromText,
  formatBytesCompact,
  loadImageFileAsAttachment,
  readSystemClipboard,
} from "./clipboard.ts";
import { formatHelpText, resolveSlashCommandHelp } from "./commands.ts";
import { createStepDebuggerHook } from "./debugger.ts";
import {
  getGlobalProviderConfigPath,
  persistModelSelection,
  removeProviderFromConfigFile,
  runInitWizard,
  setDefaultProviderInConfigFile,
  upsertProviderInConfigFile,
  type ModelSaveScope,
} from "./init-wizard.ts";
import { BottomDock } from "./bottom-dock.ts";
import { appendInputHistory, loadInputHistory } from "./input-history.ts";
import {
  readGitBranchFast,
  renderStatusBar,
  type AiActivityInfo,
} from "./status-bar.ts";
import {
  CopyBuffer,
  copyToClipboard,
  renderMarkdownText,
  StreamingMarkdownRenderer,
} from "./markdown.ts";
import {
  detectInlineImageProtocol,
  getImageDimensions,
  openImageExternally,
  renderInlineImage,
} from "./preview.ts";
import { readInteractiveInput } from "./prompt-input.ts";
import { formatRelativeTime } from "./session-picker.ts";
import {
  applyUpgrade,
  checkForUpdates,
  getUpdateNoticeAndScheduleCheck,
  rollbackUpgrade,
} from "./updater.ts";
import {
  getActiveTheme,
  listThemes,
  loadTheme,
  setActiveTheme,
  type Theme,
} from "./theme.ts";
import {
  buildSystemPrompt,
  listPromptProfiles,
  resolvePromptTemplatePath,
} from "../agent/prompt.ts";
import { learnSkillFromSession } from "../agent/skill-learner.ts";
import { classifyIntentClarity, isTrivialInput } from "../agent/intent-gate.ts";
import {
  extractInlineSkillMentions,
  formatAssembledSkillsForTurn,
  routeSkillsWithFastModel,
  shouldUseSkillRouter,
} from "../agent/skill-router.ts";
import { parseSkillFrontmatter, type SkillMeta } from "../agent/skills.ts";
import {
  createLLMClientFromConfig,
  getConfigFingerprint,
  getGlobalProviderFilePath,
  loadConfig,
  maskApiKey,
  type AppConfig,
  type LoadConfigOverrides,
} from "../config.ts";
import {
  loadCommandUsageStats,
  recordCommandUsage,
  type CommandUsageEntry,
} from "../command/ranker.ts";
import {
  DEFAULT_USER_NAME,
  getDefaultPreferencesPath,
  loadUserPreferences,
  recordRecentCommand,
  saveUserPreferences,
} from "../config/preferences.ts";
import { defaultProtocolRegistry } from "../llm/protocols/registry.ts";
import type { ImageAttachment, LLMClient, Message, ModelInfo } from "../llm/types.ts";
import { generateShortTitle } from "../session/namer.ts";
import { SessionTree } from "../session/tree.ts";
import {
  setActiveSnapshotManager,
  SnapshotManager,
} from "../snapshot/manager.ts";
import { createAskUserTool } from "../tools/ask-user.ts";
import type { ToolRegistry } from "../tools/types.ts";
import { promptInteractiveChoice } from "./choice-picker.ts";
import { runCommandSelector } from "./selector-engine.ts";

const T = () => getActiveTheme();

/** 动态代理到当前活跃主题色，/theme 切换后全量命令输出立即生效 */
const ANSI = {
  get reset() {
    return getActiveTheme().colors.reset;
  },
  get dim() {
    return getActiveTheme().colors.muted;
  },
  get cyan() {
    return getActiveTheme().colors.primary;
  },
  get green() {
    return getActiveTheme().colors.success;
  },
  get yellow() {
    return getActiveTheme().colors.warning;
  },
  get magenta() {
    return getActiveTheme().colors.tool;
  },
  get red() {
    return getActiveTheme().colors.error;
  },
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
  const clipped =
    preview.length > 120 ? `${preview.slice(0, 120)}...` : preview;
  return lines.length > 2 ? `${clipped} (共 ${lines.length} 行)` : clipped;
}

/**
 * 恢复历史会话或切换分支时，在终端回放当前活跃分支的对话内容，让用户一眼接上上次进度
 */
function printSessionReplay(
  messages: Message[],
  copyBuffer?: CopyBuffer,
  maxMessages = 20,
  userName = DEFAULT_USER_NAME,
): void {
  const history = messages.filter((m) => m.role !== "system");
  if (history.length === 0) return;

  const omitted = Math.max(0, history.length - maxMessages);
  const shown = history.slice(-maxMessages);
  const headerExtra =
    omitted > 0 ? `（共 ${history.length} 条，省略更早 ${omitted} 条）` : `（共 ${history.length} 条）`;

  const { colors: c, icons } = T();
  const displayUser = userName.trim() || DEFAULT_USER_NAME;
  console.log(`${c.muted}──── 历史对话回放 ${headerExtra} ────${c.reset}`);
  for (const m of shown) {
    if (m.role === "user") {
      console.log(`${c.user}${icons.user} ${displayUser}${c.reset} ${m.content}`);
    } else if (m.role === "assistant") {
      if (m.content.trim()) {
        console.log(
          `${c.assistant}${c.bold}${icons.assistant} ForkAgent${c.reset}\n${renderMarkdownText(m.content, copyBuffer)}`,
        );
      }
      if (m.toolCalls && m.toolCalls.length > 0) {
        for (const call of m.toolCalls) {
          console.log(
            `${c.tool}${icons.tool} [${call.name}]${c.reset} ${c.muted}${formatToolArgsPreview(call.arguments)}${c.reset}`,
          );
        }
      }
    } else if (m.role === "tool") {
      console.log(
        `  ${c.muted}↳ [${m.name}] ${formatToolOutputPreview(m.content)}${c.reset}`,
      );
    }
  }
  console.log(`${c.muted}──── 以上为历史内容，可继续对话 ────${c.reset}\n`);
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
  copyBuffer?: CopyBuffer;
  hooks?: HookManager;
  signal?: AbortSignal;
  showMeta?: boolean;
  /** 可选执行范式（默认 ReAct runAgentLoop；支持 plan-execute / reflexion / workflow 及插件自定义） */
  pattern?: AgentPattern;
  fastModel?: string;
  patternArgs?: string;
  /** 可选：将 AI 实时过程状态同步到底部融合状态栏（传入时自动接管原行内 Spinner） */
  onActivityChange?: (activity: AiActivityInfo | null) => void;
  /**
   * 可选：每步 usage 事件后回传**最近一步**的真实窗口占用 Token（供底栏执行期间实时刷新上下文进度条）。
   * 注意 2025-09 起 ForkAgent 语义已从「跨步累加」改为「当前步真实占用」：
   * 每步的 prompt_tokens 本身已包含 system+全部历史+工具 schema，跨步累加会虚高数倍。
   */
  onUsageUpdate?: (windowTokens: number) => void;
}): Promise<{
  steps: number;
  toolCalls: number;
  promptTokens: number;
  completionTokens: number;
  /** 本轮最近一步 API 真实回传的窗口占用（prompt+completion），无 usage 事件时为 0 */
  lastWindowTokens: number;
  durationMs: number;
  hadToolError: boolean;
}> {
  let inReasoning = false;
  let wroteTextInStep = false;
  let totalPrompt = 0;
  let totalCompletion = 0;
  let hasUsage = false;
  let lastWindowTokens = 0;
  let steps = 0;
  let toolCalls = 0;
  let hadToolError = false;
  let mdRenderer: StreamingMarkdownRenderer | null = null;

  const turnStart = performance.now();
  let ttftMs: number | null = null;
  const markFirstByte = () => {
    if (ttftMs === null) {
      ttftMs = Math.round(performance.now() - turnStart);
    }
  };

  const useExternalActivity = Boolean(options.onActivityChange);
  let lastActivityLabel = "";
  const emitActivity = (label: string) => {
    if (!options.onActivityChange || label === lastActivityLabel) return;
    lastActivityLabel = label;
    options.onActivityChange({ label, startedAt: turnStart });
  };

  // 非固定底栏模式（如 -p 单次执行或极矮终端）下回退为轻盈的行内实时等待动画
  const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let spinnerTimer: ReturnType<typeof setInterval> | null = null;
  let spinnerActive = false;
  let spinnerFrame = 0;
  let spinnerStart = 0;

  const startSpinner = (label = "思考中...") => {
    if (useExternalActivity || !output.isTTY || spinnerTimer) return;
    spinnerStart = performance.now();
    spinnerFrame = 0;
    spinnerActive = true;
    const renderFrame = () => {
      const elapsed = ((performance.now() - spinnerStart) / 1000).toFixed(1);
      const frame = SPINNER_FRAMES[spinnerFrame++ % SPINNER_FRAMES.length]!;
      const c = T().colors;
      output.write(`\r\x1b[2K${c.muted}${frame} ${label} ${elapsed}s${c.reset}`);
    };
    renderFrame();
    spinnerTimer = setInterval(renderFrame, 80);
  };

  const stopSpinner = () => {
    if (spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = null;
    }
    if (spinnerActive) {
      spinnerActive = false;
      output.write("\r\x1b[2K");
    }
  };

  const flushMarkdownIfOpen = () => {
    if (mdRenderer) {
      mdRenderer.flush();
      mdRenderer = null;
    }
  };

  try {
    emitActivity("思考中");
    const eventStream = options.pattern
      ? options.pattern.run(options)
      : runAgentLoop(options);
    for await (const event of eventStream) {
      switch (event.type) {
        case "pattern_phase": {
          stopSpinner();
          emitActivity(`[${event.pattern}] ${event.phase}`);
          if (inReasoning) {
            inReasoning = false;
            output.write(`${ANSI.reset}\n`);
          }
          if (wroteTextInStep) {
            flushMarkdownIfOpen();
            wroteTextInStep = false;
          }
          const c = T().colors;
          const detailStr = event.detail ? ` ${c.muted}${event.detail}${c.reset}` : "";
          output.write(
            `${c.primary}▸ [${event.pattern}] ${event.phase}${c.reset}${detailStr}\n`,
          );
          break;
        }

        case "step_start":
          flushMarkdownIfOpen();
          wroteTextInStep = false;
          emitActivity(event.step === 1 ? "思考中" : `第 ${event.step} 步推理`);
          startSpinner(event.step === 1 ? "思考中..." : `第 ${event.step} 步推理中...`);
          break;

        case "reasoning_delta":
          stopSpinner();
          emitActivity("深度思考中");
          markFirstByte();
          if (!inReasoning) {
            inReasoning = true;
            output.write(`${ANSI.dim}[思考] `);
          }
          output.write(event.text);
          break;

        case "text_delta":
          stopSpinner();
          emitActivity("生成回复中");
          markFirstByte();
          if (inReasoning) {
            inReasoning = false;
            output.write(`${ANSI.reset}\n\n`);
          }
          if (!wroteTextInStep) {
            wroteTextInStep = true;
            const { colors: c, icons } = T();
            output.write(`${c.assistant}${c.bold}${icons.assistant} ForkAgent${c.reset}\n`);
            mdRenderer = new StreamingMarkdownRenderer(
              (chunk) => output.write(chunk),
              options.copyBuffer,
            );
          }
          mdRenderer!.push(event.text);
          break;

        case "tool_call_start":
          stopSpinner();
          emitActivity(`工具 [${event.call.name}]`);
          markFirstByte();
          if (inReasoning) {
            inReasoning = false;
            output.write(`${ANSI.reset}\n`);
          }
          if (wroteTextInStep) {
            flushMarkdownIfOpen();
            wroteTextInStep = false;
          }
          output.write(
            `${ANSI.magenta}${T().icons.tool} [${event.call.name}]${ANSI.reset} ${ANSI.dim}${formatToolArgsPreview(event.call.arguments)}${ANSI.reset}\n`,
          );
          break;

        case "tool_call_end": {
          toolCalls++;
          emitActivity("整理工具结果");
          if (event.result.isError) hadToolError = true;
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
          // 底栏实时窗口占用 = 最近一步 prompt+completion（不跨步累加，否则多步 Tool Loop 会虚高数倍）
          lastWindowTokens =
            event.usage.promptTokens + event.usage.completionTokens;
          options.onUsageUpdate?.(lastWindowTokens);
          break;

        case "done":
          stopSpinner();
          options.onActivityChange?.(null);
          steps = event.steps;
          if (inReasoning) {
            output.write(ANSI.reset);
          }
          if (wroteTextInStep) {
            flushMarkdownIfOpen();
          }
          if (event.hitMaxSteps) {
            const reasonHint =
              event.stopReason === "doom_loop"
                ? `检测到重复调用死循环（${event.stopDetail ?? "相同工具重复触发"}），本轮提前收尾。`
                : event.stopReason === "error_streak"
                  ? `检测到连续工具报错（${event.stopDetail ?? "连续报错达到阈值"}），本轮提前收尾。`
                  : event.stopReason === "no_progress"
                    ? `检测到连续无进展空转（${event.stopDetail ?? "未产生新信息或写入"}），本轮提前收尾。`
                    : `已达到单轮最大步数硬顶 (${options.maxSteps})，本轮提前结束。`;
            output.write(
              `${ANSI.yellow}[提示] ${reasonHint}${ANSI.reset}\n`,
            );
          }
          if (options.showMeta) {
            const totalSec = ((performance.now() - turnStart) / 1000).toFixed(1);
            const ttftInfo =
              ttftMs !== null ? ` | ttft=${(ttftMs / 1000).toFixed(1)}s` : "";
            const tokenInfo = hasUsage
              ? ` | tokens: in=${totalPrompt} out=${totalCompletion}`
              : "";
            output.write(
              `${ANSI.dim}[steps=${event.steps}${ttftInfo} | total=${totalSec}s${tokenInfo}]${ANSI.reset}\n`,
            );
          }
          break;
      }
    }
  } finally {
    stopSpinner();
    options.onActivityChange?.(null);
  }

  return {
    steps,
    toolCalls,
    promptTokens: totalPrompt,
    completionTokens: totalCompletion,
    lastWindowTokens,
    durationMs: Math.round(performance.now() - turnStart),
    hadToolError,
  };
}

export interface StartReplOptions {
  client: LLMClient;
  config: AppConfig;
  tools: ToolRegistry;
  hooks: HookManager;
  patterns?: PatternRegistry;
  snapshots?: SnapshotManager;
  plugins: PluginKernel;
  customHooks?: ContextHook[];
  session: SessionTree;
  sessionsDir: string;
  debugMode?: boolean;
  initialPattern?: string;
  initialMode?: PermissionMode;
  reloadOverrides?: LoadConfigOverrides;
}

/**
 * 交互式终端 REPL（Stage 3：接入树形 JSONL 会话持久化 + /fork 分叉 + 小脑自动命名）
 */
export async function startRepl(opts: StartReplOptions): Promise<void> {
  let client = opts.client;
  let config = opts.config;
  let hookManager = opts.hooks;
  let session = opts.session;
  let currentModel = config.model;
  let currentFastModel = config.fastModel;
  let debugMode = Boolean(opts.debugMode);
  let permissionMode: PermissionMode = opts.initialMode ?? "auto";
  const patternRegistry = opts.patterns ?? createDefaultPatternRegistry();
  const snapshotManager =
    opts.snapshots ?? new SnapshotManager({ cwd: config.cwd });
  snapshotManager.setSessionId(session.sessionId);
  setActiveSnapshotManager(snapshotManager);
  let activePatternName =
    opts.initialPattern && patternRegistry.has(opts.initialPattern)
      ? opts.initialPattern
      : "react";
  /** 当前会话专属的最新 Plan 方案文件路径（多终端/多方案彼此隔离，不互相覆盖） */
  let currentPlanFile: string | null = null;
  let executingPlanFile: string | null = null;
  const sessionUsage = {
    turns: 0,
    steps: 0,
    toolCalls: 0,
    promptTokens: 0,
    completionTokens: 0,
    durationMs: 0,
  };
  const recordTurnUsage = (u: {
    steps: number;
    toolCalls: number;
    promptTokens: number;
    completionTokens: number;
    durationMs: number;
  }) => {
    sessionUsage.turns += 1;
    sessionUsage.steps += u.steps;
    sessionUsage.toolCalls += u.toolCalls;
    sessionUsage.promptTokens += u.promptTokens;
    sessionUsage.completionTokens += u.completionTokens;
    sessionUsage.durationMs += u.durationMs;
  };

  let currentAiActivity: AiActivityInfo | null = null;
  let aiSpinnerFrame = 0;
  let bottomDock: BottomDock | null = null;

  const askToolApproval = (call: {
    name: string;
    arguments: string;
  }): Promise<ApprovalDecision> => {
    if (!input.isTTY) return Promise.resolve("allow_once");
    const prevActivity = currentAiActivity;
    currentAiActivity = {
      label: `等待审批 [${call.name}]`,
      startedAt: prevActivity?.startedAt ?? performance.now(),
      showAbortHint: false,
    };
    bottomDock?.refresh();
    const preview = formatToolArgsPreview(call.arguments);
    output.write(
      `\n${ANSI.yellow}🛡 [审批] 允许执行 [${call.name}] ${preview} ?${ANSI.reset} ${ANSI.dim}(y 放行一次 / a 本会话放行 / n 拒绝)${ANSI.reset} `,
    );
    return new Promise<ApprovalDecision>((resolve) => {
      const wasRaw = input.isRaw;
      input.setRawMode(true);
      input.resume();
      const onKey = (chunk: Buffer | string) => {
        const key = (typeof chunk === "string" ? chunk : chunk.toString("utf-8"))
          .trim()
          .toLowerCase();
        input.off("data", onKey);
        if (!wasRaw) input.setRawMode(false);
        input.pause();
        currentAiActivity = prevActivity;
        bottomDock?.refresh();
        if (key === "a") {
          output.write(`${ANSI.green}→ 本会话自动放行 ${call.name}${ANSI.reset}\n`);
          resolve("allow_session");
        } else if (key === "y" || key === "") {
          output.write(`${ANSI.green}→ 放行一次${ANSI.reset}\n`);
          resolve("allow_once");
        } else {
          output.write(`${ANSI.red}→ 已拒绝${ANSI.reset}\n`);
          resolve("deny");
        }
      };
      input.on("data", onKey);
    });
  };

  const permissionHook = createPermissionHook({
    getMode: () => permissionMode,
    askApproval: askToolApproval,
  });
  hookManager.use(permissionHook);

  // 注册交互式 ask_user 工具（readOnly: true，在 Plan 模式下天然放行，支持鼠标左键点击 + ↑/↓ + 自定义填写）
  opts.tools.register(
    createAskUserTool(
      input.isTTY && output.isTTY
        ? (req) => promptInteractiveChoice(req)
        : undefined,
    ),
  );
  let configFingerprint = getConfigFingerprint(
    config.cwd,
    opts.reloadOverrides?.configPath,
    config.promptTemplateFile,
    config.themeFile,
  );

  const { colors: bc, icons: bi, name: activeThemeName } = T();
  const modelStatusLine = config.llmConfigured
    ? `Brain: ${currentModel} | Fast: ${currentFastModel}`
    : `${bc.warning}⚠ 尚未配置模型（${config.llmMissingReason ?? "请运行 /init"}）${bc.reset}`;
  console.log(
    `${bc.primary}╭─ ${bc.bold}${bi.assistant} ForkAgent v0.3${bc.reset} ${bc.muted}· Theme: ${activeThemeName} · Prompt: ${config.promptName}${bc.reset}`,
  );
  console.log(`${bc.primary}│${bc.reset} ${bc.muted}${modelStatusLine}${bc.reset}`);
  console.log(
    `${bc.primary}│${bc.reset} ${bc.muted}Session: ${session.sessionId}${session.title ? ` (${session.title})` : ""} | Nodes: ${session.getNodeCount()} | HEAD: ${session.headId ?? "root"}${bc.reset}`,
  );
  console.log(
    `${bc.primary}╰─${bc.reset} ${bc.muted}输入 / 或 $ 按 Tab 上下选命令与技能 · /theme 换主题 · Ctrl+C 保存退出${bc.reset}`,
  );
  const updateNotice = getUpdateNoticeAndScheduleCheck();
  if (updateNotice) {
    console.log(`${bc.warning}${updateNotice}${bc.reset}`);
  }
  console.log();

  let cachedModels: ModelInfo[] = [];
  const getEffectiveModelsList = (): ModelInfo[] => {
    const seen = new Set<string>();
    const out: ModelInfo[] = [];
    const pushIfNew = (m: ModelInfo) => {
      if (!m.id || seen.has(m.id)) return;
      seen.add(m.id);
      out.push(m);
    };
    for (const m of cachedModels) pushIfNew(m);
    if (currentModel) pushIfNew({ id: currentModel, label: "当前大脑模型" });
    if (currentFastModel) pushIfNew({ id: currentFastModel, label: "当前小脑模型" });
    const provList = Object.values(config.providers);
    const multi = provList.length > 1;
    for (const p of provList) {
      if (p.defaultModel) {
        pushIfNew({
          id: multi ? `${p.name}/${p.defaultModel}` : p.defaultModel,
          label: `[${p.name} · ${p.api}] 默认大脑`,
        });
      }
      if (p.fastModel) {
        pushIfNew({
          id: multi ? `${p.name}/${p.fastModel}` : p.fastModel,
          label: `[${p.name} · ${p.api}] 默认小脑`,
        });
      }
    }
    return out;
  };
  const prefetchGatewayModels = () => {
    if (!config.llmConfigured || !client.listModels) return;
    void client
      .listModels()
      .then((list) => {
        if (list.length > 0) cachedModels = list;
      })
      .catch(() => {});
  };

  const syncSubagentRuntime = () => {
    const mgr = opts.plugins.getService<SubagentManager>("subagent");
    mgr?.updateRuntimeLLM({
      client,
      model: currentModel,
      fastModel: currentFastModel,
    });
  };

  const applyFreshConfig = () => {
    const next = loadConfig({
      cwd: config.cwd,
      configPath: opts.reloadOverrides?.configPath,
      prompt: opts.reloadOverrides?.prompt,
      theme: opts.reloadOverrides?.theme,
    });
    config = next;
    currentModel = next.model;
    currentFastModel = next.fastModel;
    client = createLLMClientFromConfig(next);
    syncSubagentRuntime();
    configFingerprint = getConfigFingerprint(
      next.cwd,
      opts.reloadOverrides?.configPath,
      next.promptTemplateFile,
      next.themeFile,
    );
    prefetchGatewayModels();
  };

  // 新用户首次启动未配置模型时：立即给出醒目提示，并在交互式终端一键引导快速配好
  if (!config.llmConfigured) {
    if (input.isTTY && output.isTTY) {
      const startPick = await promptInteractiveChoice({
        question: `检测到${config.llmMissingReason ?? "尚未配置大模型"}，是否现在快速配置？`,
        options: [
          {
            label: "立即快速配置（推荐 · 30 秒搞定）",
            description: "选择服务商、填入 API Key 并自动拉取可选模型（独立保存在 ~/.forkagent/provider.yml）",
          },
          {
            label: "稍后再配（先进入命令行浏览功能）",
            description: "进入后随时输入 /init 即可打开配置向导",
          },
        ],
        allowCustom: false,
      });
      if (!startPick.cancelled && startPick.selectedIndex === 0) {
        const wiz = await runInitWizard({ cwd: config.cwd, autoTriggered: true });
        if (wiz.saved) {
          applyFreshConfig();
          if (config.llmConfigured) {
            console.log(
              `${ANSI.green}✓ 模型已就绪: ${currentModel} (${config.baseUrl})，现在可以直接输入问题开始对话！${ANSI.reset}\n`,
            );
          }
        }
      } else {
        console.log(
          `${ANSI.yellow}💡 提示: 当前尚未配置大模型，发送对话前请先输入 /init 完成配置。${ANSI.reset}\n`,
        );
      }
    } else {
      console.log(
        `${ANSI.yellow}💡 [首次使用提示] ${config.llmMissingReason ?? "尚未配置大模型"} — 请运行 \`forkagent --init\` 或在对话中输入 \`/init\` 快速配置（独立保存在 ~/.forkagent/provider.yml）。${ANSI.reset}\n`,
      );
    }
  } else {
    // 后台零阻塞预拉取网关模型元数据，自动适配各模型真实 contextWindow 与 /model Tab 补全
    prefetchGatewayModels();
  }

  const getEffectiveContextMaxTokens = (): number => {
    const meta = cachedModels.find((m) => m.id === currentModel);
    if (meta?.contextWindow && meta.contextWindow > 1000) {
      return meta.contextWindow;
    }
    return config.contextMaxTokens;
  };
  /** 当前会话分支激活的粘性技能（多轮保持，避免第 2 轮追问“继续”丢失 SOP；可用 /skill off 卸载） */
  let activeSkills: SkillMeta[] = [];
  const activeSkillSources = new Map<
    string,
    "manual" | "inline" | "router" | "slash"
  >();
  const copyBuffer = new CopyBuffer();
  const recentImages: ImageAttachment[] = [];
  let recentCommands: string[] = loadUserPreferences().recentCommands ?? [];
  let commandStats: Record<string, CommandUsageEntry> = loadCommandUsageStats();

  // 如果是恢复的历史会话，自动在终端回放之前的对话内容（同时把历史中的代码块/表格加入 CopyBuffer）
  if (session.getNodeCount() > 0) {
    printSessionReplay(
      session.getActiveMessages(config.systemPrompt),
      copyBuffer,
      20,
      config.userName,
    );
  }

  /** 检测 YAML 配置文件是否变更，若变更则无感热更新（保留当前对话树） */
  function autoReloadIfChanged(): void {
    const latest = getConfigFingerprint(
      config.cwd,
      opts.reloadOverrides?.configPath,
      config.promptTemplateFile,
      config.themeFile,
    );
    if (latest === configFingerprint) return;

    const prev = {
      baseUrl: config.baseUrl,
      model: currentModel,
      fastModel: currentFastModel,
      maxSteps: config.maxSteps,
      systemPrompt: config.systemPrompt,
      themeName: config.themeName,
    };

    try {
      const next = loadConfig({
        cwd: config.cwd,
        configPath: opts.reloadOverrides?.configPath,
        prompt: opts.reloadOverrides?.prompt,
        theme: opts.reloadOverrides?.theme,
      });
      configFingerprint = getConfigFingerprint(
        next.cwd,
        opts.reloadOverrides?.configPath,
        next.promptTemplateFile,
        next.themeFile,
      );
      config = next;
      currentModel = next.model;
      currentFastModel = next.fastModel;
      client = createLLMClientFromConfig(next);
      syncSubagentRuntime();
      const disabledHookSet = new Set(
        next.disabledHooks.map((n) => n.toLowerCase()),
      );
      for (const h of hookManager.list()) {
        hookManager.setEnabled(h.name, !disabledHookSet.has(h.name.toLowerCase()));
      }
      opts.plugins.updatePluginConfigs(next.pluginConfigs);
      cachedModels = [];
      try {
        setActiveTheme(loadTheme(next.cwd, next.themeName));
      } catch {
        // 保留原主题
      }

      const changes: string[] = [];
      if (prev.baseUrl !== next.baseUrl) changes.push(`base_url=${next.baseUrl}`);
      if (prev.model !== next.model) changes.push(`model=${next.model}`);
      if (prev.fastModel !== next.fastModel) changes.push(`fast_model=${next.fastModel}`);
      if (prev.maxSteps !== next.maxSteps) changes.push(`max_steps=${next.maxSteps}`);
      if (prev.themeName !== next.themeName) changes.push(`theme=${next.themeName}`);
      if (prev.systemPrompt !== next.systemPrompt) changes.push("system_prompt=已更新");

      if (changes.length > 0) {
        console.log(
          `${ANSI.dim}[配置已自动热更新] ${changes.join(" | ")}${ANSI.reset}`,
        );
      }
    } catch (err) {
      configFingerprint = latest;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `${ANSI.red}[配置热更新失败，保留原配置] ${msg}${ANSI.reset}`,
      );
    }
  }

  // 从当前项目/目录加载持久化输入历史（按整条输入存储，保留多行内容）
  const inputHistory: string[] = loadInputHistory(config.cwd);

  // 固定贴底状态栏快照指标（在每轮开始/结束刷新，供 DECSTBM 底栏与 AI 实时过程共享）
  let cachedContextUsedTokens = 0;
  let cachedGitBranch: string | null = readGitBranchFast(config.cwd);
  let cachedRunningSubagents = 0;

  /** 记录最近一次 API 真实回传的窗口占用（prompt+completion），启动/恢复会话时优先从 HEAD 节点还原 */
  let lastReportedWindowTokens = session.getHeadWindowTokens();

  const syncWindowTokensFromSession = () => {
    lastReportedWindowTokens = session.getHeadWindowTokens();
  };

  const getContextWindowInfo = (): {
    tokens: number;
    source: "api" | "estimate";
  } => {
    if (lastReportedWindowTokens > 0) {
      return { tokens: lastReportedWindowTokens, source: "api" };
    }
    const estimated = analyzeContextBudget(
      session.getActiveMessages(config.systemPrompt),
      opts.tools.list().map((t) => t.definition),
    ).totalTokens;
    return { tokens: estimated, source: "estimate" };
  };

  const refreshStatusMetrics = () => {
    // 优先采用 API 真实 usage（执行中每步回传，或从 SessionTree HEAD 节点还原）；无真实值时回退本地启发式估算
    cachedContextUsedTokens = getContextWindowInfo().tokens;
    cachedGitBranch = readGitBranchFast(config.cwd);
    cachedRunningSubagents =
      opts.plugins
        .getService<SubagentManager>("subagent")
        ?.listJobs()
        .filter((j) => j.status === "running").length ?? 0;
  };

  const renderCurrentStatusBar = (termCols: number): string => {
    const activePat = patternRegistry.get(activePatternName);
    const aiActivity = currentAiActivity
      ? { ...currentAiActivity, frameIndex: aiSpinnerFrame++ }
      : null;
    return renderStatusBar(
      {
        model: currentModel,
        fastModel: currentFastModel,
        contextUsedTokens: cachedContextUsedTokens,
        contextMaxTokens: getEffectiveContextMaxTokens(),
        compactThreshold: config.contextCompactThreshold,
        gitBranch: cachedGitBranch,
        promptName: config.promptName,
        themeName: config.themeName,
        activeSkillCount: activeSkills.length,
        runningSubagents: cachedRunningSubagents,
        debugMode,
        permissionMode,
        patternBadge:
          activePat && activePat.name !== "react"
            ? `${activePat.icon} ${activePat.label}`
            : undefined,
        aiActivity,
      },
      termCols,
    );
  };

  bottomDock = new BottomDock({
    renderLine: renderCurrentStatusBar,
  });

  const bindTurnActivity = (prefix?: string) => {
    if (!bottomDock?.isActive()) return undefined;
    bottomDock.startAutoRefresh(100);
    return (activity: AiActivityInfo | null) => {
      if (activity) {
        currentAiActivity = prefix
          ? { ...activity, label: `${prefix}${activity.label}` }
          : activity;
        bottomDock?.refresh();
      } else {
        currentAiActivity = null;
        refreshStatusMetrics();
        bottomDock?.stopAutoRefresh(true);
      }
    };
  };

  // 执行期间实时回传窗口占用给底栏（非 TTY 同样记录，供 /usage /context 与会话持久化复用）
  const bindTurnUsageUpdates = () => {
    return (windowTokens: number) => {
      if (windowTokens > 0) {
        lastReportedWindowTokens = windowTokens;
        cachedContextUsedTokens = windowTokens;
      }
    };
  };

  const printSessionExitSummary = async () => {
    bottomDock?.detach();
    await opts.plugins.disposeAll();
    if (session.getNodeCount() === 0) {
      session.deleteIfEmpty();
      console.log("Bye!");
      return;
    }
    console.log(
      `\n${ANSI.cyan}会话已保存${ANSI.reset}: ${ANSI.green}${session.sessionId}${ANSI.reset}${session.title ? ` (${session.title})` : ""} ${ANSI.dim}[保留 ${config.sessionRetentionDays} 天]${ANSI.reset}`,
    );
    console.log(
      `${ANSI.dim}下次恢复: bun start -- -s ${session.sessionId}  (或 bun start -- -s 上下键选择)${ANSI.reset}`,
    );
    console.log("Bye!");
  };

  refreshStatusMetrics();
  bottomDock.attach();

  try {
  while (true) {
    const { colors: pc, icons: pi } = T();
    const headTag = session.headId
      ? `${pc.muted}@${session.headId}${pc.reset}`
      : "";
    const debugTag = debugMode ? `${pc.warning}[DEBUG] ${pc.reset}` : "";
    refreshStatusMetrics();
    bottomDock.refresh();

    const displayUser = config.userName || DEFAULT_USER_NAME;
    const inputResult = await readInteractiveInput({
      prompt: `${debugTag}${pc.user}${pi.user} ${displayUser}${headTag}${pc.user}>${pc.reset} `,
      history: inputHistory,
      readClipboard: async () => {
        const clip = await readSystemClipboard(config.cwd);
        if (clip.kind === "image") {
          return { kind: "image", image: clip.attachment };
        }
        if (clip.kind === "text") {
          return { kind: "text", text: clip.text };
        }
        return null;
      },
      resolveDroppedImage: (rawText) =>
        loadImageFileAsAttachment(rawText, config.cwd),
      statusLine: renderCurrentStatusBar,
      completionCtx: {
        getPromptProfiles: () => listPromptProfiles(config.cwd),
        getSkills: () => config.skills,
        getCachedModels: () => getEffectiveModelsList(),
        getSessions: () => SessionTree.listSessions(opts.sessionsDir),
        getCopyableBlocks: () => copyBuffer.list(),
        getThemes: () => listThemes(config.cwd),
        getPlugins: () => opts.plugins.list(),
        getPluginCommands: () => opts.plugins.listCommands(),
        getSubagents: () =>
          opts.plugins.getService<SubagentManager>("subagent")?.listStatuses() ??
          [],
        getPatterns: () => patternRegistry.list(),
        getWorkflows: () => discoverWorkflows(config.cwd),
        getPlans: () =>
          listPlans(join(config.cwd, ".forkagent", "plans"), config.planRetentionDays),
        getCheckoutTargets: () => session.listCheckoutCandidates(),
        getSnapshots: () => snapshotManager.list(),
        getProviders: () => Object.values(config.providers),
        getRecentCommands: () => recentCommands,
        getCommandStats: () => commandStats,
        getSituation: () => {
          const maxTok = getEffectiveContextMaxTokens();
          return {
            llmConfigured: config.llmConfigured,
            inPlanMode: permissionMode === "plan",
            hasPendingPlan: Boolean(currentPlanFile),
            contextRatio: maxTok > 0 ? cachedContextUsedTokens / maxTok : 0,
            snapshotCount: snapshotManager.list().length,
            nodeCount: session.getNodeCount(),
            hasHistorySessions: SessionTree.listSessions(opts.sessionsDir).length > 1,
          };
        },
        getCwd: () => config.cwd,
      },
    });
    if (inputResult === null) {
      await printSessionExitSummary();
      break;
    }
    const line = inputResult.text;
    const pendingImages = inputResult.images;

    const trimmed = line.trim();
    if (!trimmed) continue;

    appendInputHistory(config.cwd, trimmed, inputHistory);

    autoReloadIfChanged();

    let userInputForTurn: string | null = trimmed;
    let oneShotPattern: AgentPattern | undefined;
    let oneShotPatternArgs: string | undefined;

    if (trimmed.startsWith("/")) {
      // 支持 `/技能名 [补充任务]` 一步直达立刻执行该技能
      const [firstTok, ...restToks] = trimmed.split(/\s+/);
      const maybeSkillName = firstTok!.slice(1).toLowerCase();
      const matchedSkill = config.skills.find(
        (s) => s.name.toLowerCase() === maybeSkillName,
      );

      if (matchedSkill) {
        if (!activeSkills.some((x) => x.name === matchedSkill.name)) {
          activeSkills.push(matchedSkill);
          activeSkillSources.set(matchedSkill.name, "slash");
        }
        const extraTask = restToks.join(" ").trim();
        console.log(
          `${ANSI.dim}⚡ [直接执行技能] ${matchedSkill.name}${ANSI.reset}`,
        );
        userInputForTurn =
          extraTask || `请严格按照技能 ${matchedSkill.name} 的步骤执行。`;
      } else if (
        firstTok!.toLowerCase() === "/grill-me" ||
        (firstTok!.toLowerCase() === "/plan" &&
          restToks.length > 0 &&
          restToks[0]!.toLowerCase() === "/grill-me")
      ) {
        // 支持 `/grill-me <需求>` 与组合写法 `/plan /grill-me <需求>`：进入只读 Plan 模式并启动交互式设计拷问
        permissionMode = "plan";
        permissionHook.resetSessionApprovals();
        const isCombined = firstTok!.toLowerCase() === "/plan";
        const rawTopic = isCombined
          ? trimmed.replace(/^\/plan\s+\/grill-me\b/i, "").trim()
          : trimmed.replace(/^\/grill-me\b/i, "").trim();
        console.log(
          `${ANSI.yellow}🔥 [Grill-Me 逐题拷问 · 只读 Plan 模式]${ANSI.reset} ${ANSI.dim}每轮只问 1 个关键决策，根据你的回答动态推进，对齐后再出最终 Plan${ANSI.reset}`,
        );
        userInputForTurn = buildGrillMePrompt(rawTopic);
      } else if (
        firstTok!.toLowerCase() === "/plan" &&
        restToks.length > 0 &&
        !["on", "off", "list", "reject", "cancel", "clean"].includes(
          restToks[0]!.toLowerCase(),
        )
      ) {
        // 支持 `/plan <任务描述>` 一步直达：自动开启只读 Plan 模式并注入结构化规划指令立刻执行
        permissionMode = "plan";
        permissionHook.resetSessionApprovals();
        const planTask = trimmed.slice(firstTok!.length).trim();
        console.log(
          `${ANSI.yellow}📋 [已开启只读 Plan 模式]${ANSI.reset} ${ANSI.dim}正在只读调研并制定方案（不会修改文件，确认后可输入 /plan off 恢复执行）${ANSI.reset}`,
        );
        userInputForTurn =
          `[Plan 只读规划指令] 当前处于只读 Plan 模式，禁止修改任何文件或执行写命令。` +
          `调研纪律：最多用 3~5 步并行只读工具（glob / grep / read）快速摸清核心结构，不要陷入逐文件精读，尽快收束并输出结构清晰的实施计划（包含：现状诊断、按优先级排列的改造方案、涉及文件与步骤、验证方式），末尾等待用户确认后再动手。\n\n` +
          `用户需求：${planTask}`;
      } else if (
        firstTok!.toLowerCase() === "/proceed" ||
        firstTok!.toLowerCase() === "/plando" ||
        firstTok!.toLowerCase() === "/go"
      ) {
        // 一键批准 Plan 方案并执行：自动解除只读 Plan 模式，无需手动 /plan off
        let rawNote = trimmed.slice(firstTok!.length).trim();
        let nextMode: PermissionMode = "auto";
        if (rawNote === "--ask" || rawNote.startsWith("--ask ")) {
          nextMode = "ask";
          rawNote = rawNote.slice("--ask".length).trim();
        }
        permissionMode = nextMode;
        permissionHook.resetSessionApprovals();
        const modeLabel =
          nextMode === "ask" ? "ask（每步写操作询问审批）" : "auto（自动执行）";

        // 绑定当前会话专属的 Plan 文件（若用户指定了具体 .md 文件名也支持直接加载）
        let planFileToRun = currentPlanFile;
        const firstNoteTok = rawNote.split(/\s+/)[0] ?? "";
        if (firstNoteTok.endsWith(".md")) {
          const candidate = join(config.cwd, ".forkagent", "plans", firstNoteTok);
          if (existsSync(candidate)) {
            planFileToRun = candidate;
            rawNote = rawNote.slice(firstNoteTok.length).trim();
          }
        }

        let planContext = "";
        if (planFileToRun && existsSync(planFileToRun)) {
          const rec = loadPlan(planFileToRun, config.planRetentionDays);
          if (rec?.body) {
            updatePlanStatus(planFileToRun, "running");
            executingPlanFile = planFileToRun;
            planContext = `\n\n[已批准的方案原文 (${rec.fileName})]:\n${rec.body}`;
          }
        }

        console.log(
          `${ANSI.green}🚀 [已批准计划 · 切换至 ${modeLabel}]${ANSI.reset} ${ANSI.dim}${planFileToRun ? `(${planFileToRun}) ` : ""}开始按方案逐步实现并运行测试验证...${ANSI.reset}`,
        );
        const scopeClause = rawNote
          ? `\n用户补充执行范围/要求：${rawNote}`
          : "";
        userInputForTurn =
          `[执行批准指令] 用户已批准本会话的 Plan 方案，已自动解除只读限制（当前模式: ${nextMode}）。` +
          `请严格按照已批准的实施计划逐步动手修改代码，每完成一个阶段务必运行测试确保全部通过，完成后简要汇报改动与验证结果。${scopeClause}${planContext}`;
      } else if (
        firstTok!.toLowerCase() === "/goal" ||
        firstTok!.toLowerCase() === "/task"
      ) {
        const rawGoalArg = trimmed.slice(firstTok!.length).trim();
        const parsedGoal = parseGoalArgs(rawGoalArg);
        const goalsDir = join(config.cwd, ".forkagent", "goals");

        if (parsedGoal.subcommand === "list") {
          const recs = listGoalRecords(goalsDir);
          if (recs.length === 0) {
            console.log(
              `${ANSI.dim}暂无自治目标记录。用法: /goal [--verify "bun test"] [--max-rounds 10] <目标>${ANSI.reset}\n`,
            );
          } else {
            console.log(`\n自治目标记录 (${recs.length}) — 目录: ${goalsDir}`);
            for (const r of recs.slice(0, 15)) {
              const badge =
                r.status === "done"
                  ? `${ANSI.green}[done]${ANSI.reset}`
                  : r.status === "stopped"
                    ? `${ANSI.yellow}[stopped]${ANSI.reset}`
                    : r.status === "failed"
                      ? `${ANSI.red}[failed]${ANSI.reset}`
                      : `${ANSI.cyan}[running]${ANSI.reset}`;
              const rem =
                r.status === "done"
                  ? `剩余 ${r.remainingHours}h`
                  : `剩余 ${r.remainingDays} 天`;
              console.log(
                `  - ${ANSI.cyan}${r.fileName}${ANSI.reset} ${badge} (${r.rounds}/${r.maxRounds}轮 · ${rem}) — ${r.goal}`,
              );
            }
            console.log("");
          }
          continue;
        }

        if (parsedGoal.subcommand === "clean") {
          const n = cleanAllGoals(goalsDir);
          console.log(`${ANSI.green}已清理 ${n} 个自治目标记录文件。${ANSI.reset}\n`);
          continue;
        }

        if (parsedGoal.subcommand === "show") {
          const recs = listGoalRecords(goalsDir);
          if (recs.length === 0) {
            console.log(`${ANSI.dim}暂无自治目标记录。${ANSI.reset}\n`);
            continue;
          }
          const hit = parsedGoal.target
            ? recs.find(
                (r) =>
                  r.fileName === parsedGoal.target ||
                  r.fileName.includes(parsedGoal.target!),
              )
            : recs[0];
          if (!hit) {
            console.log(
              `${ANSI.yellow}未找到匹配的 Goal 记录: ${parsedGoal.target}（用 /goal list 查看）${ANSI.reset}\n`,
            );
            continue;
          }
          console.log(`\n${ANSI.cyan}── ${hit.fileName} ──${ANSI.reset}`);
          console.log(readFileSync(hit.filePath, "utf-8").trim());
          console.log("");
          continue;
        }

        if (!parsedGoal.goal) {
          console.log(
            `${ANSI.yellow}用法: /goal [--verify "bun test"] [--max-rounds 10] <总目标>${ANSI.reset}\n`,
          );
          continue;
        }
        if (!config.llmConfigured) {
          console.log(
            `${ANSI.yellow}⚠ 尚未配置大模型（${config.llmMissingReason ?? "未配置"}），请先输入 /init 完成配置后再启动 /goal。${ANSI.reset}\n`,
          );
          continue;
        }

        // 若此前停在只读 Plan 模式，启动 /goal 时自动切回 auto 放开执行权限
        if (permissionMode === "plan") {
          permissionMode = "auto";
          permissionHook.resetSessionApprovals();
        }

        // Goal = Skill + Loop：若目标文本中带 $skill-name，自动继承该 Skill 的 SOP / verify / max_rounds / done_criteria
        const { skills: goalSkills } = extractInlineSkillMentions(
          parsedGoal.goal,
          config.skills,
        );
        const primarySkill = goalSkills[0];
        let skillSopBody: string | undefined;
        if (primarySkill && existsSync(primarySkill.filePath)) {
          try {
            skillSopBody = parseSkillFrontmatter(
              readFileSync(primarySkill.filePath, "utf-8"),
            ).body;
          } catch {
            // 忽略读取异常
          }
        }
        const effectiveVerifyCmd = parsedGoal.verifyCmd ?? primarySkill?.verify;
        const effectiveMaxRounds = rawGoalArg.includes("--max-rounds")
          ? parsedGoal.maxRounds
          : (primarySkill?.maxRounds ?? parsedGoal.maxRounds);
        const effectiveDoneCriteria = primarySkill?.doneCriteria ?? [];

        const goalStart = performance.now();
        const goalRec = createGoalRecord(goalsDir, {
          sessionId: session.sessionId,
          goal: parsedGoal.goal,
          verifyCmd: effectiveVerifyCmd,
          maxRounds: effectiveMaxRounds,
        });

        const { colors: gc } = T();
        const skillTag = primarySkill ? ` · Skill: $${primarySkill.name}` : "";
        const dodTag =
          effectiveDoneCriteria.length > 0
            ? ` · DoD: ${effectiveDoneCriteria.length} 条`
            : "";
        console.log(
          `${gc.primary}╭─ 🎯 启动持久自治目标 (/goal)${gc.reset} ${gc.muted}(最多 ${effectiveMaxRounds} 轮${skillTag}${effectiveVerifyCmd ? ` · 验收: ${effectiveVerifyCmd}` : ""}${dodTag})${gc.reset}\n` +
            `${gc.primary}╰─${gc.reset} ${parsedGoal.goal} ${gc.muted}(随时按 Ctrl+C 安全刹车)${gc.reset}\n`,
        );

        let roundPrompt = buildGoalInitialPrompt(
          parsedGoal.goal,
          effectiveVerifyCmd,
          effectiveMaxRounds,
          primarySkill
            ? {
                skillName: primarySkill.name,
                sopBody: skillSopBody,
                doneCriteria: effectiveDoneCriteria,
              }
            : undefined,
        );
        let totalGoalSteps = 0;
        let idleRounds = 0;
        let finalStatus: "done" | "stopped" | "failed" = "stopped";
        let completedRounds = 0;

        for (let round = 1; round <= effectiveMaxRounds; round++) {
          completedRounds = round;
          console.log(
            `${ANSI.dim}──── 🎯 [Goal 第 ${round}/${effectiveMaxRounds} 轮] ────${ANSI.reset}`,
          );

          let goalMessages = session.getActiveMessages(config.systemPrompt);
          // 每轮自动检查上下文预算，必要时小脑无损压缩防爆窗
          const gBudget = analyzeContextBudget(goalMessages);
          const gTrigger = Math.floor(
            getEffectiveContextMaxTokens() * config.contextCompactThreshold,
          );
          const gHistory = goalMessages.filter((m) => m.role !== "system");
          if (
            gBudget.totalTokens >= gTrigger &&
            gHistory.length > config.contextKeepRecent
          ) {
            console.log(
              `${ANSI.dim}🗜️ [Goal 自动压缩上下文] ~${gBudget.totalTokens} tokens，小脑无损压缩中...${ANSI.reset}`,
            );
            try {
              const compacted = await compactHistoryWithFastModel({
                client,
                fastModel: currentFastModel,
                historyMessages: gHistory,
                keepRecentMessages: config.contextKeepRecent,
              });
              session.appendCompaction({
                summary: compacted.summary,
                compactedCount: compacted.compactedCount,
              });
              goalMessages = session.getActiveMessages(config.systemPrompt);
            } catch {
              // 压缩失败不阻断目标推进
            }
          }

          goalMessages.push({ role: "user", content: roundPrompt });
          const prevLen = goalMessages.length;

          const roundAbort = new AbortController();
          const onGoalSigint = () => roundAbort.abort();
          process.once("SIGINT", onGoalSigint);

          try {
            const turnRes = await runAgentTurn({
              client,
              model: currentModel,
              messages: goalMessages,
              tools: opts.tools,
              hooks: hookManager,
              cwd: config.cwd,
              maxSteps: config.maxSteps,
              copyBuffer,
              signal: roundAbort.signal,
              showMeta: true,
              onActivityChange: bindTurnActivity(`目标 #${round} · `),
              onUsageUpdate: bindTurnUsageUpdates(),
            });
            totalGoalSteps += turnRes.steps;
            recordTurnUsage(turnRes);

            session.appendMessage({ role: "user", content: roundPrompt });
            const added = goalMessages.slice(prevLen);
            added.forEach((m, idx) => {
              const isFinalAssistant =
                idx === added.length - 1 &&
                m.role === "assistant" &&
                turnRes.lastWindowTokens > 0;
              session.appendMessage(
                m,
                isFinalAssistant
                  ? { windowTokens: turnRes.lastWindowTokens }
                  : undefined,
              );
            });

            const lastAssistant = [...added]
              .reverse()
              .find((m) => m.role === "assistant" && m.content.trim().length > 0);
            const replyText = lastAssistant?.content ?? "";
            const hadToolCall = added.some(
              (m) =>
                m.role === "tool" ||
                (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0),
            );

            if (hasGoalDoneSignal(replyText)) {
              if (effectiveVerifyCmd) {
                console.log(
                  `${ANSI.dim}🔍 [Goal 硬验收门禁] 正在执行: ${effectiveVerifyCmd}${ANSI.reset}`,
                );
                const verifyRes = await runGoalVerifyCommand(
                  effectiveVerifyCmd,
                  config.cwd,
                  roundAbort.signal,
                );
                if (!verifyRes.ok) {
                  console.log(
                    `${ANSI.red}✗ [硬验收未通过] exit_code=${verifyRes.exitCode}，自动驳回并进入下一轮修复...${ANSI.reset}\n`,
                  );
                  idleRounds = 0;
                  roundPrompt = buildGoalContinuePrompt({
                    round: round + 1,
                    maxRounds: effectiveMaxRounds,
                    goal: parsedGoal.goal,
                    verifyFailure: verifyRes.output,
                  });
                  continue;
                }
                console.log(
                  `${ANSI.green}✓ [硬验收通过] exit_code=0${ANSI.reset}`,
                );
              }
              if (effectiveDoneCriteria.length > 0) {
                console.log(
                  `${ANSI.dim}🧠 [Goal DoD 软验收] 正在由小脑 (${currentFastModel}) 逐条核验 ${effectiveDoneCriteria.length} 项完成标准...${ANSI.reset}`,
                );
                const evalRes = await evaluateGoalDoneCriteria({
                  client,
                  fastModel: currentFastModel,
                  goal: parsedGoal.goal,
                  doneCriteria: effectiveDoneCriteria,
                  finalReply: replyText,
                  signal: roundAbort.signal,
                });
                if (!evalRes.passed) {
                  console.log(
                    `${ANSI.red}✗ [DoD 审核未通过] 缺失项: ${evalRes.missing.join("；")}，自动驳回继续补齐...${ANSI.reset}\n`,
                  );
                  idleRounds = 0;
                  roundPrompt = buildGoalContinuePrompt({
                    round: round + 1,
                    maxRounds: effectiveMaxRounds,
                    goal: parsedGoal.goal,
                    criteriaMissing: evalRes.missing,
                  });
                  continue;
                }
                console.log(
                  `${ANSI.green}✓ [DoD 软验收通过] 所有完成标准已核验达标${ANSI.reset}`,
                );
              }
              finalStatus = "done";
              break;
            }

            // 停滞保护：连续 2 轮无工具调用且未标记完成，说明卡住或等待人类输入
            if (!hadToolCall) {
              idleRounds++;
              if (idleRounds >= 2) {
                console.log(
                  `${ANSI.yellow}⏸ [Goal 自动暂停] 连续 2 轮无工具进展且未完成，已交还控制权给你。${ANSI.reset}\n`,
                );
                finalStatus = "stopped";
                break;
              }
            } else {
              idleRounds = 0;
            }

            roundPrompt = buildGoalContinuePrompt({
              round: round + 1,
              maxRounds: effectiveMaxRounds,
              goal: parsedGoal.goal,
            });
          } catch (err) {
            if (roundAbort.signal.aborted) {
              console.log(
                `\n${ANSI.yellow}⏹ [Goal 已由用户 Ctrl+C 刹车] 已保留前 ${round} 轮所有进度。${ANSI.reset}\n`,
              );
              finalStatus = "stopped";
            } else {
              console.error(
                `\n${ANSI.red}[Goal 异常中止] ${err instanceof Error ? err.message : String(err)}${ANSI.reset}\n`,
              );
              finalStatus = "failed";
            }
            break;
          } finally {
            process.off("SIGINT", onGoalSigint);
            updateGoalRecord(goalRec.filePath, {
              status: finalStatus === "done" ? "done" : "running",
              goal: parsedGoal.goal,
              verifyCmd: effectiveVerifyCmd,
              rounds: completedRounds,
              maxRounds: effectiveMaxRounds,
              createdAt: goalRec.createdAt,
            });
          }
        }

        updateGoalRecord(goalRec.filePath, {
          status: finalStatus,
          goal: parsedGoal.goal,
          verifyCmd: effectiveVerifyCmd,
          rounds: completedRounds,
          maxRounds: effectiveMaxRounds,
          createdAt: goalRec.createdAt,
        });

        const elapsedSec = ((performance.now() - goalStart) / 1000).toFixed(1);
        if (finalStatus === "done") {
          console.log(
            `${ANSI.green}🏁 [Goal 目标已彻底达成]${ANSI.reset} ${ANSI.dim}共 ${completedRounds} 轮 · ${totalGoalSteps} 步 · ${elapsedSec}s（记录保留 ${DEFAULT_GOAL_DONE_RETENTION_HOURS}h 后自动清理）${ANSI.reset}\n`,
          );
        } else if (completedRounds >= effectiveMaxRounds && finalStatus !== "failed") {
          console.log(
            `${ANSI.yellow}⚠ [Goal 达到最大轮次上限 (${effectiveMaxRounds})]${ANSI.reset} ${ANSI.dim}共 ${totalGoalSteps} 步 · ${elapsedSec}s，可增大 --max-rounds 继续推进。${ANSI.reset}\n`,
          );
        }
        continue;
      } else if (
        firstTok!.toLowerCase() === "/pattern" ||
        firstTok!.toLowerCase() === "/arch"
      ) {
        const rawPatArg = trimmed.slice(firstTok!.length).trim();
        if (!rawPatArg || rawPatArg.toLowerCase() === "list") {
          const allPats = patternRegistry.list();
          console.log(`\nAgent 执行范式 (当前: ${ANSI.cyan}${activePatternName}${ANSI.reset}):`);
          for (const p of allPats) {
            const mark = p.name === activePatternName ? `${ANSI.green}*${ANSI.reset}` : " ";
            const srcTag = p.source === "plugin" ? " [plugin]" : "";
            console.log(
              `  ${mark} ${p.icon} ${ANSI.cyan}${p.name.padEnd(14)}${ANSI.reset} ${p.description}${ANSI.dim}${srcTag}${ANSI.reset}`,
            );
          }
          const wfs = discoverWorkflows(config.cwd);
          if (wfs.length > 0) {
            console.log(`\n已发现确定性工作流 (用法: /pattern workflow <名称> [参数]):`);
            for (const w of wfs) {
              console.log(
                `    ⛓ ${ANSI.cyan}${w.name.padEnd(14)}${ANSI.reset} ${w.description} ${ANSI.dim}(${w.steps.length} 节点 · ${w.source})${ANSI.reset}`,
              );
            }
          }
          console.log(
            `\n${ANSI.dim}用法: /pattern <名称> 持久切换 · /pattern <名称> <任务> 单次运行${ANSI.reset}\n`,
          );
          continue;
        }

        const spIdx = rawPatArg.indexOf(" ");
        const targetPatName = (
          spIdx === -1 ? rawPatArg : rawPatArg.slice(0, spIdx)
        ).toLowerCase();
        const trailingTask = spIdx === -1 ? "" : rawPatArg.slice(spIdx + 1).trim();
        const foundPat = patternRegistry.get(targetPatName);
        if (!foundPat) {
          console.log(
            `${ANSI.yellow}未找到执行范式 "${targetPatName}"，可用: ${patternRegistry
              .list()
              .map((p) => p.name)
              .join(" | ")}${ANSI.reset}\n`,
          );
          continue;
        }

        if (!trailingTask) {
          activePatternName = foundPat.name;
          console.log(
            `${ANSI.green}${foundPat.icon} 已切换执行范式为 [${foundPat.label}] (${foundPat.name})${ANSI.reset} ${ANSI.dim}— ${foundPat.description}（仅本会话生效）${ANSI.reset}\n`,
          );
          continue;
        }

        // 单次以指定范式执行任务（不改变会话默认范式）
        oneShotPattern = foundPat;
        if (foundPat.name === "workflow") {
          oneShotPatternArgs = trailingTask;
          userInputForTurn = trailingTask;
        } else if (foundPat.name === "reflexion") {
          const optMatch = trailingTask.match(
            /^((?:--(?:max-iters|threshold)\s+\d+\s*)+)([\s\S]*)$/,
          );
          if (optMatch) {
            oneShotPatternArgs = optMatch[1]!.trim();
            userInputForTurn = optMatch[2]!.trim() || trailingTask;
          } else {
            userInputForTurn = trailingTask;
          }
        } else {
          userInputForTurn = trailingTask;
        }
        console.log(
          `${ANSI.dim}${foundPat.icon} [单次范式执行: ${foundPat.label}]${ANSI.reset}`,
        );
      } else {
        const firstCmd = trimmed.split(/\s+/)[0]?.toLowerCase() ?? "";
        if (firstCmd.startsWith("/") && firstCmd !== "/exit" && firstCmd !== "/quit") {
          recentCommands = recordRecentCommand(firstCmd);
          commandStats = recordCommandUsage(firstCmd);
        }
        const shouldExit = await handleSlashCommand(trimmed, {
          getClient: () => client,
          getConfig: () => config,
          getSession: () => session,
          setSession: (next) => {
            session = next;
          },
          sessionsDir: opts.sessionsDir,
          tools: opts.tools,
          getModel: () => currentModel,
          setModel: (m) => {
            currentModel = m;
            syncSubagentRuntime();
          },
          getFastModel: () => currentFastModel,
          setFastModel: (m) => {
            currentFastModel = m;
            syncSubagentRuntime();
          },
          refreshFingerprint: () => {
            configFingerprint = getConfigFingerprint(
              config.cwd,
              opts.reloadOverrides?.configPath,
              config.promptTemplateFile,
              config.themeFile,
            );
          },
          getCachedModels: () => getEffectiveModelsList(),
          setCachedModels: (list) => {
            cachedModels = list;
          },
          getDebugMode: () => debugMode,
          setDebugMode: (v: boolean) => {
            debugMode = v;
          },
          getPermissionMode: () => permissionMode,
          setPermissionMode: (m: PermissionMode) => {
            permissionMode = m;
            permissionHook.resetSessionApprovals();
          },
          getCurrentPlanFile: () => currentPlanFile,
          clearCurrentPlanFile: () => {
            currentPlanFile = null;
            executingPlanFile = null;
          },
          getActivePattern: () => activePatternName,
          getEffectiveContextMaxTokens,
          getSessionUsage: () => sessionUsage,
          resetSessionUsage: () => {
            sessionUsage.turns = 0;
            sessionUsage.steps = 0;
            sessionUsage.toolCalls = 0;
            sessionUsage.promptTokens = 0;
            sessionUsage.completionTokens = 0;
            sessionUsage.durationMs = 0;
          },
          syncWindowTokensFromSession,
          getContextWindowInfo,
          snapshots: snapshotManager,
          getHooks: () => hookManager,
          plugins: opts.plugins,
          copyBuffer,
          recentImages,
          getActiveSkills: () => activeSkills,
          getActiveSkillSources: () => new Map(activeSkillSources),
          activateSkill: (name: string) => {
            const hit = config.skills.find((s) => s.name === name);
            if (!hit) {
              throw new Error(
                `未找到技能 "${name}"，输入 /skills 查看可用列表。`,
              );
            }
            if (!activeSkills.some((s) => s.name === hit.name)) {
              activeSkills.push(hit);
              activeSkillSources.set(hit.name, "manual");
            }
            return hit;
          },
          deactivateSkill: (name?: string) => {
            if (!name) {
              const count = activeSkills.length;
              activeSkills = [];
              activeSkillSources.clear();
              return count;
            }
            const before = activeSkills.length;
            activeSkills = activeSkills.filter((s) => s.name !== name);
            activeSkillSources.delete(name);
            return before - activeSkills.length;
          },
          refreshConfigNow: () => {
            applyFreshConfig();
          },
          switchTheme: (spec: string) => {
            const nextTheme = loadTheme(config.cwd, spec);
            setActiveTheme(nextTheme);
            saveUserPreferences({ theme: nextTheme.name });
            config = {
              ...config,
              themeName: nextTheme.name,
              themeFile: nextTheme.filePath,
            };
            configFingerprint = getConfigFingerprint(
              config.cwd,
              opts.reloadOverrides?.configPath,
              config.promptTemplateFile,
              config.themeFile,
            );
            return nextTheme;
          },
          switchUserName: (spec: string) => {
            const cleaned = spec.trim();
            const nextName =
              cleaned.toLowerCase() === "reset" ||
              cleaned.toLowerCase() === "default"
                ? DEFAULT_USER_NAME
                : cleaned.slice(0, 24) || DEFAULT_USER_NAME;
            saveUserPreferences({ userName: nextName });
            config = { ...config, userName: nextName };
            return nextName;
          },
          switchPrompt: (spec: string) => {
            const resolved = resolvePromptTemplatePath(config.cwd, spec);
            if (!existsSync(resolved.filePath)) {
              throw new Error(
                `未找到 Prompt 模板 "${spec}"（期望路径: ${resolved.filePath}）。输入 /prompts 查看全部可用预设。`,
              );
            }
            const nextSystemPrompt = buildSystemPrompt({
              cwd: config.cwd,
              prompt: spec,
              agentsMd: config.agentsMdContent,
              skillsIndex: config.skillsIndex,
              extraInstructions: config.extraInstructions,
            });
            config = {
              ...config,
              promptName: resolved.name,
              promptTemplateFile: resolved.filePath,
              systemPrompt: nextSystemPrompt,
            };
            configFingerprint = getConfigFingerprint(
              config.cwd,
              opts.reloadOverrides?.configPath,
              config.promptTemplateFile,
            );
            return resolved;
          },
        });
        if (shouldExit) {
          await printSessionExitSummary();
          break;
        }
        continue;
      }
    }

    let effectivePrompt = userInputForTurn;
    const isDeterministicWorkflowTurn =
      (oneShotPattern?.name ?? activePatternName) === "workflow";
    if (!config.llmConfigured && !isDeterministicWorkflowTurn) {
      if (input.isTTY && output.isTTY) {
        console.log(
          `${ANSI.yellow}⚠ 尚未完成大模型配置（${config.llmMissingReason ?? "未配置"}），现在打开快速配置向导（配完将自动继续发送刚才的消息）...${ANSI.reset}`,
        );
        const wiz = await runInitWizard({ cwd: config.cwd, autoTriggered: true });
        if (wiz.saved) {
          applyFreshConfig();
        }
        if (!config.llmConfigured) {
          console.log(
            `${ANSI.yellow}仍未完成有效模型配置，消息未发送（随时输入 /init 重试）。${ANSI.reset}\n`,
          );
          continue;
        }
      } else {
        console.log(
          `${ANSI.yellow}⚠ 尚未配置大模型（${config.llmMissingReason ?? "未配置"}）。请先运行 \`forkagent --init\`，或通过环境变量 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL 配置。${ANSI.reset}\n`,
        );
        continue;
      }
    }

    // 从当前 HEAD 回溯组装活跃分支上下文
    let activeMessages = session.getActiveMessages(config.systemPrompt);

    // 自动上下文压缩：达到预算阈值时由小脑执行无损 Compaction，防止长对话炸窗口
    const budget = analyzeContextBudget(activeMessages);
    const triggerLimit = Math.floor(
      getEffectiveContextMaxTokens() * config.contextCompactThreshold,
    );
    const historyOnly = activeMessages.filter((m) => m.role !== "system");
    if (
      budget.totalTokens >= triggerLimit &&
      historyOnly.length > config.contextKeepRecent
    ) {
      console.log(
        `${ANSI.dim}🗜️ [自动上下文压缩] 当前估算 ~${budget.totalTokens} tokens（已达阈值 ${triggerLimit}），正在由小脑无损压缩...${ANSI.reset}`,
      );
      try {
        const compacted = await compactHistoryWithFastModel({
          client,
          fastModel: currentFastModel,
          historyMessages: historyOnly,
          keepRecentMessages: config.contextKeepRecent,
        });
        session.appendCompaction({
          summary: compacted.summary,
          compactedCount: compacted.compactedCount,
          keptMessages: compacted.keptMessages,
        });
        syncWindowTokensFromSession();
        activeMessages = session.getActiveMessages(config.systemPrompt);
        console.log(
          `${ANSI.green}✓ 压缩完成${ANSI.reset} ${ANSI.dim}(已浓缩 ${compacted.compactedCount} 条早期消息，~${compacted.tokensBefore} -> ~${compacted.tokensAfter} tokens，原历史保留在 /tree)${ANSI.reset}`,
        );
      } catch {
        // 压缩失败不影响主对话继续
      }
    }

    const checkpointLen = activeMessages.length;

    // 1. 过滤掉配置热更新后可能被禁用/删除的旧粘性技能
    activeSkills = activeSkills
      .map((s) => config.skills.find((latest) => latest.name === s.name))
      .filter((s): s is SkillMeta => Boolean(s));
    const activeNameSet = new Set(activeSkills.map((s) => s.name));
    for (const k of activeSkillSources.keys()) {
      if (!activeNameSet.has(k)) activeSkillSources.delete(k);
    }

    // 2. 行内快捷点名（$skill-name）：0ms 精准激活，跳过小脑猜测
    const inlineMentions = extractInlineSkillMentions(
      effectivePrompt,
      config.skills,
    );
    for (const s of inlineMentions) {
      if (!activeSkills.some((x) => x.name === s.name)) {
        activeSkills.push(s);
        activeSkillSources.set(s.name, "inline");
      }
    }
    if (inlineMentions.length > 0) {
      console.log(
        `${ANSI.dim}⚡ [行内挂载技能] ${inlineMentions.map((s) => s.name).join(", ")}${ANSI.reset}`,
      );
    }

    // 3. 小脑技能路由装配（附带最近 1~2 轮摘要，防止追问丢意图；命中后加入多轮粘性）
    const useRouter = shouldUseSkillRouter(
      config.skills.length,
      config.skillRouterMode,
      config.skillRouterThreshold,
    );
    if (useRouter && inlineMentions.length === 0 && !trimmed.startsWith("/")) {
      const recentContext = activeMessages
        .filter((m) => m.role === "user" || m.role === "assistant")
        .slice(-4)
        .map((m) => `${m.role}: ${m.content.replace(/\s+/g, " ").slice(0, 80)}`)
        .join("\n");

      const routed = await routeSkillsWithFastModel({
        client,
        fastModel: currentFastModel,
        skills: config.skills,
        userQuery: effectivePrompt,
        recentContext: recentContext || undefined,
        maxSelected: config.skillMaxSelected,
      });
      const newlyAdded: SkillMeta[] = [];
      for (const s of routed.selected) {
        if (!activeSkills.some((x) => x.name === s.name)) {
          activeSkills.push(s);
          activeSkillSources.set(s.name, "router");
          newlyAdded.push(s);
        }
      }
      if (newlyAdded.length > 0) {
        console.log(
          `${ANSI.dim}🧠 [小脑装配技能] ${newlyAdded.map((s) => s.name).join(", ")} (候选=${routed.candidateCount}, ${routed.durationMs}ms)${ANSI.reset}`,
        );
      }
    }

    let llmUserContent = formatAssembledSkillsForTurn(
      activeSkills,
      effectivePrompt,
    );

    // 3.5 意图清晰度门禁：会话首轮且非琐碎输入时，小脑三档判定需求是否宽泛
    // clear=零动作放行 / ambiguous=意图回显+1 题澄清卡片，答案拼回 prompt / vague-risky=建议转 /grill-me
    if (
      config.intentGateMode !== "off" &&
      input.isTTY &&
      output.isTTY &&
      historyOnly.length === 0 &&
      !isTrivialInput(effectivePrompt) &&
      !effectivePrompt.trim().startsWith("/")
    ) {
      const gate = await classifyIntentClarity({
        client,
        fastModel: currentFastModel,
        userQuery: effectivePrompt,
        mode: config.intentGateMode,
      });

      if (gate.tier === "ambiguous" && gate.clarifyQuestion) {
        console.log(
          `${ANSI.dim}🔍 [意图对齐] ${gate.restatedIntent}${ANSI.reset}`,
        );
        const pick = await promptInteractiveChoice({
          question: gate.clarifyQuestion,
          options: gate.options.map((label) => ({ label })),
          allowCustom: true,
        });
        if (!pick.cancelled && pick.answer.trim()) {
          effectivePrompt = `${effectivePrompt}\n\n【意图对齐补充】我的澄清：${pick.answer.trim()}`;
          llmUserContent = formatAssembledSkillsForTurn(
            activeSkills,
            effectivePrompt,
          );
          console.log(
            `${ANSI.dim}🔍 [意图对齐] 已将澄清拼入需求${ANSI.reset}`,
          );
        } else {
          console.log(
            `${ANSI.dim}🔍 [意图对齐] 已跳过，按原始需求执行${ANSI.reset}`,
          );
        }
      } else if (gate.tier === "vague-risky") {
        console.log(
          `${ANSI.dim}🔍 [意图对齐] ${gate.restatedIntent}${ANSI.reset}`,
        );
        const pick = await promptInteractiveChoice({
          question: "该需求较高模糊/高风险，建议先充分对齐再执行：",
          options: [
            { label: "转入 /grill-me 多轮对齐 (推荐)", description: "逐题拷问核心取舍，对齐后再执行" },
            { label: "直接执行", description: "跳过对齐，按原始需求立即开跑" },
          ],
          allowCustom: true,
        });
        if (!pick.cancelled && pick.answer.includes("grill")) {
          permissionMode = "plan";
          permissionHook.resetSessionApprovals();
          console.log(
            `${ANSI.yellow}🔥 [Grill-Me 逐题拷问 · 只读 Plan 模式]${ANSI.reset} ${ANSI.dim}每轮只问 1 个关键决策，根据你的回答动态推进，对齐后再出最终 Plan${ANSI.reset}`,
          );
          effectivePrompt = buildGrillMePrompt(effectivePrompt);
          llmUserContent = formatAssembledSkillsForTurn(
            activeSkills,
            effectivePrompt,
          );
        } else if (
          !pick.cancelled &&
          pick.answer.trim() &&
          !pick.answer.includes("直接执行")
        ) {
          effectivePrompt = `${effectivePrompt}\n\n【意图对齐补充】我的澄清：${pick.answer.trim()}`;
          llmUserContent = formatAssembledSkillsForTurn(
            activeSkills,
            effectivePrompt,
          );
          console.log(
            `${ANSI.dim}🔍 [意图对齐] 已将澄清拼入需求${ANSI.reset}`,
          );
        }
      } else if (gate.tier === "clear" && gate.usedFastModel) {
        console.log(
          `${ANSI.dim}🔍 [意图对齐] 需求明确，直接执行 (${gate.durationMs}ms)${ANSI.reset}`,
        );
      }
    }

    // 4. 行内 `@subagent` 点名路由（如 "@researcher 分析架构" 或 "@reviewer @claude 双视角审代码"）
    const subagentMgr = opts.plugins.getService<SubagentManager>("subagent");
    if (subagentMgr) {
      const enabledNames = subagentMgr
        .listStatuses()
        .filter((s) => !s.profile.disabled)
        .map((s) => s.profile.name);
      const mentionedAgents = extractInlineSubagentMentions(
        effectivePrompt,
        enabledNames,
      );
      if (mentionedAgents.length > 0) {
        console.log(
          `${ANSI.dim}🤖 [行内指定子代理] ${mentionedAgents.join(", ")}${mentionedAgents.length > 1 ? " (并行)" : ""}${ANSI.reset}`,
        );
        llmUserContent = formatSubagentDirectiveForTurn(
          mentionedAgents,
          llmUserContent,
        );
      }
    }

    // 5. 收集本轮多模态图片附件（Ctrl+V 剪贴板截图 + 拖入终端/行内引用的本地图片路径）
    const inlineImages = extractImageAttachmentsFromText(
      effectivePrompt,
      config.cwd,
    );
    const seenImgPaths = new Set(
      pendingImages.map((img) => img.filePath).filter(Boolean),
    );
    const turnImages: ImageAttachment[] = [...pendingImages];
    for (const img of inlineImages) {
      if (!img.filePath || !seenImgPaths.has(img.filePath)) {
        if (img.filePath) seenImgPaths.add(img.filePath);
        turnImages.push(img);
      }
    }
    if (turnImages.length > 0) {
      for (const img of turnImages) {
        recentImages.push(img);
        if (recentImages.length > 20) recentImages.shift();
      }
      const desc = turnImages
        .map((img) => {
          const dims = getImageDimensions(img);
          const dimStr = dims ? `${dims.width}×${dims.height} · ` : "";
          return `${img.label ?? "image"} (${dimStr}${formatBytesCompact(img.sizeBytes ?? 0)})`;
        })
        .join(", ");
      const proto = detectInlineImageProtocol();
      const previewHint =
        proto === "none" ? " · 输入 /preview open 可弹窗看原图" : "";
      console.log(
        `${ANSI.dim}🖼 [已附带图片 x${turnImages.length}] ${desc}${previewHint}${ANSI.reset}`,
      );
      if (proto !== "none") {
        for (const img of turnImages) {
          const seq = renderInlineImage(img, {
            protocol: proto,
            widthCols: 30,
            heightRows: 10,
          });
          if (seq) output.write(`${seq}\n`);
        }
      }
    }

    activeMessages.push({
      role: "user",
      content: llmUserContent,
      ...(turnImages.length > 0 ? { images: turnImages } : {}),
    });

    const turnAbort = new AbortController();
    const onTurnSigint = () => {
      turnAbort.abort();
    };
    process.on("SIGINT", onTurnSigint);

    const turnHooks = debugMode
      ? hookManager.forkWith([createStepDebuggerHook(config.contextMaxTokens)])
      : hookManager;

    const turnPattern =
      oneShotPattern ??
      (activePatternName === "react"
        ? activeSkills
            .map((s) => (s.pattern ? patternRegistry.get(s.pattern) : undefined))
            .find(Boolean)
        : undefined) ??
      patternRegistry.get(activePatternName);

    try {
      const turnSummary = await runAgentTurn({
        client,
        model: currentModel,
        fastModel: currentFastModel,
        messages: activeMessages,
        tools: opts.tools,
        cwd: config.cwd,
        maxSteps: config.maxSteps,
        copyBuffer,
        hooks: turnHooks,
        signal: turnAbort.signal,
        showMeta: true,
        pattern: turnPattern,
        patternArgs: oneShotPatternArgs,
        onActivityChange: bindTurnActivity(),
        onUsageUpdate: bindTurnUsageUpdates(),
      });
      recordTurnUsage(turnSummary);

      // 持久化到树形 JSONL 时保留干净的原始用户输入（不把临时装配块写进历史树）
      const newMessages = activeMessages.slice(checkpointLen);
      if (newMessages[0]?.role === "user") {
        newMessages[0] = { role: "user", content: trimmed };
      }
      newMessages.forEach((msg, idx) => {
        const isFinalAssistant =
          idx === newMessages.length - 1 &&
          msg.role === "assistant" &&
          turnSummary.lastWindowTokens > 0;
        session.appendMessage(
          msg,
          isFinalAssistant
            ? { windowTokens: turnSummary.lastWindowTokens }
            : undefined,
        );
      });

      // 触发 afterTurn Hook（为 Stage 5 自动记记忆等后台能力预留统一扩展点）
      await hookManager.runAfterTurn({
        steps: turnSummary.steps,
        hadToolError: turnSummary.hadToolError,
        newMessages,
        cwd: config.cwd,
      });

      // 复杂多步排查或纠错后轻量提醒（只提醒不擅自落盘，防止 Skill 库被噪音污染）
      // Plan 模式下产出方案后，按「会话 ID + 节点 ID」唯一落盘（多窗口/多方案互不覆盖）并展示一键 Proceed 卡片
      if (permissionMode === "plan") {
        const lastAssistant = [...newMessages]
          .reverse()
          .find((m) => m.role === "assistant" && m.content.trim().length > 0);
        if (lastAssistant) {
          try {
            const plansDir = join(config.cwd, ".forkagent", "plans");
            const saved = savePlan(plansDir, {
              sessionId: session.sessionId,
              nodeId: session.headId,
              content: lastAssistant.content,
            });
            currentPlanFile = saved.filePath;
            const { colors: tc } = T();
            console.log(
              `${tc.primary}╭─ 📋 Plan 方案已就绪${tc.reset} ${tc.muted}(.forkagent/plans/${saved.fileName} · 未执行将于 ${config.planRetentionDays} 天后自动清理)${tc.reset}\n` +
                `${tc.primary}╰─${tc.reset} ${tc.success}${tc.bold}/proceed${tc.reset}${tc.muted}（或 ${tc.success}/plando${tc.muted}）立即执行 · ${tc.warning}/proceed --ask${tc.muted} 审批执行 · ${tc.error}/plan reject${tc.muted} 拒绝 · 直接打字继续改方案${tc.reset}\n`,
            );
          } catch {
            // 写计划文件失败不影响主流程
          }
        }
      } else if (executingPlanFile) {
        // 本轮为 /proceed 执行 Plan 且已顺利完成 -> 标记 status=done 并保留 12 小时供复盘验收，之后自动清理
        const doneName = basename(executingPlanFile);
        if (updatePlanStatus(executingPlanFile, "done")) {
          console.log(
            `${ANSI.dim}✅ [Plan 已标记完成] ${doneName}（保留 ${DEFAULT_DONE_PLAN_RETENTION_HOURS} 小时供复盘验收，超时自动清理）${ANSI.reset}`,
          );
        }
        if (currentPlanFile === executingPlanFile) {
          currentPlanFile = null;
        }
        executingPlanFile = null;
      }

      if (
        turnSummary.steps >= 4 ||
        (turnSummary.hadToolError && turnSummary.steps >= 3)
      ) {
        console.log(
          `${ANSI.dim}💡 本轮包含多步排查/纠错，如需沉淀为可复用技能，可输入 /learn [主题]${ANSI.reset}`,
        );
      }

      // 首轮对话后，后台异步调用小脑模型为会话生成短标题（绝不阻塞主输入）
      if (!session.title) {
        const targetSession = session;
        void generateShortTitle({
          client,
          fastModel: currentFastModel,
          text: trimmed,
        }).then((title) => {
          if (!targetSession.title) {
            targetSession.setTitle(title);
          }
        });
      }
    } catch (err) {
      if (executingPlanFile) {
        // 执行中途被中断或异常，恢复为 pending 保留文件方便下次继续 /proceed
        updatePlanStatus(executingPlanFile, "pending");
        executingPlanFile = null;
      }
      if (turnAbort.signal.aborted) {
        console.log(
          `\n${ANSI.yellow}[已中断当前生成] 输入继续对话，或再按 Ctrl+C 退出并保存 sessionId。${ANSI.reset}`,
        );
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`\n${ANSI.red}[错误] ${msg}${ANSI.reset}`);
      }
    } finally {
      process.off("SIGINT", onTurnSigint);
      currentAiActivity = null;
      bottomDock.stopAutoRefresh(true);
    }
    output.write("\n");
  }
  } finally {
    bottomDock.detach();
  }
}

function buildGrillMePrompt(rawTopic: string): string {
  const topicText =
    rawTopic.trim() || "当前项目架构与下一步改造需求（请先了解现状后向我提问）";
  return (
    `[Grill-Me 逐题交互式设计拷问指令] 当前处于只读 Plan 模式，严禁修改任何文件或执行写命令。\n` +
    `严格遵守「一次只问一题（One Question at a Time）」访谈纪律：\n` +
    `1. 如需了解代码现状，最多用 1~3 步并行只读工具（glob / grep / read）快速摸底，不要过度调研；\n` +
    `2. **每次提问请优先直接调用 ask_user 工具**（终端会自动弹出支持鼠标点击、↑/↓ 方向键和自定义填写的交互卡片！），每次只抛 1 个最核心的问题（2~4 个简洁选项，推荐项排第 1 并标「(推荐)」），严禁一次塞多道题；\n` +
    `3. 拿到 ask_user 返回的用户决定后，根据该决定**动态调整下一个 ask_user 问题和选项**（剪掉无关分支，深入已选方向的关键取舍）；\n` +
    `4. 通常 2~4 轮把核心决策对齐后，停止调用 ask_user，输出完整、可直接 /proceed 执行的结构化最终 Plan。\n\n` +
    `待拷问主题：${topicText}`
  );
}

async function handleSlashCommand(
  inputText: string,
  ctx: {
    getClient: () => LLMClient;
    getConfig: () => AppConfig;
    getSession: () => SessionTree;
    setSession: (s: SessionTree) => void;
    sessionsDir: string;
    tools: ToolRegistry;
    getModel: () => string;
    setModel: (m: string) => void;
    getFastModel: () => string;
    setFastModel: (m: string) => void;
    refreshFingerprint: () => void;
    getCachedModels: () => ModelInfo[];
    setCachedModels: (list: ModelInfo[]) => void;
    getDebugMode: () => boolean;
    setDebugMode: (v: boolean) => void;
    getPermissionMode: () => PermissionMode;
    setPermissionMode: (m: PermissionMode) => void;
    getCurrentPlanFile: () => string | null;
    clearCurrentPlanFile: () => void;
    getActivePattern: () => string;
    getEffectiveContextMaxTokens: () => number;
    getSessionUsage: () => {
      turns: number;
      steps: number;
      toolCalls: number;
      promptTokens: number;
      completionTokens: number;
      durationMs: number;
    };
    resetSessionUsage: () => void;
    syncWindowTokensFromSession: () => void;
    getContextWindowInfo: () => { tokens: number; source: "api" | "estimate" };
    snapshots: SnapshotManager;
    getHooks: () => HookManager;
    plugins: PluginKernel;
    copyBuffer: CopyBuffer;
    recentImages: ImageAttachment[];
    getActiveSkills: () => SkillMeta[];
    getActiveSkillSources: () => Map<string, "manual" | "inline" | "router" | "slash">;
    activateSkill: (name: string) => SkillMeta;
    deactivateSkill: (name?: string) => number;
    refreshConfigNow: () => void;
    switchTheme: (spec: string) => Theme;
    switchUserName: (spec: string) => string;
    switchPrompt: (spec: string) => { name: string; filePath: string };
  },
): Promise<boolean> {
  const [cmd, ...rest] = inputText.split(/\s+/);
  const arg = rest.join(" ").trim();
  const session = ctx.getSession();

  // 通用无限级子帮助拦截：任意内置或插件命令后加 `help` / `--help` / `-h` 均可查看该层用法
  if (cmd && arg) {
    const subHelp = resolveSlashCommandHelp(cmd, arg, ctx.plugins.listCommands());
    if (subHelp) {
      console.log(`${ANSI.dim}${subHelp}${ANSI.reset}`);
      return false;
    }
  }

  switch (cmd) {
    case "/exit":
    case "/quit":
      return true;

    case "/clear":
      session.checkout("root");
      ctx.syncWindowTokensFromSession();
      ctx.deactivateSkill();
      await ctx.plugins.getService<McpService>("mcp")?.resetToDefaults();
      ctx.clearCurrentPlanFile();
      ctx.recentImages.length = 0;
      ctx.copyBuffer.clear();
      console.log(
        `${ANSI.yellow}HEAD 已回到 root（新分支从空上下文开始，已清理粘性技能/按需MCP/待办方案/图片与复制缓存，原分支仍保留在 /tree 中）。${ANSI.reset}\n`,
      );
      return false;

    case "/new": {
      const prevSession = session;
      const wasEmpty = prevSession.getNodeCount() === 0;
      if (wasEmpty) {
        prevSession.deleteIfEmpty();
      }
      const cfg = ctx.getConfig();
      const fresh = SessionTree.create(ctx.sessionsDir, cfg.cwd, arg || "");
      ctx.setSession(fresh);
      ctx.snapshots.setSessionId(fresh.sessionId);
      ctx.deactivateSkill();
      await ctx.plugins.getService<McpService>("mcp")?.resetToDefaults();
      ctx.clearCurrentPlanFile();
      ctx.resetSessionUsage();
      ctx.syncWindowTokensFromSession();
      ctx.recentImages.length = 0;
      ctx.copyBuffer.clear();
      const prevHint = wasEmpty
        ? "旧空会话已自动清理"
        : `旧会话 ${prevSession.sessionId} 已保存`;
      console.log(
        `${ANSI.green}✨ 已开启全新独立会话 ${fresh.sessionId}${fresh.title ? ` (${fresh.title})` : ""}${ANSI.reset} ${ANSI.dim}(${prevHint})${ANSI.reset}\n`,
      );
      return false;
    }

    case "/rename": {
      if (!arg) {
        console.log(
          `${ANSI.dim}当前会话标题: ${session.title || "(未命名)"}（用法: /rename <新标题>）${ANSI.reset}\n`,
        );
        return false;
      }
      session.setTitle(arg);
      console.log(
        `${ANSI.green}已将会话 ${session.sessionId} 重命名为: ${session.title}${ANSI.reset}\n`,
      );
      return false;
    }

    case "/export": {
      const cfg = ctx.getConfig();
      const defaultPath = join(
        cfg.cwd,
        ".forkagent",
        "exports",
        `session-${session.sessionId}.md`,
      );
      const outPath = arg ? resolve(cfg.cwd, arg) : defaultPath;
      try {
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, session.exportBranchMarkdown(cfg.userName), "utf-8");
        console.log(
          `${ANSI.green}📄 已导出当前活跃分支到:${ANSI.reset} ${ANSI.cyan}${outPath}${ANSI.reset}\n`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[导出失败] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/tree":
      console.log(
        `${ANSI.dim}Session: ${session.sessionId}${session.title ? ` (${session.title})` : ""} | Nodes: ${session.getNodeCount()} | Branches: ${session.countLeaves()}${ANSI.reset}`,
      );
      console.log(session.renderTree());
      console.log();
      return false;

    case "/fork": {
      // 用法：
      //   /fork                   -> 在当前 HEAD 打分叉点（继续发消息或切走后再回来分叉）
      //   /fork <nodeId> [label]  -> 回到指定历史节点并可选贴标签，下一条消息从此长出新分支
      const [target, ...labelParts] = rest;
      const label = labelParts.join(" ").trim() || undefined;
      try {
        const res = session.fork(target, label);
        // HEAD 切换后同步新分支的窗口占用（有持久化的真实值则直接还原，否则回退本地估算）
        ctx.syncWindowTokensFromSession();
        if (!res.node) {
          console.log(`${ANSI.yellow}当前会话还没有消息节点，无法分叉。${ANSI.reset}\n`);
          return false;
        }
        const tagInfo = res.label ? `，已贴标签 [${res.label}]` : "";
        console.log(
          `${ANSI.green}已将 HEAD 定位到分叉点 [${res.node.id}]${tagInfo}${ANSI.reset}`,
        );
        console.log(
          `${ANSI.dim}现在发送的下一条消息将从该节点长出一条全新分支，原分支完整保留。${ANSI.reset}\n`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[错误] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/checkout":
    case "/co": {
      if (!arg) {
        console.log(
          `${ANSI.yellow}用法: /checkout <节点ID前缀|分支标签|root>（先用 /tree 查看节点）${ANSI.reset}\n`,
        );
        return false;
      }
      try {
        const node = session.checkout(arg);
        // HEAD 切换后同步目标节点的窗口占用（有持久化的真实值则直接还原，否则回退本地估算）
        ctx.syncWindowTokensFromSession();
        if (!node) {
          console.log(`${ANSI.yellow}HEAD 已切换到 root（空上下文）。${ANSI.reset}\n`);
        } else {
          const kind =
            node.type === "compaction" ? "compaction" : node.message.role;
          console.log(
            `${ANSI.green}HEAD 已切换到节点 [${node.id}] (${kind})${ANSI.reset}\n`,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[错误] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/label": {
      if (!arg) {
        console.log(`${ANSI.yellow}用法: /label <标签名>（给当前 HEAD 贴书签）${ANSI.reset}\n`);
        return false;
      }
      if (!session.headId) {
        console.log(`${ANSI.yellow}当前 HEAD 为空，请先对话再贴标签。${ANSI.reset}\n`);
        return false;
      }
      session.addLabel(session.headId, arg);
      console.log(
        `${ANSI.green}已给节点 [${session.headId}] 贴上标签 [${arg}]${ANSI.reset}\n`,
      );
      return false;
    }

    case "/sessions": {
      const sub = rest[0]?.toLowerCase();
      if (sub === "rm" || sub === "delete" || sub === "del") {
        const targetId = rest[1]?.trim();
        if (!targetId) {
          console.log(`${ANSI.yellow}用法: /sessions rm <id前缀>${ANSI.reset}\n`);
          return false;
        }
        const hit = SessionTree.findSession(ctx.sessionsDir, targetId);
        if (!hit) {
          console.log(
            `${ANSI.yellow}未找到匹配的会话: ${targetId}${ANSI.reset}\n`,
          );
          return false;
        }
        if (hit.sessionId === session.sessionId) {
          console.log(
            `${ANSI.yellow}不能删除当前正在使用的会话，请先用 /new 或 /s 切换后再删除。${ANSI.reset}\n`,
          );
          return false;
        }
        const removed = SessionTree.deleteSession(ctx.sessionsDir, hit.sessionId);
        console.log(
          removed
            ? `${ANSI.green}已删除历史会话 ${removed.sessionId} (${removed.title})${ANSI.reset}\n`
            : `${ANSI.red}删除会话失败: ${targetId}${ANSI.reset}\n`,
        );
        return false;
      }

      const list = SessionTree.listSessions(ctx.sessionsDir);
      if (list.length === 0) {
        console.log(`${ANSI.dim}暂无历史会话。${ANSI.reset}\n`);
        return false;
      }
      console.log(
        `${ANSI.dim}历史会话 (${list.length}，保留 ${ctx.getConfig().sessionRetentionDays} 天)，可用 /resume <Tab> 选择切换:${ANSI.reset}`,
      );
      for (const s of list.slice(0, 15)) {
        const mark =
          s.sessionId === session.sessionId ? `${ANSI.green}*${ANSI.reset}` : " ";
        const rel = formatRelativeTime(s.updatedAt);
        console.log(
          ` ${mark} ${ANSI.cyan}${s.sessionId}${ANSI.reset}  ${s.title} ${ANSI.dim}(${rel}, nodes=${s.nodeCount}, branches=${s.branchCount})${ANSI.reset}`,
        );
      }
      console.log();
      return false;
    }

    case "/resume":
    case "/s": {
      const found = SessionTree.findSession(ctx.sessionsDir, arg || undefined);
      if (!found) {
        console.log(
          `${ANSI.yellow}未找到匹配的会话${arg ? `: ${arg}` : ""}（用 /sessions 查看列表）。${ANSI.reset}\n`,
        );
        return false;
      }
      const loaded = SessionTree.load(found.filePath);
      if (loaded.sessionId !== session.sessionId && session.getNodeCount() === 0) {
        session.deleteIfEmpty();
      }
      ctx.setSession(loaded);
      ctx.snapshots.setSessionId(loaded.sessionId);
      ctx.deactivateSkill();
      await ctx.plugins.getService<McpService>("mcp")?.resetToDefaults();
      ctx.clearCurrentPlanFile();
      ctx.resetSessionUsage();
      ctx.syncWindowTokensFromSession();
      ctx.recentImages.length = 0;
      ctx.copyBuffer.clear();
      console.log(
        `${ANSI.green}已切换到会话 ${loaded.sessionId}${loaded.title ? ` (${loaded.title})` : ""}${ANSI.reset} ${ANSI.dim}(nodes=${loaded.getNodeCount()}, HEAD=${loaded.headId ?? "root"})${ANSI.reset}\n`,
      );
      if (loaded.getNodeCount() > 0) {
        const cfg = ctx.getConfig();
        printSessionReplay(
          loaded.getActiveMessages(cfg.systemPrompt),
          ctx.copyBuffer,
          20,
          cfg.userName,
        );
      }
      return false;
    }

    case "/models":
    case "/model":
    case "/fast-model": {
      const isFast = cmd === "/fast-model";
      const roleLabel = isFast ? "小脑模型" : "大脑模型";
      const currentVal = isFast ? ctx.getFastModel() : ctx.getModel();

      // 解析作用域标志：默认 global（全局记住），-s/--session 仅本会话，-l/--local 仅当前项目
      let scope: ModelSaveScope = "global";
      const rawTokens = arg ? arg.split(/\s+/).filter(Boolean) : [];
      const modelArgTokens: string[] = [];
      for (const tok of rawTokens) {
        const lower = tok.toLowerCase();
        if (lower === "-s" || lower === "--session") {
          scope = "session";
        } else if (lower === "-l" || lower === "--local") {
          scope = "local";
        } else {
          modelArgTokens.push(tok);
        }
      }
      const cleanArg = modelArgTokens.join(" ").trim();

      // 无参或 /models 时主动拉取最新网关模型清单（有参直接走本地缓存 + 透传）
      let models: ModelInfo[] = ctx.getCachedModels();
      if (!cleanArg || cmd === "/models") {
        const client = ctx.getClient();
        if (client.listModels) {
          try {
            const fresh = await client.listModels();
            if (fresh.length > 0) {
              ctx.setCachedModels(fresh);
              models = fresh;
            }
          } catch (err) {
            if (models.length === 0) {
              const msg = err instanceof Error ? err.message : String(err);
              console.error(`${ANSI.red}[错误] ${msg}${ANSI.reset}\n`);
              return false;
            }
          }
        }
      }

      const scopeTitle =
        scope === "session" ? "仅本会话" : scope === "local" ? "当前项目" : "全局记住";

      await runCommandSelector({
        title: `选择${roleLabel}（当前: ${currentVal} · ${scopeTitle}）`,
        arg: cmd === "/models" ? "" : cleanArg,
        usageHint: `${cmd} [-s|-l] <ID|序号>`,
        emptyMessage: `当前${roleLabel}: ${currentVal}（网关未返回可用模型列表，可直接输入 \`${cmd} <模型ID>\` 切换）。`,
        allowCustom: true,
        searchable: true,
        items: models.map((m) => ({
          id: m.id,
          isCurrent: m.id === currentVal,
          description: [
            m.label ?? "",
            m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k` : "",
            m.supportsTools ? "tools" : "",
            m.supportsReasoning ? "reasoning" : "",
          ]
            .filter(Boolean)
            .join(" · "),
        })),
        onSelect: ({ id }) => {
          if (isFast) ctx.setFastModel(id);
          else ctx.setModel(id);

          const cfg = ctx.getConfig();
          const saved = persistModelSelection(
            cfg.cwd,
            isFast ? { fastModel: id } : { model: id },
            scope,
          );
          if (saved.savedPaths.length > 0) {
            ctx.refreshFingerprint();
          }

          const scopeNote =
            scope === "session"
              ? "仅本会话临时生效（子代理已同步）"
              : scope === "local"
                ? "仅当前项目生效，已写入 forkagent.local.yml（新会话与子代理已同步）"
                : saved.syncedLocal
                  ? "已全局记住 ~/.forkagent/provider.yml 并同步当前项目 forkagent.local.yml（新会话与子代理已同步）"
                  : "已全局记住 ~/.forkagent/provider.yml（新会话与子代理已同步）";

          console.log(
            `${ANSI.yellow}已切换${roleLabel}为: ${id}${ANSI.reset} ${ANSI.dim}（${scopeNote}）${ANSI.reset}\n`,
          );
        },
      });
      return false;
    }

    case "/prompts":
    case "/prompt": {
      const cfg = ctx.getConfig();
      const profiles = listPromptProfiles(cfg.cwd);
      await runCommandSelector({
        title: `选择 System Prompt 预设（当前: ${cfg.promptName}）`,
        arg: cmd === "/prompts" ? "" : arg,
        usageHint: "/prompt <名称|序号>",
        emptyMessage: "未找到任何 prompts/*.md 预设。",
        items: profiles.map((p) => ({
          id: p.name,
          isCurrent: p.name === cfg.promptName,
          description: `${p.summary}${p.source === "project" ? " [project]" : ""}`,
        })),
        onSelect: ({ id }) => {
          try {
            const resolved = ctx.switchPrompt(id);
            console.log(
              `${ANSI.green}已切换 System Prompt 预设为 [${resolved.name}]${ANSI.reset} ${ANSI.dim}(${resolved.filePath}，仅本会话生效)${ANSI.reset}\n`,
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`${ANSI.red}[错误] ${msg}${ANSI.reset}\n`);
          }
        },
      });
      return false;
    }

    case "/learn": {
      const cfg = ctx.getConfig();
      let isGlobal = false;
      let targetSkill: string | undefined;
      const topicParts: string[] = [];

      for (let i = 0; i < rest.length; i++) {
        const tok = rest[i]!;
        if (tok === "--global" || tok === "-g") {
          isGlobal = true;
        } else if (tok === "--update" || tok === "-u") {
          targetSkill = rest[i + 1];
          i++;
        } else {
          topicParts.push(tok);
        }
      }
      const topic = topicParts.join(" ").trim();
      const activeNames = ctx.getActiveSkills().map((s) => s.name);

      const msgs = session.getActiveMessages(cfg.systemPrompt);
      const modeHint = targetSkill
        ? `定向更新旧技能 [${targetSkill}]`
        : `总结可复用 Skill (${isGlobal ? "全局" : "项目级"})`;
      console.log(`${ANSI.dim}🧠 [小脑提炼中] 正在${modeHint}...${ANSI.reset}`);
      try {
        const res = await learnSkillFromSession({
          client: ctx.getClient(),
          fastModel: ctx.getFastModel(),
          messages: msgs,
          cwd: cfg.cwd,
          scope: isGlobal ? "global" : "project",
          targetSkill,
          activeSkillNames: activeNames,
          topic: topic || undefined,
          existingSkills: cfg.skills,
        });
        ctx.refreshConfigNow();
        const verb = res.updated ? "已增量更新旧技能" : "已学会新技能";
        console.log(
          `${ANSI.green}${verb} [${res.name}]${ANSI.reset} ${ANSI.dim}(${res.durationMs}ms)${ANSI.reset}`,
        );
        console.log(`  描述: ${res.description}`);
        if (res.changeSummary) {
          console.log(`  变更: ${res.changeSummary}`);
        }
        console.log(`  文件: ${res.filePath}`);
        console.log(
          `${ANSI.dim}  已自动热加载，下次对话可直接自动命中或用 $${res.name} 立即调用。${ANSI.reset}\n`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[学习失败] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/skill": {
      if (!arg) {
        const current = ctx.getActiveSkills();
        if (current.length === 0) {
          console.log(
            `${ANSI.dim}当前未挂载粘性技能。用法: /skill <技能名> | /skill off [技能名]，也可在对话中直接写 $技能名。${ANSI.reset}\n`,
          );
        } else {
          console.log(
            `${ANSI.dim}当前已激活粘性技能 (${current.length}): ${current.map((s) => s.name).join(", ")}（输入 /skill off 卸载）${ANSI.reset}\n`,
          );
        }
        return false;
      }
      if (rest[0] === "off" || rest[0] === "clear") {
        const target = rest[1]?.trim();
        const removed = ctx.deactivateSkill(target);
        console.log(
          removed > 0
            ? `${ANSI.yellow}已卸载 ${removed} 个粘性技能${target ? ` (${target})` : ""}。${ANSI.reset}\n`
            : `${ANSI.dim}没有匹配的可卸载技能。${ANSI.reset}\n`,
        );
        return false;
      }
      try {
        const hit = ctx.activateSkill(arg);
        console.log(
          `${ANSI.green}已激活粘性技能 [${hit.name}]${ANSI.reset} ${ANSI.dim}(${hit.filePath}，多轮保持，/skill off 可卸载)${ANSI.reset}\n`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[错误] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/skills": {
      const cfg = ctx.getConfig();
      if (cfg.skills.length === 0) {
        console.log(`${ANSI.yellow}未发现任何 skills/<name>/SKILL.md。${ANSI.reset}\n`);
        return false;
      }
      console.log(
        `${ANSI.dim}已发现 Skills (${cfg.skills.length}，渐进式披露——任务命中时模型按需 read 正文):${ANSI.reset}`,
      );
      for (const s of cfg.skills) {
        console.log(
          `  - ${ANSI.cyan}${s.name}${ANSI.reset} ${ANSI.dim}[${s.source}]${ANSI.reset}: ${s.description}`,
        );
      }
      console.log();
      return false;
    }

    case "/themes":
    case "/theme": {
      const cfg = ctx.getConfig();
      const themes = listThemes(cfg.cwd);
      await runCommandSelector({
        title: `选择终端配色主题（当前: ${cfg.themeName}，全局自动记忆）`,
        arg: cmd === "/themes" ? "" : arg,
        usageHint: "/theme <名称|序号>",
        items: themes.map((t) => ({
          id: t.name,
          label: `${t.swatches} ${t.name}`,
          isCurrent: t.name === cfg.themeName,
          description: `[${t.source}] ${t.description}`,
        })),
        onSelect: ({ id }) => {
          try {
            const nextTheme = ctx.switchTheme(id);
            console.log(
              `${ANSI.green}已切换并全局记住主题 [${nextTheme.name}]${ANSI.reset} ${ANSI.dim}— ${nextTheme.description} (已写入 ${getDefaultPreferencesPath()})${ANSI.reset}\n`,
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`${ANSI.red}[错误] ${msg}${ANSI.reset}\n`);
          }
        },
      });
      return false;
    }

    case "/name":
    case "/user":
    case "/whoami": {
      const cfg = ctx.getConfig();
      if (!arg) {
        console.log(
          `${ANSI.dim}当前你的显示称呼: ${ANSI.cyan}${cfg.userName}${ANSI.reset} ${ANSI.dim}（用法: /name <新称呼> 修改并全局记住所有会话，/name reset 恢复默认 you）${ANSI.reset}\n`,
        );
        return false;
      }
      const nextName = ctx.switchUserName(arg);
      console.log(
        `${ANSI.green}✓ 已切换并全局记住你的称呼为 [${nextName}]${ANSI.reset} ${ANSI.dim}(已写入 ${getDefaultPreferencesPath()}，所有项目与历史/新建会话自动生效)${ANSI.reset}\n`,
      );
      return false;
    }

    case "/init": {
      const res = await runInitWizard({ cwd: ctx.getConfig().cwd });
      if (res.saved) {
        ctx.refreshConfigNow();
        console.log(
          `${ANSI.green}✓ 已热加载新配置（当前模型: ${ctx.getModel()} · 网关: ${ctx.getConfig().baseUrl}）${ANSI.reset}\n`,
        );
      }
      return false;
    }

    case "/provider":
    case "/providers": {
      const cfg = ctx.getConfig();
      const providerFile = getGlobalProviderConfigPath();
      const parts = arg.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "list").toLowerCase();

      if (sub === "protocols" || sub === "proto") {
        const statuses = defaultProtocolRegistry.listStatuses(cfg.cwd);
        console.log(
          `${ANSI.dim}协议适配器状态（核心零负担，其余协议仅在真正配置并调用时按需懒加载）:${ANSI.reset}`,
        );
        for (const s of statuses) {
          const badge =
            s.state === "loaded"
              ? `${ANSI.green}● 已加载${ANSI.reset}`
              : `${ANSI.dim}○ 按需待加载${ANSI.reset}`;
          const srcLabel =
            s.source === "builtin"
              ? "内置核心"
              : s.source === "lazy-builtin"
                ? "内置按需模块"
                : `外部扩展 (${s.filePath})`;
          console.log(`  ${s.name.padEnd(12)} ${badge}  [${srcLabel}]  ${s.description}`);
        }
        console.log(
          `${ANSI.dim}  自定义扩展: 将协议脚本放入 ~/.forkagent/protocols/<协议名>.ts 即可按需自动加载。${ANSI.reset}\n`,
        );
        return false;
      }

      if (sub === "add") {
        if (parts.length === 1) {
          const wiz = await runInitWizard({ cwd: cfg.cwd });
          if (wiz.saved) {
            ctx.reloadConfig();
            console.log(
              `${ANSI.green}✓ 已热加载新提供商（当前大脑: ${ctx.getModel()} · 默认提供商: ${ctx.getConfig().defaultProvider}）${ANSI.reset}\n`,
            );
          }
          return false;
        }
        // 快捷命令行：/provider add <name> <baseUrl> [apiKey] [--api openai|anthropic|gemini] [--model m]
        const name = parts[1]!;
        const baseUrl = parts[2];
        if (!baseUrl) {
          console.log(
            `${ANSI.yellow}用法: /provider add [<名称> <BaseURL> [ApiKey] [--api openai|anthropic|gemini] [--model <模型>]]${ANSI.reset}\n`,
          );
          return false;
        }
        let api = "openai";
        let apiKey = "";
        let model: string | undefined;
        let fastModel: string | undefined;
        for (let i = 3; i < parts.length; i++) {
          const tok = parts[i]!;
          if (tok === "--api" && parts[i + 1]) {
            api = parts[++i]!;
          } else if (tok === "--model" && parts[i + 1]) {
            model = parts[++i]!;
          } else if (tok === "--fast-model" && parts[i + 1]) {
            fastModel = parts[++i]!;
          } else if (!apiKey && !tok.startsWith("--")) {
            apiKey = tok;
          }
        }
        const saved = upsertProviderInConfigFile(providerFile, {
          name,
          api,
          baseUrl,
          apiKey: apiKey || "local",
          model,
          fastModel,
          setAsDefault: false,
        });
        ctx.reloadConfig();
        console.log(
          `${ANSI.green}✓ 已保存提供商 [${name}] (${api}) 到 ${saved}，使用 \`/provider use ${name}\` 设为默认或 \`/model ${name}/<模型>\` 直接调用。${ANSI.reset}\n`,
        );
        return false;
      }

      if (sub === "use") {
        const provList = Object.values(cfg.providers);
        await runCommandSelector({
          title: `选择默认模型提供商（当前: ${cfg.defaultProvider}）`,
          arg: parts[1] ?? "",
          usageHint: "/provider use <提供商名称>",
          emptyMessage: "暂无已配置提供商，可用 /provider add 新增。",
          items: provList.map((p) => ({
            id: p.name,
            isCurrent: p.name === cfg.defaultProvider,
            description: `[${p.api}] ${p.baseUrl}`,
          })),
          onSelect: ({ id }) => {
            if (setDefaultProviderInConfigFile(providerFile, id)) {
              ctx.reloadConfig();
              console.log(
                `${ANSI.green}✓ 已切换默认提供商为 [${id}]（当前大脑: ${ctx.getModel()} · 小脑: ${ctx.getFastModel()}）${ANSI.reset}\n`,
              );
              return;
            }
            const p = cfg.providers[id];
            if (p) {
              if (p.defaultModel) ctx.setModel(`${id}/${p.defaultModel}`);
              if (p.fastModel) ctx.setFastModel(`${id}/${p.fastModel}`);
              console.log(
                `${ANSI.green}✓ 已在当前会话切换至 [${id}]（来源非 provider.yml，仅本会话生效）${ANSI.reset}\n`,
              );
            }
          },
        });
        return false;
      }

      if (sub === "rm" || sub === "remove" || sub === "del") {
        const target = (parts[1] ?? "").toLowerCase();
        if (!target) {
          console.log(`${ANSI.yellow}用法: /provider rm <提供商名称>${ANSI.reset}\n`);
          return false;
        }
        if (removeProviderFromConfigFile(providerFile, target)) {
          ctx.reloadConfig();
          console.log(`${ANSI.green}✓ 已从 ${providerFile} 移除提供商 [${target}]${ANSI.reset}\n`);
        } else {
          console.log(`${ANSI.yellow}在 ${providerFile} 中未找到提供商 "${target}"。${ANSI.reset}\n`);
        }
        return false;
      }

      // list (默认)
      const list = Object.values(cfg.providers);
      console.log(
        `${ANSI.dim}已配置模型提供商 (${list.length} · 独立文件: ${providerFile}):${ANSI.reset}`,
      );
      for (const p of list) {
        const isDef = p.name === cfg.defaultProvider;
        const mark = isDef ? `${ANSI.green}*${ANSI.reset}` : " ";
        const modelInfo = p.defaultModel ? ` · 默认模型=${p.defaultModel}` : "";
        console.log(
          ` ${mark} ${ANSI.cyan}${p.name}${ANSI.reset}  [${p.api}]  ${p.baseUrl}  (Key: ${maskApiKey(p.apiKey)})${modelInfo}`,
        );
      }
      console.log(
        `${ANSI.dim}  跨厂商混搭示例: /model anthropic/claude-sonnet-4-20250514 · /fast-model ollama/qwen2.5-coder:7b${ANSI.reset}`,
      );
      console.log(
        `${ANSI.dim}  管理命令: /provider add | /provider use <名> | /provider rm <名> | /provider protocols${ANSI.reset}\n`,
      );
      return false;
    }

    case "/config": {
      const cfg = ctx.getConfig();
      const files =
        cfg.configFiles.length > 0
          ? cfg.configFiles.join(", ")
          : "(未加载 YAML 文件，使用内置默认/环境变量)";
      const agentsText =
        cfg.agentsMdFiles.length > 0
          ? cfg.agentsMdFiles.join(", ")
          : "(未发现)";
      const skillsText =
        cfg.skills.length > 0
          ? cfg.skills.map((s) => s.name).join(", ")
          : "(无)";
      const routerActive = shouldUseSkillRouter(
        cfg.skills.length,
        cfg.skillRouterMode,
        cfg.skillRouterThreshold,
      );
      const routerState = `${cfg.skillRouterMode} (阈值=${cfg.skillRouterThreshold}, 当前=${routerActive ? "小脑动态装配" : "静态全量索引"})`;
      const wfs = discoverWorkflows(cfg.cwd);
      const wfText = wfs.length > 0 ? wfs.map((w) => w.name).join(", ") : "(无)";
      const llmStatus = cfg.llmConfigured
        ? `${ANSI.green}✓ 已就绪${ANSI.reset} (来源: ${cfg.llmSource}, Key: ${maskApiKey(cfg.apiKey)})`
        : `${ANSI.yellow}⚠ 未配置 (${cfg.llmMissingReason ?? "输入 /init 快速配置"})${ANSI.reset}`;
      const providersSummary = Object.values(cfg.providers)
        .map((p) => `${p.name}(${p.api})${p.name === cfg.defaultProvider ? "*" : ""}`)
        .join(", ");
      console.log(
        [
          `${ANSI.dim}当前生效配置与运行态:${ANSI.reset}`,
          `  配置文件:   ${files}`,
          `  模型状态:   ${llmStatus}`,
          `  提供商列表: ${providersSummary || "(无)"} (独立配置: ${getGlobalProviderFilePath()})`,
          `  用户称呼:   ${cfg.userName} (全局记忆，用 /name <新称呼> 修改)`,
          `  配色主题:   ${cfg.themeName}${cfg.themeFile ? ` (${cfg.themeFile})` : ""}`,
          `  Prompt预设: ${cfg.promptName} (${cfg.promptTemplateFile})`,
          `  权限模式:   ${ctx.getPermissionMode()}`,
          `  执行范式:   ${ctx.getActivePattern()}`,
          `  单步调试:   ${ctx.getDebugMode() ? "开启" : "关闭"}`,
          `  AGENTS.md:  ${agentsText}`,
          `  Skills:     ${skillsText}`,
          `  工作流:     ${wfText}`,
          `  Skill路由:  ${routerState}`,
          `  Endpoint:   ${cfg.baseUrl}`,
          `  大脑模型:   ${ctx.getModel()}`,
          `  小脑模型:   ${ctx.getFastModel()}`,
          `  最大步数:   ${cfg.maxSteps}`,
          `  工作目录:   ${cfg.cwd}`,
          `  会话文件:   ${session.filePath}`,
          "",
        ].join("\n"),
      );
      return false;
    }

    case "/plugins": {
      const list = ctx.plugins.list();
      console.log(
        `${ANSI.dim}已加载插件 (${list.length}，Mini-Cordis 可逆生命周期，二开指南见 docs/PLUGIN_DEV.md):${ANSI.reset}`,
      );
      for (const p of list) {
        const badge = p.enabled
          ? `${ANSI.green}ON ${ANSI.reset}`
          : `${ANSI.red}OFF${ANSI.reset}`;
        const caps = [
          p.tools.length > 0 ? `tools:${p.tools.join(",")}` : "",
          p.hooks.length > 0 ? `hooks:${p.hooks.join(",")}` : "",
          p.commands.length > 0 ? `cmds:${p.commands.join(",")}` : "",
          p.services.length > 0 ? `svc:${p.services.join(",")}` : "",
          p.requires.length > 0 ? `req:${p.requires.join(",")}` : "",
        ]
          .filter(Boolean)
          .join(" | ");
        console.log(
          `  [${badge}] ${ANSI.cyan}${p.name}@${p.version}${ANSI.reset} ${ANSI.dim}[${p.source}] — ${p.description}${caps ? ` (${caps})` : ""}${ANSI.reset}`,
        );
      }
      console.log();
      return false;
    }

    case "/plugin": {
      if (!arg) {
        const list = ctx.plugins.list();
        console.log(
          `${ANSI.dim}已加载插件 (${list.length}，用法: /plugin <on|off|reload> <插件名>):${ANSI.reset}`,
        );
        for (const p of list) {
          const badge = p.enabled
            ? `${ANSI.green}ON ${ANSI.reset}`
            : `${ANSI.red}OFF${ANSI.reset}`;
          console.log(
            `  [${badge}] ${ANSI.cyan}${p.name}@${p.version}${ANSI.reset} ${ANSI.dim}[${p.source}] — ${p.description}${ANSI.reset}`,
          );
        }
        console.log();
        return false;
      }
      const action = rest[0]?.toLowerCase();
      const target = rest[1]?.trim();
      if (
        (action !== "on" && action !== "off" && action !== "reload") ||
        !target
      ) {
        console.log(
          `${ANSI.yellow}用法: /plugin <on|off|reload> <插件名>（输入 /plugins 查看全部插件，支持 Tab 补全）${ANSI.reset}\n`,
        );
        return false;
      }
      try {
        if (action === "off") {
          const unmounted = await ctx.plugins.unmount(target);
          console.log(
            unmounted.length > 0
              ? `${ANSI.yellow}已可逆卸载插件: [${unmounted.join(", ")}]（工具/Hook/命令/服务已全部清理）。${ANSI.reset}\n`
              : `${ANSI.dim}插件 [${target}] 未处于挂载状态或不存在。${ANSI.reset}\n`,
          );
        } else if (action === "reload") {
          const res = await ctx.plugins.reload(target);
          const diskNote = res.reloadedFromDisk ? "（已重读磁盘最新代码）" : "";
          console.log(
            `${ANSI.green}已热重载插件 [${res.remounted.join(", ")}]${diskNote}${ANSI.reset}\n`,
          );
        } else {
          await ctx.plugins.mount(target);
          console.log(
            `${ANSI.green}已重新挂载插件 [${target}]。${ANSI.reset}\n`,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[插件操作失败] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/hooks": {
      const list = ctx.getHooks().list();
      console.log(
        `${ANSI.dim}已挂载上下文 Hook (${list.length}，可在 forkagent.yml 的 hooks.disabled 开关，自定义扩展放 hooks/*.ts):${ANSI.reset}`,
      );
      for (const h of list) {
        const badge = h.enabled
          ? `${ANSI.green}ON ${ANSI.reset}`
          : `${ANSI.red}OFF${ANSI.reset}`;
        const stages = h.stages.join(",") || "-";
        console.log(
          `  [${badge}] ${ANSI.cyan}${h.name}${ANSI.reset} ${ANSI.dim}[${h.source} · ${stages}]${ANSI.reset} — ${h.description}`,
        );
      }
      console.log();
      return false;
    }

    case "/tools":
      console.log(
        `${ANSI.dim}已注册工具 (${ctx.tools.list().length}):${ANSI.reset}`,
      );
      for (const tool of ctx.tools.list()) {
        console.log(
          `  - ${ANSI.magenta}${tool.definition.name}${ANSI.reset}: ${tool.definition.description}`,
        );
      }
      console.log();
      return false;

    case "/undo": {
      const steps = arg && /^\d+$/.test(arg) ? Math.max(1, Number(arg)) : 1;
      try {
        const outcome = await ctx.snapshots.undo(steps);
        if (!outcome.target || outcome.applied === 0) {
          console.log(
            `${ANSI.dim}没有更早的工作区快照可回滚（可用 /snapshots 查看全部快照）。${ANSI.reset}\n`,
          );
          return false;
        }
        const r = outcome.result;
        console.log(
          `${ANSI.green}⏪ 已回滚 ${outcome.applied} 步到快照 [${outcome.target.id}]${ANSI.reset} ${ANSI.dim}(恢复 ${r?.restored ?? 0} 个文件，删除 ${r?.deleted ?? 0} 个新增文件；随时可用 /restore <id> 救回)${ANSI.reset}`,
        );
        if (r && r.paths.length > 0) {
          for (const p of r.paths.slice(0, 12)) {
            console.log(`  - ${p}`);
          }
          if (r.paths.length > 12) {
            console.log(`  ${ANSI.dim}... 另有 ${r.paths.length - 12} 个文件${ANSI.reset}`);
          }
        }
        console.log();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[回滚失败] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/restore": {
      if (!arg) {
        console.log(
          `${ANSI.yellow}用法: /restore <快照ID前缀>（支持 Tab 补全，用 /snapshots 查看列表）${ANSI.reset}\n`,
        );
        return false;
      }
      try {
        const r = await ctx.snapshots.restore(arg);
        console.log(
          `${ANSI.green}⏮ 已还原工作区到快照 [${arg}]${ANSI.reset} ${ANSI.dim}(恢复 ${r.restored} 个文件，删除 ${r.deleted} 个文件)${ANSI.reset}\n`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[还原失败] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/snapshots": {
      if (arg.toLowerCase() === "clean") {
        const n = ctx.snapshots.clearAll();
        console.log(`${ANSI.green}已清空 ${n} 个工作区快照。${ANSI.reset}\n`);
        return false;
      }
      const list = ctx.snapshots.list();
      const head = ctx.snapshots.head();
      if (list.length === 0) {
        console.log(
          `${ANSI.dim}暂无工作区快照（后端: ${ctx.snapshots.backend}；AI 使用 write/edit/bash 改文件后将自动捕获）。${ANSI.reset}\n`,
        );
        return false;
      }
      console.log(
        `\n工作区快照 (${list.length} · 后端: ${ctx.snapshots.backend} · 根目录: ${ctx.snapshots.workRoot}):`,
      );
      for (const s of [...list].reverse().slice(0, 20)) {
        const mark = head?.id === s.id ? `${ANSI.green}*${ANSI.reset}` : " ";
        const rel = formatRelativeTime(s.createdAt);
        const statStr = `+${s.stats.added} ~${s.stats.modified} -${s.stats.deleted}`;
        console.log(
          ` ${mark} ${ANSI.cyan}${s.id}${ANSI.reset} ${ANSI.dim}[${s.trigger.tool}] (${statStr} · ${rel})${ANSI.reset} ${s.trigger.label ?? ""}`,
        );
      }
      console.log(
        `${ANSI.dim}提示: /undo [N] 逐步撤销 | /diff [id] 查看变更 | /restore <id> 跳转还原 | /snapshots clean 清空${ANSI.reset}\n`,
      );
      return false;
    }

    case "/diff": {
      try {
        const tokens = arg ? arg.split(/\s+/) : [];
        let fromId: string | null = tokens[0] ?? null;
        let toId: string | null = tokens[1] ?? null;
        const head = ctx.snapshots.head();

        if (!fromId) {
          if (!head) {
            console.log(`${ANSI.dim}暂无快照基线，无法生成 diff。${ANSI.reset}\n`);
            return false;
          }
          // 若当前工作区相对 head 有未捕获改动，展示 head -> 当前工作区；否则展示 parent -> head（最近一次 AI 改动）
          const liveDiff = await ctx.snapshots.diff(head.id, null);
          if (liveDiff.totalFiles > 0) {
            fromId = head.id;
            toId = null;
          } else if (head.parentId) {
            fromId = head.parentId;
            toId = head.id;
          } else {
            console.log(`${ANSI.dim}当前工作区相对最新快照 [${head.id}] 无变更。${ANSI.reset}\n`);
            return false;
          }
        }

        const diffRes = await ctx.snapshots.diff(fromId, toId);
        if (diffRes.totalFiles === 0) {
          console.log(`${ANSI.dim}无文件差异。${ANSI.reset}\n`);
          return false;
        }
        console.log(
          `\n${ANSI.cyan}变更文件 (${diffRes.totalFiles})${ANSI.reset} ${ANSI.dim}(${fromId ?? "live"} → ${toId ?? "live"})${ANSI.reset}:`,
        );
        for (const f of diffRes.files.slice(0, 30)) {
          const color =
            f.status === "A"
              ? ANSI.green
              : f.status === "D"
                ? ANSI.red
                : ANSI.yellow;
          console.log(`  ${color}${f.status}${ANSI.reset} ${f.path}`);
        }
        if (diffRes.patch.trim()) {
          console.log();
          for (const line of diffRes.patch.split("\n")) {
            if (line.startsWith("+++") || line.startsWith("---")) {
              console.log(`${ANSI.bold}${line}${ANSI.reset}`);
            } else if (line.startsWith("+")) {
              console.log(`${ANSI.green}${line}${ANSI.reset}`);
            } else if (line.startsWith("-")) {
              console.log(`${ANSI.red}${line}${ANSI.reset}`);
            } else if (line.startsWith("@@")) {
              console.log(`${ANSI.cyan}${line}${ANSI.reset}`);
            } else {
              console.log(line);
            }
          }
        }
        if (diffRes.truncated) {
          console.log(`${ANSI.dim}... (diff 过长已截断)${ANSI.reset}`);
        }
        console.log();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[diff 失败] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/upgrade":
    case "/update": {
      const sub = (rest[0] ?? "check").toLowerCase();
      const autoStash = rest.includes("--stash");
      const githubRepo = ctx.getConfig().updateGithubRepo;
      if (sub === "rollback") {
        const res = await rollbackUpgrade();
        console.log(
          res.ok
            ? `${ANSI.green}✓ ${res.message}${ANSI.reset}\n`
            : `${ANSI.red}[回退失败] ${res.message}${ANSI.reset}\n`,
        );
        return false;
      }
      if (sub === "apply") {
        console.log(`${ANSI.dim}⬆ 正在拉取远端更新并执行安全升级...${ANSI.reset}`);
        const res = await applyUpgrade({ autoStash, githubRepo });
        if (!res.ok) {
          console.log(`${ANSI.red}[升级失败] ${res.message}${ANSI.reset}\n`);
          return false;
        }
        console.log(`${ANSI.green}✓ ${res.message}${ANSI.reset}`);
        if (res.commits && res.commits.length > 0) {
          for (const c of res.commits) console.log(`  ${ANSI.dim}- ${c}${ANSI.reset}`);
        }
        console.log();
        return false;
      }
      console.log(`${ANSI.dim}🔍 正在检查 ForkAgent 更新...${ANSI.reset}`);
      const res = await checkForUpdates({ githubRepo });
      if (res.error) {
        console.log(`${ANSI.yellow}[检查更新失败] ${res.error}${ANSI.reset}\n`);
        return false;
      }
      if (!res.hasUpdate) {
        console.log(
          `${ANSI.green}✓ 当前已是最新版本${ANSI.reset} ${ANSI.dim}(v${res.currentVersion}${res.currentCommit ? ` @ ${res.currentCommit}` : ""}${res.aheadCount > 0 ? `，本地领先 ${res.aheadCount} 个提交` : ""})${ANSI.reset}\n`,
        );
      } else if (res.mode === "github" || res.mode === "release") {
        console.log(
          `${ANSI.yellow}⬆ GitHub 发现新版本: ${res.latestVersion}（当前 v${res.currentVersion}）${ANSI.reset}`,
        );
        if (res.releaseUrl) console.log(`  ${ANSI.dim}Release: ${res.releaseUrl}${ANSI.reset}`);
        for (const c of res.commits) console.log(`  - ${c}`);
        console.log(`${ANSI.dim}输入 /upgrade apply 立即升级${ANSI.reset}\n`);
      } else {
        console.log(
          `${ANSI.yellow}⬆ 发现更新：落后远端 ${res.behindCount} 个提交 (${res.currentCommit ?? "?"} → ${res.latestCommit ?? "latest"})${ANSI.reset}`,
        );
        for (const c of res.commits) console.log(`  - ${c}`);
        console.log(
          `${ANSI.dim}输入 /upgrade apply 立即升级（本地有改动可加 --stash）${ANSI.reset}\n`,
        );
      }
      return false;
    }

    case "/copy": {
      const targetId = arg ? Number(arg.replace(/^#/, "")) : undefined;
      if (arg && (!Number.isInteger(targetId) || (targetId ?? 0) <= 0)) {
        console.log(
          `${ANSI.yellow}用法: /copy [编号]（不带编号复制最近一块，输入 /copy <Tab> 可上下键选择）。${ANSI.reset}\n`,
        );
        return false;
      }
      const block = ctx.copyBuffer.get(targetId);
      if (!block) {
        console.log(
          `${ANSI.yellow}${targetId ? `未找到编号 #${targetId} 的代码块或表格` : "当前会话还没有可复制的代码块或表格"}。${ANSI.reset}\n`,
        );
        return false;
      }
      try {
        await copyToClipboard(block.content);
        const icon = block.kind === "code" ? "📋" : "📊";
        const kindLabel =
          block.kind === "code"
            ? `Code #${block.id} · ${block.lang ?? "text"}`
            : `Table #${block.id}`;
        const linesCount = block.content.split(/\r?\n/).length;
        console.log(
          `${ANSI.green}${icon} 已复制 [${kindLabel}] 到系统剪贴板${ANSI.reset} ${ANSI.dim}(${linesCount} 行)${ANSI.reset}\n`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[复制失败] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/gate": {
      const cfg = ctx.getConfig();
      const sub = arg.trim().toLowerCase();
      const modeDesc: Record<"auto" | "off" | "strict", string> = {
        auto: "智能分档（明确直放 / 模糊 1 题澄清 / 高模糊或高风险建议 /grill-me）",
        off: "已关闭（直接放行所有需求）",
        strict: "严格对齐（所有非琐碎首轮输入至少 1 题澄清，高风险升 /grill-me）",
      };
      if (!sub || sub === "status") {
        console.log(
          `${ANSI.cyan}🔍 意图清晰度门禁（Intent Gate）${ANSI.reset} 当前模式：${ANSI.green}[${cfg.intentGateMode}]${ANSI.reset} ${ANSI.dim}— ${modeDesc[cfg.intentGateMode]}${ANSI.reset}`,
        );
        console.log(
          `${ANSI.dim}用法：/gate [status|on|off|strict]（仅本会话生效；持久化请配置 forkagent.yml 的 agent.intent_gate）${ANSI.reset}\n`,
        );
        return false;
      }
      if (sub === "on" || sub === "auto") {
        cfg.intentGateMode = "auto";
        console.log(
          `${ANSI.green}已切换意图门禁为 [auto]${ANSI.reset} ${ANSI.dim}— ${modeDesc.auto}${ANSI.reset}\n`,
        );
        return false;
      }
      if (sub === "off") {
        cfg.intentGateMode = "off";
        console.log(
          `${ANSI.yellow}已关闭意图门禁 [off]${ANSI.reset} ${ANSI.dim}— ${modeDesc.off}${ANSI.reset}\n`,
        );
        return false;
      }
      if (sub === "strict") {
        cfg.intentGateMode = "strict";
        console.log(
          `${ANSI.yellow}已切换意图门禁为 [strict]${ANSI.reset} ${ANSI.dim}— ${modeDesc.strict}${ANSI.reset}\n`,
        );
        return false;
      }
      console.log(
        `${ANSI.yellow}未知参数 "${arg}"，可选：status | on | off | strict${ANSI.reset}\n`,
      );
      return false;
    }

    case "/mode": {
      const cur = ctx.getPermissionMode();
      await runCommandSelector({
        title: `选择权限模式（当前: ${cur}）`,
        arg,
        usageHint: "/mode <auto|plan|ask>",
        items: [
          {
            id: "auto",
            isCurrent: cur === "auto",
            description: "自动执行模式（默认，仍受 bash-guard 高危黑名单保护）",
          },
          {
            id: "plan",
            isCurrent: cur === "plan",
            description: "只读规划模式（拦截 write/edit 与写操作 bash）",
          },
          {
            id: "ask",
            isCurrent: cur === "ask",
            description: "交互审批模式（写文件与写命令执行前询问 [y/a/n]）",
          },
        ],
        onSelect: ({ id, item }) => {
          ctx.setPermissionMode(id as PermissionMode);
          console.log(
            `${ANSI.green}已切换权限模式为 [${id}]${ANSI.reset} ${ANSI.dim}— ${item?.description ?? ""}${ANSI.reset}\n`,
          );
        },
      });
      return false;
    }

    case "/plan": {
      const target = arg.trim().toLowerCase();
      const cfg = ctx.getConfig();
      const plansDir = join(cfg.cwd, ".forkagent", "plans");

      if (target === "list") {
        const records = listPlans(plansDir, cfg.planRetentionDays);
        if (records.length === 0) {
          console.log(`${ANSI.dim}暂无已保存的 Plan 方案。${ANSI.reset}\n`);
          return false;
        }
        console.log(
          `\n已保存的 Plan 方案 (${records.length}，自动保留 ${cfg.planRetentionDays} 天) — 目录: ${plansDir}`,
        );
        for (const r of records.slice(0, 15)) {
          const badge =
            r.status === "done"
              ? `${ANSI.green}[done]${ANSI.reset}`
              : r.status === "rejected"
                ? `${ANSI.red}[rejected]${ANSI.reset}`
                : r.status === "running"
                  ? `${ANSI.yellow}[running]${ANSI.reset}`
                  : `${ANSI.cyan}[pending]${ANSI.reset}`;
          const remainText =
            r.status === "done"
              ? `剩余 ${r.remainingHours}h`
              : `剩余 ${r.remainingDays} 天`;
          console.log(
            `  - ${ANSI.cyan}${r.fileName}${ANSI.reset} ${badge} ${ANSI.dim}(${remainText}) — ${r.summary}${ANSI.reset}`,
          );
        }
        console.log(
          `${ANSI.dim}提示: /proceed <文件名> 执行指定方案 | /plan clean 清空全部${ANSI.reset}\n`,
        );
        return false;
      }

      if (target === "reject" || target === "cancel") {
        const curFile = ctx.getCurrentPlanFile();
        if (curFile && updatePlanStatus(curFile, "rejected")) {
          ctx.clearCurrentPlanFile();
          ctx.setPermissionMode("auto");
          console.log(
            `${ANSI.yellow}已拒绝当前方案 (${basename(curFile)})${ANSI.reset} ${ANSI.dim}— 已切回 auto 模式；该方案将在 ${cfg.planRetentionDays} 天后自动清理（期间可用 /plan list 找回）。${ANSI.reset}\n`,
          );
        } else {
          ctx.setPermissionMode("auto");
          console.log(
            `${ANSI.dim}当前无待处理方案，已恢复 auto 模式。${ANSI.reset}\n`,
          );
        }
        return false;
      }

      if (target === "clean") {
        const count = cleanAllPlans(plansDir);
        ctx.clearCurrentPlanFile();
        console.log(`${ANSI.green}已清理 ${count} 个 Plan 方案文件。${ANSI.reset}\n`);
        return false;
      }

      const next: PermissionMode =
        target === "off"
          ? "auto"
          : target === "on"
            ? "plan"
            : ctx.getPermissionMode() === "plan"
              ? "auto"
              : "plan";
      ctx.setPermissionMode(next);
      console.log(
        next === "plan"
          ? `${ANSI.yellow}📋 已开启只读 Plan 模式${ANSI.reset} ${ANSI.dim}（禁止改文件与写命令，再次输入 /plan 或 /mode auto 恢复）${ANSI.reset}\n`
          : `${ANSI.green}已关闭只读 Plan 模式，恢复 auto 执行模式。${ANSI.reset}\n`,
      );
      return false;
    }

    case "/debug": {
      const next =
        arg === "on"
          ? true
          : arg === "off"
            ? false
            : !ctx.getDebugMode();
      ctx.setDebugMode(next);
      console.log(
        next
          ? `${ANSI.yellow}🐞 已开启单步上下文调试模式${ANSI.reset} ${ANSI.dim}（每步发给 LLM 和工具执行前后都会暂停，按 Enter/n 下一步 / m 展开上下文 / c 放行本轮 / q 中止）${ANSI.reset}\n`
          : `${ANSI.green}已关闭单步调试模式，恢复自动连续执行。${ANSI.reset}\n`,
      );
      return false;
    }

    case "/preview": {
      if (ctx.recentImages.length === 0) {
        console.log(
          `${ANSI.dim}当前会话暂无可预览的图片附件（按 Ctrl+V 粘贴截图或拖入图片文件即可添加）。${ANSI.reset}\n`,
        );
        return false;
      }
      const tokens = arg.trim() ? arg.trim().split(/\s+/) : [];
      const openExternal = tokens.includes("open");
      const numTok = tokens.find((t) => /^\d+$/.test(t));
      const idx = numTok
        ? Number(numTok) - 1
        : ctx.recentImages.length - 1;
      const target = ctx.recentImages[idx];
      if (!target) {
        console.log(
          `${ANSI.yellow}未找到编号 #${numTok} 的图片（当前共 ${ctx.recentImages.length} 张）。${ANSI.reset}\n`,
        );
        return false;
      }
      const dims = getImageDimensions(target);
      const dimStr = dims ? `${dims.width}×${dims.height} · ` : "";
      console.log(
        `${ANSI.cyan}🖼 #${idx + 1} ${target.label ?? "image.png"}${ANSI.reset} ${ANSI.dim}(${dimStr}${formatBytesCompact(target.sizeBytes ?? 0)}${target.filePath ? ` · ${target.filePath}` : ""})${ANSI.reset}`,
      );

      if (openExternal) {
        if (!target.filePath) {
          console.log(`${ANSI.yellow}该图片无本地文件路径，无法外部打开。${ANSI.reset}\n`);
          return false;
        }
        const ok = await openImageExternally(target.filePath);
        console.log(
          ok
            ? `${ANSI.green}已在系统看图器中打开原图。${ANSI.reset}\n`
            : `${ANSI.red}打开系统看图器失败。${ANSI.reset}\n`,
        );
        return false;
      }

      const proto = detectInlineImageProtocol();
      const seq = renderInlineImage(target, { protocol: proto, widthCols: 36, heightRows: 14 });
      if (seq) {
        output.write(`${seq}\n\n`);
      } else {
        console.log(
          `${ANSI.dim}当前终端不支持内联图片协议，可输入 /preview open 在系统看图器中打开原图。${ANSI.reset}\n`,
        );
      }
      return false;
    }

    case "/usage": {
      if (arg.toLowerCase() === "reset") {
        ctx.resetSessionUsage();
        console.log(`${ANSI.green}✓ 已清零当前会话的累计用量统计。${ANSI.reset}\n`);
        return false;
      }
      const u = ctx.getSessionUsage();
      const totalTok = u.promptTokens + u.completionTokens;
      const totalSec = (u.durationMs / 1000).toFixed(1);
      const win = ctx.getContextWindowInfo();
      const effMax = ctx.getEffectiveContextMaxTokens();
      const winPrefix = win.source === "api" ? "" : "~";
      const winTag = win.source === "api" ? "API 实测" : "本地估算";
      console.log(
        [
          `${ANSI.cyan}当前会话累计用量 (/usage)${ANSI.reset} ${ANSI.dim}(Session: ${session.sessionId})${ANSI.reset}`,
          `  大脑模型:       ${ctx.getModel()} (小脑: ${ctx.getFastModel()})`,
          `  累计对话轮次:   ${u.turns} 轮 | 推理步数: ${u.steps} 步 | 工具调用: ${u.toolCalls} 次`,
          `  累计输入 Token: ${u.promptTokens.toLocaleString()}`,
          `  累计输出 Token: ${u.completionTokens.toLocaleString()}`,
          `  累计总计 Token: ${totalTok.toLocaleString()}`,
          `  累计活跃耗时:   ${totalSec}s`,
          `  当前窗口占用:   ${winPrefix}${win.tokens.toLocaleString()} / ${effMax.toLocaleString()} tokens (${Math.round((win.tokens / Math.max(1, effMax)) * 100)}% · ${winTag})`,
          `${ANSI.dim}  提示: 输入 /usage reset 可清零计数器${ANSI.reset}`,
          "",
        ].join("\n"),
      );
      return false;
    }

    case "/context": {
      const detail =
        arg === "detail" ||
        arg === "verbose" ||
        arg === "-v" ||
        arg === "--detail" ||
        arg === "--verbose";
      const cfg = ctx.getConfig();
      const msgs = session.getActiveMessages(cfg.systemPrompt);
      const toolDefs = ctx.tools.list().map((t) => t.definition);
      const toolBreakdown = estimateToolsSchemaTokens(toolDefs);
      const b = analyzeContextBudget(msgs, toolDefs);
      const effMax = ctx.getEffectiveContextMaxTokens();

      // 估算当前会话已挂载粘性技能的正文开销（下一轮发送时随用户消息注入）
      const activeSkillsList = ctx.getActiveSkills();
      const skillSources = ctx.getActiveSkillSources();
      const sourceLabel: Record<"manual" | "inline" | "router" | "slash", string> = {
        manual: "手动 /skill",
        inline: "$点名",
        router: "小脑路由",
        slash: "/直达",
      };
      const mountedSkillStats = activeSkillsList.map((s) => {
        let bodyTokens = estimateTokens(s.description);
        try {
          const raw = readFileSync(s.filePath, "utf-8");
          const { body } = parseSkillFrontmatter(raw);
          bodyTokens = estimateTokens((body || s.description).slice(0, 6000));
        } catch {
          // 忽略读取异常
        }
        const src = skillSources.get(s.name) ?? "manual";
        return { skill: s, tokens: bodyTokens, source: sourceLabel[src] };
      });
      const mountedSkillsTokens = mountedSkillStats.reduce(
        (sum, x) => sum + x.tokens,
        0,
      );

      const totalEstimated = b.totalTokens + mountedSkillsTokens;
      const win = ctx.getContextWindowInfo();
      const displayTokens = win.source === "api" ? win.tokens : totalEstimated;
      const bar = renderBudgetBar(displayTokens, effMax);
      const autoAt = Math.floor(effMax * cfg.contextCompactThreshold);
      const headerMetric =
        win.source === "api"
          ? `${displayTokens.toLocaleString()} / ${effMax.toLocaleString()} tokens · API 实测，本地明细估算 ~${totalEstimated.toLocaleString()}`
          : `~${totalEstimated.toLocaleString()} / ${effMax.toLocaleString()} tokens`;

      const agentsLabel = cfg.agentsMdContent
        ? `AGENTS.md 已注入 (~${estimateTokens(cfg.agentsMdContent)} tok)`
        : "无 AGENTS.md";
      const skillsIndexHint =
        cfg.skills.length > 0
          ? `Skills 索引 ${cfg.skills.length} 项`
          : "无 Skills 索引";

      const lines: string[] = [
        `${ANSI.cyan}当前会话上下文总览${ANSI.reset}  ${bar}  ${ANSI.dim}(${headerMetric})${ANSI.reset}`,
        `  System Prompt:   ~${b.systemTokens} tokens ${ANSI.dim}(/prompt: ${cfg.promptName} · ${agentsLabel} · ${skillsIndexHint})${ANSI.reset}`,
        `  工具定义 Schema: ~${toolBreakdown.totalTokens} tokens ${ANSI.dim}(共 ${toolBreakdown.totalCount} 个：内置/插件 ${toolBreakdown.builtinCount} · MCP ${toolBreakdown.mcpCount})${ANSI.reset}`,
        `  对话消息:        ~${b.conversationTokens} tokens`,
        `  工具输出:        ~${b.toolOutputTokens} tokens`,
        `  活跃消息数:      ${b.messageCount} 条 ${ANSI.dim}(自动压缩阈值: ~${autoAt} tokens，保留最近 ${cfg.contextKeepRecent} 条)${ANSI.reset}`,
      ];
      if (mountedSkillsTokens > 0) {
        lines.push(
          `  已挂载 Skills:   ~${mountedSkillsTokens} tokens ${ANSI.dim}(下轮随请求注入，保 System Prompt Cache)${ANSI.reset}`,
        );
      }

      // Skills 装配明细
      lines.push("");
      lines.push(
        `${ANSI.cyan}已挂载 Skills${ANSI.reset} ${ANSI.dim}(当前会话 ${mountedSkillStats.length} / 已发现 ${cfg.skills.length})${ANSI.reset}`,
      );
      if (mountedSkillStats.length === 0) {
        lines.push(
          `  ${ANSI.dim}(未挂载粘性技能；${cfg.skills.length > 0 ? `其余 ${cfg.skills.length} 个按需加载，可用 /skill <名> 或 $技能名 挂载，/skills 查看` : "工作区与全局暂无技能"})${ANSI.reset}`,
        );
      } else {
        for (const item of mountedSkillStats) {
          const pathSuffix = detail
            ? ` ${ANSI.dim}${item.skill.filePath}${ANSI.reset}`
            : "";
          lines.push(
            `  ${ANSI.green}✓${ANSI.reset} ${ANSI.cyan}${item.skill.name}${ANSI.reset} ${ANSI.dim}[${item.source} · ~${item.tokens} tokens]${ANSI.reset}${pathSuffix}`,
          );
        }
        const unmountedSkills = cfg.skills.length - mountedSkillStats.length;
        if (unmountedSkills > 0) {
          lines.push(
            `  ${ANSI.dim}○ 未加载可用 Skills: ${unmountedSkills} 个（/skills 查看，/skill off 可卸载已挂载）${ANSI.reset}`,
          );
        }
      }

      // MCP 装配明细
      const mcpSvc = ctx.plugins.getService<McpService>("mcp");
      const mcpServers = mcpSvc ? mcpSvc.listServers() : [];
      const mountedMcp = mcpServers.filter((s) => s.mounted);
      const unmountedMcp = mcpServers.filter((s) => !s.mounted);

      lines.push("");
      lines.push(
        `${ANSI.cyan}已挂载 MCP${ANSI.reset} ${ANSI.dim}(当前会话 ${mountedMcp.length} / 已配置 ${mcpServers.length})${ANSI.reset}`,
      );
      if (mcpServers.length === 0) {
        lines.push(
          `  ${ANSI.dim}(未配置 MCP Server，可在 forkagent.yml 的 mcp.servers 下添加，详见 docs/MCP_GUIDE.md)${ANSI.reset}`,
        );
      } else {
        if (mountedMcp.length === 0) {
          lines.push(
            `  ${ANSI.dim}(当前会话未挂载任何 MCP Server)${ANSI.reset}`,
          );
        } else {
          for (const srv of mountedMcp) {
            const srvStats = toolBreakdown.byMcpServer[srv.name];
            const srvTok = srvStats?.tokens ?? 0;
            const lazyTag = srv.lazy ? " · lazy" : "";
            const resTag =
              srv.resourceCount > 0 ? ` · ${srv.resourceCount} 资源` : "";
            lines.push(
              `  ${ANSI.green}✓${ANSI.reset} ${ANSI.magenta}${srv.name}${ANSI.reset} ${ANSI.dim}[${srv.transport}${lazyTag}] — ${srv.tools.length} 工具${resTag} (~${srvTok} tokens)${ANSI.reset}`,
            );
            if (detail && srvStats && srvStats.tools.length > 0) {
              for (const t of srvStats.tools) {
                lines.push(
                  `      ${ANSI.dim}- ${t.name} (~${t.tokens} tokens)${ANSI.reset}`,
                );
              }
            }
          }
        }
        if (unmountedMcp.length > 0) {
          const names = unmountedMcp
            .map((s) => `${s.name}${s.lazy ? "(lazy)" : s.error ? "(连接失败)" : ""}`)
            .join(", ");
          lines.push(
            `  ${ANSI.dim}○ 未挂载 (${unmountedMcp.length}): ${names}（输入 /mcp use <名> 按需挂载）${ANSI.reset}`,
          );
        }
      }

      if (detail) {
        lines.push("");
        lines.push(
          `${ANSI.cyan}内置与插件工具明细${ANSI.reset} ${ANSI.dim}(${toolBreakdown.builtinCount} 个 · ~${toolBreakdown.builtinTokens} tokens)${ANSI.reset}`,
        );
        lines.push(
          `  ${ANSI.dim}${toolBreakdown.otherTools.map((t) => `${t.name}(~${t.tokens})`).join(", ") || "(无)"}${ANSI.reset}`,
        );
      }

      const hookList = ctx.getHooks().list();
      const enabledHooks = hookList.filter((h) => h.enabled).length;
      const enabledPlugins = ctx.plugins.list().filter((p) => p.enabled).length;
      lines.push("");
      lines.push(
        `${ANSI.dim}运行态: /mode=${ctx.getPermissionMode()} | /pattern=${ctx.getActivePattern()} | Hooks=${enabledHooks}/${hookList.length} | Plugins=${enabledPlugins}${detail ? "" : " | 输入 /context detail 查看明细"}${ANSI.reset}`,
      );
      lines.push("");

      console.log(lines.join("\n"));
      return false;
    }

    case "/compact": {
      const cfg = ctx.getConfig();
      const msgs = session.getActiveMessages(cfg.systemPrompt);
      const historyOnly = msgs.filter((m) => m.role !== "system");
      console.log(
        `${ANSI.dim}🗜️ [小脑压缩中] 正在无损浓缩早期对话（保留最近 ${cfg.contextKeepRecent} 条）...${ANSI.reset}`,
      );
      try {
        const res = await compactHistoryWithFastModel({
          client: ctx.getClient(),
          fastModel: ctx.getFastModel(),
          historyMessages: historyOnly,
          keepRecentMessages: cfg.contextKeepRecent,
          focusHint: arg || undefined,
        });
        const node = session.appendCompaction({
          summary: res.summary,
          compactedCount: res.compactedCount,
          keptMessages: res.keptMessages,
        });
        ctx.syncWindowTokensFromSession();
        console.log(
          `${ANSI.green}✓ 无损压缩完成 [${node.id}]${ANSI.reset} ${ANSI.dim}(${res.durationMs}ms，浓缩 ${res.compactedCount} 条，保留 ${res.keptMessages.length} 条，~${res.tokensBefore} -> ~${res.tokensAfter} tokens)${ANSI.reset}`,
        );
        console.log(
          `${ANSI.dim}原完整历史仍保留在 /tree，随时可 /checkout 回溯。${ANSI.reset}\n`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.yellow}[提示] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/history": {
      const msgs = session.getActiveMessages(ctx.getConfig().systemPrompt);
      console.log(
        `${ANSI.dim}当前活跃分支消息数: ${msgs.length}（含 system，HEAD=${session.headId ?? "root"}）${ANSI.reset}`,
      );
      for (const [i, m] of msgs.entries()) {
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
    }

    case "/help":
      console.log(`${formatHelpText(ctx.plugins.listCommands())}\n`);
      return false;

    default: {
      const pluginCmd = ctx.plugins.getCommand(cmd!);
      if (pluginCmd) {
        try {
          await pluginCmd.execute(arg);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`${ANSI.red}[插件命令 ${cmd} 异常] ${msg}${ANSI.reset}\n`);
        }
        return false;
      }
      console.log(
        `${ANSI.yellow}未知命令: ${cmd}，输入 /help 查看可用命令。${ANSI.reset}\n`,
      );
      return false;
    }
  }
}
