import { createLogger } from "../logger.ts";
import { runAgentLoop } from "../agent/loop.ts";
import { isReadOnlyBashCommand } from "../agent/permission.ts";
import { resolveHealthyFastModel } from "../llm/health.ts";
import { estimateTokenCostUsd, formatUsd, type ModelPricing } from "../llm/pricing.ts";
import { buildSystemPrompt } from "../agent/prompt.ts";
import type { HookManager } from "../agent/hooks.ts";
import { TraceRecorder } from "../agent/trace.ts";
import type { LLMClient, Message } from "../llm/types.ts";
import { ToolRegistry, type Tool } from "../tools/types.ts";
import { runWithConcurrency } from "../agent/graph/concurrency.ts";
import { isCliCommandAvailable, runCliSubagent } from "./cli-backend.ts";
import { getSubagentStorePath, loadSubagentStore, saveSubagentStore, type SubagentStoreScope } from "./store.ts";
import type {
  SubagentConfigEntry, SubagentJobRecord, SubagentProfile,
  SubagentRunRequest, SubagentRunResult, SubagentSource, SubagentStatus,
} from "./types.ts";
import {
  cleanSubagentWorktrees, createSubagentWorktree, inspectWorktreeChanges,
  listSubagentWorktrees, removeSubagentWorktree, type WorktreeHandle,
} from "./worktree.ts";

/** 禁止注入到子代理内部的工具，天然防止子代理无限递归套娃 */
const SUBAGENT_META_TOOLS = new Set([
  "delegate_subagent",
  "parallel_subagents",
  "manage_subagent",
]);

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_NATIVE_MAX_STEPS = 10;

/**
 * 开箱即用的内置 Subagent 角色清单：
 * - 3 个原生 ForkAgent 角色（researcher / coder / reviewer）
 * - 3 个主流外部 CLI Agent 适配预设（claude / codex / gemini），本机安装后即可直接调度
 */
export const BUILTIN_SUBAGENT_PROFILES: SubagentProfile[] = [
  {
    name: "researcher",
    description: "内置只读代码库调研员（小脑快速模型，擅长搜索、阅读文件并输出结构化结论）",
    backend: "native",
    source: "builtin",
    promptProfile: "research",
    model: "fast",
    tools: [
      "read",
      "batch_read",
      "grep",
      "glob",
      "git_info",
      "code_outline",
      "find_symbol",
      "find_references",
      "bash",
    ],
    readOnly: true,
    maxSteps: 10,
    worktree: false,
    timeoutMs: 240_000,
  },
  {
    name: "coder",
    description: "内置全功能开发子代理（主模型，支持读写改文件与跑测试，适合配合 worktree 并行开发）",
    backend: "native",
    source: "builtin",
    promptProfile: "coding",
    model: "main",
    tools: [
      "read",
      "batch_read",
      "write",
      "batch_write",
      "edit",
      "grep",
      "glob",
      "git_info",
      "code_outline",
      "find_symbol",
      "find_references",
      "bash",
    ],
    maxSteps: 30,
    worktree: false,
    timeoutMs: 600_000,
  },
  {
    name: "reviewer",
    description: "内置只读代码审查专家（主模型，聚焦架构缺陷、边界条件、安全隐患与性能问题）",
    backend: "native",
    source: "builtin",
    promptProfile: "review",
    model: "main",
    tools: [
      "read",
      "batch_read",
      "grep",
      "glob",
      "git_info",
      "code_outline",
      "find_symbol",
      "find_references",
      "bash",
    ],
    readOnly: true,
    maxSteps: 8,
    worktree: false,
    timeoutMs: 240_000,
  },
  {
    name: "claude",
    description: "外部 Claude Code CLI 无头子代理（claude -p，支持 JSON 结构化输出）",
    backend: "cli",
    source: "builtin",
    command: "claude",
    args: ["-p", "{{task}}", "--output-format", "json"],
    inputMode: "arg",
    outputMode: "json",
    worktree: false,
    timeoutMs: 180_000,
  },
  {
    name: "codex",
    description: "外部 OpenAI Codex CLI 无头子代理（codex exec）",
    backend: "cli",
    source: "builtin",
    command: "codex",
    args: ["exec", "{{task}}"],
    inputMode: "arg",
    outputMode: "text",
    worktree: false,
    timeoutMs: 180_000,
  },
  {
    name: "gemini",
    description: "外部 Gemini CLI 无头子代理（gemini -p）",
    backend: "cli",
    source: "builtin",
    command: "gemini",
    args: ["-p", "{{task}}"],
    inputMode: "arg",
    outputMode: "text",
    worktree: false,
    timeoutMs: 180_000,
  },
];

