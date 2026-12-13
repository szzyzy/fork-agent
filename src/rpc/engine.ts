import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { HookManager } from "../agent/hooks.ts";
import { runAgentLoop } from "../agent/loop.ts";
import {
  appendTurnMessagesWithWindowTokens,
  maybeAutoCompact,
  resolveContextWindowInfo,
} from "../agent/session-runtime.ts";
import {
  createDefaultPatternRegistry,
  type PatternRegistry,
} from "../agent/patterns/registry.ts";
import type { PatternEvent } from "../agent/patterns/types.ts";
import {
  buildSystemPrompt,
  listPromptProfiles,
  resolvePromptTemplatePath,
} from "../agent/prompt.ts";
import type { AppConfig } from "../config.ts";
import {
  DEFAULT_USER_NAME,
  loadModelContextCache,
  saveModelContextCache,
  saveUserPreferences,
} from "../config/preferences.ts";
import { EMBEDDED_VERSION } from "../embedded-assets.ts";
import type {
  ImageAttachment,
  LLMClient,
  Message,
  ModelInfo,
} from "../llm/types.ts";
import type { PluginKernel } from "../plugin/kernel.ts";
import { SessionTree } from "../session/tree.ts";
import { SnapshotManager } from "../snapshot/manager.ts";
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
}

export interface RpcPromptParams {
  prompt: string;
  images?: ImageAttachment[];
  sessionId?: string;
  model?: string;
  pattern?: string;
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
  private currentPromptName: string;
  private currentPatternName: string;
  private currentUserName: string;
  private currentSystemPrompt: string;
  private cachedModels: ModelInfo[] = [];
  private modelContextCache: Record<string, number> = loadModelContextCache();
  private lastReportedWindowTokens = 0;
  private readonly patterns: PatternRegistry;
  private readonly snapshots: SnapshotManager;

  constructor(private readonly opts: RpcEngineOptions) {
    this.session =
      opts.session ?? SessionTree.create(opts.sessionsDir, opts.config.cwd);
    this.currentModel = opts.config.model;
    this.currentPromptName = opts.config.promptName;
    this.currentUserName = opts.config.userName || DEFAULT_USER_NAME;
    this.currentSystemPrompt = opts.config.systemPrompt;
    this.patterns = opts.patterns ?? createDefaultPatternRegistry();
    this.currentPatternName =
      opts.initialPattern && this.patterns.has(opts.initialPattern)
        ? opts.initialPattern
        : "react";
    this.snapshots =
      opts.snapshots ?? new SnapshotManager({ cwd: opts.config.cwd });
    this.snapshots.setSessionId(this.session.sessionId);
    this.lastReportedWindowTokens = this.session.getHeadWindowTokens();
  }

  private syncWindowTokensFromSession(): void {
    this.lastReportedWindowTokens = this.session.getHeadWindowTokens();
  }

  private getEffectiveContextMaxTokens(): number {
    const meta = this.cachedModels.find((m) => m.id === this.currentModel);
    if (meta?.contextWindow && meta.contextWindow > 1000) {
      return meta.contextWindow;
    }
    const cached = this.modelContextCache[this.currentModel];
    if (cached && cached > 1000) {
      return cached;
    }
    return this.opts.config.contextMaxTokens;
  }

