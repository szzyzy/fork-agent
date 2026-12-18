/**
 * Stage 6: Subagent 多代理协作核心类型定义（零第三方依赖）
 *
 * 统一抽象两种子代理后端：
 *   - native：基于 ForkAgent 自身 runAgentLoop + 独立消息上下文 + 工具白名单
 *   - cli：通过 Bun.spawn 接入外部 CLI Agent（如 claude / codex / gemini / aider / 自定义脚本）
 * 两种后端共享同一套角色注册表、git worktree 隔离与并发编排协议。
 */

export type SubagentBackendKind = "native" | "cli";
export type SubagentSource = "builtin" | "global" | "project" | "config";

export interface SubagentProfile {
  /** 角色唯一标识（如 researcher / coder / reviewer / claude / codex / gemini） */
  name: string;
  /** 角色职责简介（会动态注入主代理 delegate_subagent 工具描述） */
  description: string;
  /** 后端类型：native（内置引擎）或 cli（外部命令行 Agent） */
  backend: SubagentBackendKind;
  /** 来源：builtin（开箱预设）/ global（~/.forkagent/subagents.yml）/ project（.forkagent/subagents.yml）/ config（forkagent.yml） */
  source: SubagentSource;
  /** 是否已禁用（禁用后不可被调用，但仍保留在列表中可随时 enable） */
  disabled?: boolean;

  // ── Native 后端配置 ──
  /** 复用的 prompts/<name>.md 预设名（如 research / coding / review） */
  promptProfile?: string;
  /** 自定义内联 System Prompt（优先级高于 promptProfile） */
  systemPrompt?: string;
  /** 模型名：支持 "fast"（自动映射小脑 fastModel）、"main"（主模型）或具体模型 ID */
  model?: string;
  /** 允许子代理使用的工具白名单；未指定时默认继承基础工具（自动剔除 subagent 工具防递归） */
  tools?: string[];
  /** 是否强制只读隔离（为 true 时自动剔除写工具并拦截非只读 bash 命令，researcher / reviewer 默认开启） */
  readOnly?: boolean;
  /** 最大工具循环步数（默认 10） */
  maxSteps?: number;

  // ── CLI 后端配置 ──
  /** 外部可执行命令（如 claude / codex / gemini / bun） */
  command?: string;
  /** 命令参数模板，支持 {{task}} / {{prompt}} / {{cwd}} 占位符 */
  args?: string[];
  /** 任务文本传递方式：arg（通过 args 模板替换）或 stdin（写入子进程标准输入） */
  inputMode?: "arg" | "stdin";
  /** 输出解析方式：text（纯文本 stdout）或 json（自动提取 result/content/text 字段） */
  outputMode?: "text" | "json";
  /** 传给外部 CLI 的额外环境变量（支持 ${ENV_VAR} 展开） */
  env?: Record<string, string>;

  // ── 通用配置 ──
  /** 是否默认启用 git worktree 独立分支隔离（适合并行写代码的子代理） */
  worktree?: boolean;
  /** 执行超时时间（毫秒，默认 120_000） */
  timeoutMs?: number;
}

/** 用户在 forkagent.yml 中编写的单个子代理配置（字段均为可选，可覆盖内置角色） */
export type SubagentConfigEntry = Partial<Omit<SubagentProfile, "name" | "source">>;

export interface SubagentRunRequest {
  /** 目标子代理名称 */
  agent: string;
  /** 具体任务指令 */
  task: string;
  /** 可选补充上下文（由主代理提炼后传入，避免子代理从零摸索） */
  context?: string;
  /** 可选覆盖工作目录（默认继承主代理 cwd） */
  cwd?: string;
  /** 可选覆盖本次子代理使用的模型（支持 "main" / "fast" 或具体 "<provider>/<model>"，由主代理创建子任务时按需指定；未传则回退角色默认） */
  model?: string;
  /** 是否强制开启/关闭 git worktree 隔离（覆盖角色默认值） */
  worktree?: boolean;
  /** 是否在执行后保留有改动的 worktree（默认 true，无改动则始终自动清理） */
  keepDirtyWorktree?: boolean;
  /** 可选覆盖超时（毫秒） */
  timeoutMs?: number;
  /** 外部中止信号 */
  signal?: AbortSignal;
  /** 可选实时进度回调（供 parallel_subagents 终端进度条展示） */
  onProgress?: (info: {
    runId: string;
    agent: string;
    step: number;
    maxSteps: number;
    tool?: string;
    elapsedMs: number;
  }) => void;
}

export interface SubagentRunResult {
  agent: string;
  backend: SubagentBackendKind;
  /** 本次实际执行所用的模型 ID（仅原生子代理） */
  model?: string;
  ok: boolean;
  output: string;
  error?: string;
  durationMs: number;
  steps?: number;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    cachedInputTokens: number;
    totalTokens: number;
  };
  estimatedCostUsd?: number;
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeKept?: boolean;
  gitDiffStat?: string;
}

export interface SubagentStatus {
  profile: SubagentProfile;
  available: boolean;
  unavailableReason?: string;
}

export type SubagentJobStatus = "running" | "done" | "failed" | "aborted";

export interface SubagentJobRecord {
  runId: string;
  agent: string;
  backend: SubagentBackendKind;
  task: string;
  status: SubagentJobStatus;
  background: boolean;
  startedAt: number;
  endedAt?: number;
  result?: SubagentRunResult;
}

/**
 * 将字符串中的 `${ENV_VAR}` 占位符展开为对应环境变量值（未定义时保留空串）
 */
export function expandEnvTemplate(value: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key: string) => {
    return process.env[key] ?? "";
  });
}

export function expandEnvMap(
  record?: Record<string, string>,
): Record<string, string> {
  if (!record) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    out[k] = expandEnvTemplate(v);
  }
  return out;
}
