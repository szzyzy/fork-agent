import { join, resolve } from "node:path";
import { getActiveSnapshotManager } from "../snapshot/manager.ts";
import { tryParseToolArgsObject } from "../tools/types.ts";
import { spillLargeToolOutput } from "./context.ts";
import { defineHook, HookManager, type ContextHook } from "./hooks.ts";
import { outboundDlpBrokerHook } from "./outbound-dlp.ts";
import { isReadOnlyBashCommand } from "./permission.ts";

/** 常见高危破坏性 Shell 命令模式 */
const DANGEROUS_BASH_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  {
    pattern: /(^|[;&|]\s*)rm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\s+(\/|~|\$HOME)(\s|$)/,
    label: "禁止删除根目录或用户主目录 (rm -rf / 或 ~)",
  },
  {
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    label: "检测到 Fork 炸弹",
  },
  {
    pattern: /(^|[;&|]\s*)(mkfs(\.[a-z0-9]+)?|dd\s+if=.*of=\/dev\/)/,
    label: "禁止直接格式化或覆写块设备",
  },
  {
    pattern: /(^|[;&|]\s*)git\s+push\s+.*(--force|-f)(\s|$)/,
    label: "默认拦截 git push --force，防止覆盖远端历史",
  },
  {
    pattern: /(^|[;&|]\s*)git\s+reset\s+--hard(\s|$)/,
    label: "默认拦截 git reset --hard，防止不可逆丢弃未提交改动（请优先使用 /undo）",
  },
  {
    pattern: /(^|[;&|]\s*)chmod\s+-R\s+777\s+(\/|~|\$HOME)(\s|$)/,
    label: "禁止对系统或主目录递归开放 777 权限",
  },
  {
    pattern: /\b(curl|wget)\b[^|;\n]*\|\s*(sudo\s+)?(sh|bash|zsh)\b/,
    label: "默认拦截 curl/wget 管道直接执行远程脚本，请先下载审阅内容",
  },
];

/**
 * 内置 Hook #1：高危 Bash 命令安全护栏（beforeTool）
 */
export const bashGuardHook: ContextHook = defineHook({
  name: "bash-guard",
  description: "拦截 rm -rf /、mkfs、fork 炸弹、git push --force 等高危命令",
  source: "builtin",
  beforeTool({ call }) {
    if (call.name !== "bash") return;
    const parsed = tryParseToolArgsObject(call.arguments);
    if (!parsed) return;
    const command = String(parsed.command ?? "");

    for (const rule of DANGEROUS_BASH_PATTERNS) {
      if (rule.pattern.test(command)) {
        return {
          block: true,
          reason: `安全护栏 [bash-guard] 已拦截该命令：${rule.label}。请改用更安全的替代命令或向用户确认。`,
        };
      }
    }
  },
});