  /**
   * 将内存 base64 图片持久化至 .forkagent/attachments/，并在 SessionTree 仅存轻量路径引用（刷新网页不丢图，不撑爆 JSONL）
   */
  private persistImageAttachments(
    images?: ImageAttachment[],
  ): ImageAttachment[] | undefined {
    if (!images || images.length === 0) return undefined;
    const attachDir = join(this.opts.config.cwd, ".forkagent", "attachments");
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

  /**
   * 获取系统与当前会话状态快照
   */
  getInfo() {
    const win = resolveContextWindowInfo({
      session: this.session,
      systemPrompt: this.currentSystemPrompt,
      toolDefinitions: this.opts.tools.definitions(),
      lastReportedWindowTokens: this.lastReportedWindowTokens,
    });
    const maxTokens = this.getEffectiveContextMaxTokens();
    return {
      name: "ForkAgent",
      version: EMBEDDED_VERSION,
      cwd: this.opts.config.cwd,
      model: this.currentModel,
      fastModel: this.opts.config.fastModel,
      promptProfile: this.currentPromptName,
      pattern: this.currentPatternName,
      userName: this.currentUserName,
      sessionId: this.session.sessionId,
      headId: this.session.headId,
      nodeCount: this.session.getNodeCount(),
      context: {
        usedTokens: win.tokens,
        source: win.source,
        maxTokens,
        ratio:
          maxTokens > 0
            ? Number((win.tokens / maxTokens).toFixed(3))
            : 0,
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
      this.syncWindowTokensFromSession();
    }

    if (this.activeAbort) {
      throw new Error("当前已有正在执行的任务，请先等待完成或调用 agent.abort 中止");
    }

    const model = params.model?.trim() || this.currentModel;
    const maxSteps = params.maxSteps ?? this.opts.config.maxSteps;

    const compactRes = await maybeAutoCompact({
      session: this.session,
      client: this.opts.client,
      fastModel: this.opts.config.fastModel,
      systemPrompt: this.currentSystemPrompt,
      toolDefinitions: this.opts.tools.definitions(),
      lastReportedWindowTokens: this.lastReportedWindowTokens,
      maxTokens: this.getEffectiveContextMaxTokens(),
      compactThreshold: this.opts.config.contextCompactThreshold,
      keepRecentMessages: this.opts.config.contextKeepRecent,
    });
    if (compactRes.compacted) {
      this.syncWindowTokensFromSession();
    }
    const activeMessages: Message[] = compactRes.activeMessages;
    const userMsg: Message = {
      role: "user",
      content: prompt,
      ...(params.images && params.images.length > 0
        ? { images: params.images }
        : {}),
    };
    activeMessages.push(userMsg);
    const prevLen = activeMessages.length;

    const controller = new AbortController();
    this.activeAbort = controller;
    this.activeRequestId = requestId ?? null;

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

    try {
      const targetPatternName = params.pattern?.trim() || this.currentPatternName;
      const selectedPattern = this.patterns.get(targetPatternName);
      const runCtx = {
        client: this.opts.client,
        model,
        fastModel: this.opts.config.fastModel,
        messages: activeMessages,
        tools: this.opts.tools,
        hooks: this.opts.hooks,
        cwd: this.opts.config.cwd,
        maxSteps,
        signal: controller.signal,
        patternArgs:
          selectedPattern?.name === "workflow" ? prompt : undefined,
      };
      const stream = selectedPattern
        ? selectedPattern.run(runCtx)
        : runAgentLoop(runCtx);

      for await (const event of stream) {
        onEvent?.(event);

        if (event.type === "step_start") {
          steps = event.step;
          stepText = "";
        } else if (event.type === "text_delta") {
          stepText += event.text;
          lastAssistantText = stepText;
        } else if (event.type === "usage") {
          hasUsage = true;
          promptTokens += event.usage.promptTokens;
          completionTokens += event.usage.completionTokens;
          totalTokens += event.usage.totalTokens;
          lastWindowTokens =
            event.usage.promptTokens + event.usage.completionTokens;
          if (lastWindowTokens > 0) {
            this.lastReportedWindowTokens = lastWindowTokens;
          }
        } else if (event.type === "done") {
          steps = event.steps;
          finishReason = event.finishReason;
          hitMaxSteps = event.hitMaxSteps;
        }
      }

      // 将本轮产生的 user（含持久化图片引用）+ assistant + tool 消息原子落盘到 SessionTree
      const isFirstMessage = this.session.getNodeCount() === 0;
      const persistedImages = this.persistImageAttachments(params.images);
      this.session.appendMessage({
        role: "user",
        content: prompt,
        ...(persistedImages && persistedImages.length > 0
          ? { images: persistedImages }
          : {}),
      });
      appendTurnMessagesWithWindowTokens(
        this.session,
        activeMessages.slice(prevLen),
        lastWindowTokens,
      );
      if (isFirstMessage && prompt) {
        const autoTitle = prompt.replace(/\s+/g, " ").slice(0, 28);
        this.session.setTitle(autoTitle);
      }

      return {
        sessionId: this.session.sessionId,
        headId: this.session.headId,
        steps,
        text: lastAssistantText,
        finishReason,
        hitMaxSteps,
        ...(hasUsage
          ? { usage: { promptTokens, completionTokens, totalTokens } }
          : {}),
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
   * 统一分发 JSON-RPC 2.0 方法调用（供 stdio 与 HTTP POST /rpc 共用）
   */
  async dispatch(
    req: JsonRpcRequest,
    onEvent?: (event: PatternEvent) => void,
  ): Promise<JsonRpcResponse> {
    const id = req.id ?? null;
    const params = req.params ?? {};

    try {
      switch (req.method) {
        case "ping":
          return { jsonrpc: "2.0", id, result: { ok: true, ts: Date.now() } };

        case "agent.info":
          return { jsonrpc: "2.0", id, result: this.getInfo() };

        case "agent.models": {
          if (this.opts.client.listModels) {
            try {
              const list = await this.opts.client.listModels();
              if (list.length > 0) {
                this.cachedModels = list;
                this.modelContextCache = saveModelContextCache(list);
              }
            } catch {
              // 网关暂不可用时返回已有缓存
            }
          }
          return {
            jsonrpc: "2.0",
            id,
            result: {
              currentModel: this.currentModel,
              models: this.cachedModels,
            },
          };
        }

        case "agent.setModel": {
          const model =
            typeof params.model === "string" ? params.model.trim() : "";
          if (!model) throw new Error("agent.setModel 必须提供 model 参数");
          this.currentModel = model;
          return { jsonrpc: "2.0", id, result: this.getInfo() };
        }

        case "agent.prompts": {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              currentPrompt: this.currentPromptName,
              prompts: listPromptProfiles(this.opts.config.cwd),
            },
          };
        }

        case "agent.setPrompt": {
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
          });
          return { jsonrpc: "2.0", id, result: this.getInfo() };
        }

        case "agent.patterns": {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              currentPattern: this.currentPatternName,
              patterns: this.patterns.list().map((p) => ({
                name: p.name,
                label: p.label,
                icon: p.icon,
                description: p.description,
                source: p.source ?? "builtin",
              })),
            },
          };
        }

        case "agent.setPattern": {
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
          return { jsonrpc: "2.0", id, result: this.getInfo() };
        }

        case "agent.setUserName": {
          const raw =
            typeof params.userName === "string" ? params.userName.trim() : "";
          const nextName =
            raw.toLowerCase() === "reset" || raw.toLowerCase() === "default"
              ? DEFAULT_USER_NAME
              : raw.slice(0, 24) || DEFAULT_USER_NAME;
          this.currentUserName = nextName;
          saveUserPreferences({ userName: nextName });
          return { jsonrpc: "2.0", id, result: this.getInfo() };
        }

        case "agent.prompt": {
          const result = await this.runPrompt(
            {
              prompt: typeof params.prompt === "string" ? params.prompt : "",
              images: Array.isArray(params.images)
                ? (params.images as ImageAttachment[])
                : undefined,
              sessionId:
                typeof params.sessionId === "string"
                  ? params.sessionId
                  : undefined,
              model:
                typeof params.model === "string" ? params.model : undefined,
              pattern:
                typeof params.pattern === "string" ? params.pattern : undefined,
              maxSteps:
                typeof params.maxSteps === "number"
                  ? params.maxSteps
                  : undefined,
            },
            onEvent,
            id,
          );
          return { jsonrpc: "2.0", id, result };
        }

        case "agent.abort":
          return { jsonrpc: "2.0", id, result: this.abort() };

        case "session.list":
          return {
            jsonrpc: "2.0",
            id,
            result: {
              currentSessionId: this.session.sessionId,
              sessions: SessionTree.listSessions(this.opts.sessionsDir),
            },
          };

        case "session.create": {
          this.session = SessionTree.create(
            this.opts.sessionsDir,
            this.opts.config.cwd,
          );
          this.syncWindowTokensFromSession();
          return {
            jsonrpc: "2.0",
            id,
            result: {
              sessionId: this.session.sessionId,
              headId: this.session.headId,
            },
          };
        }

        case "session.switch": {
          const sid =
            typeof params.sessionId === "string" ? params.sessionId.trim() : "";
          if (!sid) throw new Error("session.switch 必须提供 sessionId 参数");
          const found = SessionTree.findSession(this.opts.sessionsDir, sid);
          if (!found) {
            throw new Error(`未找到会话: ${sid}`);
          }
          this.session = SessionTree.load(found.filePath);
          this.syncWindowTokensFromSession();
          return {
            jsonrpc: "2.0",
            id,
            result: {
              sessionId: this.session.sessionId,
              title: this.session.title,
              headId: this.session.headId,
              nodeCount: this.session.getNodeCount(),
              messages: this.session
                .getActiveMessages(this.currentSystemPrompt)
                .filter((m) => m.role !== "system"),
            },
          };
        }

        case "session.tree": {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              sessionId: this.session.sessionId,
              headId: this.session.headId,
              ascii: this.session.renderTree(),
            },
          };
        }

