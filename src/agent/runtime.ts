import { join } from "node:path";
import {
  loadModelContextCache,
  saveModelContextCache,
} from "../config/preferences.ts";
import type {
  ImageAttachment,
  LLMClient,
  Message,
  ModelInfo,
} from "../llm/types.ts";
import type { SessionTree } from "../session/tree.ts";
import type { ToolRegistry } from "../tools/types.ts";
import {
  runContextPipeline,
  type ContextFileAttribution,
} from "./context-pipeline.ts";
import type { ContextBudgetBreakdown } from "./context.ts";
import type { HookManager } from "./hooks.ts";
import {
  createHeadlessInteractionPort,
  type InteractionPort,
} from "./interaction.ts";
import { runAgentLoop } from "./loop.ts";
import {
  createDefaultPatternRegistry,
  type PatternRegistry,
} from "./patterns/registry.ts";
import type { PatternEvent } from "./patterns/types.ts";
import {
  appendTurnMessagesWithWindowTokens,
  maybeAutoCompact,
  resolveContextWindowInfo,
} from "./session-runtime.ts";
import { TraceRecorder } from "./trace.ts";

export interface AgentRuntimeOptions {
  client: LLMClient;
  session: SessionTree;
  tools: ToolRegistry;
  hooks?: HookManager;
  patterns?: PatternRegistry;
  cwd: string;
  model: string;
  fastModel: string;
  systemPrompt: string;
  maxSteps: number;
  contextMaxTokens: number;
  contextCompactThreshold: number;
  contextKeepRecent: number;
  patternName?: string;
  interaction?: InteractionPort;
  /** 可选：Trace 落盘目录（默认 <cwd>/.forkagent/traces） */
  tracesDir?: string;
  /** 是否启用重复 read 折叠（默认 true） */
  foldDuplicateReads?: boolean;
}

export interface RuntimeContextSnapshot {
  usedTokens: number;
  source: "api" | "estimate";
  maxTokens: number;
  ratio: number;
  budget: ContextBudgetBreakdown;
  foldedReadCount: number;
  savedTokens: number;
  topReadFiles: ContextFileAttribution[];
}

export interface RuntimeTurnParams {
  prompt: string;
  images?: ImageAttachment[];
  /** 落盘到 SessionTree 的用户消息内容（默认与 prompt 相同；含持久化图片路径时可单独传入） */
  persistedUserMessage?: Message;
  model?: string;
  pattern?: string;
  maxSteps?: number;
  signal?: AbortSignal;
  injectedSkillsText?: string;
}

export interface RuntimeTurnResult {
  sessionId: string;
  headId: string | null;
  steps: number;
  text: string;
  finishReason: string | null;
  hitMaxSteps: boolean;
  compacted: boolean;
  foldedReadCount: number;
  savedTokens: number;
  lastWindowTokens: number;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

/**
 * 协议无关的统一 Agent 运行时内核（AgentRuntime）：
 * 统一封装会话状态、模型上限缓存、上下文管线（重复 read 折叠 + Token 归因）、
 * 自动 Compaction、人在回路 InteractionPort、AgentLoop/Pattern 执行与 Trace 旁路落盘。
 * CLI REPL、Headless `-p`、JSON-RPC 与 Web UI 均可作为薄适配层复用同一内核。
 */
export class AgentRuntime {
  public session: SessionTree;
  public model: string;
  public fastModel: string;
  public systemPrompt: string;
  public patternName: string;
  public readonly patterns: PatternRegistry;
  public readonly interaction: InteractionPort;

  private cachedModels: ModelInfo[] = [];
  private modelContextCache: Record<string, number> = loadModelContextCache();
  private lastReportedWindowTokens: number;
  private readonly tracesDir: string;
  private readonly foldDuplicateReads: boolean;

  constructor(private readonly opts: AgentRuntimeOptions) {
    this.session = opts.session;
    this.model = opts.model;
    this.fastModel = opts.fastModel;
    this.systemPrompt = opts.systemPrompt;
    this.patterns = opts.patterns ?? createDefaultPatternRegistry();
    this.patternName =
      opts.patternName && this.patterns.has(opts.patternName)
        ? opts.patternName
        : "react";
    this.interaction = opts.interaction ?? createHeadlessInteractionPort();
    this.lastReportedWindowTokens = this.session.getHeadWindowTokens();
    this.tracesDir = opts.tracesDir ?? join(opts.cwd, ".forkagent", "traces");
    this.foldDuplicateReads = opts.foldDuplicateReads ?? true;
  }

  setSession(next: SessionTree): void {
    this.session = next;
    this.syncWindowTokensFromSession();
  }

  syncWindowTokensFromSession(): void {
    this.lastReportedWindowTokens = this.session.getHeadWindowTokens();
  }

  updateCachedModels(models: ModelInfo[]): void {
    if (models.length > 0) {
      this.cachedModels = models;
      this.modelContextCache = saveModelContextCache(models);
    }
  }

  getCachedModels(): ModelInfo[] {
    return this.cachedModels;
  }

  getEffectiveContextMaxTokens(modelOverride?: string): number {
    const targetModel = modelOverride || this.model;
    const meta = this.cachedModels.find((m) => m.id === targetModel);
    if (meta?.contextWindow && meta.contextWindow > 1000) {
      return meta.contextWindow;
    }
    const cached = this.modelContextCache[targetModel];
    if (cached && cached > 1000) {
      return cached;
    }
    return this.opts.contextMaxTokens;
  }