/** 常见 API Key / Token 脱敏规则 */
const SECRET_PATTERNS: Array<{ regex: RegExp; replacement: string }> = [
  // OpenAI / DeepSeek / Anthropic 风格 sk-xxx
  {
    regex: /\bsk-[a-zA-Z0-9_-]{20,}\b/g,
    replacement: "[REDACTED:SK_KEY]",
  },
  // GitHub PAT
  {
    regex: /\b(ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{20,}\b/g,
    replacement: "[REDACTED:GITHUB_TOKEN]",
  },
  // AWS Access Key ID
  {
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED:AWS_KEY]",
  },
  // Google API Key
  {
    regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    replacement: "[REDACTED:GOOGLE_API_KEY]",
  },
  // Authorization Bearer Token / JWT
  {
    regex: /(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/g,
    replacement: "$1[REDACTED:BEARER_TOKEN]",
  },
  // PEM 私钥块
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED:PRIVATE_KEY]",
  },
  // .env 常见密钥赋值（保留变量名，隐藏值）
  {
    regex: /^((?:[A-Z0-9_]*?(?:API_KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*)\s*=\s*)(['"]?)([^\s'"#]{8,})\2/gm,
    replacement: "$1$2[REDACTED]$2",
  },
];

export function redactSecrets(text: string): { text: string; count: number } {
  let out = text;
  let count = 0;
  for (const { regex, replacement } of SECRET_PATTERNS) {
    regex.lastIndex = 0;
    const matches = out.match(regex);
    if (matches) {
      count += matches.length;
      out = out.replace(regex, replacement);
    }
  }
  return { text: out, count };
}

/**
 * 内置 Hook #2：工具输出敏感密钥自动脱敏（afterTool）
 * 防止 read .env 或 bash env 把真实密钥直接喂进大模型上下文。
 */
export const secretRedactorHook: ContextHook = defineHook({
  name: "secret-redactor",
  description: "在工具输出写入上下文前自动脱敏 sk-/ghp_/AKIA/.env 等敏感密钥",
  source: "builtin",
  afterTool({ result }) {
    const { text, count } = redactSecrets(result.output);
    if (count === 0) return;
    return {
      result: {
        ...result,
        output: text,
      },
    };
  },
});

/**
 * 内置 Hook #3：统一超大工具输出落盘截断（afterTool）
 * 统一保护所有工具（内置工具 + 未来 Stage 5 的 MCP 外部工具），防止单次返回撑爆上下文窗口。
 */
export const toolOutputSpillerHook: ContextHook = defineHook({
  name: "tool-output-spiller",
  description: "入口噪声节流（去 ANSI/折叠重复行）并截断超过 12000 字符的工具输出落盘到 .forkagent/tool-outputs/",
  source: "builtin",
  afterTool({ call, result, cwd }) {
    const { output, spilledPath, savedChars } = spillLargeToolOutput(
      result.output,
      {
        spillDir: join(cwd, ".forkagent", "tool-outputs"),
        toolName: call.name,
      },
    );
    if (!spilledPath && !savedChars) return;
    return {
      result: {
        ...result,
        output,
      },
    };
  },
});

const SNAPSHOT_TRIGGER_TOOLS = new Set(["write", "edit", "bash"]);

function extractSnapshotLabel(toolName: string, rawArgs: string): string | undefined {
  const parsed = tryParseToolArgsObject(rawArgs);
  if (parsed) {
    if (typeof parsed.path === "string" && parsed.path.trim()) {
      return `${toolName} ${parsed.path.trim()}`;
    }
    if (typeof parsed.command === "string" && parsed.command.trim()) {
      return `bash: ${parsed.command.trim().slice(0, 48)}`;
    }
  }
  return toolName;
}

function shouldTriggerWorkspaceSnapshot(
  toolName: string,
  rawArgs: string,
  hookCwd: string,
  managerCwd: string,
): boolean {
  if (!SNAPSHOT_TRIGGER_TOOLS.has(toolName)) return false;
  // 隔离 git worktree 子代理在独立目录运行，不应触发主工作区快照扫描
  if (resolve(hookCwd) !== resolve(managerCwd)) return false;
  if (toolName === "bash") {
    const parsed = tryParseToolArgsObject(rawArgs);
    if (
      parsed &&
      typeof parsed.command === "string" &&
      isReadOnlyBashCommand(parsed.command)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 内置 Hook #4：工作区自动快照安全网（beforeTool 基线 + afterTool 惰性捕获，支持 /undo /diff /restore）
 */
export const workspaceSnapshotHook: ContextHook = defineHook({
  name: "workspace-snapshot",
  description: "在 write/edit/bash 修改文件前后自动记录轻量快照（支持 /undo 一键回滚与 /diff 审阅）",
  source: "builtin",
  async beforeTool({ call, cwd }) {
    const mgr = getActiveSnapshotManager();
    if (!mgr || mgr.disabled) return;
    if (!shouldTriggerWorkspaceSnapshot(call.name, call.arguments, cwd, mgr.cwd)) {
      return;
    }
    if (!mgr.head()) {
      await mgr.captureIfChanged({
        tool: "baseline",
        step: 0,
        label: "首次修改前基线",
      });
    }
  },
  async afterTool({ call, result, step, cwd }) {
    if (result.isError) return;
    const mgr = getActiveSnapshotManager();
    if (!mgr || mgr.disabled) return;
    if (!shouldTriggerWorkspaceSnapshot(call.name, call.arguments, cwd, mgr.cwd)) {
      return;
    }
    await mgr.captureIfChanged({
      tool: call.name,
      step,
      label: extractSnapshotLabel(call.name, call.arguments),
    });
  },
});

/**
 * 创建默认内置上下文 Hook 管道（支持按名称禁用）
 */
export function createDefaultHookManager(options?: {
  disabled?: string[];
  customHooks?: ContextHook[];
}): HookManager {
  const disabledSet = new Set(
    (options?.disabled ?? []).map((n) => n.trim().toLowerCase()),
  );
  const manager = new HookManager();

  const allHooks: ContextHook[] = [
    bashGuardHook,
    outboundDlpBrokerHook,
    secretRedactorHook,
    toolOutputSpillerHook,
    workspaceSnapshotHook,
    ...(options?.customHooks ?? []),
  ];

  for (const hook of allHooks) {
    manager.use({
      ...hook,
      enabled: !disabledSet.has(hook.name.toLowerCase()),
    });
  }

  return manager;
}
