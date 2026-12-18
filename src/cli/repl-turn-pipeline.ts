import { basename } from "node:path"; import { getProjectDataDir } from "../paths.ts";
import process, { stdin as input, stdout as output } from "node:process";
import { compactHistoryWithFastModel } from "../agent/compactor.ts";
import { runContextPipeline } from "../agent/context-pipeline.ts";
import { collectToolProjectionRules } from "../agent/result-projector.ts";
import { classifyErrorByRules } from "../agent/error-analyzer.ts";
import { classifyIntentClarity, isTrivialInput } from "../agent/intent-gate.ts";
import { detectMetaIntent } from "../agent/meta-intent.ts";
import type { AgentPattern } from "../agent/patterns/types.ts";
import {
  DEFAULT_DONE_PLAN_RETENTION_HOURS,
  savePlan,
  updatePlanStatus,
} from "../agent/plan-store.ts";
import {
  executeRoutedTurnStream,
  prepareRoutedTurn,
} from "../agent/routed-turn.ts";
import { resolveModelTuning } from "../agent/model-adapter.ts";
import { getModelProfile } from "../config/model-profiles.ts";
import { getPromptCacheManager } from "../llm/prompt-cache.ts";
import {
  appendTurnMessagesWithWindowTokens,
  maybeAutoCompact,
} from "../agent/session-runtime.ts";
import {
  extractInlineSkillMentions,
  formatAssembledSkillsForTurn,
  routeSkillsWithFastModel,
  shouldUseSkillRouter,
} from "../agent/skill-router.ts";
import type { SkillMeta } from "../agent/skills.ts";
import { TraceRecorder } from "../agent/trace.ts";
import type { ImageAttachment } from "../llm/types.ts";
import { createCliInteractionPort } from "./interaction-cli.ts";
import { generateShortTitle } from "../session/namer.ts";
import type { MemoryService } from "../plugin/memory-plugin.ts";
import {
  extractInlineSubagentMentions,
  formatSubagentDirectiveForTurn,
  type SubagentManager,
} from "../subagent/runner.ts";
import { buildSyntheticToolCall } from "../agent/permission.ts";
import { resolveInlineAtReferences } from "./at-file-resolver.ts";
import { invalidateWorkspacePathCache } from "./commands.ts";
import { promptAtRefOverride } from "./repl-approval.ts";
import { promptInteractiveChoice } from "./choice-picker.ts";
import {
  extractImageAttachmentsFromText,
  formatBytesCompact,
} from "./clipboard.ts";
import { createStepDebuggerHook } from "./debugger.ts";
import {
  LONG_TURN_NOTIFY_THRESHOLD_MS,
  sendDesktopNotification,
} from "./desktop-notify.ts";
import { runInitWizard } from "./init-wizard.ts";
import {
  detectInlineImageProtocol,
  getImageDimensions,
  renderInlineImage,
} from "./preview.ts";
import { buildGrillMePrompt } from "./repl-plan.ts";
import type { ReplSessionState } from "./repl-state.ts";
import { ANSI, runAgentTurn, T } from "./turn-runner.ts";

export interface ReplTurnInput {
  trimmed: string;
  userInput: string;
  pendingImages: ImageAttachment[];
  oneShotPattern?: AgentPattern;
  oneShotPatternArgs?: string;
}

/** 阶段 1：确保模型已配置（交互终端可一键拉起向导） */
async function ensureLlmReadyForTurn(
  state: ReplSessionState,
  isDeterministicWorkflowTurn: boolean,
): Promise<boolean> {
  if (state.config.llmConfigured || isDeterministicWorkflowTurn) return true;
  if (input.isTTY && output.isTTY) {
    console.log(
      `${ANSI.yellow}⚠ 尚未完成大模型配置（${state.config.llmMissingReason ?? "未配置"}），现在打开快速配置向导（配完将自动继续发送刚才的消息）...${ANSI.reset}`,
    );
    const wiz = await runInitWizard({
      cwd: state.config.cwd,
      autoTriggered: true,
    });
    if (wiz.saved) state.applyFreshConfig();
    if (!state.config.llmConfigured) {
      console.log(
        `${ANSI.yellow}仍未完成有效模型配置，消息未发送（随时输入 /init 重试）。${ANSI.reset}\n`,
      );
      return false;
    }
    return true;
  }
  console.log(
    `${ANSI.yellow}⚠ 尚未配置大模型（${state.config.llmMissingReason ?? "未配置"}）。请先运行 \`forkagent --init\`，或通过环境变量 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL 配置。${ANSI.reset}\n`,
  );
  return false;
}

