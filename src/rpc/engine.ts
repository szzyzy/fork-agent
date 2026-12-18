import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { getProjectDataDir } from "../paths.ts";
import type { CerebellumHub } from "../agent/cerebellum/index.ts";
import {
  analyzeErrorWithFastModel,
  classifyErrorByRules,
  type ErrorDiagnosis,
  type ErrorStage,
} from "../agent/error-analyzer.ts";
import type { GraphRunSnapshot } from "../agent/graph/types.ts";
import type { HookManager } from "../agent/hooks.ts";
import {
  createDefaultPatternRegistry,
  type PatternRegistry,
} from "../agent/patterns/registry.ts";
import { AgentRuntime } from "../agent/runtime.ts";
import type { PatternEvent } from "../agent/patterns/types.ts";
import {
  createPermissionHook,
  type PermissionMode,
} from "../agent/permission.ts";
import {
  buildSystemPrompt,
  resolvePromptTemplatePath,
} from "../agent/prompt.ts";
import type { AppConfig } from "../config.ts";
import {
  DEFAULT_USER_NAME,
  loadModelContextCache,
  saveModelContextCache,
} from "../config/preferences.ts";
import { EMBEDDED_VERSION } from "../embedded-assets.ts";
import { getFastModelHealthTracker } from "../llm/health.ts";
import {
  formatPromptCacheStatusLine,
  getPromptCacheManager,
} from "../llm/prompt-cache.ts";
import {
  type ImageAttachment,
  type LLMClient,
  type Message,
  type ModelInfo,
  type ReasoningEffortSetting,
} from "../llm/types.ts";
import type { PluginKernel } from "../plugin/kernel.ts";
import type { LoopToolsService } from "../plugin/loop-tools-plugin.ts";
import type { MemoryService } from "../plugin/memory-plugin.ts";
import { SessionTree } from "../session/tree.ts";
import { SnapshotManager } from "../snapshot/manager.ts";
import type { SubagentManager } from "../subagent/runner.ts";
import { getDlpService } from "../security/service.ts";
import { createAskUserTool } from "../tools/ask-user.ts";
import { listBackgroundJobs } from "../tools/bg-jobs.ts";
import { getActiveTasks, subscribeActiveTasks } from "../tools/tasks.ts";
import type { ToolRegistry } from "../tools/types.ts";
import {
  RpcInteractionBroker,
  type RpcNotificationEvent,
} from "./interaction-broker.ts";
import {
  createRpcAuditMiddleware,
  createRpcMethodHandlers,
  RpcMethodNotFoundError,
  RpcMethodRegistry,
  type RpcAuditRecord,
  type RpcDispatchContext,
  type RpcMethodHandler,
  type RpcMiddleware,
} from "./engine-methods.ts";

export {
  createRpcAuditMiddleware,
  RpcMethodNotFoundError,
  RpcMethodRegistry,
  type RpcAuditRecord,
  type RpcDispatchContext,
  type RpcMethodHandler,
  type RpcMiddleware,
};

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: string | number | null;
  result: unknown;
}

export interface JsonRpcError {
  jsonrpc: "2.0";
  id: string | number | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

export interface RpcEngineOptions {
  client: LLMClient;
  config: AppConfig;
  tools: ToolRegistry;
  hooks: HookManager;
  plugins: PluginKernel;
  sessionsDir: string;
  session?: SessionTree;
  patterns?: PatternRegistry;
  snapshots?: SnapshotManager;
  initialPattern?: string;
  initialMode?: PermissionMode;
}

export interface RpcPromptParams {
  prompt: string;
  images?: ImageAttachment[];
  sessionId?: string;
  model?: string;
  pattern?: string;
  reasoningEffort?: ReasoningEffortSetting;
  maxSteps?: number;
}

export interface RpcPromptResult {
  sessionId: string;
  headId: string | null;
  steps: number;
  text: string;
  finishReason: string | null;
  hitMaxSteps: boolean;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

/**
 * 协议无关的无头 Agent 引擎（同时驱动 stdio JSON-RPC 2.0 与 HTTP/SSE + Web UI）
 */
export class RpcEngine {
  private session: SessionTree;
  private activeAbort: AbortController | null = null;
  private activeRequestId: string | number | null = null;
  private currentModel: string;
  private currentFastModel: string;
  private currentPromptName: string;
  private currentPatternName: string;
  private currentUserName: string;
  private currentUserProfileBlock?: string;
  private currentSystemPrompt: string;
  private currentPermissionMode: PermissionMode;
  private readonly permissionHook: ReturnType<typeof createPermissionHook>;
  private readonly runtime: AgentRuntime;
  private readonly patterns: PatternRegistry;
  private readonly snapshots: SnapshotManager;
  private readonly registry = new RpcMethodRegistry();
  private readonly interactions = new RpcInteractionBroker();
  private readonly unsubTasks?: () => void;
  private activeGraphSnapshot: GraphRunSnapshot | null = null;

