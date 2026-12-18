import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { getProjectDataDir } from "../paths.ts";
import { BudgetGuard } from "../agent/budget-guard.ts";
import type { CerebellumHub } from "../agent/cerebellum/index.ts";
import {
  analyzeErrorWithFastModel,
  classifyErrorByRules,
  type ErrorDiagnosis,
  type ErrorStage,
} from "../agent/error-analyzer.ts";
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
  listPromptProfiles,
  resolvePromptTemplatePath,
} from "../agent/prompt.ts";
import {
  formatTraceBottleneckReport,
  summarizeDailyTraces,
  summarizeTrace,
} from "../agent/trace.ts";
import type { AppConfig } from "../config.ts";
import {
  DEFAULT_USER_NAME,
  loadModelContextCache,
  saveModelContextCache,
  saveUserPreferences,
} from "../config/preferences.ts";
import { EMBEDDED_VERSION } from "../embedded-assets.ts";
import { getFastModelHealthTracker } from "../llm/health.ts";
import {
  formatPromptCacheStatusLine,
  getPromptCacheManager,
} from "../llm/prompt-cache.ts";
import {
  parseReasoningEffortSetting,
  type ImageAttachment,
  type LLMClient,
  type Message,
  type ModelInfo,
  type ReasoningEffortSetting,
} from "../llm/types.ts";
import type { PluginKernel } from "../plugin/kernel.ts";
import type { LoopToolsService } from "../plugin/loop-tools-plugin.ts";
import type { MemoryService } from "../plugin/memory-plugin.ts";
import { getDlpService } from "../security/service.ts";
import type { DlpMode } from "../security/types.ts";
import { SessionTree } from "../session/tree.ts";
import { SnapshotManager } from "../snapshot/manager.ts";
import type { SubagentManager } from "../subagent/runner.ts";
import type { ToolRegistry } from "../tools/types.ts";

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