export interface SubagentManagerOptions {
  cwd: string;
  client: LLMClient;
  model: string;
  fastModel: string;
  tools: ToolRegistry;
  hooks?: HookManager;
  /** 来自 forkagent.yml 的自定义/覆盖子代理配置 */
  customProfiles?: Record<string, SubagentConfigEntry>;
  /** 可选 Trace 落盘目录（传入时自动将原生子代理 Token 与成本计入日预算与 /usage 台账） */
  tracesDir?: string;
  /** 可选模型单价覆盖表 */
  pricing?: Record<string, ModelPricing>;
  /** 可选覆盖托管存储路径（主要用于测试隔离） */
  projectStorePath?: string;
  globalStorePath?: string;
}

/**
 * 统一 Subagent 调度与全生命周期管理器：
 * - 分层配置：builtin < global (~/.forkagent/subagents.yml) < project (.forkagent/subagents.yml) < forkagent.yml
 * - 运行期热增删改查 + 持久化（供 AI 自动对接外部 CLI 与用户 /subagent 命令共用）
 * - 运行时任务台账（runId / 前后台运行 / 日志查看 / AbortController 强杀中止 / 退出全量回收）
 */
export class SubagentManager {
  private readonly profiles = new Map<string, SubagentProfile>();
  private readonly projectStorePath: string;
  private readonly globalStorePath: string;
  private readonly jobs = new Map<string, SubagentJobRecord>();
  private readonly activeControllers = new Map<string, AbortController>();
  private nextRunSeq = 1;

  constructor(private readonly options: SubagentManagerOptions) {
    this.projectStorePath =
      options.projectStorePath ?? getSubagentStorePath(options.cwd, "project");
    this.globalStorePath =
      options.globalStorePath ?? getSubagentStorePath(options.cwd, "global");
    this.reloadProfiles();
  }

  /**
   * 运行期热同步主会话切换后的模型与 LLMClient（确保 /model、/fast-model、/provider use 立即作用于所有原生 Subagent）
   */
  updateRuntimeLLM(patch: {
    client?: LLMClient;
    model?: string;
    fastModel?: string;
  }): void {
    if (patch.client) this.options.client = patch.client;
    if (patch.model) this.options.model = patch.model;
    if (patch.fastModel) this.options.fastModel = patch.fastModel;
  }

  /**
   * 按优先级重新加载全部子代理配置：
   * builtin < global (~/.forkagent/subagents.yml) < project (.forkagent/subagents.yml) < forkagent.yml
   */
  reloadProfiles(): void {
    this.profiles.clear();
    for (const builtin of BUILTIN_SUBAGENT_PROFILES) {
      this.profiles.set(builtin.name, { ...builtin });
    }

    const globalEntries = loadSubagentStore(this.globalStorePath);
    for (const [name, entry] of Object.entries(globalEntries)) {
      this.mergeProfile(name, entry, "global");
    }

    const projectEntries = loadSubagentStore(this.projectStorePath);
    for (const [name, entry] of Object.entries(projectEntries)) {
      this.mergeProfile(name, entry, "project");
    }

    if (this.options.customProfiles) {
      for (const [name, entry] of Object.entries(this.options.customProfiles)) {
        this.mergeProfile(name, entry, "config");
      }
    }
  }