  constructor(private readonly opts: RpcEngineOptions) {
    this.session =
      opts.session ?? SessionTree.create(opts.sessionsDir, opts.config.cwd);
    this.currentModel = this.session.modelOverride || opts.config.model;
    this.currentFastModel =
      this.session.fastModelOverride || opts.config.fastModel;
    this.currentPromptName = opts.config.promptName;
    this.currentUserName = opts.config.userName || DEFAULT_USER_NAME;
    this.currentUserProfileBlock = opts.config.userProfileBlock;
    this.currentSystemPrompt = opts.config.systemPrompt;
    this.currentPermissionMode = opts.initialMode ?? "auto";
    this.permissionHook = createPermissionHook({
      cwd: opts.config.cwd,
      getMode: () => this.currentPermissionMode,
      getRules: () => this.opts.config.permissions,
      askApproval: async (call, context) => {
        if (!this.interactions.isInteractive()) return "deny";
        return this.interactions.requestApproval(call, context, this.activeAbort?.signal);
      },
      onDenied: async (call, context) => {
        if (!this.interactions.isInteractive()) return "skip";
        return this.interactions.requestDeniedOverride(call, context, this.activeAbort?.signal);
      },
    });
    if (!opts.tools.get("ask_user")) {
      opts.tools.register(
        createAskUserTool(async (req) => {
          if (!this.interactions.isInteractive()) {
            return { cancelled: true, answer: "" };
          }
          return this.interactions.requestAskUser(req, this.activeAbort?.signal);
        }),
      );
    }
    this.unsubTasks = subscribeActiveTasks((tasks) => {
      this.interactions.emit({
        method: "tasks.updated",
        params: { sessionId: this.session.sessionId, tasks },
      });
    });
    const rpcHooks = opts.hooks.forkWith([this.permissionHook]);
    this.patterns = opts.patterns ?? createDefaultPatternRegistry();
    this.currentPatternName =
      opts.initialPattern && this.patterns.has(opts.initialPattern)
        ? opts.initialPattern
        : "react";
    this.snapshots =
      opts.snapshots ?? new SnapshotManager({ cwd: opts.config.cwd });
    this.snapshots.setSessionId(this.session.sessionId);
    const cerebellum = opts.plugins.getService<CerebellumHub>("cerebellum");
    cerebellum?.setModelGetters({
      getFastModel: () => this.currentFastModel,
      getMainModel: () => this.currentModel,
    });
    cerebellum?.setSessionIdGetter(() => this.session.sessionId);
    this.runtime = new AgentRuntime({
      client: opts.client,
      session: this.session,
      tools: opts.tools,
      hooks: rpcHooks,
      patterns: this.patterns,
      cwd: opts.config.cwd,
      model: this.currentModel,
      fastModel: this.currentFastModel,
      cerebellum,
      systemPrompt: this.currentSystemPrompt,
      maxSteps: opts.config.maxSteps,
      contextMaxTokens: opts.config.contextMaxTokens,
      contextCompactThreshold: opts.config.contextCompactThreshold,
      contextKeepRecent: opts.config.contextKeepRecent,
      patternName: this.currentPatternName,
      routing: opts.config.routing,
      reasoningEffort: opts.config.reasoningEffort,
      modelReasoning: opts.config.modelReasoning,
      budget: opts.config.budget,
      pricing: opts.config.pricing,
      writeGuardMode: opts.config.writeGuardMode,
      permissionMode: this.currentPermissionMode,
      permissionHook: this.permissionHook,
      toolBudget: opts.config.toolBudget,
    });
    getFastModelHealthTracker(this.opts.client)?.setFastModelGetter(
      () => this.currentFastModel,
    );
    const memSvc = this.opts.plugins.getService<MemoryService>("memory");
    memSvc?.onProfileChange?.(() => {
      this.refreshUserProfileInSystemPrompt();
    });
    this.applySessionOverrides();
    this.registry.registerMany(this.buildMethodHandlers());
  }