type RpcMethodHandler = (
  params: Record<string, unknown>,
  ctx: {
    id: string | number | null;
    onEvent?: (event: PatternEvent) => void;
  },
) => Promise<unknown> | unknown;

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
  private readonly methodHandlers: Record<string, RpcMethodHandler>;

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
    this.methodHandlers = this.buildMethodHandlers();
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
        onEvent,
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
   * 中止当前正在运行的对话轮次
   */
  abort(): { aborted: boolean; requestId: string | number | null } {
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
    return {
      ping: () => ({ ok: true, ts: Date.now() }),

      "agent.info": () => this.getInfo(),

      "cerebellum.report": (params) => {
        const hub = this.opts.plugins.getService<CerebellumHub>("cerebellum");
        if (!hub) return { available: false };
        const scopeRaw = typeof params.scope === "string" ? params.scope : "session";
        const allowed = new Set(["session", "recent", "24h", "7d", "all"]);
        const scope = (allowed.has(scopeRaw) ? scopeRaw : "session") as
          | "session"
          | "recent"
          | "24h"
          | "7d"
          | "all";
        const limit =
          typeof params.limit === "number" && params.limit > 0
            ? Math.floor(params.limit)
            : undefined;
        return {
          available: true,
          report: hub.queryReport({
            scope,
            sessionId: this.session.sessionId,
            limit,
          }),
        };
      },

      "dlp.status": () => {
        const dlp = getDlpService();
        return {
          active: dlp.isActive(),
          config: dlp.getConfig(),
          stats: dlp.getStats(),
          vault: dlp.listVault(),
        };
      },

      "dlp.audit": (params) => {
        const limit =
          typeof params.limit === "number" && params.limit > 0
            ? Math.floor(params.limit)
            : 20;
        const dlp = getDlpService();
        return {
          entries: dlp.getAuditLog(limit),
          stats: dlp.getStats(),
        };
      },

      "dlp.setMode": (params) => {
        const mode = String(params.mode ?? "").trim().toLowerCase() as DlpMode;
        const valid = new Set<DlpMode>(["off", "redact", "block", "reversible"]);
        if (!valid.has(mode)) {
          throw new Error(`Invalid DLP mode: ${mode}`);
        }
        const dlp = getDlpService();
        dlp.setMode(mode);
        this.opts.config.dlp = dlp.getConfig();
        return { mode, active: dlp.isActive() };
      },

      "agent.models": async () => {
        if (this.opts.client.listModels) {
          try {
            const list = await this.opts.client.listModels();
            if (list.length > 0) {
              this.runtime.updateCachedModels(list);
            }
          } catch {
            // 网关暂不可用时返回已有缓存
          }
        }
        return {
          currentModel: this.currentModel,
          models: this.runtime.getCachedModels(),
        };
      },

      "agent.setModel": (params) => {
        const model =
          typeof params.model === "string" ? params.model.trim() : "";
        if (!model) throw new Error("agent.setModel 必须提供 model 参数");
        this.currentModel = model;
        this.runtime.model = model;
        this.session.setModelOverrides({ model });
        this.syncPluginRuntimes();
        return this.getInfo();
      },

      "agent.setFastModel": (params) => {
        const fastModel =
          typeof params.fastModel === "string"
            ? params.fastModel.trim()
            : typeof params.model === "string"
              ? params.model.trim()
              : "";
        if (!fastModel) {
          throw new Error("agent.setFastModel 必须提供 fastModel 参数");
        }
        this.currentFastModel = fastModel;
        this.runtime.fastModel = fastModel;
        this.session.setModelOverrides({ fastModel });
        getFastModelHealthTracker(this.opts.client)?.reset();
        this.syncPluginRuntimes();
        return this.getInfo();
      },

      "agent.setReasoning": (params) => {
        const targetModel =
          typeof params.model === "string" && params.model.trim()
            ? params.model.trim()
            : this.currentModel;
        const raw =
          typeof params.level === "string"
            ? params.level
            : typeof params.reasoningEffort === "string"
              ? params.reasoningEffort
              : "";
        const parsed = parseReasoningEffortSetting(raw);
        const supported = this.runtime.getModelReasoningLevels(targetModel);
        const allowed = ["auto", ...supported];
        if (!parsed || !allowed.includes(parsed)) {
          throw new Error(
            `模型 ${targetModel} 仅支持以下思考级别: ${allowed.join(" | ")}`,
          );
        }
        if (params.scope === "session") {
          this.session.setReasoningOverride(targetModel, parsed);
        } else {
          this.runtime.modelReasoning[targetModel] = parsed;
          this.session.setReasoningOverride(targetModel, null);
        }
        return this.getInfo();
      },

      "agent.prompts": () => ({
        currentPrompt: this.currentPromptName,
        prompts: listPromptProfiles(this.opts.config.cwd),
      }),

      "agent.setPrompt": (params) => {
        const promptName =
          typeof params.prompt === "string" ? params.prompt.trim() : "";
        if (!promptName) {
          throw new Error("agent.setPrompt 必须提供 prompt 参数");
        }
        const resolved = resolvePromptTemplatePath(
          this.opts.config.cwd,
          promptName,
        );
        this.currentPromptName = resolved.name;
        this.currentSystemPrompt = buildSystemPrompt({
          cwd: this.opts.config.cwd,
          prompt: promptName,
          agentsMd: this.opts.config.agentsMdContent,
          skillsIndex: this.opts.config.skillsIndex,
          extraInstructions: this.opts.config.extraInstructions,
          userProfile: this.currentUserProfileBlock,
        });
        this.runtime.systemPrompt = this.currentSystemPrompt;
        this.runtime.resetSystemPromptFreeze(this.currentSystemPrompt);
        getPromptCacheManager(this.opts.client)?.invalidate("prompt_change");
        this.session.setPromptOverride(resolved.name);
        return this.getInfo();
      },

      "agent.setPermissionMode": (params) => {
        const raw =
          typeof params.mode === "string" ? params.mode.trim().toLowerCase() : "";
        if (raw !== "auto" && raw !== "plan" && raw !== "ask") {
          throw new Error(
            `无效权限模式 "${raw}"，仅支持: auto | plan | ask`,
          );
        }
        this.currentPermissionMode = raw;
        this.runtime.permissionMode = raw;
        this.permissionHook.resetSessionApprovals();
        return this.getInfo();
      },

      "agent.patterns": () => ({
        currentPattern: this.currentPatternName,
        patterns: this.patterns.list().map((p) => ({
          name: p.name,
          label: p.label,
          icon: p.icon,
          description: p.description,
          source: p.source ?? "builtin",
        })),
      }),

      "agent.setPattern": (params) => {
        const patName =
          typeof params.pattern === "string"
            ? params.pattern.trim().toLowerCase()
            : "";
        if (!patName || !this.patterns.has(patName)) {
          throw new Error(
            `未知执行范式 "${patName}"，可用: ${this.patterns
              .list()
              .map((p) => p.name)
              .join(", ")}`,
          );
        }
        this.currentPatternName = patName;
        this.runtime.patternName = patName;
        return this.getInfo();
      },

      "agent.setUserName": (params) => {
        const raw =
          typeof params.userName === "string" ? params.userName.trim() : "";
        const nextName =
          raw.toLowerCase() === "reset" || raw.toLowerCase() === "default"
            ? DEFAULT_USER_NAME
            : raw.slice(0, 24) || DEFAULT_USER_NAME;
        this.currentUserName = nextName;
        saveUserPreferences({ userName: nextName });
        this.syncPluginRuntimes();
        return this.getInfo();
      },

      "agent.prompt": (params, { id, onEvent }) =>
        this.runPrompt(
          {
            prompt: typeof params.prompt === "string" ? params.prompt : "",
            images: Array.isArray(params.images)
              ? (params.images as ImageAttachment[])
              : undefined,
            sessionId:
              typeof params.sessionId === "string"
                ? params.sessionId
                : undefined,
            model: typeof params.model === "string" ? params.model : undefined,
            pattern:
              typeof params.pattern === "string" ? params.pattern : undefined,
            reasoningEffort:
              typeof params.reasoningEffort === "string"
                ? parseReasoningEffortSetting(params.reasoningEffort)
                : undefined,
            maxSteps:
              typeof params.maxSteps === "number" ? params.maxSteps : undefined,
          },
          onEvent,
          id,
        ),

      "agent.abort": () => this.abort(),

      "usage.summary": () => {
        const tracesDir = getProjectDataDir(this.opts.config.cwd, "traces");
        const session = summarizeTrace(
          join(tracesDir, `${this.session.sessionId}.jsonl`),
          this.opts.config.pricing,
        );
        const daily = summarizeDailyTraces(
          tracesDir,
          undefined,
          this.opts.config.pricing,
        );
        const budget = new BudgetGuard(
          tracesDir,
          this.opts.config.budget,
          this.opts.config.pricing,
        ).evaluate();
        const cacheMgr = getPromptCacheManager(this.opts.client);
        return {
          sessionId: this.session.sessionId,
          model: this.currentModel,
          fastModel: this.currentFastModel,
          routingMode: this.opts.config.routing.mode,
          session,
          daily,
          budget,
          promptCache: cacheMgr?.getSnapshot() ?? null,
          bottleneckReport: formatTraceBottleneckReport(session),
        };
      },

      "cache.status": () => {
        const cacheMgr = getPromptCacheManager(this.opts.client);
        if (!cacheMgr) return { enabled: false, snapshot: null, profiles: [] };
        const snapshot = cacheMgr.getSnapshot();
        return {
          enabled: true,
          config: cacheMgr.getConfig(),
          snapshot,
          summary: formatPromptCacheStatusLine(snapshot),
          profiles: cacheMgr.listRouteProfiles(),
        };
      },

      "cache.reset": (params) => {
        const cacheMgr = getPromptCacheManager(this.opts.client);
        const filter =
          typeof params.route === "string" ? params.route.trim() || undefined : undefined;
        const removed = cacheMgr ? cacheMgr.resetProfiles(filter) : 0;
        return { removed };
      },

      "session.list": () => ({
        currentSessionId: this.session.sessionId,
        sessions: SessionTree.listSessions(this.opts.sessionsDir),
      }),

      "session.search": (params) => {
        const query =
          typeof params.query === "string" ? params.query.trim() : "";
        if (!query) {
          throw new Error("session.search 必须提供 query 参数");
        }
        const limit =
          typeof params.limit === "number" && params.limit > 0
            ? Math.min(50, Math.floor(params.limit))
            : 15;
        return {
          query,
          hits: SessionTree.searchSessions(this.opts.sessionsDir, query, limit),
        };
      },

      "session.create": () => {
        this.session = SessionTree.create(
          this.opts.sessionsDir,
          this.opts.config.cwd,
        );
        this.syncSessionToRuntime();
        return {
          sessionId: this.session.sessionId,
          headId: this.session.headId,
        };
      },

      "session.switch": (params) => {
        const sid =
          typeof params.sessionId === "string" ? params.sessionId.trim() : "";
        if (!sid) throw new Error("session.switch 必须提供 sessionId 参数");
        const found = SessionTree.findSession(this.opts.sessionsDir, sid);
        if (!found) {
          throw new Error(`未找到会话: ${sid}`);
        }
        this.session = SessionTree.load(found.filePath);
        this.syncSessionToRuntime();
        return {
          sessionId: this.session.sessionId,
          title: this.session.title,
          headId: this.session.headId,
          nodeCount: this.session.getNodeCount(),
          messages: this.session
            .getActiveMessages(this.currentSystemPrompt)
            .filter((m) => m.role !== "system"),
        };
      },

      "session.tree": () => ({
        sessionId: this.session.sessionId,
        headId: this.session.headId,
        ascii: this.session.renderTree(),
      }),

      "session.fork": (params) => {
        const target =
          typeof params.target === "string" ? params.target.trim() : undefined;
        const label =
          typeof params.label === "string" ? params.label.trim() : undefined;
        const forked = this.session.fork(target, label);
        this.runtime.syncWindowTokensFromSession();
        if (target) {
          getPromptCacheManager(this.opts.client)?.invalidate("session_fork");
        }
        return {
          sessionId: this.session.sessionId,
          headId: this.session.headId,
          nodeId: forked.node?.id ?? null,
          label: forked.label ?? null,
          messages: this.session
            .getActiveMessages(this.currentSystemPrompt)
            .filter((m) => m.role !== "system"),
        };
      },

      "session.get": (params) => {
        let target = this.session;
        if (
          typeof params.sessionId === "string" &&
          params.sessionId !== this.session.sessionId
        ) {
          const found = SessionTree.findSession(
            this.opts.sessionsDir,
            params.sessionId,
          );
          if (!found) {
            throw new Error(`未找到会话: ${params.sessionId}`);
          }
          target = SessionTree.load(found.filePath);
        }
        return {
          sessionId: target.sessionId,
          headId: target.headId,
          nodeCount: target.getNodeCount(),
          messages: target
            .getActiveMessages(this.opts.config.systemPrompt)
            .filter((m) => m.role !== "system"),
        };
      },

      "session.checkout": (params) => {
        const target =
          typeof params.target === "string" ? params.target.trim() : "";
        if (!target) throw new Error("session.checkout 必须提供 target 参数");
        this.session.checkout(target);
        this.runtime.syncWindowTokensFromSession();
        getPromptCacheManager(this.opts.client)?.invalidate("session_checkout");
        return {
          sessionId: this.session.sessionId,
          headId: this.session.headId,
        };
      },

      "session.label": (params) => {
        const label =
          typeof params.label === "string" ? params.label.trim() : "";
        if (!label) throw new Error("session.label 必须提供 label 参数");
        if (!this.session.headId) {
          throw new Error("当前会话尚无节点可贴标签");
        }
        this.session.addLabel(this.session.headId, label);
        return {
          sessionId: this.session.sessionId,
          headId: this.session.headId,
          label,
        };
      },

      "session.export": () => ({
        sessionId: this.session.sessionId,
        fileName: `forkagent-${this.session.sessionId}.md`,
        markdown: this.session.exportBranchMarkdown(this.currentUserName),
      }),

      "tools.list": () => ({ tools: this.opts.tools.definitions() }),

      "plugins.list": () => ({ plugins: this.opts.plugins.list() }),

      "snapshot.list": () => ({
        backend: this.snapshots.backend,
        headId: this.snapshots.head()?.id ?? null,
        snapshots: this.snapshots.list(),
      }),

      "snapshot.undo": (params) => {
        const steps =
          typeof params.steps === "number" && params.steps >= 1
            ? Math.floor(params.steps)
            : 1;
        return this.snapshots.undo(steps);
      },

      "snapshot.diff": async (params) => {
        let fromId =
          typeof params.fromId === "string" && params.fromId.trim()
            ? params.fromId.trim()
            : null;
        let toId =
          typeof params.toId === "string" && params.toId.trim()
            ? params.toId.trim()
            : null;
        if (!fromId) {
          const head = this.snapshots.head();
          if (!head) {
            return { files: [], patch: "", totalFiles: 0, truncated: false };
          }
          const live = await this.snapshots.diff(head.id, null);
          if (live.totalFiles > 0) {
            fromId = head.id;
            toId = null;
          } else if (head.parentId) {
            fromId = head.parentId;
            toId = head.id;
          } else {
            return { files: [], patch: "", totalFiles: 0, truncated: false };
          }
        }
        return this.snapshots.diff(fromId, toId);
      },
    };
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
    const handler = this.methodHandlers[req.method];
    if (!handler) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32601,
          message: `Method not found: ${req.method}`,
        },
      };
    }

    try {
      const result = await handler(params, { id, onEvent });
      return { jsonrpc: "2.0", id, result };
    } catch (err) {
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
