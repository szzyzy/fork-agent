import type { ToolCall } from "../llm/types.ts";
import { defineHook, type ContextHook } from "./hooks.ts";

export type PermissionMode = "auto" | "plan" | "ask";

export type ApprovalDecision = "allow_once" | "allow_session" | "deny";

const WRITE_TOOL_NAMES = new Set(["write", "edit", "bash"]);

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
}

/**
 * 权限审批与只读 Plan 模式 Hook（挂载于 HookManager 的 beforeTool 生命周期）：
 * - auto：默认模式，不拦截正常写工具（仍受 bash-guard 高危黑名单保护）
 * - plan：只读规划模式，放行 read / grep / glob 及只读 bash，硬拦截 write / edit / 写操作 bash
 * - ask：交互审批模式，执行写工具前弹窗询问 [y] 放行一次 / [a] 本会话放行该工具 / [n] 拒绝
 */
export function createPermissionHook(
  options: PermissionHookOptions,
): ContextHook & { resetSessionApprovals: () => void } {
  const sessionAllowed = new Set<string>();

  const hook = defineHook({
    name: "permission-guard",
    description: "权限模式与只读 Plan 护栏（auto / plan / ask）",
    source: "builtin",
    async beforeTool({ call }) {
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

      // mode === "ask"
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
  };
}