  private mergeProfile(
    name: string,
    entry: SubagentConfigEntry,
    source: SubagentSource,
  ): SubagentProfile {
    const existing = this.profiles.get(name);
    const inferredBackend =
      entry.backend ??
      existing?.backend ??
      (entry.command ? "cli" : "native");

    const merged: SubagentProfile = {
      ...(existing ?? {
        name,
        description:
          inferredBackend === "cli"
            ? `外部 CLI 子代理 (${entry.command ?? name})`
            : `自定义内置子代理 (${name})`,
        backend: inferredBackend,
        source,
      }),
      ...entry,
      name,
      backend: inferredBackend,
      source,
    };

    this.profiles.set(name, merged);
    return merged;
  }

  /**
   * 新增或更新子代理并持久化到项目或全局 subagents.yml（立刻热生效，无需重启）
   */
  upsertProfile(
    name: string,
    entry: SubagentConfigEntry,
    scope: SubagentStoreScope = "project",
  ): { profile: SubagentProfile; storePath: string } {
    const normalized = name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-");
    if (!normalized) {
      throw new Error("子代理名称不能为空（仅支持字母、数字、- 和 _）");
    }

    const storePath =
      scope === "global" ? this.globalStorePath : this.projectStorePath;
    const store = loadSubagentStore(storePath);
    store[normalized] = { ...(store[normalized] ?? {}), ...entry };
    saveSubagentStore(storePath, store);

    this.reloadProfiles();
    return {
      profile: this.profiles.get(normalized)!,
      storePath,
    };
  }

  /**
   * 删除托管存储中的自定义/覆盖子代理（若存在同名内置预设，则自动恢复为内置默认）
   */
  removeProfile(
    name: string,
    scope?: SubagentStoreScope,
  ): { removedFrom: string[]; restoredBuiltin: boolean } {
    const targets: string[] =
      scope === "global"
        ? [this.globalStorePath]
        : scope === "project"
          ? [this.projectStorePath]
          : [this.projectStorePath, this.globalStorePath];

    const removedFrom: string[] = [];
    for (const filePath of targets) {
      const store = loadSubagentStore(filePath);
      if (name in store) {
        delete store[name];
        saveSubagentStore(filePath, store);
        removedFrom.push(filePath);
      }
    }

    this.reloadProfiles();
    return {
      removedFrom,
      restoredBuiltin: this.profiles.has(name),
    };
  }

  /**
   * 启用或禁用指定子代理（持久化保存）
   */
  setEnabled(
    name: string,
    enabled: boolean,
    scope: SubagentStoreScope = "project",
  ): SubagentProfile {
    if (!this.profiles.has(name)) {
      throw new Error(`未知子代理 "${name}"`);
    }
    const { profile } = this.upsertProfile(
      name,
      { disabled: !enabled },
      scope,
    );
    return profile;
  }

  get(name: string): SubagentProfile | undefined {
    return this.profiles.get(name);
  }

  listStatuses(): SubagentStatus[] {
    return [...this.profiles.values()].map((profile) => {
      if (profile.disabled) {
        return {
          profile,
          available: false,
          unavailableReason: "已禁用（/subagent enable 恢复）",
        };
      }
      if (profile.backend === "native") {
        return { profile, available: true };
      }
      const ok = isCliCommandAvailable(profile.command);
      return {
        profile,
        available: ok,
        unavailableReason: ok
          ? undefined
          : `未在 PATH 中找到命令 "${profile.command ?? ""}"`,
      };
    });
  }