  /** 动态注册 RPC 方法（支持插件或宿主按需扩展，返回反注册 disposer） */
  registerMethod(
    method: string,
    handler: RpcMethodHandler,
    opts?: { override?: boolean },
  ): () => void {
    return this.registry.register(method, handler, opts);
  }

  /** 反注册指定 RPC 方法 */
  unregisterMethod(method: string): boolean {
    return this.registry.unregister(method);
  }

  /** 列出当前所有已注册 RPC 方法名 */
  listMethods(): string[] {
    return this.registry.list();
  }

  /** 挂载洋葱模型 RPC 中间件（统一鉴权、参数校验、审计埋点、限流等） */
  use(middleware: RpcMiddleware): () => void {
    return this.registry.use(middleware);
  }

  private refreshUserProfileInSystemPrompt(): void {
    const memSvc = this.opts.plugins.getService<MemoryService>("memory");
    const nextProfile = memSvc?.profileStore.formatPromptBlock() || undefined;
    if (nextProfile === this.currentUserProfileBlock) return;
    this.currentUserProfileBlock = nextProfile;
    this.currentSystemPrompt = buildSystemPrompt({
      cwd: this.opts.config.cwd,
      prompt: this.currentPromptName,
      agentsMd: this.opts.config.agentsMdContent,
      skillsIndex: this.opts.config.skillsIndex,
      extraInstructions: this.opts.config.extraInstructions,
      userProfile: nextProfile,
    });
    this.runtime.systemPrompt = this.currentSystemPrompt;
  }

  private applySessionOverrides(): void {
    this.currentModel = this.session.modelOverride || this.opts.config.model;
    this.currentFastModel =
      this.session.fastModelOverride || this.opts.config.fastModel;
    this.runtime.model = this.currentModel;
    this.runtime.fastModel = this.currentFastModel;

    const targetPrompt =
      this.session.promptOverride || this.opts.config.promptName;
    if (targetPrompt && targetPrompt !== this.currentPromptName) {
      const resolved = resolvePromptTemplatePath(
        this.opts.config.cwd,
        targetPrompt,
      );
      if (existsSync(resolved.filePath)) {
        this.currentPromptName = resolved.name;
        this.currentSystemPrompt = buildSystemPrompt({
          cwd: this.opts.config.cwd,
          prompt: targetPrompt,
          agentsMd: this.opts.config.agentsMdContent,
          skillsIndex: this.opts.config.skillsIndex,
          extraInstructions: this.opts.config.extraInstructions,
          userProfile: this.currentUserProfileBlock,
        });
        this.runtime.systemPrompt = this.currentSystemPrompt;
      }
    } else if (!this.session.promptOverride && this.currentPromptName !== this.opts.config.promptName) {
      this.currentPromptName = this.opts.config.promptName;
      this.currentSystemPrompt = this.opts.config.systemPrompt;
      this.runtime.systemPrompt = this.currentSystemPrompt;
    }
    this.snapshots.setSessionId(this.session.sessionId);
    this.syncPluginRuntimes();
  }

  private syncPluginRuntimes(): void {
    const subagentMgr = this.opts.plugins.getService<SubagentManager>("subagent");
    subagentMgr?.updateRuntimeLLM({
      client: this.opts.client,
      model: this.currentModel,
      fastModel: this.currentFastModel,
    });
    const memSvc = this.opts.plugins.getService<MemoryService>("memory");
    memSvc?.updateRuntime?.({
      client: this.opts.client,
      fastModel: this.currentFastModel,
      userName: this.currentUserName,
    });
    const loopSvc = this.opts.plugins.getService<LoopToolsService>("loopTools");
    loopSvc?.updateRuntime?.({
      client: this.opts.client,
      model: this.currentModel,
      fastModel: this.currentFastModel,
      config: this.opts.config,
      getSession: () => this.session,
    });
  }

