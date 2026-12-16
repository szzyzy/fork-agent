import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { ToolCall } from "../llm/types.ts";
import { defineHook, type ContextHook } from "./hooks.ts";
import {
  analyzeProjectPath,
  compilePermissionRule,
  PermissionEngine,
  type PathAnalysis,
  type PathRelation,
  type PermissionDecisionRecord,
  type PermissionEngineStats,
  type ProjectImpactReport,
  type ProjectPathImpactItem,
} from "./permission-engine.ts";

export {
  analyzeProjectPath,
  PermissionEngine,
  type PathAnalysis,
  type PathRelation,
  type PermissionDecisionRecord,
  type PermissionEngineStats,
  type ProjectImpactReport,
  type ProjectPathImpactItem,
};

export type PermissionMode = "auto" | "plan" | "ask";

export type ApprovalDecision =
  | "allow_once"
  | "allow_session"
  | "skip"
  | "deny"
  | "abort"
  | { action: "allow_scope"; rule: string };

export type DeniedOverrideDecision =
  | "allow_once"
  | "skip"
  | "abort"
  | { action: "allow_scope"; rule: string };

export interface ApprovalPromptContext {
  kind: "ask" | "deny_rule";
  reason: string;
  matchedRule?: string;
  pathRelation?: PathRelation;
  normalizedTarget?: string;
  /** true 表示本次弹窗由单轮防越权写护栏触发 */
  guardTriggered?: boolean;
}

export interface PermissionRulesConfig {
  /** 允许规则列表（ask 模式下免审批自动放行），支持 `tool` 或 `tool(glob*)` */
  allow: string[];
  /** 拒绝规则列表（最高优先级，auto/ask/plan 模式下均拦截），支持 `tool` 或 `tool(glob*)` */
  deny: string[];
}

export type PermissionCheckAction = "allow" | "deny" | "ask";

export type PermissionCheckSource =
  | "user_override"
  | "deny_rule"
  | "plan_mode"
  | "readonly_tool"
  | "readonly_bash"
  | "allow_rule"
  | "session_allowed"
  | "auto_mode"
  | "ask_prompt";

export interface PermissionCheckResult {
  action: PermissionCheckAction;
  source: PermissionCheckSource;
  matchedRule?: string;
  /** true 表示由单轮防越权护栏覆写触发 */
  guardTriggered?: boolean;
  pathRelation?: PathRelation;
  normalizedTarget?: string;
  reason: string;
  elapsedMs: number;
}

/**
 * 将用户在人工确认弹窗中编辑的范围输入转为标准权限规则：
 * - 例如工具为 write，用户把 `xxx/xx1` 改成 `xxx` 或 `xxx/` -> 自动生成 `write(xxx/*)`
 * - 用户输入带扩展名的单文件 `xxx/a.ts` -> 生成 `write(xxx/a.ts)`
 * - 用户已输入完整规则如 `write(xxx/*)` -> 原样保留
 * - bash 工具用户输入 `bun test` -> 自动生成 `bash(bun test*)`
 */