  /**
   * 获取统一上下文快照（窗口占用、实测/估算来源、重复 read 可省空间、Top 文件归因）
   */
  getContextSnapshot(): RuntimeContextSnapshot {
    const toolDefs = this.opts.tools.definitions();
    const pipe = runContextPipeline({
      messages: this.session.getActiveMessages(this.systemPrompt),
      toolDefinitions: toolDefs,
      foldDuplicateReads: this.foldDuplicateReads,
    });
    const win = resolveContextWindowInfo({
      session: this.session,
      systemPrompt: this.systemPrompt,
      toolDefinitions: toolDefs,
      lastReportedWindowTokens: this.lastReportedWindowTokens,
    });
    const maxTokens = this.getEffectiveContextMaxTokens();
    return {
      usedTokens: win.tokens,
      source: win.source,
      maxTokens,
      ratio: maxTokens > 0 ? Number((win.tokens / maxTokens).toFixed(3)) : 0,
      budget: pipe.budget,
      foldedReadCount: pipe.foldedReadCount,
      savedTokens: pipe.savedTokens,
      topReadFiles: pipe.topReadFiles,
    };
  }

  /**
   * 执行完整单轮推理：自动压缩 -> ContextPipeline 装配 -> Trace 记录 -> Loop/Pattern 执行 -> 持久化
   */
  async runTurn(
    params: RuntimeTurnParams,
    onEvent?: (event: PatternEvent) => void,
  ): Promise<RuntimeTurnResult> {
    const model = params.model?.trim() || this.model;
    const maxSteps = params.maxSteps ?? this.opts.maxSteps;
    const toolDefs = this.opts.tools.definitions();

    const compactRes = await maybeAutoCompact({
      session: this.session,
      client: this.opts.client,
      fastModel: this.fastModel,
      systemPrompt: this.systemPrompt,
      toolDefinitions: toolDefs,
      lastReportedWindowTokens: this.lastReportedWindowTokens,
      maxTokens: this.getEffectiveContextMaxTokens(model),
      compactThreshold: this.opts.contextCompactThreshold,
      keepRecentMessages: this.opts.contextKeepRecent,
    });
    if (compactRes.compacted) {
      this.syncWindowTokensFromSession();
    }

    const userMsg: Message = {
      role: "user",
      content: params.prompt,
      ...(params.images && params.images.length > 0
        ? { images: params.images }
        : {}),
    };
    const pipe = runContextPipeline({
      messages: [...compactRes.activeMessages, userMsg],
      toolDefinitions: toolDefs,
      foldDuplicateReads: this.foldDuplicateReads,
      injectedSkillsText: params.injectedSkillsText,
    });
    const activeMessages = pipe.messages;
    const prevLen = activeMessages.length;

    const targetPatternName = params.pattern?.trim() || this.patternName;
    const selectedPattern = this.patterns.get(targetPatternName);
    const tracer = new TraceRecorder(this.session.sessionId, this.tracesDir);
    tracer.startTurn({
      model,
      pattern: selectedPattern?.name ?? "react",
      foldedReadCount: pipe.foldedReadCount,
      savedTokens: pipe.savedTokens,
    });

    let steps = 0;
    let finishReason: string | null = null;
    let hitMaxSteps = false;
    let lastAssistantText = "";
    let stepText = "";
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    let lastWindowTokens = 0;
    let hasUsage = false;

    const runCtx = {
      client: this.opts.client,
      model,
      fastModel: this.fastModel,
      messages: activeMessages,
      tools: this.opts.tools,
      hooks: this.opts.hooks,
      cwd: this.opts.cwd,
      maxSteps,
      signal: params.signal,
      patternArgs:
        selectedPattern?.name === "workflow" ? params.prompt : undefined,
    };
    const stream = selectedPattern
      ? selectedPattern.run(runCtx)
      : runAgentLoop(runCtx);

    for await (const event of stream) {
      tracer.recordEvent(event);
      onEvent?.(event);

      switch (event.type) {
        case "step_start":
          steps = event.step;
          stepText = "";
          break;
        case "text_delta":
          stepText += event.text;
          lastAssistantText = stepText;
          break;
        case "usage":
          hasUsage = true;
          promptTokens += event.usage.promptTokens;
          completionTokens += event.usage.completionTokens;
          totalTokens += event.usage.totalTokens;
          lastWindowTokens =
            event.usage.promptTokens + event.usage.completionTokens;
          if (lastWindowTokens > 0) {
            this.lastReportedWindowTokens = lastWindowTokens;
          }
          break;
        case "done":
          steps = event.steps;
          finishReason = event.finishReason;
          hitMaxSteps = event.hitMaxSteps;
          break;
      }
    }

    // 原子落盘 user + 本轮新增 assistant/tool（末尾 assistant 附带真实 windowTokens）
    const isFirstMessage = this.session.getNodeCount() === 0;
    this.session.appendMessage(params.persistedUserMessage ?? userMsg);
    appendTurnMessagesWithWindowTokens(
      this.session,
      activeMessages.slice(prevLen),
      lastWindowTokens,
    );
    if (isFirstMessage && params.prompt) {
      const autoTitle = params.prompt.replace(/\s+/g, " ").slice(0, 28);
      this.session.setTitle(autoTitle);
    }

    return {
      sessionId: this.session.sessionId,
      headId: this.session.headId,
      steps,
      text: lastAssistantText,
      finishReason,
      hitMaxSteps,
      compacted: compactRes.compacted,
      foldedReadCount: pipe.foldedReadCount,
      savedTokens: pipe.savedTokens,
      lastWindowTokens,
      ...(hasUsage
        ? { usage: { promptTokens, completionTokens, totalTokens } }
        : {}),
    };
  }
}