  private syncSessionToRuntime(): void {
    this.runtime.setSession(this.session);
    this.applySessionOverrides();
    const cacheMgr = getPromptCacheManager(this.opts.client);
    cacheMgr?.invalidate("session_switch");
    cacheMgr?.setSessionCacheKey(this.session.sessionId);
  }

  /**
   * 将内存 base64 图片持久化至 .forkagent/attachments/，并在 SessionTree 仅存轻量路径引用（刷新网页不丢图，不撑爆 JSONL）
   */
  private persistImageAttachments(
    images?: ImageAttachment[],
  ): ImageAttachment[] | undefined {
    if (!images || images.length === 0) return undefined;
    const attachDir = getProjectDataDir(this.opts.config.cwd, "attachments");
    mkdirSync(attachDir, { recursive: true });
    const persisted: ImageAttachment[] = [];

    for (const img of images) {
      let filePath = img.filePath;
      if (!filePath && img.dataBase64) {
        const ext =
          img.mimeType === "image/jpeg"
            ? "jpg"
            : img.mimeType === "image/webp"
              ? "webp"
              : img.mimeType === "image/gif"
                ? "gif"
                : "png";
        const fileName = `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.${ext}`;
        filePath = join(attachDir, fileName);
        writeFileSync(filePath, Buffer.from(img.dataBase64, "base64"));
      }
      persisted.push({
        mimeType: img.mimeType,
        dataBase64: "",
        filePath,
        label: img.label || (filePath ? basename(filePath) : "image.png"),
        sizeBytes: img.sizeBytes,
      });
    }
    return persisted;
  }

  getCurrentSession(): SessionTree {
    return this.session;
  }

  /** 对运行期异常执行分级根因诊断（供 HTTP SSE 与外部客户端共用，优先经由 CerebellumHub P0 通道调度入账） */
  async diagnoseError(
    err: unknown,
    stage: ErrorStage = "rpc",
  ): Promise<ErrorDiagnosis> {
    const hub = this.opts.plugins.getService<CerebellumHub>("cerebellum");
    if (hub) {
      const res = await hub.runAdhoc<ErrorDiagnosis>({
        id: "error.diagnose",
        priority: "P0",
        degradePolicy: "rule-only",
        timeoutMs: 8_000,
        execute: async (execCtx) => ({
          value: await analyzeErrorWithFastModel({
            error: err,
            stage,
            client: execCtx.client,
            fastModel: execCtx.model,
            llmConfigured: this.opts.config.llmConfigured,
            activeModel: this.currentModel,
            pattern: this.currentPatternName,
          }),
        }),
      });
      if (res.ok && res.value) return res.value;
    }
    return analyzeErrorWithFastModel({
      error: err,
      stage,
      client: this.opts.client,
      fastModel: this.currentFastModel,
      llmConfigured: this.opts.config.llmConfigured,
      activeModel: this.currentModel,
      pattern: this.currentPatternName,
    });
  }