export function buildScopedRuleFromInput(
  toolName: string,
  userInput: string,
  cwd?: string,
): string {
  const tool = toolName.trim();
  const raw = userInput.trim();
  if (!raw) return tool;
  if (/^(?:\*|[a-zA-Z0-9_.-]+)\(.*\)$/.test(raw)) return raw;

  if (tool === "bash") {
    return raw.includes("*") ? `bash(${raw})` : `bash(${raw}*)`;
  }

  const cleaned = raw.replace(/^\.\//, "");
  if (cleaned.includes("*") || cleaned.includes("?")) {
    return `${tool}(${cleaned})`;
  }
  if (cleaned.endsWith("/")) {
    return `${tool}(${cleaned}*)`;
  }
  // 检测磁盘上是否为目录，或路径末尾无扩展名（如把 xxx/xx1 改成 xxx）-> 自动按目录前缀放行 xxx/*
  if (cwd) {
    const abs = isAbsolute(cleaned) ? cleaned : resolve(cwd, cleaned);
    try {
      if (existsSync(abs) && statSync(abs).isDirectory()) {
        return `${tool}(${cleaned}/*)`;
      }
    } catch {
      // 忽略
    }
  }
  const base = cleaned.slice(cleaned.lastIndexOf("/") + 1);
  const looksLikeFileWithExt = /\.[a-zA-Z0-9]{1,10}$/.test(base) && !base.startsWith(".");
  if (!looksLikeFileWithExt) {
    return `${tool}(${cleaned}/*)`;
  }
  return `${tool}(${cleaned})`;
}

/** 构造用于 /permissions check|test 的标准 ToolCall */
export function buildSyntheticToolCall(toolName: string, rawTarget: string): ToolCall {
  const tool = toolName.trim();
  const target = rawTarget.trim();
  const builders: Record<string, () => string> = {
    bash: () => JSON.stringify({ command: target }),
    write: () => JSON.stringify({ path: target }),
    edit: () => JSON.stringify({ path: target }),
    read: () => JSON.stringify({ path: target }),
  };
  const buildArgs = builders[tool];
  return {
    id: "perm-check",
    name: tool,
    arguments: buildArgs ? buildArgs() : target,
  };
}

/** 校验声明式权限规则格式（如 `write`、`bash(bun test*)`、`write(docs/*)`） */
export function validatePermissionRule(
  rule: string,
): { ok: true; normalized: string } | { ok: false; error: string } {
  const normalized = rule.trim();
  if (!normalized) {
    return { ok: false, error: "规则不能为空，示例: bash(bun test*) 或 write(.env*)" };
  }
  const m = normalized.match(/^(\*|[a-zA-Z0-9_.-]+)(?:\((.*)\))?$/);
  if (!m) {
    return {
      ok: false,
      error: `规则格式无效 "${normalized}"，应为 <工具名> 或 <工具名>(<通配模式>)，例如 bash(bun test*)`,
    };
  }
  return { ok: true, normalized };
}

function formatYamlStringItem(val: string): string {
  const escaped = val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

/**
 * 将当前权限规则原子写入本地配置文件（如 forkagent.local.yml），
 * 仅替换/追加顶层 `permissions:` 块，保留文件中其余配置不变。
 */
export function savePermissionRulesToFile(
  filePath: string,
  rules: PermissionRulesConfig,
): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const existing = existsSync(filePath) ? readFileSync(filePath, "utf-8") : "";

  const blockLines: string[] = ["permissions:"];
  if (rules.allow.length > 0) {
    blockLines.push("  allow:");
    for (const r of rules.allow) blockLines.push(`    - ${formatYamlStringItem(r)}`);
  } else {
    blockLines.push("  allow: []");
  }
  if (rules.deny.length > 0) {
    blockLines.push("  deny:");
    for (const r of rules.deny) blockLines.push(`    - ${formatYamlStringItem(r)}`);
  } else {
    blockLines.push("  deny: []");
  }
  const newBlock = blockLines.join("\n");

  const lines = existing ? existing.split(/\r?\n/) : [];
  const startIdx = lines.findIndex((l) => /^permissions\s*:/.test(l));
  let nextText: string;
  if (startIdx >= 0) {
    let endIdx = startIdx + 1;
    while (endIdx < lines.length) {
      const line = lines[endIdx]!;
      if (line.trim() === "" || /^\s+/.test(line) || /^\s*#/.test(line)) {
        endIdx++;
        continue;
      }
      break;
    }
    const before = lines.slice(0, startIdx);
    const after = lines.slice(endIdx);
    nextText = [...before, newBlock, ...after].join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
  } else {
    const trimmed = existing.trimEnd();
    nextText = trimmed ? `${trimmed}\n\n${newBlock}\n` : `${newBlock}\n`;
  }

  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, nextText, "utf-8");
  renameSync(tmp, filePath);
}

/**
 * 解析并匹配单条声明式权限规则：
 * - `write` / `bash` -> 匹配对应工具的任意调用
 * - `bash(bun test*)` / `write(docs/*)` -> 匹配工具名 + 目标参数 glob
 */
export function matchPermissionRule(
  rule: string,
  call: ToolCall,
  cwd?: string,
): boolean {
  const compiled = compilePermissionRule(rule);
  if (!compiled) return false;
  if (compiled.tool !== "*" && compiled.tool !== call.name) return false;
  if (!compiled.regex) return true;
  const eng = new PermissionEngine({
    cwd,
    getMode: () => "auto",
    getRules: () => ({ allow: [], deny: [rule] }),
  });
  return eng.evaluate(call).action === "deny";
}

/**
 * 在 Plan 只读模式下允许的只读 bash 命令白名单前缀（且禁止出现输出重定向 > / >> 或破坏性管道）
 */
const READONLY_BASH_PREFIXES = [
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "find",
  "rg",
  "grep",
  "tree",
  "stat",
  "file",
  "which",
  "echo",
  "git status",
  "git diff",
  "git log",
  "git show",
  "git branch",
  "git rev-parse",
];

const READONLY_GIT_BRANCH_FLAGS = new Set([
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "--list",
  "--show-current",
  "--abbrev",
  "--no-abbrev",
  "--merged",
  "--no-merged",
  "--contains",
  "--no-contains",
  "--sort",
  "--format",
  "--color",
  "--no-color",
]);