/** 阶段 2：同步粘性技能、行内 `$skill` 与小脑动态路由装配 */
async function assembleSkillsForTurn(
  state: ReplSessionState,
  effectivePrompt: string,
  trimmed: string,
  activeMessages: Array<{ role: string; content: string }>,
): Promise<void> {
  state.activeSkills = state.activeSkills
    .map((s) => state.config.skills.find((latest) => latest.name === s.name))
    .filter((s): s is SkillMeta => Boolean(s));
  const activeNameSet = new Set(state.activeSkills.map((s) => s.name));
  for (const k of state.activeSkillSources.keys()) {
    if (!activeNameSet.has(k)) state.activeSkillSources.delete(k);
  }

  const inlineMentions = extractInlineSkillMentions(
    effectivePrompt,
    state.config.skills,
  );
  for (const s of inlineMentions) {
    if (!state.activeSkills.some((x) => x.name === s.name)) {
      state.activeSkills.push(s);
      state.activeSkillSources.set(s.name, "inline");
    }
    state.adaptiveLearner.recordSkillUse(s.name, trimmed, "selected");
  }
  if (inlineMentions.length > 0) {
    console.log(
      `${ANSI.dim}⚡ [行内挂载技能] ${inlineMentions.map((s) => s.name).join(", ")}${ANSI.reset}`,
    );
    return;
  }

  const useRouter = shouldUseSkillRouter(
    state.config.skills.length,
    state.config.skillRouterMode,
    state.config.skillRouterThreshold,
  );
  if (!useRouter || trimmed.startsWith("/")) return;

  const recentContext = activeMessages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .slice(-4)
    .map((m) => `${m.role}: ${m.content.replace(/\s+/g, " ").slice(0, 80)}`)
    .join("\n");

  const routed = await routeSkillsWithFastModel({
    client: state.client,
    fastModel: state.currentFastModel,
    skills: state.config.skills,
    userQuery: effectivePrompt,
    recentContext: recentContext || undefined,
    maxSelected: state.config.skillMaxSelected,
    adaptiveLearner: state.adaptiveLearner,
  });
  const newlyAdded: SkillMeta[] = [];
  for (const s of routed.selected) {
    if (!state.activeSkills.some((x) => x.name === s.name)) {
      state.activeSkills.push(s);
      state.activeSkillSources.set(s.name, "router");
      newlyAdded.push(s);
    }
  }
  if (newlyAdded.length > 0) {
    console.log(
      `${ANSI.dim}🧠 [小脑装配技能] ${newlyAdded.map((s) => s.name).join(", ")} (候选=${routed.candidateCount}, ${routed.durationMs}ms)${ANSI.reset}`,
    );
  }
}

/** 阶段 3：首轮意图清晰度门禁 */
async function runIntentGateIfNeeded(
  state: ReplSessionState,
  effectivePrompt: string,
  historyLen: number,
): Promise<string> {
  if (
    state.config.intentGateMode === "off" ||
    !input.isTTY ||
    !output.isTTY ||
    historyLen > 0 ||
    isTrivialInput(effectivePrompt) ||
    effectivePrompt.trim().startsWith("/")
  ) {
    return effectivePrompt;
  }

  const gateActivity = state.bindTurnActivity();
  gateActivity?.({ label: "意图对齐中", startedAt: performance.now() });
  const gate = await classifyIntentClarity({
    client: state.client,
    fastModel: state.currentFastModel,
    userQuery: effectivePrompt,
    availableSkills: state.adaptiveLearner
      .rankSkills(state.config.skills, effectivePrompt)
      .slice(0, 16)
      .map((s) => s.name),
    mode: state.config.intentGateMode,
  });
  gateActivity?.(null);

  if (gate.tier === "ambiguous" && gate.clarifyQuestion) {
    console.log(`${ANSI.dim}🔍 [意图对齐] ${gate.restatedIntent}${ANSI.reset}`);
    const pick = await promptInteractiveChoice({
      question: gate.clarifyQuestion,
      options: gate.options.map((label) => ({ label })),
      allowCustom: true,
    });
    if (!pick.cancelled && pick.answer.trim()) {
      console.log(`${ANSI.dim}🔍 [意图对齐] 已将澄清拼入需求${ANSI.reset}`);
      return `${effectivePrompt}\n\n【意图对齐补充】我的澄清：${pick.answer.trim()}`;
    }
    console.log(`${ANSI.dim}🔍 [意图对齐] 已跳过，按原始需求执行${ANSI.reset}`);
    return effectivePrompt;
  }

  if (gate.tier === "vague-risky") {
    console.log(`${ANSI.dim}🔍 [意图对齐] ${gate.restatedIntent}${ANSI.reset}`);
    const pick = await promptInteractiveChoice({
      question: "该需求较高模糊/高风险，建议先充分对齐再执行：",
      options: [
        {
          label: "转入 /grill-me 多轮对齐 (推荐)",
          description: "逐题拷问核心取舍，对齐后再执行",
        },
        { label: "直接执行", description: "跳过对齐，按原始需求立即开跑" },
      ],
      allowCustom: true,
    });
    if (!pick.cancelled && pick.answer.includes("grill")) {
      state.permissionMode = "plan";
      state.permissionHook.resetSessionApprovals();
      console.log(
        `${ANSI.yellow}🔥 [Grill-Me 逐题拷问 · 只读 Plan 模式]${ANSI.reset} ${ANSI.dim}每轮只问 1 个关键决策，根据你的回答动态推进，对齐后再出最终 Plan${ANSI.reset}`,
      );
      return buildGrillMePrompt(effectivePrompt);
    }
    if (
      !pick.cancelled &&
      pick.answer.trim() &&
      !pick.answer.includes("直接执行")
    ) {
      console.log(`${ANSI.dim}🔍 [意图对齐] 已将澄清拼入需求${ANSI.reset}`);
      return `${effectivePrompt}\n\n【意图对齐补充】我的澄清：${pick.answer.trim()}`;
    }
    return effectivePrompt;
  }

  if (gate.tier === "clear" && gate.usedFastModel && !gate.fallback) {
    console.log(
      `${ANSI.dim}🔍 [意图对齐] 需求明确，直接执行 (${gate.durationMs}ms)${ANSI.reset}`,
    );
  }
  return effectivePrompt;
}

