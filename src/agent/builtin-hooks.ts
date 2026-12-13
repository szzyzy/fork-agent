import { join } from "node:path";
import { spillLargeToolOutput } from "./context.ts";
import { defineHook, HookManager, type ContextHook } from "./hooks.ts";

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
    let command = "";
    try {
      const parsed = JSON.parse(call.arguments) as { command?: string };
      command = String(parsed.command ?? "");
    } catch {
      return;
    }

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
  description: "统一截断超过 12000 字符的工具输出并把完整原文落盘到 .forkagent/tool-outputs/",
  source: "builtin",
  afterTool({ call, result, cwd }) {
    const { output, spilledPath } = spillLargeToolOutput(result.output, {
      spillDir: join(cwd, ".forkagent", "tool-outputs"),
      toolName: call.name,
    });
    if (!spilledPath) return;
    return {
      result: {
        ...result,
        output,
      },
    };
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
    secretRedactorHook,
    toolOutputSpillerHook,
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