function isReadOnlyGitBranchArgs(trimmed: string): boolean {
  const rest = trimmed.slice("git branch".length).trim();
  if (!rest) return true;
  const tokens = rest.split(/\s+/);
  for (const tok of tokens) {
    if (tok === "--list") return true;
    if (tok.startsWith("-")) {
      const flagName = tok.split("=")[0]!;
      if (!READONLY_GIT_BRANCH_FLAGS.has(flagName)) return false;
      continue;
    }
    // 非 --list 场景下出现位置参数（如 `git branch new-name`）会创建新分支，属写操作
    return false;
  }
  return true;
}

const READONLY_BASH_SIDE_EFFECT_GUARDS: Array<{
  match: RegExp;
  isAllowed: (trimmed: string) => boolean;
}> = [
  {
    match: /^find(?:\s|$)/,
    isAllowed: (t) =>
      !/(?:^|\s)-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)(?:\s|$)/.test(t),
  },
  {
    match: /^git\s+branch(?:\s|$)/,
    isAllowed: isReadOnlyGitBranchArgs,
  },
  {
    match: /^git\s+(?:diff|log|show)(?:\s|$)/,
    isAllowed: (t) => !/(?:^|\s)--output(?:=|\s|$)/.test(t),
  },
  {
    match: /^rg(?:\s|$)/,
    isAllowed: (t) => !/(?:^|\s)--pre(?:=|\s|$)/.test(t),
  },
  {
    match: /^tree(?:\s|$)/,
    isAllowed: (t) => !/(?:^|\s)-o(?:\s|$)/.test(t),
  },
];

