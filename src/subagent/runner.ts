import { runAgentLoop } from "../agent/loop.ts";
import { buildSystemPrompt } from "../agent/prompt.ts";
import type { HookManager } from "../agent/hooks.ts";
import type { LLMClient, Message } from "../llm/types.ts";
import { ToolRegistry } from "../tools/types.ts";
import { isCliCommandAvailable, runCliSubagent } from "./cli-backend.ts";
import type {
  SubagentConfigEntry,
  SubagentProfile,
  SubagentRunRequest,
  SubagentRunResult,
  SubagentStatus,
} from "./types.ts";
import {
  cleanSubagentWorktrees,
  createSubagentWorktree,
  inspectWorktreeChanges,
  listSubagentWorktrees,
  removeSubagentWorktree,
  type WorktreeHandle,
} from "./worktree.ts";

/** 禁止注入到子代理内部的工具，天然防止子代理无限递归套娃 */
const SUBAGENT_META_TOOLS = new Set([
  "delegate_subagent",
  "parallel_subagents",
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
    tools: ["read", "bash"],
    maxSteps: 10,
    worktree: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    name: "coder",
    description: "内置全功能开发子代理（主模型，支持读写改文件与跑测试，适合配合 worktree 并行开发）",
    backend: "native",
    source: "builtin",
    promptProfile: "coding",
    model: "main",
    tools: ["read", "write", "edit", "bash"],
    maxSteps: 15,
    worktree: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    name: "reviewer",
    description: "内置只读代码审查专家（主模型，聚焦架构缺陷、边界条件、安全隐患与性能问题）",
    backend: "native",
    source: "builtin",
    promptProfile: "review",
    model: "main",
    tools: ["read", "bash"],
    maxSteps: 8,
    worktree: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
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
}

/**
 * 统一 Subagent 调度管理器：
 * 屏蔽 native（ForkAgent 自身循环）与 cli（外部命令行 Agent）差异，
 * 提供角色发现、可用性探测、git worktree 隔离、单任务委派与多代理并行扇出。
 */
export class SubagentManager {
  private readonly profiles = new Map<string, SubagentProfile>();

  constructor(private readonly options: SubagentManagerOptions) {
    for (const builtin of BUILTIN_SUBAGENT_PROFILES) {
      this.profiles.set(builtin.name, { ...builtin });
    }
    if (options.customProfiles) {
      for (const [name, entry] of Object.entries(options.customProfiles)) {
        this.registerOrOverride(name, entry);
      }
    }
  }

  registerOrOverride(name: string, entry: SubagentConfigEntry): SubagentProfile {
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
        source: "config" as const,
      }),
      ...entry,
      name,
      backend: inferredBackend,
      source: "config",
    };

    this.profiles.set(name, merged);
    return merged;
  }

  get(name: string): SubagentProfile | undefined {
    return this.profiles.get(name);
  }

  listStatuses(): SubagentStatus[] {
    return [...this.profiles.values()].map((profile) => {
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
   * 列出当前仓库中保留的 subagent worktree
   */
  listWorktrees() {
    return listSubagentWorktrees(this.options.cwd);
  }

  /**
   * 清理当前仓库中所有残留的 subagent worktree 及临时分支
   */
  cleanWorktrees() {
    return cleanSubagentWorktrees(this.options.cwd);
  }

  /**
   * 执行单个子代理任务（自动处理 worktree 隔离、超时与结果汇总）
   */
  async run(req: SubagentRunRequest): Promise<SubagentRunResult> {
    const start = Date.now();
    const profile = this.profiles.get(req.agent);
    if (!profile) {
      const availableNames = [...this.profiles.keys()].join(", ");
      return {
        agent: req.agent,
        backend: "native",
        ok: false,
        output: "",
        error: `未知子代理 "${req.agent}"。可用角色: ${availableNames}`,
        durationMs: Date.now() - start,
      };
    }

    const baseCwd = req.cwd || this.options.cwd;
    const useWorktree = req.worktree ?? Boolean(profile.worktree);
    let worktreeHandle: WorktreeHandle | null = null;

    if (useWorktree) {
      try {
        worktreeHandle = await createSubagentWorktree(baseCwd, profile.name);
      } catch (err) {
        return {
          agent: profile.name,
          backend: profile.backend,
          ok: false,
          output: "",
          error: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - start,
        };
      }
    }

    const effectiveCwd = worktreeHandle?.path ?? baseCwd;
    const timeoutMs = req.timeoutMs ?? profile.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const fullPrompt = req.context?.trim()
      ? `## 补充上下文\n${req.context.trim()}\n\n## 任务指令\n${req.task.trim()}`
      : req.task.trim();

    let result: SubagentRunResult;
    try {
      if (profile.backend === "cli") {
        const cliRes = await runCliSubagent({
          profile,
          prompt: fullPrompt,
          cwd: effectiveCwd,
          timeoutMs,
          signal: req.signal,
        });
        result = {
          agent: profile.name,
          backend: "cli",
          ok: cliRes.ok,
          output: cliRes.output,
          error: cliRes.error,
          durationMs: Date.now() - start,
        };
      } else {
        result = await this.runNative(
          profile,
          fullPrompt,
          effectiveCwd,
          timeoutMs,
          start,
          req.signal,
        );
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

    // 处理 worktree 变更检测与自动清理
    if (worktreeHandle) {
      try {
        const changes = await inspectWorktreeChanges(worktreeHandle.path);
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

    return result;
  }

  /**
   * 并行扇出执行多个子代理任务（支持 native 与外部 CLI 混排并发）
   */
  async runParallel(
    requests: SubagentRunRequest[],
  ): Promise<SubagentRunResult[]> {
    const settled = await Promise.allSettled(
      requests.map((req) => this.run(req)),
    );
    return settled.map((item, idx) => {
      if (item.status === "fulfilled") return item.value;
      const req = requests[idx]!;
      return {
        agent: req.agent,
        backend: this.profiles.get(req.agent)?.backend ?? "native",
        ok: false,
        output: "",
        error:
          item.reason instanceof Error
            ? item.reason.message
            : String(item.reason),
        durationMs: 0,
      };
    });
  }

  private resolveModel(spec?: string): string {
    if (!spec || spec === "main") return this.options.model;
    if (spec === "fast") return this.options.fastModel;
    return spec;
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
    const model = this.resolveModel(profile.model);
    const maxSteps = profile.maxSteps ?? DEFAULT_NATIVE_MAX_STEPS;

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const onOuterAbort = () => controller.abort();
    outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

    let steps = 0;
    let currentStepText = "";
    let lastNonEmptyText = "";

    try {
      for await (const event of runAgentLoop({
        client: this.options.client,
        model,
        messages,
        tools: subTools,
        hooks: this.options.hooks,
        cwd,
        maxSteps,
        signal: controller.signal,
      })) {
        if (event.type === "step_start") {
          steps = event.step;
          currentStepText = "";
        } else if (event.type === "text_delta") {
          currentStepText += event.text;
          if (currentStepText.trim()) {
            lastNonEmptyText = currentStepText.trim();
          }
        } else if (event.type === "done") {
          steps = event.steps;
        }
      }

      if (timedOut) {
        return {
          agent: profile.name,
          backend: "native",
          ok: false,
          output: lastNonEmptyText,
          error: `内置子代理 "${profile.name}" 执行超时 (${timeoutMs}ms)`,
          durationMs: Date.now() - start,
          steps,
        };
      }

      return {
        agent: profile.name,
        backend: "native",
        ok: true,
        output: lastNonEmptyText || "(子代理已完成，无文本输出)",
        durationMs: Date.now() - start,
        steps,
      };
    } catch (err) {
      return {
        agent: profile.name,
        backend: "native",
        ok: false,
        output: lastNonEmptyText,
        error: timedOut
          ? `内置子代理 "${profile.name}" 执行超时 (${timeoutMs}ms)`
          : err instanceof Error
            ? err.message
            : String(err),
        durationMs: Date.now() - start,
        steps,
      };
    } finally {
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
      `提示: 可用 git diff HEAD..${res.worktreeBranch} 审查，确认后合并或用 /subagent clean 清理。`,
    );
  }
  return lines.filter((l) => l !== undefined).join("\n").trim();
}
