import type { ToolCall } from "../llm/types.ts";
import { defineHook, type ContextHook } from "./hooks.ts";

export type PermissionMode = "auto" | "plan" | "ask";

export type ApprovalDecision = "allow_once" | "allow_session" | "deny";

export interface PermissionRulesConfig {
  /** 允许规则列表（ask 模式下免审批自动放行），支持 `tool` 或 `tool(glob*)` */
  allow: string[];
  /** 拒绝规则列表（最高优先级，auto/ask/plan 模式下均拦截），支持 `tool` 或 `tool(glob*)` */
  deny: string[];
}

const WRITE_TOOL_NAMES = new Set(["write", "edit", "bash"]);

const normalizePathTarget = (raw: unknown): string =>
  typeof raw === "string" ? raw.trim().replace(/^\.\//, "") : "";

const TOOL_TARGET_EXTRACTORS: Record<string, (args: Record<string, unknown>) => string> = {
  bash: (a) => (typeof a.command === "string" ? a.command.trim() : ""),
  write: (a) => normalizePathTarget(a.path),
  edit: (a) => normalizePathTarget(a.path),
  read: (a) => normalizePathTarget(a.path),
};

function globMatchSimple(pattern: string, text: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(text);
}

/**
 * 解析并匹配单条声明式权限规则：
 * - `write` / `bash` -> 匹配对应工具的任意调用
 * - `bash(bun test*)` / `write(docs/*)` -> 匹配工具名 + 目标参数 glob
 */
export function matchPermissionRule(rule: string, call: ToolCall): boolean {
  const trimmed = rule.trim();
  if (!trimmed) return false;
  const m = trimmed.match(/^([a-zA-Z0-9_.-]+)(?:\((.*)\))?$/);
  if (!m) return false;
  const ruleTool = m[1]!;
  const pattern = m[2]?.trim();
  if (ruleTool !== "*" && ruleTool !== call.name) return false;
  if (!pattern || pattern === "*") return true;

  let target = call.arguments || "";
  try {
    const parsed = JSON.parse(call.arguments || "{}") as Record<string, unknown>;
    const extractor = TOOL_TARGET_EXTRACTORS[call.name];
    if (extractor) target = extractor(parsed);
  } catch {
    // 非 JSON 参数直接回退原始字符串匹配
  }
  return globMatchSimple(pattern, target);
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

export function isReadOnlyBashCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  // 禁止换行多命令、输出重定向、管道（防 | tee / | xargs rm）、后台/链式拼接（& / && / ;）、命令替换
  if (/[\r\n><`|&;]|\$\(/.test(trimmed)) return false;
  const matched = READONLY_BASH_PREFIXES.some(
    (prefix) => trimmed === prefix || trimmed.startsWith(`${prefix} `),
  );
  if (!matched) return false;
  // 拦截自带写/删副作用的参数（find -delete/-exec、git branch -d/-D/-m/-M）
  if (
    /^find(?:\s|$)/.test(trimmed) &&
    /(?:^|\s)-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)(?:\s|$)/.test(
      trimmed,
    )
  ) {
    return false;
  }
  if (
    /^git\s+branch(?:\s|$)/.test(trimmed) &&
    /(?:^|\s)(?:-[dDmMcC]|--delete|--move|--copy)(?:\s|$)/.test(trimmed)
  ) {
    return false;
  }
  return true;
}

export interface PermissionHookOptions {
  getMode: () => PermissionMode;
  askApproval?: (call: ToolCall) => Promise<ApprovalDecision>;
  getRules?: () => PermissionRulesConfig | undefined;
}

/**
 * 权限审批与只读 Plan 模式 Hook（挂载于 HookManager 的 beforeTool 生命周期）：
 * - deny 规则：最高优先级，在任何模式下命中均直接拦截
 * - auto：默认模式，不拦截正常写工具（仍受 bash-guard 高危黑名单与 deny 规则保护）
 * - plan：只读规划模式，放行 read / grep / glob 及只读 bash，硬拦截 write / edit / 写操作 bash
 * - ask：交互审批模式，命中 allow 规则或本会话已放行时自动放行，否则弹窗询问 [y/a/n]
 */
export function createPermissionHook(
  options: PermissionHookOptions,
): ContextHook & {
  resetSessionApprovals: () => void;
  getSessionApprovals: () => string[];
  getRules: () => PermissionRulesConfig;
} {
  const sessionAllowed = new Set<string>();
  const readRules = (): PermissionRulesConfig => {
    const raw = options.getRules?.();
    return {
      allow: raw?.allow ?? [],
      deny: raw?.deny ?? [],
    };
  };

  const hook = defineHook({
    name: "permission-guard",
    description: "权限模式、声明式 allow/deny 规则与只读 Plan 护栏",
    source: "builtin",
    async beforeTool({ call }) {
      const rules = readRules();
      const matchedDeny = rules.deny.find((r) => matchPermissionRule(r, call));
      if (matchedDeny) {
        return {
          block: true,
          reason: `[权限规则拒绝] 工具 "${call.name}" 命中了 forkagent.yml 的 deny 规则 "${matchedDeny}"，已拦截。`,
        };
      }

      const mode = options.getMode();
      if (mode === "auto") return;

      if (!WRITE_TOOL_NAMES.has(call.name)) {
        return;
      }

      // bash 如果是纯只读命令，在 plan / ask 模式下均可直接放行
      if (call.name === "bash") {
        try {
          const parsed = JSON.parse(call.arguments || "{}") as {
            command?: string;
          };
          if (
            typeof parsed.command === "string" &&
            isReadOnlyBashCommand(parsed.command)
          ) {
            return;
          }
        } catch {
          // 解析失败按写操作处理
        }
      }

      if (mode === "plan") {
        return {
          block: true,
          reason: `[Plan 只读模式] 当前处于只读规划模式，已拦截写操作工具 "${call.name}"。请先给出完整方案与修改计划，待用户输入 /mode auto（或 /plan 关闭只读模式）后再动手执行。`,
        };
      }

      // mode === "ask"：先检查声明式 allow 规则与本会话临时放行
      if (rules.allow.some((r) => matchPermissionRule(r, call))) {
        return;
      }
      if (sessionAllowed.has(call.name)) {
        return;
      }

      if (!options.askApproval) {
        return {
          block: true,
          reason: `[Ask 审批模式] 工具 "${call.name}" 需要用户审批，但当前无交互审批器。`,
        };
      }

      const decision = await options.askApproval(call);
      if (decision === "allow_session") {
        sessionAllowed.add(call.name);
        return;
      }
      if (decision === "allow_once") {
        return;
      }
      return {
        block: true,
        reason: `[用户已拒绝] 用户拒绝执行工具 "${call.name}"，请调整方案或向用户确认下一步。`,
      };
    },
  });

  return {
    ...hook,
    resetSessionApprovals: () => sessionAllowed.clear(),
    getSessionApprovals: () => [...sessionAllowed],
    getRules: readRules,
  };
}