  /**
   * 列出所有运行中与历史子代理任务记录（按最新优先排序）
   */
  listJobs(): SubagentJobRecord[] {
    return [...this.jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  getJob(runId: string): SubagentJobRecord | undefined {
    return this.jobs.get(runId);
  }

  /**
   * 立即中止指定正在运行的子代理任务
   */
  stopJob(runId: string): boolean {
    const controller = this.activeControllers.get(runId);
    const job = this.jobs.get(runId);
    if (!controller || !job || job.status !== "running") {
      return false;
    }
    job.status = "aborted";
    controller.abort();
    return true;
  }

  /**
   * 退出或卸载插件时中止全部活跃子代理，防止残留子进程
   */
  disposeAll(): void {
    for (const [runId, controller] of this.activeControllers.entries()) {
      const job = this.jobs.get(runId);
      if (job && job.status === "running") {
        job.status = "aborted";
      }
      controller.abort();
    }
    this.activeControllers.clear();
  }

  listWorktrees() {
    return listSubagentWorktrees(this.options.cwd);
  }

  cleanWorktrees() {
    return cleanSubagentWorktrees(this.options.cwd);
  }

  /**
   * 后台异步启动子代理任务，立刻返回 runId（可用 /subagent jobs / logs / stop 管理）
   */
  startBackground(
    req: SubagentRunRequest,
    onDone?: (record: SubagentJobRecord) => void,
  ): SubagentJobRecord {
    const runId = `r${this.nextRunSeq++}`;
    const profile = this.profiles.get(req.agent);
    const record: SubagentJobRecord = {
      runId,
      agent: req.agent,
      backend: profile?.backend ?? "native",
      task: req.task,
      status: "running",
      background: true,
      startedAt: Date.now(),
    };
    this.jobs.set(runId, record);

    const controller = new AbortController();
    this.activeControllers.set(runId, controller);

    const onOuterAbort = () => controller.abort();
    if (req.signal?.aborted) {
      controller.abort();
    } else {
      req.signal?.addEventListener("abort", onOuterAbort, { once: true });
    }

    void this.executeInternal({ ...req, signal: controller.signal }, record)
      .finally(() => {
        this.activeControllers.delete(runId);
        req.signal?.removeEventListener("abort", onOuterAbort);
        onDone?.(record);
      });

    return record;
  }

  /**
   * 前台执行单个子代理任务（自动记录到 jobs 台账，支持 worktree 隔离、超时与结果汇总）
   */
  async run(req: SubagentRunRequest): Promise<SubagentRunResult> {
    const runId = `r${this.nextRunSeq++}`;
    const profile = this.profiles.get(req.agent);
    const record: SubagentJobRecord = {
      runId,
      agent: req.agent,
      backend: profile?.backend ?? "native",
      task: req.task,
      status: "running",
      background: false,
      startedAt: Date.now(),
    };
    this.jobs.set(runId, record);

    const controller = new AbortController();
    this.activeControllers.set(runId, controller);
    const onOuterAbort = () => controller.abort();
    if (req.signal?.aborted) {
      controller.abort();
    } else {
      req.signal?.addEventListener("abort", onOuterAbort, { once: true });
    }

    try {
      return await this.executeInternal(
        { ...req, signal: controller.signal },
        record,
      );
    } finally {
      this.activeControllers.delete(runId);
      req.signal?.removeEventListener("abort", onOuterAbort);
    }
  }

  private async executeInternal(
    req: SubagentRunRequest,
    record: SubagentJobRecord,
  ): Promise<SubagentRunResult> {
    const start = record.startedAt;
    const profile = this.profiles.get(req.agent);
    if (!profile) {
      const availableNames = [...this.profiles.keys()].join(", ");
      const res: SubagentRunResult = {
        agent: req.agent,
        backend: "native",
        ok: false,
        output: "",
        error: `未知子代理 "${req.agent}"。可用角色: ${availableNames}`,
        durationMs: Date.now() - start,
      };
      this.finalizeJob(record, res);
      return res;
    }

    if (profile.disabled) {
      const res: SubagentRunResult = {
        agent: profile.name,
        backend: profile.backend,
        ok: false,
        output: "",
        error: `子代理 "${profile.name}" 当前已禁用（请先 /subagent enable ${profile.name}）`,
        durationMs: Date.now() - start,
      };
      this.finalizeJob(record, res);
      return res;
    }

    if (req.signal?.aborted) {
      const res: SubagentRunResult = {
        agent: profile.name, backend: profile.backend, ok: false, output: "",
        error: `子代理 "${profile.name}" 启动前已被用户中止`, durationMs: Date.now() - start,
      };
      this.finalizeJob(record, res);
      return res;
    }

    const baseCwd = req.cwd || this.options.cwd;
    const useWorktree = req.worktree ?? Boolean(profile.worktree);
    let worktreeHandle: WorktreeHandle | null = null;

    if (useWorktree) {
      try {
        worktreeHandle = await createSubagentWorktree(baseCwd, profile.name);
      } catch (err) {
        const res: SubagentRunResult = {
          agent: profile.name,
          backend: profile.backend,
          ok: false,
          output: "",
          error: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - start,
        };
        this.finalizeJob(record, res);
        return res;
      }
    }

    const effectiveCwd = worktreeHandle?.path ?? baseCwd;
    const timeoutMs = req.timeoutMs ?? profile.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    createLogger(`subagent:${profile.name}:${record.runId}`).info("subagent_start", { runId: record.runId, agent: profile.name, backend: profile.backend, cwd: effectiveCwd, worktree: useWorktree, task: req.task.slice(0, 120) });
    const fullPrompt = req.context?.trim()
      ? `## 补充上下文\n${req.context.trim()}\n\n## 任务指令\n${req.task.trim()}`
      : req.task.trim();

    let result: SubagentRunResult;
    try {
      if (profile.backend === "cli") {
        const cliScope = `subagent:${profile.name}:${record.runId}`;
        const cliRes = await runCliSubagent({ profile, prompt: fullPrompt, cwd: effectiveCwd, timeoutMs, signal: req.signal, logScope: cliScope });
        createLogger(cliScope)[cliRes.ok ? "info" : "warn"]("cli_subagent_output", { exitCode: cliRes.exitCode, ok: cliRes.ok, outputPreview: cliRes.output.slice(0, 600), ...(cliRes.error ? { error: cliRes.error } : {}) });
        result = { agent: profile.name, backend: "cli", ok: cliRes.ok, output: cliRes.output, error: cliRes.error, durationMs: Date.now() - start };
      } else {
        result = await this.runNative(profile, fullPrompt, effectiveCwd, timeoutMs, start, req.signal, req.model, record.runId, req.onProgress);
      }
    } catch (err) {
      result = {
        agent: profile.name,
        backend: profile.backend,
        ok: false,
        output: "",
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - start,
      };
    }

    if (worktreeHandle) {
      try {
        const changes = await inspectWorktreeChanges(
          worktreeHandle.path,
          worktreeHandle.baseCommit,
        );
        const keepDirty = req.keepDirtyWorktree !== false;
        if (changes.dirty && keepDirty) {
          result.worktreePath = worktreeHandle.path;
          result.worktreeBranch = worktreeHandle.branch;
          result.worktreeKept = true;
          result.gitDiffStat = [changes.statusShort, changes.diffStat]
            .filter(Boolean)
            .join("\n");
        } else {
          await removeSubagentWorktree(worktreeHandle);
          result.worktreeKept = false;
        }
      } catch {
        // 尽力清理，不影响主结果返回
      }
    }

    this.finalizeJob(record, result);
    return result;
  }

  private finalizeJob(record: SubagentJobRecord, result: SubagentRunResult): void {
    record.endedAt = Date.now();
    record.result = result;
    if (record.status !== "aborted") record.status = result.ok ? "done" : "failed";
    createLogger(`subagent:${record.agent}:${record.runId}`)[result.ok ? "info" : "warn"]("subagent_done", { runId: record.runId, agent: result.agent, backend: result.backend, ok: result.ok, durationMs: result.durationMs, steps: result.steps, error: result.error });
  }

  /**
   * 有界并行扇出执行多个子代理任务（支持 native 与外部 CLI 混排并发，共享 runWithConcurrency 信号量）
   */
  async runParallel(
    requests: SubagentRunRequest[],
    opts?: { maxConcurrency?: number; signal?: AbortSignal },
  ): Promise<SubagentRunResult[]> {
    const limit = opts?.maxConcurrency ?? 3;
    const results = await runWithConcurrency(
      requests,
      limit,
      async (req): Promise<SubagentRunResult> => {
        try {
          return await this.run({ ...req, signal: req.signal ?? opts?.signal });
        } catch (err) {
          return {
            agent: req.agent,
            backend: this.profiles.get(req.agent)?.backend ?? "native",
            ok: false,
            output: "",
            error: err instanceof Error ? err.message : String(err),
            durationMs: 0,
          };
        }
      },
      opts?.signal,
    );
    return results.filter((r): r is SubagentRunResult => Boolean(r));
  }

  private resolveModel(spec?: string): string {
    if (!spec || spec === "main") return this.options.model;
    if (spec === "fast") {
      return resolveHealthyFastModel(
        this.options.client,
        this.options.fastModel,
        this.options.model,
      );
    }
    return spec;
  }

  private wrapReadOnlyBashTool(baseBash: Tool, agentName: string): Tool {
    return {
      readOnly: true,
      definition: baseBash.definition,
      async execute(args, ctx) {
        const command = String(args.command ?? "").trim();
        if (!isReadOnlyBashCommand(command)) {
          return {
            output: `⛔ [只读子代理拦截] 子代理 "${agentName}" 处于只读模式，禁止执行非只读 bash 命令: ${command || "(empty)"}（请改用 read/grep/glob/git status/git diff 等只读工具）`,
            isError: true,
          };
        }
        return baseBash.execute(args, ctx);
      },
    };
  }

  private buildSubagentTools(profile: SubagentProfile): ToolRegistry {
    const scoped = new ToolRegistry();
    const allowSet =
      profile.tools && profile.tools.length > 0
        ? new Set(profile.tools)
        : null;

    for (const tool of this.options.tools.list()) {
      const name = tool.definition.name;
      if (SUBAGENT_META_TOOLS.has(name)) continue;
      if (allowSet && !allowSet.has(name)) continue;
      if (profile.readOnly) {
        if (name === "bash") {
          scoped.register(this.wrapReadOnlyBashTool(tool, profile.name));
          continue;
        }
        if (!tool.readOnly) continue;
      }
      scoped.register(tool);
    }
    return scoped;
  }

  private async runNative(
    profile: SubagentProfile,
    prompt: string,
    cwd: string,
    timeoutMs: number,
    start: number,
    outerSignal?: AbortSignal,
    modelOverride?: string,
    runId?: string,
    onProgress?: SubagentRunRequest["onProgress"],
  ): Promise<SubagentRunResult> {
    const systemPrompt =
      profile.systemPrompt ||
      buildSystemPrompt({
        cwd,
        prompt: profile.promptProfile || "coding",
        extraInstructions: `你正在作为子代理 [${profile.name}] 执行一项受委托的独立子任务。请保持聚焦、严谨，完成后直接给出简洁清晰的结构化结论。`,
      });

    const messages: Message[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: prompt },
    ];

    const subTools = this.buildSubagentTools(profile);
    const model = this.resolveModel(modelOverride?.trim() || profile.model);
    const maxSteps = profile.maxSteps ?? DEFAULT_NATIVE_MAX_STEPS;

    const controller = new AbortController();
    if (outerSignal?.aborted) {
      return {
        agent: profile.name,
        backend: "native",
        model,
        ok: false,
        output: "",
        error: `内置子代理 "${profile.name}" 已被用户中止`,
        durationMs: Date.now() - start,
        steps: 0,
      };
    }
    let timedOut = false;
    let timeoutReason = `执行超时 (${timeoutMs}ms)`;
    const idleTimeoutMs = Math.min(timeoutMs, DEFAULT_TIMEOUT_MS);
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        timeoutReason = `空闲无进展超时 (${idleTimeoutMs}ms)`;
        controller.abort();
      }, idleTimeoutMs);
    };
    resetIdleTimer();
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutReason = `执行超时 (${timeoutMs}ms)`;
      controller.abort();
    }, timeoutMs);

    const onOuterAbort = () => controller.abort();
    outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

    let steps = 0;
    let currentStepText = "";
    let lastNonEmptyText = "";
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedInputTokens = 0;
    let totalTokens = 0;
    let estimatedCostUsd = 0;
    let hasUsage = false;
    let sawDoneEvent = false;
    const tracer = this.options.tracesDir
      ? new TraceRecorder("subagents", this.options.tracesDir, this.options.pricing)
      : null;
    tracer?.startTurn({
      model,
      pattern: `subagent:${profile.name}`,
      readonly: Boolean(profile.readOnly),
      toolCount: subTools.list().length,
    });

    const buildUsagePatch = () =>
      hasUsage
        ? {
            usage: {
              promptTokens,
              completionTokens,
              cachedInputTokens,
              totalTokens,
            },
            estimatedCostUsd,
          }
        : {};

    try {
      const subCacheKey = `forkagent-sub-${profile.name}-${start.toString(36)}`;
      for await (const event of runAgentLoop({
        client: this.options.client,
        model,
        messages,
        tools: subTools,
        hooks: this.options.hooks,
        cwd,
        maxSteps,
        purpose: "subagent",
        logScope: runId ? `subagent:${profile.name}:${runId}:loop` : `subagent:${profile.name}:loop`,
        promptCacheKey: subCacheKey,
        signal: controller.signal,
      })) {
        resetIdleTimer();
        tracer?.recordEvent(event);
        switch (event.type) {
          case "step_start":
            steps = event.step;
            currentStepText = "";
            onProgress?.({ runId: runId ?? "", agent: profile.name, step: steps, maxSteps, elapsedMs: Date.now() - start });
            break;
          case "tool_call_start":
            onProgress?.({ runId: runId ?? "", agent: profile.name, step: steps, maxSteps, tool: event.call.name, elapsedMs: Date.now() - start });
            break;
          case "text_delta":
            currentStepText += event.text;
            if (currentStepText.trim()) {
              lastNonEmptyText = currentStepText.trim();
            }
            break;
          case "usage": {
            hasUsage = true;
            const cachedIn = event.usage.cachedInputTokens ?? 0;
            const cacheCreateIn = event.usage.cacheCreationInputTokens ?? 0;
            promptTokens += event.usage.promptTokens;
            completionTokens += event.usage.completionTokens;
            cachedInputTokens += cachedIn;
            totalTokens += event.usage.totalTokens;
            estimatedCostUsd += estimateTokenCostUsd(
              model,
              event.usage.promptTokens,
              event.usage.completionTokens,
              this.options.pricing,
              {
                cachedInputTokens: cachedIn,
                cacheCreationInputTokens: cacheCreateIn,
              },
            );
            break;
          }
          case "done":
            sawDoneEvent = true;
            steps = event.steps;
            break;
        }
      }

      if (timedOut) {
        return {
          agent: profile.name,
          backend: "native",
          model,
          ok: false,
          output: lastNonEmptyText,
          error: `内置子代理 "${profile.name}" ${timeoutReason}`,
          durationMs: Date.now() - start,
          steps,
          ...buildUsagePatch(),
        };
      }

      if (controller.signal.aborted) {
        return {
          agent: profile.name,
          backend: "native",
          model,
          ok: false,
          output: lastNonEmptyText,
          error: `内置子代理 "${profile.name}" 已被用户中止`,
          durationMs: Date.now() - start,
          steps,
          ...buildUsagePatch(),
        };
      }

      return {
        agent: profile.name,
        backend: "native",
        model,
        ok: true,
        output: lastNonEmptyText || "(子代理已完成，无文本输出)",
        durationMs: Date.now() - start,
        steps,
        ...buildUsagePatch(),
      };
    } catch (err) {
      return {
        agent: profile.name,
        backend: "native",
        model,
        ok: false,
        output: lastNonEmptyText,
        error: timedOut
          ? `内置子代理 "${profile.name}" ${timeoutReason}`
          : err instanceof Error
            ? err.message
            : String(err),
        durationMs: Date.now() - start,
        steps,
        ...buildUsagePatch(),
      };
    } finally {
      if (!sawDoneEvent) {
        tracer?.recordEvent({
          type: "done",
          steps,
          finishReason: timedOut ? "timeout" : "aborted",
          hitMaxSteps: false,
          stopReason: "aborted",
        });
      }
      if (idleTimer) clearTimeout(idleTimer);
      clearTimeout(timer);
      outerSignal?.removeEventListener("abort", onOuterAbort);
    }
  }
}

