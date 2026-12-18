import { join } from "node:path";
import { getProjectDataDir } from "../paths.ts";
import { BudgetGuard } from "../agent/budget-guard.ts";
import type { CerebellumHub } from "../agent/cerebellum/index.ts";
import type { GraphRunSnapshot } from "../agent/graph/types.ts";
import type { PatternRegistry } from "../agent/patterns/registry.ts";
import type { PatternEvent } from "../agent/patterns/types.ts";
import type {
  createPermissionHook,
  PermissionMode,
} from "../agent/permission.ts";
import {
  buildSystemPrompt,
  listPromptProfiles,
  resolvePromptTemplatePath,
} from "../agent/prompt.ts";
import type { AgentRuntime } from "../agent/runtime.ts";
import {
  formatTraceBottleneckReport,
  summarizeDailyTraces,
  summarizeTrace,
} from "../agent/trace.ts";
import {
  DEFAULT_USER_NAME,
  saveUserPreferences,
} from "../config/preferences.ts";
import { getFastModelHealthTracker } from "../llm/health.ts";
import {
  formatPromptCacheStatusLine,
  getPromptCacheManager,
} from "../llm/prompt-cache.ts";
import {
  parseReasoningEffortSetting,
  type ImageAttachment,
} from "../llm/types.ts";
import { getDlpService } from "../security/service.ts";
import type { DlpMode } from "../security/types.ts";
import { SessionTree } from "../session/tree.ts";
import type { SnapshotManager } from "../snapshot/manager.ts";
import type { SubagentManager } from "../subagent/runner.ts";
import { listBackgroundJobs, stopBackgroundJob } from "../tools/bg-jobs.ts";
import { getActiveTasks } from "../tools/tasks.ts";
import type {
  RpcEngineOptions,
  RpcPromptParams,
  RpcPromptResult,
} from "./engine.ts";
import type {
  RpcInteractionBroker,
  RpcInteractionResponsePayload,
} from "./interaction-broker.ts";
import { createGraphRpcHandlers } from "./graph-methods.ts";

export type RpcMethodHandler = (
  params: Record<string, unknown>,
  ctx: {
    id: string | number | null;
    onEvent?: (event: PatternEvent) => void;
  },
) => Promise<unknown> | unknown;

export interface RpcDispatchContext {
  readonly id: string | number | null;
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly onEvent?: (event: PatternEvent) => void;
  readonly meta: Record<string, unknown>;
}

export type RpcMiddleware = (
  ctx: RpcDispatchContext,
  next: () => Promise<unknown>,
) => Promise<unknown>;

export class RpcMethodNotFoundError extends Error {
  constructor(public readonly method: string) {
    super(`Method not found: ${method}`);
    this.name = "RpcMethodNotFoundError";
  }
}

export interface RpcAuditRecord {
  method: string;
  id: string | number | null;
  durationMs: number;
  ok: boolean;
  error?: string;
}

/**
 * 统一 RPC 审计/计时中间件工厂
 */