        case "session.fork": {
          const target =
            typeof params.target === "string" ? params.target.trim() : undefined;
          const label =
            typeof params.label === "string" ? params.label.trim() : undefined;
          const forked = this.session.fork(target, label);
          this.syncWindowTokensFromSession();
          return {
            jsonrpc: "2.0",
            id,
            result: {
              sessionId: this.session.sessionId,
              headId: this.session.headId,
              nodeId: forked.node?.id ?? null,
              label: forked.label ?? null,
              messages: this.session
                .getActiveMessages(this.currentSystemPrompt)
                .filter((m) => m.role !== "system"),
            },
          };
        }

        case "session.get": {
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
            jsonrpc: "2.0",
            id,
            result: {
              sessionId: target.sessionId,
              headId: target.headId,
              nodeCount: target.getNodeCount(),
              messages: target
                .getActiveMessages(this.opts.config.systemPrompt)
                .filter((m) => m.role !== "system"),
            },
          };
        }

        case "session.checkout": {
          const target =
            typeof params.target === "string" ? params.target.trim() : "";
          if (!target) throw new Error("session.checkout 必须提供 target 参数");
          this.session.checkout(target);
          this.syncWindowTokensFromSession();
          return {
            jsonrpc: "2.0",
            id,
            result: {
              sessionId: this.session.sessionId,
              headId: this.session.headId,
            },
          };
        }

        case "session.label": {
          const label =
            typeof params.label === "string" ? params.label.trim() : "";
          if (!label) throw new Error("session.label 必须提供 label 参数");
          if (!this.session.headId) {
            throw new Error("当前会话尚无节点可贴标签");
          }
          this.session.addLabel(this.session.headId, label);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              sessionId: this.session.sessionId,
              headId: this.session.headId,
              label,
            },
          };
        }

        case "tools.list":
          return {
            jsonrpc: "2.0",
            id,
            result: { tools: this.opts.tools.definitions() },
          };

        case "plugins.list":
          return {
            jsonrpc: "2.0",
            id,
            result: { plugins: this.opts.plugins.list() },
          };

        case "snapshot.list": {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              backend: this.snapshots.backend,
              headId: this.snapshots.head()?.id ?? null,
              snapshots: this.snapshots.list(),
            },
          };
        }

        case "snapshot.undo": {
          const steps =
            typeof params.steps === "number" && params.steps >= 1
              ? Math.floor(params.steps)
              : 1;
          const outcome = await this.snapshots.undo(steps);
          return { jsonrpc: "2.0", id, result: outcome };
        }

        case "snapshot.diff": {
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
              return {
                jsonrpc: "2.0",
                id,
                result: { files: [], patch: "", totalFiles: 0, truncated: false },
              };
            }
            const live = await this.snapshots.diff(head.id, null);
            if (live.totalFiles > 0) {
              fromId = head.id;
              toId = null;
            } else if (head.parentId) {
              fromId = head.parentId;
              toId = head.id;
            } else {
              return {
                jsonrpc: "2.0",
                id,
                result: { files: [], patch: "", totalFiles: 0, truncated: false },
              };
            }
          }
          const diff = await this.snapshots.diff(fromId, toId);
          return { jsonrpc: "2.0", id, result: diff };
        }

        default:
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32601,
              message: `Method not found: ${req.method}`,
            },
          };
      }
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32000,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }
}