/**
 * 将子代理结果格式化为主代理易于消费的紧凑 Markdown 块
 */
export function formatSubagentResult(res: SubagentRunResult): string {
  const statusTag = res.ok ? "✓ 成功" : "✗ 失败";
  const metaParts = [
    `backend=${res.backend}`,
    `${res.durationMs}ms`,
    ...(res.steps !== undefined ? [`steps=${res.steps}`] : []),
    ...(res.usage ? [`tokens=${res.usage.totalTokens}`] : []),
    ...(typeof res.estimatedCostUsd === "number" && res.estimatedCostUsd > 0
      ? [`cost=${formatUsd(res.estimatedCostUsd)}`]
      : []),
  ];
  const lines = [
    `### [Subagent:${res.agent}] ${statusTag} (${metaParts.join(" | ")})`,
  ];

  if (res.error) {
    lines.push(`错误: ${res.error}`);
  }
  if (res.output) {
    lines.push("", res.output);
  }
  if (res.worktreeKept && res.worktreePath && res.worktreeBranch) {
    lines.push(
      "",
      `[Worktree 隔离保留] 分支: ${res.worktreeBranch} | 目录: ${res.worktreePath}`,
      res.gitDiffStat ? `变更摘要:\n${res.gitDiffStat}` : "",
      `提示: 可用 git diff HEAD..${res.worktreeBranch} 审查，确认后执行 git merge ${res.worktreeBranch} 合并或用 /subagent clean 清理。`,
    );
  }
  return lines.filter((l) => l !== undefined).join("\n").trim();
}