export function createRpcAuditMiddleware(
  onRecord: (record: RpcAuditRecord) => void,
): RpcMiddleware {
  return async (ctx, next) => {
    const started = Date.now();
    try {
      const result = await next();
      onRecord({
        method: ctx.method,
        id: ctx.id,
        durationMs: Date.now() - started,
        ok: true,
      });
      return result;
    } catch (err) {
      onRecord({
        method: ctx.method,
        id: ctx.id,
        durationMs: Date.now() - started,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  };
}

/**
 * 可插拔 JSON-RPC 方法注册表 + 洋葱模型 Middleware 管道
 */
export class RpcMethodRegistry {
  private readonly handlers = new Map<string, RpcMethodHandler>();
  private readonly middlewares: RpcMiddleware[] = [];

  register(
    method: string,
    handler: RpcMethodHandler,
    opts?: { override?: boolean },
  ): () => void {
    const key = method.trim();
    if (!key) throw new Error("RPC method name must be non-empty");
    if (this.handlers.has(key) && !opts?.override) {
      throw new Error(`RPC method already registered: ${key}`);
    }
    this.handlers.set(key, handler);
    return () => {
      if (this.handlers.get(key) === handler) {
        this.handlers.delete(key);
      }
    };
  }

  registerMany(
    map: Record<string, RpcMethodHandler>,
    opts?: { override?: boolean },
  ): () => void {
    const disposers = Object.entries(map).map(([k, fn]) =>
      this.register(k, fn, opts),
    );
    return () => {
      for (const dispose of disposers) dispose();
    };
  }

  unregister(method: string): boolean {
    return this.handlers.delete(method.trim());
  }

  has(method: string): boolean {
    return this.handlers.has(method);
  }

  get(method: string): RpcMethodHandler | undefined {
    return this.handlers.get(method);
  }

  list(): string[] {
    return [...this.handlers.keys()].sort();
  }

  use(middleware: RpcMiddleware): () => void {
    this.middlewares.push(middleware);
    return () => {
      const idx = this.middlewares.indexOf(middleware);
      if (idx !== -1) this.middlewares.splice(idx, 1);
    };
  }

  async execute(ctx: RpcDispatchContext): Promise<unknown> {
    const handler = this.handlers.get(ctx.method);
    if (!handler) {
      throw new RpcMethodNotFoundError(ctx.method);
    }
    const chain = [...this.middlewares];
    let index = -1;
    const invoke = async (i: number): Promise<unknown> => {
      if (i <= index) {
        throw new Error("RPC middleware called next() multiple times");
      }
      index = i;
      const mw = chain[i];
      if (!mw) {
        return await handler(ctx.params, { id: ctx.id, onEvent: ctx.onEvent });
      }
      return await mw(ctx, () => invoke(i + 1));
    };
    return invoke(0);
  }
}

export interface RpcMethodHost {
  readonly opts: RpcEngineOptions;
  readonly interactions: RpcInteractionBroker;
  readonly runtime: AgentRuntime;
  readonly patterns: PatternRegistry;
  readonly snapshots: SnapshotManager;
  readonly permissionHook: ReturnType<typeof createPermissionHook>;
  getSession(): SessionTree;
  setSession(session: SessionTree): void;
  getCurrentModel(): string;
  setCurrentModel(model: string): void;
  getCurrentFastModel(): string;
  setCurrentFastModel(fastModel: string): void;
  getCurrentPromptName(): string;
  setCurrentPromptName(name: string): void;
  getCurrentSystemPrompt(): string;
  setCurrentSystemPrompt(prompt: string): void;
  getCurrentUserProfileBlock(): string | undefined;
  getCurrentPermissionMode(): PermissionMode;
  setCurrentPermissionMode(mode: PermissionMode): void;
  getCurrentPatternName(): string;
  setCurrentPatternName(name: string): void;
  getCurrentUserName(): string;
  setCurrentUserName(name: string): void;
  getInfo(): Record<string, unknown>;
  getActiveGraphSnapshot(): GraphRunSnapshot | null;
  syncPluginRuntimes(): void;
  syncSessionToRuntime(): void;
  runPrompt(
    params: RpcPromptParams,
    onEvent?: (event: PatternEvent) => void,
    requestId?: string | number | null,
  ): Promise<RpcPromptResult>;
  abort(): { aborted: boolean; requestId: string | number | null };
}

/**
 * 表驱动 JSON-RPC 2.0 方法注册表（供 stdio 与 HTTP POST /rpc 共用）
 */
export function createRpcMethodHandlers(
  host: RpcMethodHost,
): Record<string, RpcMethodHandler> {
  return {
    ping: () => ({ ok: true, ts: Date.now() }),

    "agent.info": () => host.getInfo(),

    "cerebellum.report": (params) => {
      const hub = host.opts.plugins.getService<CerebellumHub>("cerebellum");
      if (!hub) return { available: false };
      const scopeRaw =
        typeof params.scope === "string" ? params.scope : "session";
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
          sessionId: host.getSession().sessionId,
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
      host.opts.config.dlp = dlp.getConfig();
      return { mode, active: dlp.isActive() };
    },

    "agent.models": async () => {
      if (host.opts.client.listModels) {
        try {
          const list = await host.opts.client.listModels();
          if (list.length > 0) {
            host.runtime.updateCachedModels(list);
          }
        } catch {
          // 网关暂不可用时返回已有缓存
        }
      }
      return {
        currentModel: host.getCurrentModel(),
        models: host.runtime.getCachedModels(),
      };
    },

    "agent.setModel": (params) => {
      const model =
        typeof params.model === "string" ? params.model.trim() : "";
      if (!model) throw new Error("agent.setModel 必须提供 model 参数");
      host.setCurrentModel(model);
      host.runtime.model = model;
      host.getSession().setModelOverrides({ model });
      host.syncPluginRuntimes();
      return host.getInfo();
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
      host.setCurrentFastModel(fastModel);
      host.runtime.fastModel = fastModel;
      host.getSession().setModelOverrides({ fastModel });
      getFastModelHealthTracker(host.opts.client)?.reset();
      host.syncPluginRuntimes();
      return host.getInfo();
    },

    "agent.setReasoning": (params) => {
      const targetModel =
        typeof params.model === "string" && params.model.trim()
          ? params.model.trim()
          : host.getCurrentModel();
      const raw =
        typeof params.level === "string"
          ? params.level
          : typeof params.reasoningEffort === "string"
            ? params.reasoningEffort
            : "";
      const parsed = parseReasoningEffortSetting(raw);
      const supported = host.runtime.getModelReasoningLevels(targetModel);
      const allowed = ["auto", ...supported];
      if (!parsed || !allowed.includes(parsed)) {
        throw new Error(
          `模型 ${targetModel} 仅支持以下思考级别: ${allowed.join(" | ")}`,
        );
      }
      if (params.scope === "session") {
        host.getSession().setReasoningOverride(targetModel, parsed);
      } else {
        host.runtime.modelReasoning[targetModel] = parsed;
        host.getSession().setReasoningOverride(targetModel, null);
      }
      return host.getInfo();
    },

    "agent.prompts": () => ({
      currentPrompt: host.getCurrentPromptName(),
      prompts: listPromptProfiles(host.opts.config.cwd),
    }),

    "agent.setPrompt": (params) => {
      const promptName =
        typeof params.prompt === "string" ? params.prompt.trim() : "";
      if (!promptName) {
        throw new Error("agent.setPrompt 必须提供 prompt 参数");
      }
      const resolved = resolvePromptTemplatePath(
        host.opts.config.cwd,
        promptName,
      );
      host.setCurrentPromptName(resolved.name);
      const nextSystemPrompt = buildSystemPrompt({
        cwd: host.opts.config.cwd,
        prompt: promptName,
        agentsMd: host.opts.config.agentsMdContent,
        skillsIndex: host.opts.config.skillsIndex,
        extraInstructions: host.opts.config.extraInstructions,
        userProfile: host.getCurrentUserProfileBlock(),
      });
      host.setCurrentSystemPrompt(nextSystemPrompt);
      host.runtime.systemPrompt = nextSystemPrompt;
      host.runtime.resetSystemPromptFreeze(nextSystemPrompt);
      getPromptCacheManager(host.opts.client)?.invalidate("prompt_change");
      host.getSession().setPromptOverride(resolved.name);
      return host.getInfo();
    },

    "agent.setPermissionMode": (params) => {
      const raw =
        typeof params.mode === "string"
          ? params.mode.trim().toLowerCase()
          : "";
      if (raw !== "auto" && raw !== "plan" && raw !== "ask") {
        throw new Error(
          `无效权限模式 "${raw}"，仅支持: auto | plan | ask`,
        );
      }
      host.setCurrentPermissionMode(raw);
      host.runtime.permissionMode = raw;
      host.permissionHook.resetSessionApprovals();
      return host.getInfo();
    },

    "agent.patterns": () => ({
      currentPattern: host.getCurrentPatternName(),
      patterns: host.patterns.list().map((p) => ({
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
      if (!patName || !host.patterns.has(patName)) {
        throw new Error(
          `未知执行范式 "${patName}"，可用: ${host.patterns
            .list()
            .map((p) => p.name)
            .join(", ")}`,
        );
      }
      host.setCurrentPatternName(patName);
      host.runtime.patternName = patName;
      return host.getInfo();
    },

    "agent.setUserName": (params) => {
      const raw =
        typeof params.userName === "string" ? params.userName.trim() : "";
      const nextName =
        raw.toLowerCase() === "reset" || raw.toLowerCase() === "default"
          ? DEFAULT_USER_NAME
          : raw.slice(0, 24) || DEFAULT_USER_NAME;
      host.setCurrentUserName(nextName);
      saveUserPreferences({ userName: nextName });
      host.syncPluginRuntimes();
      return host.getInfo();
    },

    "agent.prompt": (params, { id, onEvent }) =>
      host.runPrompt(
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

    "agent.abort": () => host.abort(),

    "usage.summary": () => {
      const tracesDir = getProjectDataDir(host.opts.config.cwd, "traces");
      const session = summarizeTrace(
        join(tracesDir, `${host.getSession().sessionId}.jsonl`),
        host.opts.config.pricing,
      );
      const daily = summarizeDailyTraces(
        tracesDir,
        undefined,
        host.opts.config.pricing,
      );
      const budget = new BudgetGuard(
        tracesDir,
        host.opts.config.budget,
        host.opts.config.pricing,
      ).evaluate();
      const cacheMgr = getPromptCacheManager(host.opts.client);
      return {
        sessionId: host.getSession().sessionId,
        model: host.getCurrentModel(),
        fastModel: host.getCurrentFastModel(),
        routingMode: host.opts.config.routing.mode,
        session,
        daily,
        budget,
        promptCache: cacheMgr?.getSnapshot() ?? null,
        bottleneckReport: formatTraceBottleneckReport(session),
      };
    },

    "cache.status": () => {
      const cacheMgr = getPromptCacheManager(host.opts.client);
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
      const cacheMgr = getPromptCacheManager(host.opts.client);
      const filter =
        typeof params.route === "string"
          ? params.route.trim() || undefined
          : undefined;
      const removed = cacheMgr ? cacheMgr.resetProfiles(filter) : 0;
      return { removed };
    },

    "session.list": () => ({
      currentSessionId: host.getSession().sessionId,
      sessions: SessionTree.listSessions(host.opts.sessionsDir),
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
        hits: SessionTree.searchSessions(host.opts.sessionsDir, query, limit),
      };
    },

    "session.create": () => {
      const next = SessionTree.create(
        host.opts.sessionsDir,
        host.opts.config.cwd,
      );
      host.setSession(next);
      host.syncSessionToRuntime();
      return {
        sessionId: next.sessionId,
        headId: next.headId,
      };
    },

    "session.switch": (params) => {
      const sid =
        typeof params.sessionId === "string" ? params.sessionId.trim() : "";
      if (!sid) throw new Error("session.switch 必须提供 sessionId 参数");
      const found = SessionTree.findSession(host.opts.sessionsDir, sid);
      if (!found) {
        throw new Error(`未找到会话: ${sid}`);
      }
      const next = SessionTree.load(found.filePath);
      host.setSession(next);
      host.syncSessionToRuntime();
      return {
        sessionId: next.sessionId,
        title: next.title,
        headId: next.headId,
        nodeCount: next.getNodeCount(),
        messages: next
          .getActiveMessages(host.getCurrentSystemPrompt())
          .filter((m) => m.role !== "system"),
      };
    },

    "session.tree": () => {
      const s = host.getSession();
      return {
        sessionId: s.sessionId,
        headId: s.headId,
        ascii: s.renderTree(),
      };
    },

    "session.fork": (params) => {
      const s = host.getSession();
      const target =
        typeof params.target === "string" ? params.target.trim() : undefined;
      const label =
        typeof params.label === "string" ? params.label.trim() : undefined;
      const forked = s.fork(target, label);
      host.runtime.syncWindowTokensFromSession();
      if (target) {
        getPromptCacheManager(host.opts.client)?.invalidate("session_fork");
      }
      return {
        sessionId: s.sessionId,
        headId: s.headId,
        nodeId: forked.node?.id ?? null,
        label: forked.label ?? null,
        messages: s
          .getActiveMessages(host.getCurrentSystemPrompt())
          .filter((m) => m.role !== "system"),
      };
    },

    "session.get": (params) => {
      let target = host.getSession();
      if (
        typeof params.sessionId === "string" &&
        params.sessionId !== target.sessionId
      ) {
        const found = SessionTree.findSession(
          host.opts.sessionsDir,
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
          .getActiveMessages(host.opts.config.systemPrompt)
          .filter((m) => m.role !== "system"),
      };
    },

    "session.checkout": (params) => {
      const s = host.getSession();
      const target =
        typeof params.target === "string" ? params.target.trim() : "";
      if (!target) throw new Error("session.checkout 必须提供 target 参数");
      s.checkout(target);
      host.runtime.syncWindowTokensFromSession();
      getPromptCacheManager(host.opts.client)?.invalidate("session_checkout");
      return {
        sessionId: s.sessionId,
        headId: s.headId,
      };
    },

    "session.label": (params) => {
      const s = host.getSession();
      const label =
        typeof params.label === "string" ? params.label.trim() : "";
      if (!label) throw new Error("session.label 必须提供 label 参数");
      if (!s.headId) {
        throw new Error("当前会话尚无节点可贴标签");
      }
      s.addLabel(s.headId, label);
      return {
        sessionId: s.sessionId,
        headId: s.headId,
        label,
      };
    },

    "session.export": () => {
      const s = host.getSession();
      return {
        sessionId: s.sessionId,
        fileName: `forkagent-${s.sessionId}.md`,
        markdown: s.exportBranchMarkdown(host.getCurrentUserName()),
      };
    },

    "tools.list": () => ({ tools: host.opts.tools.definitions() }),

    "plugins.list": () => ({ plugins: host.opts.plugins.list() }),

    "snapshot.list": () => ({
      backend: host.snapshots.backend,
      headId: host.snapshots.head()?.id ?? null,
      snapshots: host.snapshots.list(),
    }),

    "snapshot.undo": (params) => {
      const steps =
        typeof params.steps === "number" && params.steps >= 1
          ? Math.floor(params.steps)
          : 1;
      return host.snapshots.undo(steps);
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
        const head = host.snapshots.head();
        if (!head) {
          return { files: [], patch: "", totalFiles: 0, truncated: false };
        }
        const live = await host.snapshots.diff(head.id, null);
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
      return host.snapshots.diff(fromId, toId);
    },

    "interaction.setInteractive": (params) => {
      const enabled = params.enabled === true;
      host.interactions.setInteractive(enabled);
      return { interactive: host.interactions.isInteractive() };
    },

    "interaction.list": () => ({
      interactive: host.interactions.isInteractive(),
      pending: host.interactions.listPending(),
    }),

    "interaction.respond": (params) => {
      const id = typeof params.id === "string" ? params.id.trim() : "";
      if (!id) throw new Error("interaction.respond 必须提供 id 参数");
      const res = host.interactions.respond(id, params as unknown as RpcInteractionResponsePayload);
      if (!res.ok) throw new Error(res.error ?? "交互回复失败");
      return { ok: true, id };
    },

    "tasks.list": () => ({
      sessionId: host.getSession().sessionId,
      tasks: getActiveTasks(),
    }),

    "subagent.list": async () => {
      const mgr = host.opts.plugins.getService<SubagentManager>("subagent");
      return {
        profiles: mgr?.listStatuses?.() ?? [],
        jobs: mgr?.listJobs?.() ?? [],
        worktrees: mgr?.listWorktrees ? await mgr.listWorktrees() : [],
      };
    },

    "bg.list": () => ({
      jobs: listBackgroundJobs(),
    }),

    "bg.stop": (params) => {
      const id = typeof params.jobId === "string" ? params.jobId.trim() : typeof params.id === "string" ? params.id.trim() : "";
      if (!id) throw new Error("bg.stop 必须提供 jobId 参数");
      return stopBackgroundJob(id);
    },

    ...createGraphRpcHandlers(host),
  };
}