/** 阶段 4：收集并预览多模态图片附件 */
function collectAndPreviewImages(
  state: ReplSessionState,
  effectivePrompt: string,
  pendingImages: ImageAttachment[],
): ImageAttachment[] {
  const inlineImages = extractImageAttachmentsFromText(
    effectivePrompt,
    state.config.cwd,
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
  if (turnImages.length === 0) return turnImages;

  for (const img of turnImages) {
    state.recentImages.push(img);
    if (state.recentImages.length > 20) state.recentImages.shift();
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
  return turnImages;
}

/**
 * 单轮 REPL 对话执行流水线（Pipeline / Template Method 模式）
 */
export async function executeReplUserTurn(
  turnInput: ReplTurnInput,
  state: ReplSessionState,
  retriedAfterOverflow = false,
): Promise<void> {
  const { trimmed, pendingImages, oneShotPattern, oneShotPatternArgs } =
    turnInput;
  let effectivePrompt = turnInput.userInput;
  const isDeterministicWorkflowTurn =
    (oneShotPattern?.name ?? state.activePatternName) === "workflow";

  // L0: 0ms 本地元意图直答（如首轮空问“帮我看看用什么技能来做” -> 直接弹交互式技能卡片，0 token 不调大脑）
  if (!isDeterministicWorkflowTurn && !retriedAfterOverflow) {
    const curHistoryLen = state.session
      .getActiveMessages(state.config.systemPrompt)
      .filter((m) => m.role !== "system").length;
    const metaHit = detectMetaIntent(trimmed, curHistoryLen);
    if (metaHit?.kind === "skill_picker") {
      const ranked = state.adaptiveLearner.rankSkills(state.config.skills);
      if (ranked.length === 0) {
        console.log(
          `${ANSI.dim}当前未发现可用 Skill（可在 skills/、~/.forkagent/skills/ 或 forkagent.yml 的 skills.extra_dirs 中添加）。${ANSI.reset}\n`,
        );
        return;
      }
      if (!input.isTTY || !output.isTTY) {
        console.log(`\n${ANSI.cyan}可用技能 (${ranked.length})${ANSI.reset}:`);
        for (const s of ranked.slice(0, 12)) {
          console.log(`  $${s.name} ${ANSI.dim}— ${s.description}${ANSI.reset}`);
        }
        console.log(`${ANSI.dim}提示: 对话中用 $技能名 或 @技能名 即可直接启用。${ANSI.reset}\n`);
        return;
      }
      const pick = await promptInteractiveChoice({
        question: metaHit.title,
        options: ranked.slice(0, 10).map((s) => ({
          label: `$${s.name} — ${s.description.slice(0, 56)}`,
        })),
        allowCustom: true,
      });
      if (pick.cancelled || !pick.answer.trim()) {
        console.log(`${ANSI.dim}已取消技能选择。${ANSI.reset}\n`);
        return;
      }
      const chosenMatch = pick.answer.match(/^\$([a-zA-Z0-9_-]+)/);
      const chosenSkill = chosenMatch
        ? ranked.find((s) => s.name === chosenMatch[1])
        : undefined;
      if (chosenSkill) {
        if (!state.activeSkills.some((x) => x.name === chosenSkill.name)) {
          state.activeSkills.push(chosenSkill);
          state.activeSkillSources.set(chosenSkill.name, "manual");
        }
        state.adaptiveLearner.recordSkillUse(chosenSkill.name, trimmed, "selected");
        console.log(
          `${ANSI.green}✓ 已挂载技能 [$${chosenSkill.name}]${ANSI.reset} ${ANSI.dim}— 请直接输入你要执行的任务（或 /skill off 卸载）${ANSI.reset}\n`,
        );
        return;
      }
      effectivePrompt = pick.answer.trim();
    }
  }

  if (!(await ensureLlmReadyForTurn(state, isDeterministicWorkflowTurn))) {
    return;
  }

  // 解析会话级冻结 System Prompt（中途 USER.md / AGENTS.md 变更转走 <context_delta>，不打穿 System Prompt Cache）
  const frozenSys = state.systemPromptFreeze.resolveForTurn(state.config.systemPrompt);

  // 自动上下文压缩
  const mainCompact = await maybeAutoCompact({
    session: state.session,
    client: state.client,
    fastModel: state.currentFastModel,
    systemPrompt: frozenSys.systemPrompt,
    toolDefinitions: state.opts.tools.definitions(),
    lastReportedWindowTokens: state.lastReportedWindowTokens ?? undefined,
    maxTokens: state.getEffectiveContextMaxTokens(),
    compactThreshold: state.getEffectiveCompactThreshold(),
    keepRecentMessages: state.config.contextKeepRecent,
    cerebellum: state.opts.plugins?.getService("cerebellum"),
    onBeforeCompact: ({ usedTokens, source, triggerLimit }) => {
      const prefix = source === "api" ? "" : "~";
      console.log(
        `${ANSI.dim}🗜️ [自动上下文压缩] 当前${source === "api" ? "实测" : "估算"} ${prefix}${usedTokens} tokens（已达阈值 ${triggerLimit}），正在由小脑无损压缩...${ANSI.reset}`,
      );
    },
    onCompacted: (compacted) => {
      console.log(
        `${ANSI.green}✓ 压缩完成${ANSI.reset} ${ANSI.dim}(已浓缩 ${compacted.compactedCount} 条早期消息，~${compacted.tokensBefore} -> ~${compacted.tokensAfter} tokens，原历史保留在 /tree)${ANSI.reset}`,
      );
    },
  });
  let effectiveDeltaBlock = frozenSys.deltaBlock;
  if (mainCompact.compacted) {
    state.syncWindowTokensFromSession();
    // 压缩已重建前缀，顺势合入最新 System Prompt 并解冻刷新基线
    state.systemPromptFreeze.reset(state.config.systemPrompt);
    effectiveDeltaBlock = undefined;
  }
  const activeMessages = mainCompact.compacted
    ? state.session.getActiveMessages(state.config.systemPrompt)
    : mainCompact.activeMessages;
  const historyOnly = activeMessages.filter((m) => m.role !== "system");
  const checkpointLen = activeMessages.length;

  await assembleSkillsForTurn(state, effectivePrompt, trimmed, activeMessages);
  effectivePrompt = await runIntentGateIfNeeded(
    state,
    effectivePrompt,
    historyOnly.length,
  );
  let llmUserContent = formatAssembledSkillsForTurn(
    state.activeSkills,
    effectivePrompt,
  );

  // 每轮基于用户 query 自动召回 Top-K 高相关长期记忆（只读注入，不污染持久化历史）
  if (trimmed.length >= 4 && !isDeterministicWorkflowTurn) {
    const memorySvc = state.opts.plugins.getService<MemoryService>("memory");
    if (memorySvc?.provider) {
      try {
        const recalled = await memorySvc.provider.recall({
          query: trimmed,
          scope: "all",
          limit: 4,
        });
        const qualified = recalled.filter(
          (m) => (m.confidence ?? 1) >= 0.35 && m.content.trim().length > 0,
        );
        if (qualified.length > 0) {
          const lines: string[] = [];
          let totalChars = 0;
          for (const item of qualified.slice(0, 3)) {
            const line = `- [${item.scope}/${item.category}] ${item.content.trim()}`;
            if (totalChars + line.length > 750) break;
            lines.push(line);
            totalChars += line.length;
          }
          if (lines.length > 0) {
            llmUserContent = `<auto_recalled_memory>\n以下是系统根据当前提问自动检索到的历史长期记忆（仅供参考，如与当前代码/指令冲突以现状为准）：\n${lines.join("\n")}\n</auto_recalled_memory>\n\n${llmUserContent}`;
          }
        }
      } catch {
        // 自动召回失败静默降级，不阻塞主对话
      }
    }
  }

  // 行内 `@subagent` 点名路由
  const subagentMgr = state.opts.plugins.getService<SubagentManager>("subagent");
  const enabledSubagentNames = new Set<string>();
  if (subagentMgr) {
    const enabledNames = subagentMgr
      .listStatuses()
      .filter((s) => !s.profile.disabled)
      .map((s) => s.profile.name);
    for (const n of enabledNames) enabledSubagentNames.add(n);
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

  // 行内 `@文件` / `@目录/` 预装载闭环（强制经由 PermissionEngine 读权限校验，拦截时弹出人工判定）
  if (!isDeterministicWorkflowTurn && trimmed.includes("@")) {
    let atRes = resolveInlineAtReferences(effectivePrompt, {
      cwd: state.config.cwd,
      excludeNames: enabledSubagentNames,
      checkReadPermission: (targetPath) => {
        const verdict = state.permissionHook.check(
          buildSyntheticToolCall("read", targetPath),
        );
        return {
          allowed: verdict.action !== "deny",
          reason: verdict.reason,
          matchedRule: verdict.matchedRule,
        };
      },
    });
    if (atRes.rejected.length > 0) {
      const overriddenPaths = new Set<string>();
      let addedOverrideRule = false;
      for (const rej of atRes.rejected) {
        const decision = await promptAtRefOverride(
          rej.displayPath,
          rej.matchedRule,
          state.config.cwd,
        );
        if (decision === "abort") {
          return;
        }
        if (decision === "allow_once") {
          overriddenPaths.add(rej.raw);
        } else if (typeof decision === "object" && decision.action === "allow_scope") {
          state.permissionHook.addOverrideRule(decision.rule);
          addedOverrideRule = true;
        }
      }
      if (overriddenPaths.size > 0 || addedOverrideRule) {
        atRes = resolveInlineAtReferences(effectivePrompt, {
          cwd: state.config.cwd,
          excludeNames: enabledSubagentNames,
          checkReadPermission: (targetPath) => {
            const verdict = state.permissionHook.check(
              buildSyntheticToolCall("read", targetPath),
            );
            const isOverridden = [...overriddenPaths].some(
              (r) => targetPath.endsWith(r.replace(/^\.\//, "")),
            );
            return {
              allowed: isOverridden || verdict.action !== "deny",
              reason: verdict.reason,
              matchedRule: verdict.matchedRule,
            };
          },
        });
      }
    }
    if (atRes.attached.length > 0) {
      const brief = atRes.attached
        .map((a) => `${a.displayPath} (${a.detail})`)
        .join(", ");
      console.log(`${ANSI.dim}📎 已自动装载引用: ${brief}${ANSI.reset}`);
    }
    if (atRes.injectedBlock) {
      llmUserContent = `${atRes.injectedBlock}\n\n${llmUserContent}`;
    }
  }

  const turnImages = collectAndPreviewImages(
    state,
    effectivePrompt,
    pendingImages,
  );
  if (turnImages.length > 0) {
    const imgTuning = resolveModelTuning(getModelProfile(state.currentModel));
    if (imgTuning.blockImages) {
      console.log(
        `${ANSI.yellow}⚠ 模型 ${state.currentModel} 经能力探测不支持视觉输入，已前置拦截 ${turnImages.length} 张图片避免网关报错（可切换视觉模型或运行 /model-detection 重测）。${ANSI.reset}\n`,
      );
      return;
    }
  }

  activeMessages.push({
    role: "user",
    content: llmUserContent,
    ...(turnImages.length > 0 ? { images: turnImages } : {}),
  });

  const cacheSnap = getPromptCacheManager(state.client)?.getSnapshot();
  const cacheWarm = cacheSnap?.state === "warm";
  const winNow = state.getContextWindowInfo();
  const effMaxNow = state.getEffectiveContextMaxTokens();
  const pressureRatio = effMaxNow > 0 ? winNow.tokens / effMaxNow : 0;

  const pipelineRes = runContextPipeline({
    messages: activeMessages,
    toolDefinitions: state.opts.tools.definitions(),
    cwd: state.config.cwd,
    foldDuplicateReads: true,
    cacheWarm,
    contextPressureRatio: pressureRatio,
    contextDeltaText: effectiveDeltaBlock,
    toolProjections: collectToolProjectionRules(state.opts.tools),
  });
  const turnMessages = pipelineRes.messages;

  const turnStartMs = Date.now();
  const turnAbort = new AbortController();
  const onTurnSigint = () => turnAbort.abort();
  process.on("SIGINT", onTurnSigint);

  const turnHooks = state.debugMode
    ? state.hookManager.forkWith([
        createStepDebuggerHook(state.config.contextMaxTokens),
      ])
    : state.hookManager;

  const turnPattern =
    oneShotPattern ??
    (state.activePatternName === "react"
      ? state.activeSkills
          .map((s) =>
            s.pattern ? state.patternRegistry.get(s.pattern) : undefined,
          )
          .find(Boolean)
      : undefined) ??
    state.patternRegistry.get(state.activePatternName);

  const effectiveModelReasoning = state.getEffectiveModelReasoning();
  state.budgetGuard.updateConfig(state.config.budget);
  const cerebellum = state.opts.plugins?.getService("cerebellum");
  const preparedRoute = await prepareRoutedTurn({
    userQuery: trimmed,
    hasImages: turnImages.length > 0,
    // 未启用 CerebellumHub 时在 intentGate 开启场景下强制 rulesOnly 避免二次小脑往返；
    // 启用 CerebellumHub 后交由 P1 preflight.bundle（带 0ms 规则快路径 + 60s 缓存 + 2s 硬超时）统一治理
    rulesOnly:
      !cerebellum &&
      state.config.intentGateMode !== "off" &&
      !isTrivialInput(trimmed),
    client: state.client,
    mainModel: state.currentModel,
    fastModel: state.currentFastModel,
    routing: state.config.routing,
    reasoningEffort: state.config.reasoningEffort,
    modelReasoning: effectiveModelReasoning,
    modelCapabilities: state.buildModelCapabilitiesMap(),
    budgetGuard: state.budgetGuard,
    tools: state.opts.tools,
    cwd: state.config.cwd,
    skillAllowedTools: state.activeSkills.flatMap((s) => s.allowedTools ?? []),
    adaptiveLearner: state.adaptiveLearner,
    writeGuardMode: state.config.writeGuardMode,
    permissionMode: state.permissionMode,
    cerebellum: cerebellum as import("../agent/cerebellum/index.ts").CerebellumHub | undefined,
    preserveToolSchemaForCache: cacheWarm,
  });
  const { decision: routeDecision, turnTools, writeGuard } = preparedRoute;

  if (routeDecision.blocked) {
    process.off("SIGINT", onTurnSigint);
    console.log(
      `${ANSI.yellow}⚠ [预算熔断] ${routeDecision.blockReason ?? "已达到每日费用上限"}${ANSI.reset}\n`,
    );
    return;
  }
  if (routeDecision.degraded) {
    console.log(
      `${ANSI.yellow}⚡ [预算降级] ${routeDecision.reason}${ANSI.reset}`,
    );
  }
  if (
    writeGuard.turnPermissionModeOverride &&
    state.permissionMode !== "plan"
  ) {
    state.permissionHook.setTurnModeOverride(
      writeGuard.turnPermissionModeOverride,
      writeGuard.posture.reason,
    );
    const guardTag =
      writeGuard.action === "strip_write_tools"
        ? "已锁定本轮只读"
        : "写操作前将弹窗确认";
    console.log(
      `${ANSI.dim}🛡 [防越权护栏] ${writeGuard.posture.reason} → ${guardTag}（/guard off 可关闭）${ANSI.reset}`,
    );
  }

  const tracer = new TraceRecorder(
    state.session.sessionId,
    state.tracesDir,
    state.config.pricing,
  );
  tracer.startTurn({
    model: routeDecision.model,
    pattern: turnPattern?.name ?? "react",
    lane: routeDecision.lane,
    readonly: routeDecision.readonly,
    routerFallback: routeDecision.routerFallback,
    degraded: routeDecision.degraded,
    toolCount: turnTools.list().length,
    foldedReadCount: pipelineRes.foldedReadCount,
    savedTokens: pipelineRes.savedTokens,
  });

  try {
    const routedStream = executeRoutedTurnStream({
      client: state.client,
      prepared: preparedRoute,
      mainModel: state.currentModel,
      fastModel: state.currentFastModel,
      routing: state.config.routing,
      reasoningEffort: state.config.reasoningEffort,
      modelReasoning: effectiveModelReasoning,
      modelCapabilities: state.buildModelCapabilitiesMap(),
      messages: turnMessages,
      fullTools: state.opts.tools,
      cwd: state.config.cwd,
      maxTurnTokens: state.config.budget.maxTokensPerTurn,
      toolBudget: state.config.toolBudget,
      hooks: turnHooks,
      signal: turnAbort.signal,
      pattern: turnPattern,
      patternArgs: oneShotPatternArgs,
      interaction: createCliInteractionPort(),
      snapshotManager: state.opts.snapshots,
      trace: tracer,
      pricingOverrides: state.config.pricing,
      onFallback: (info) => {
        console.log(
          `${ANSI.yellow}↻ [模型容灾] ${info.fromModel} 失败，已自动切换至 ${info.toModel}${ANSI.reset}`,
        );
      },
      onEscalate: (info) => {
        const tag = info.reason === "error" ? "快车道容灾升档" : "快车道升档";
        console.log(
          `${ANSI.yellow}⬆ [${tag}] 已自动升档至慢车道 (${info.toModel})${ANSI.reset}`,
        );
      },
    });
    const turnSummary = await runAgentTurn({
      client: state.client,
      model: routeDecision.model,
      fastModel: state.currentFastModel,
      messages: turnMessages,
      tools: turnTools,
      cwd: state.config.cwd,
      maxSteps: routeDecision.maxSteps,
      maxTurnTokens: state.config.budget.maxTokensPerTurn,
      reasoningEffort: routeDecision.reasoningEffort,
      lane: routeDecision.lane,
      pricingOverrides: state.config.pricing,
      copyBuffer: state.copyBuffer,
      hooks: turnHooks,
      signal: turnAbort.signal,
      showMeta: true,
      pattern: turnPattern,
      patternArgs: oneShotPatternArgs,
      onActivityChange: state.bindTurnActivity(),
      onUsageUpdate: state.bindTurnUsageUpdates(),
      eventStream: routedStream,
      trace: tracer,
    });
    state.recordTurnUsage(turnSummary);

    const newMessages = turnMessages.slice(checkpointLen);
    if (newMessages[0]?.role === "user") {
      newMessages[0] = { role: "user", content: trimmed };
    }
    appendTurnMessagesWithWindowTokens(
      state.session,
      newMessages,
      turnSummary.lastWindowTokens,
    );
    // 将本轮工具执行期间捕获的非基线快照回填绑定到本轮落盘后的 HEAD 节点，避免 /rewind 错位到上一轮
    state.snapshotManager.rebindTurnSnapshots(
      turnStartMs,
      state.session.headId,
      state.session.sessionId,
    );

    await state.hookManager.runAfterTurn({
      steps: turnSummary.steps,
      hadToolError: turnSummary.hadToolError,
      newMessages,
      cwd: state.config.cwd,
    });
    if (turnSummary.toolCalls > 0) {
      invalidateWorkspacePathCache();
    }

    // 自适应学习闭环：记录技能成功/失败偏好、快慢车道纠偏信号与多步沉淀提示
    const lastReplyMsg = [...newMessages]
      .reverse()
      .find((m) => m.role === "assistant" && m.content.trim().length > 0);
    const turnSucceeded =
      !turnSummary.hadToolError && turnSummary.stopReason === "completed";
    for (const activeSkill of state.activeSkills) {
      state.adaptiveLearner.recordSkillUse(
        activeSkill.name,
        trimmed,
        turnSucceeded ? "success" : "failure",
      );
    }
    state.adaptiveLearner.recordRouteOutcome(trimmed, routeDecision.lane, {
      toolCalls: turnSummary.toolCalls,
      hadToolError: turnSummary.hadToolError,
      outputChars: lastReplyMsg?.content.length ?? 0,
    });
    if (
      state.activeSkills.length === 0 &&
      turnSucceeded &&
      turnSummary.toolCalls >= 4
    ) {
      console.log(
        `${ANSI.dim}💡 本轮完成了 ${turnSummary.toolCalls} 步工具操作，输入 /learn 可一键沉淀为可复用 Skill。${ANSI.reset}`,
      );
    }

    if (turnSummary.durationMs >= LONG_TURN_NOTIFY_THRESHOLD_MS) {
      const sec = (turnSummary.durationMs / 1000).toFixed(1);
      sendDesktopNotification({
        title: "ForkAgent 任务完成",
        body: `本轮已完成（${turnSummary.steps} 步 · ${sec}s）`,
      });
    }

    if (state.permissionMode === "plan") {
      const lastAssistant = [...newMessages]
        .reverse()
        .find((m) => m.role === "assistant" && m.content.trim().length > 0);
      if (lastAssistant) {
        try {
          const plansDir = getProjectDataDir(state.config.cwd, "plans");
          const saved = savePlan(plansDir, {
            sessionId: state.session.sessionId,
            nodeId: state.session.headId,
            content: lastAssistant.content,
          });
          state.currentPlanFile = saved.filePath;
          const { colors: tc } = T();
          console.log(
            `${tc.primary}╭─ 📋 Plan 方案已就绪${tc.reset} ${tc.muted}(.forkagent/plans/${saved.fileName} · 未执行将于 ${state.config.planRetentionDays} 天后自动清理)${tc.reset}\n` +
              `${tc.primary}╰─${tc.reset} ${tc.success}${tc.bold}/proceed${tc.reset}${tc.muted}（或 ${tc.success}/plando${tc.muted}）立即执行 · ${tc.warning}/proceed --ask${tc.muted} 审批执行 · ${tc.error}/plan reject${tc.muted} 拒绝 · 直接打字继续改方案${tc.reset}\n`,
          );
        } catch {
          // 写计划文件失败不影响主流程
        }
      }
    } else if (state.executingPlanFile) {
      const doneName = basename(state.executingPlanFile);
      if (updatePlanStatus(state.executingPlanFile, "done")) {
        console.log(
          `${ANSI.dim}✅ [Plan 已标记完成] ${doneName}（保留 ${DEFAULT_DONE_PLAN_RETENTION_HOURS} 小时供复盘验收，超时自动清理）${ANSI.reset}`,
        );
      }
      if (state.currentPlanFile === state.executingPlanFile) {
        state.currentPlanFile = null;
      }
      state.executingPlanFile = null;
    }

    if (
      turnSummary.steps >= 4 ||
      (turnSummary.hadToolError && turnSummary.steps >= 3)
    ) {
      console.log(
        `${ANSI.dim}💡 本轮包含多步排查/纠错，如需沉淀为可复用技能，可输入 /learn [主题]${ANSI.reset}`,
      );
    }

    if (!state.session.title) {
      const targetSession = state.session;
      const hub = state.opts.plugins?.getService<
        import("../agent/cerebellum/index.ts").CerebellumHub
      >("cerebellum");
      const namePromise = hub
        ? hub
            .runAdhoc<string>({
              id: "session.name",
              priority: "P3",
              degradePolicy: "skip",
              timeoutMs: 6_000,
              execute: async (execCtx) => ({
                value: await generateShortTitle({
                  client: execCtx.client,
                  fastModel: execCtx.model,
                  text: trimmed,
                }),
              }),
            })
            .then((r) => (r.ok && r.value ? r.value : ""))
        : generateShortTitle({
            client: state.client,
            fastModel: state.currentFastModel,
            text: trimmed,
          });
      void namePromise.then((title) => {
        if (title && !targetSession.title) {
          targetSession.setTitle(title);
        }
      });
    }
  } catch (err) {
    if (turnAbort.signal.aborted) {
      if (state.executingPlanFile) {
        updatePlanStatus(state.executingPlanFile, "pending");
        state.executingPlanFile = null;
      }
      console.log(
        `\n${ANSI.yellow}[已中断当前生成] 输入继续对话，或再按 Ctrl+C 退出并保存 sessionId。${ANSI.reset}`,
      );
      return;
    }

    const canAutoCompactRetry =
      !retriedAfterOverflow &&
      classifyErrorByRules(err).diagnosis.category === "context_overflow" &&
      historyOnly.length > 2;
    if (canAutoCompactRetry) {
      const keepRecent = Math.max(
        2,
        Math.min(state.config.contextKeepRecent, Math.floor(historyOnly.length / 2)),
      );
      console.log(
        `\n${ANSI.yellow}🗜️ [上下文超限自动自愈] 检测到窗口溢出，正在自动压缩早期历史并重试本轮...${ANSI.reset}`,
      );
      try {
        const compacted = await compactHistoryWithFastModel({
          client: state.client,
          fastModel: state.currentFastModel,
          historyMessages: historyOnly,
          keepRecentMessages: keepRecent,
        });
        state.session.appendCompaction({
          summary: compacted.summary,
          compactedCount: compacted.compactedCount,
          keptMessages: compacted.keptMessages,
        });
        state.syncWindowTokensFromSession();
        console.log(
          `${ANSI.green}✓ 自动压缩完成${ANSI.reset} ${ANSI.dim}(浓缩 ${compacted.compactedCount} 条，~${compacted.tokensBefore} -> ~${compacted.tokensAfter} tokens)，正在重发本轮请求...${ANSI.reset}\n`,
        );
        process.off("SIGINT", onTurnSigint);
        state.currentAiActivity = null;
        state.bottomDock.stopAutoRefresh(true);
        await executeReplUserTurn(turnInput, state, true);
        return;
      } catch {
        // 自动压缩失败则回落标准错误诊断与 Plan 状态回滚
      }
    }

    if (state.executingPlanFile) {
      updatePlanStatus(state.executingPlanFile, "pending");
      state.executingPlanFile = null;
    }
    await state.reportRuntimeError(err, "turn", trimmed.slice(0, 120));
  } finally {
    state.permissionHook.clearTurnModeOverride();
    process.off("SIGINT", onTurnSigint);
    state.flushInFlightUsage();
    state.currentAiActivity = null;
    state.bottomDock.stopAutoRefresh(true);
  }
  output.write("\n");
}