/**
 * 提取用户句子中行内点名的 `@subagent`（如 "@researcher 分析架构" 或 "@reviewer @claude 双视角审代码"）
 * 仅匹配位于行首或空白后的 `@名称`（不会误伤邮箱地址 foo@bar.com），且只返回有效存在的子代理名。
 */
export function extractInlineSubagentMentions(
  input: string,
  validNames: string[],
): string[] {
  if (!input.includes("@") || validNames.length === 0) return [];
  const lowerMap = new Map(validNames.map((n) => [n.toLowerCase(), n]));
  const found: string[] = [];
  const seen = new Set<string>();
  const regex = /(?:^|\s)@([a-zA-Z0-9_-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(input)) !== null) {
    const canonical = lowerMap.get(m[1]!.toLowerCase());
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      found.push(canonical);
    }
  }
  return found;
}

/**
 * 将行内 `@subagent` 点名包装为明确的委派指令，确保主代理 100% 精准调度指定子代理并汇总结果
 */
export function formatSubagentDirectiveForTurn(
  agents: string[],
  userPrompt: string,
): string {
  if (agents.length === 0) return userPrompt;
  if (agents.length === 1) {
    return (
      `[系统路由指令] 用户已通过 @${agents[0]} 明确指定使用子代理 "${agents[0]}" 完成本任务。` +
      `请调用 delegate_subagent(agent="${agents[0]}", ...) 将任务委派给它（若涉及修改代码请开启 worktree: true），然后向用户汇报汇总结果。\n\n` +
      userPrompt
    );
  }
  const list = agents.map((a) => `"${a}"`).join(", ");
  return (
    `[系统路由指令] 用户已通过 ${agents.map((a) => `@${a}`).join(" ")} 明确指定并发使用 ${agents.length} 个子代理 (${list})。` +
    `请调用 parallel_subagents 同时派发这 ${agents.length} 个子代理（写代码任务分别开启 worktree: true），最后整合各方结果回复用户。\n\n` +
    userPrompt
  );
}