export function isReadOnlyBashCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  // 禁止换行多命令、输出重定向、管道（防 | tee / | xargs rm）、后台/链式拼接（& / && / ;）、命令替换
  if (/[\r\n><`|&;]|\$\(/.test(trimmed)) return false;
  const matched = READONLY_BASH_PREFIXES.some(
    (prefix) => trimmed === prefix || trimmed.startsWith(`${prefix} `),
  );
  if (!matched) return false;
  // 表驱动拦截自带写/删/执行副作用的参数
  for (const guard of READONLY_BASH_SIDE_EFFECT_GUARDS) {
    if (guard.match.test(trimmed) && !guard.isAllowed(trimmed)) {
      return false;
    }
  }
  return true;
}

export interface PermissionHookOptions {
  cwd?: string;
  getMode: () => PermissionMode;
  askApproval?: (
    call: ToolCall,
    context?: ApprovalPromptContext,
  ) => Promise<ApprovalDecision>;
  /**
   * 当工具命中 deny 规则被拦截时的交互式人工判定回调（仅交互式 REPL 传入）：
   * - allow_once：本次同意，覆盖拦截放行一次
   * - skip：跳过此操作（拒绝该工具，让模型换路继续）
   * - abort：立即结束本轮执行，交还控制权给用户
   * 未提供时（如 Headless / 非 TTY）直接硬拦截。
   */
  onDenied?: (
    call: ToolCall,
    context: ApprovalPromptContext,
  ) => Promise<DeniedOverrideDecision>;
  getRules?: () => PermissionRulesConfig | undefined;
}

/**
 * 权限审批与只读 Plan 模式 Hook（挂载于 HookManager 的 beforeTool 生命周期，底层委托给 PermissionEngine）：
 * - deny 规则：最高优先级，在任何模式下命中均直接拦截
 * - auto：默认模式，不拦截正常写工具（仍受 bash-guard 高危黑名单与 deny 规则保护）
 * - plan：只读规划模式，放行 read / grep / glob 及只读 bash，硬拦截 write / edit / 写操作 bash
 * - ask：交互审批模式，命中 allow 规则或本会话已放行时自动放行，否则弹窗询问 [y/a/n]
 */
export function createPermissionHook(
  options: PermissionHookOptions,
): ContextHook & {
  engine: PermissionEngine;
  resetSessionApprovals: () => void;
  resetRuntimeRules: () => void;
  setTurnModeOverride: (mode: PermissionMode | null, reason?: string) => void;
  clearTurnModeOverride: () => void;
  getTurnModeOverride: () => { mode: PermissionMode; reason?: string } | null;
  getSessionApprovals: () => string[];
  getRules: () => PermissionRulesConfig;
  addRule: (kind: "allow" | "deny", rule: string) => { added: boolean; rule: string };
  removeRule: (rule: string) => { removedFrom: Array<"allow" | "deny" | "override"> };
  addOverrideRule: (rule: string) => { added: boolean; rule: string };
  getOverrideRules: () => string[];
  check: (call: ToolCall, modeOverride?: PermissionMode) => PermissionCheckResult;
  getStats: () => PermissionEngineStats;
  getRecentDecisions: (limit?: number) => PermissionDecisionRecord[];
  scanProjectImpact: (opts?: {
    tool?: string;
    modeOverride?: PermissionMode;
    maxSamples?: number;
  }) => ProjectImpactReport;
} {
  const engine = new PermissionEngine({
    cwd: options.cwd,
    getMode: options.getMode,
    getRules: options.getRules,
  });

  const hook = defineHook({
    name: "permission-guard",
    description: "权限引擎（预编译规则索引、项目路径边界分析与只读 Plan 护栏）",
    source: "builtin",
    async beforeTool({ call }) {
      const verdict = engine.evaluate(call, { recordAudit: true });
      if (verdict.action === "allow") return;
      if (verdict.action === "deny") {
        if (verdict.source === "deny_rule" && options.onDenied) {
          const override = await options.onDenied(call, {
            kind: "deny_rule",
            reason: verdict.reason,
            matchedRule: verdict.matchedRule,
            pathRelation: verdict.pathRelation,
            normalizedTarget: verdict.normalizedTarget,
          });
          if (override === "allow_once") return;
          if (typeof override === "object" && override.action === "allow_scope") {
            engine.addOverrideRule(override.rule);
            return;
          }
          if (override === "abort") {
            return {
              abort: true,
              reason: `[用户已结束] 工具 "${call.name}" 命中拦截规则 "${verdict.matchedRule ?? ""}"，用户选择结束本轮执行。`,
            };
          }
          return {
            block: true,
            reason: `[用户选择跳过] ${verdict.reason}`,
          };
        }
        return { block: true, reason: verdict.reason };
      }

      if (!options.askApproval) {
        return {
          block: true,
          reason: verdict.guardTriggered
            ? `[防越权护栏] 检测到本轮疑似方案讨论且当前无交互审批器，已拦截写操作 "${call.name}"。请先基于已读代码输出方案建议并等待用户明确下达修改指令。`
            : `[Ask 审批模式] 工具 "${call.name}" 需要用户审批，但当前无交互审批器。`,
        };
      }

      const decision = await options.askApproval(call, {
        kind: "ask",
        reason: verdict.reason,
        pathRelation: verdict.pathRelation,
        normalizedTarget: verdict.normalizedTarget,
        ...(verdict.guardTriggered ? { guardTriggered: true } : {}),
      });
      if (decision === "allow_session") {
        engine.allowForSession(call.name);
        if (verdict.guardTriggered) engine.clearTurnModeOverride();
        return;
      }
      if (decision === "allow_once") {
        return;
      }
      if (typeof decision === "object" && decision.action === "allow_scope") {
        engine.addRule("allow", decision.rule);
        return;
      }
      if (decision === "abort") {
        return {
          abort: true,
          reason: `[用户已结束] 用户在工具 "${call.name}" 审批处选择结束本轮执行。`,
        };
      }
      if (verdict.guardTriggered) {
        return {
          block: true,
          reason: `[防越权护栏 · 用户选择仅讨论] 用户暂未批准修改文件，已拦截 "${call.name}"。请勿重试写操作，请直接基于已读代码输出方案对比与建议，并在结尾询问用户是否确认按此方案执行。`,
        };
      }
      return {
        block: true,
        reason: `[用户已拒绝] 用户跳过执行工具 "${call.name}"，请调整方案或向用户确认下一步。`,
      };
    },
  });

  return {
    ...hook,
    engine,
    resetSessionApprovals: () => engine.resetSessionApprovals(),
    resetRuntimeRules: () => engine.resetRuntimeRules(),
    setTurnModeOverride: (mode, reason) => engine.setTurnModeOverride(mode, reason),
    clearTurnModeOverride: () => engine.clearTurnModeOverride(),
    getTurnModeOverride: () => engine.getTurnModeOverride(),
    getSessionApprovals: () => engine.getSessionApprovals(),
    getRules: () => engine.getRules(),
    addRule: (kind, rule) => engine.addRule(kind, rule),
    removeRule: (rule) => engine.removeRule(rule),
    addOverrideRule: (rule) => engine.addOverrideRule(rule),
    getOverrideRules: () => engine.getOverrideRules(),
    check: (call, modeOverride) =>
      engine.evaluate(call, { modeOverride, recordAudit: false }),
    getStats: () => engine.getStats(),
    getRecentDecisions: (limit) => engine.getRecentDecisions(limit),
    scanProjectImpact: (opts) => engine.scanProjectImpact(opts),
  };
}