  /**
   * 获取系统与当前会话状态快照
   */
  getInfo() {
    const snap = this.runtime.getContextSnapshot();
    const cacheMgr = getPromptCacheManager(this.opts.client);
    const cacheSnap = cacheMgr?.getSnapshot();
    return {
      name: "ForkAgent",
      version: EMBEDDED_VERSION,
      cwd: this.opts.config.cwd,
      llmConfigured: this.opts.config.llmConfigured,
      llmMissingReason: this.opts.config.llmMissingReason,
      shellSandbox: this.opts.config.shellSandbox,
      dlpMode: getDlpService().getConfig().mode,
      interactiveControl: this.interactions.isInteractive(),
      pendingInteractionsCount: this.interactions.getPendingCount(),
      activeTasks: getActiveTasks(),
      runningSubagents:
        this.opts.plugins
          .getService<SubagentManager>("subagent")
          ?.listJobs?.()
          .filter((j) => j.status === "running").length ?? 0,
      runningBgJobs: listBackgroundJobs().filter((j) => j.status === "running").length,
      model: this.currentModel,
      fastModel: this.currentFastModel,
      fastModelHealth: getFastModelHealthTracker(this.opts.client)?.getSnapshot() ?? {
        status: "healthy" as const,
        model: this.currentFastModel,
        consecutiveFailures: 0,
        isFatal: false,
        lastFailedAt: 0,
      },
      cerebellum:
        this.opts.plugins?.getService<CerebellumHub>("cerebellum")?.getSnapshot() ??
        null,
      promptCache: cacheSnap
        ? {
            ...cacheSnap,
            summary: formatPromptCacheStatusLine(cacheSnap),
          }
        : null,
      reasoningEffort: this.runtime.getEffectiveReasoningSetting(this.currentModel),
      reasoningLevels: this.runtime.getModelReasoningLevels(this.currentModel),
      modelReasoning: this.runtime.getEffectiveModelReasoning(),
      promptProfile: this.currentPromptName,
      pattern: this.currentPatternName,
      permissionMode: this.currentPermissionMode,
      writeGuardMode: this.opts.config.writeGuardMode,
      userName: this.currentUserName,
      sessionId: this.session.sessionId,
      headId: this.session.headId,
      nodeCount: this.session.getNodeCount(),
      context: {
        usedTokens: snap.usedTokens,
        source: snap.source,
        maxTokens: snap.maxTokens,
        ratio: snap.ratio,
        foldedReadCount: snap.foldedReadCount,
        savedTokens: snap.savedTokens,
        topReadFiles: snap.topReadFiles.slice(0, 8),
      },
      tools: this.opts.tools.definitions().map((d) => ({
        name: d.name,
        description: d.description,
      })),
      plugins: this.opts.plugins.list().map((p) => ({
        name: p.name,
        version: p.version,
        enabled: p.enabled,
        description: p.description,
      })),
      ...(this.activeGraphSnapshot
        ? { activeGraph: this.activeGraphSnapshot }
        : {}),
    };
  }

  /**
   * 发起一轮完整 AgentLoop 对话：
   * - 实时通过 onEvent 回调推送全部 AgentEvent
   * - 自动将 user / assistant / tool 消息落盘至树形 SessionTree
   */
  async runPrompt(
    params: RpcPromptParams,
    onEvent?: (event: PatternEvent) => void,
    requestId?: string | number | null,
  ): Promise<RpcPromptResult> {
    const prompt = (params.prompt ?? "").trim();
    if (!prompt && (!params.images || params.images.length === 0)) {
      throw new Error("prompt 不能为空");
    }

    if (params.sessionId && params.sessionId !== this.session.sessionId) {
      const found = SessionTree.findSession(
        this.opts.sessionsDir,
        params.sessionId,
      );
      if (!found) {
        throw new Error(`未找到会话: ${params.sessionId}`);
      }
      this.session = SessionTree.load(found.filePath);
      this.syncSessionToRuntime();
    }

    if (this.activeAbort) {
      throw new Error("当前已有正在执行的任务，请先等待完成或调用 agent.abort 中止");
    }

    const controller = new AbortController();
    this.activeAbort = controller;
    this.activeRequestId = requestId ?? null;

    try {
      const persistedImages = this.persistImageAttachments(params.images);
      const handleTurnEvent = (event: PatternEvent) => {
        if (event.type === "graph_snapshot") {
          this.activeGraphSnapshot = event.snapshot;
          this.interactions.emit({
            method: "graph.updated",
            params: {
              sessionId: this.session.sessionId,
              graph: event.snapshot,
            },
          });
        }
        onEvent?.(event);
      };
      const turnRes = await this.runtime.runTurn(
        {
          prompt,
          images: params.images,
          persistedUserMessage: {
            role: "user",
            content: prompt,
            ...(persistedImages && persistedImages.length > 0
              ? { images: persistedImages }
              : {}),
          },
          model: params.model,
          pattern: params.pattern,
          reasoningEffort: params.reasoningEffort,
          maxSteps: params.maxSteps,
          signal: controller.signal,
        },
        handleTurnEvent,
      );

      return {
        sessionId: turnRes.sessionId,
        headId: turnRes.headId,
        steps: turnRes.steps,
        text: turnRes.text,
        finishReason: turnRes.finishReason,
        hitMaxSteps: turnRes.hitMaxSteps,
        ...(turnRes.usage ? { usage: turnRes.usage } : {}),
      };
    } finally {
      this.activeAbort = null;
      this.activeRequestId = null;
    }
  }

  /**
   * 订阅引擎主动推送的控制面通知（interaction.requested / interaction.resolved / tasks.updated）
   */
  onNotification(listener: (ev: RpcNotificationEvent) => void): () => void {
    return this.interactions.subscribe(listener);
  }

  /** 开启/关闭外部控制面双向 HITL 托管 */
  setInteractiveControl(enabled: boolean): void {
    this.interactions.setInteractive(enabled);
  }

  /** 获取当前挂起的 HITL 交互请求列表 */
  listPendingInteractions() {
    return this.interactions.listPending();
  }

  /** 回复指定的挂起 HITL 交互请求 */
  respondInteraction(
    id: string,
    payload: import("./interaction-broker.ts").RpcInteractionResponsePayload,
  ) {
    return this.interactions.respond(id, payload);
  }

  /**
   * 中止当前正在运行的对话轮次
   */
  abort(): { aborted: boolean; requestId: string | number | null } {
    this.interactions.cancelAll("aborted");
    if (!this.activeAbort) {
      return { aborted: false, requestId: null };
    }
    const reqId = this.activeRequestId;
    this.activeAbort.abort();
    return { aborted: true, requestId: reqId };
  }

  /**
   * 表驱动 JSON-RPC 2.0 方法注册表（替代 25 分支 switch，统一供 stdio 与 HTTP POST /rpc 共用）
   */
  private buildMethodHandlers(): Record<string, RpcMethodHandler> {
    return createRpcMethodHandlers({
      opts: this.opts,
      interactions: this.interactions,
      runtime: this.runtime,
      patterns: this.patterns,
      snapshots: this.snapshots,
      permissionHook: this.permissionHook,
      getSession: () => this.session,
      setSession: (s) => {
        this.session = s;
      },
      getCurrentModel: () => this.currentModel,
      setCurrentModel: (m) => {
        this.currentModel = m;
      },
      getCurrentFastModel: () => this.currentFastModel,
      setCurrentFastModel: (m) => {
        this.currentFastModel = m;
      },
      getCurrentPromptName: () => this.currentPromptName,
      setCurrentPromptName: (n) => {
        this.currentPromptName = n;
      },
      getCurrentSystemPrompt: () => this.currentSystemPrompt,
      setCurrentSystemPrompt: (p) => {
        this.currentSystemPrompt = p;
      },
      getCurrentUserProfileBlock: () => this.currentUserProfileBlock,
      getCurrentPermissionMode: () => this.currentPermissionMode,
      setCurrentPermissionMode: (m) => {
        this.currentPermissionMode = m;
      },
      getCurrentPatternName: () => this.currentPatternName,
      setCurrentPatternName: (n) => {
        this.currentPatternName = n;
      },
      getCurrentUserName: () => this.currentUserName,
      setCurrentUserName: (n) => {
        this.currentUserName = n;
      },
      getInfo: () => this.getInfo(),
      getActiveGraphSnapshot: () => this.activeGraphSnapshot,
      syncPluginRuntimes: () => this.syncPluginRuntimes(),
      syncSessionToRuntime: () => this.syncSessionToRuntime(),
      runPrompt: (p, onEvent, reqId) => this.runPrompt(p, onEvent, reqId),
      abort: () => this.abort(),
    });
  }

  /**
   * 统一分发 JSON-RPC 2.0 方法调用（供 stdio 与 HTTP POST /rpc 共用）
   */
  async dispatch(
    req: JsonRpcRequest,
    onEvent?: (event: PatternEvent) => void,
  ): Promise<JsonRpcResponse> {
    const id = req.id ?? null;
    const params = req.params ?? {};

    try {
      const result = await this.registry.execute({
        id,
        method: req.method,
        params,
        onEvent,
        meta: {},
      });
      return { jsonrpc: "2.0", id, result };
    } catch (err) {
      if (err instanceof RpcMethodNotFoundError) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32601,
            message: err.message,
          },
        };
      }
      const { diagnosis } = classifyErrorByRules(err);
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32000,
          message: err instanceof Error ? err.message : String(err),
          data: { diagnosis },
        },
      };
    }
  }
}
