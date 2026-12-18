import { resolve } from "node:path";
import { getProjectDataDir } from "../paths.ts";
import type { Message } from "../llm/types.ts";
import { getDlpService } from "../security/service.ts";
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

/**
 * 统一脱敏入口（兼容旧签名，内部委托给 src/security/service.ts）
 */
export function redactSecrets(text: string): { text: string; count: number } {
  const res = getDlpService().redact(text, { recordAudit: false });
  return { text: res.text, count: res.totalMatches };
}

/**
 * 内置 Hook #2：工具输出敏感密钥自动脱敏（afterTool）
 * 防止 read .env 或 bash env 把真实密钥直接喂进大模型上下文；支持 reversible 模式替换为 Vault 占位符。
 */
export const secretRedactorHook: ContextHook = defineHook({
  name: "secret-redactor",
  description: "在工具输出写入上下文前自动脱敏/Vault 占位常见凭据与工作区 .env* 密钥",
  source: "builtin",
  afterTool({ call, result, cwd }) {
    const res = getDlpService().redact(result.output, {
      stage: "tool_output",
      target: call.name,
      cwd,
    });
    if (!res.changed) return;
    return {
      result: {
        ...result,
        output: res.text,
      },
    };
  },
});

const scannedMessageCache = new WeakMap<
  Message,
  { content: string; argsKey: string; version: number }
>();

/**
 * 内置 Hook #2b：LLM 出站前脱敏/拦截护栏（beforeModel）
 * 防止用户直贴密钥、@file 注入敏感文件或历史上下文携带明文凭据外发至外部 LLM 提供商。
 * 使用 WeakMap 增量游标缓存，仅扫描新增或发生变更的消息（配置热更新时自动失效）。
 */
export const llmDlpGuardHook: ContextHook = defineHook({
  name: "llm-dlp-guard",
  description: "发往外部 LLM 前执行脱敏/Vault 占位或阻断（beforeModel），防止明文密钥直出",
  source: "builtin",
  beforeModel({ messages, cwd, model }) {
    const dlp = getDlpService();
    const cfg = dlp.getConfig();
    if (!dlp.isActive() || !cfg.llmGuard) return;

    const isBlockMode = cfg.mode === "block";
    const version = dlp.getConfigVersion();
    const blockedLabels = new Set<string>();

    for (const msg of messages) {
      if (msg.role === "system") continue;
      const curContent = typeof msg.content === "string" ? msg.content : "";
      const curArgsKey =
        msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0
          ? msg.toolCalls.map((tc) => tc.arguments).join("\0")
          : "";

      const cached = scannedMessageCache.get(msg);
      if (
        !isBlockMode &&
        cached &&
        cached.version === version &&
        cached.content === curContent &&
        cached.argsKey === curArgsKey
      ) {
        continue;
      }

      if (curContent) {
        const res = dlp.redact(curContent, {
          stage: "before_model",
          target: `${model}:${msg.role}`,
          cwd,
          useVault: !isBlockMode && cfg.mode === "reversible",
          recordAudit: !isBlockMode,
        });
        if (res.totalMatches > 0) {
          if (isBlockMode) {
            for (const m of res.matches) blockedLabels.add(m.label);
            dlp.recordAudit("before_model", "blocked", res.matches, `${model}:${msg.role}`);
          } else {
            msg.content = res.text;
          }
        }
      }
      if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
        for (const tc of msg.toolCalls) {
          if (!tc.arguments) continue;
          const res = dlp.redact(tc.arguments, {
            stage: "before_model",
            target: `${model}:tool_call:${tc.name}`,
            cwd,
            useVault: !isBlockMode && cfg.mode === "reversible",
            recordAudit: !isBlockMode,
          });
          if (res.totalMatches > 0) {
            if (isBlockMode) {
              for (const m of res.matches) blockedLabels.add(m.label);
              dlp.recordAudit("before_model", "blocked", res.matches, `${model}:tool_call:${tc.name}`);
            } else {
              tc.arguments = res.text;
            }
          }
        }
      }

      if (!isBlockMode) {
        const nextArgsKey =
          msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0
            ? msg.toolCalls.map((tc) => tc.arguments).join("\0")
            : "";
        scannedMessageCache.set(msg, {
          content: typeof msg.content === "string" ? msg.content : "",
          argsKey: nextArgsKey,
          version,
        });
      }
    }

    if (isBlockMode && blockedLabels.size > 0) {
      return {
        abort: true,
        reason: `安全护栏 [llm-dlp-guard] 已阻断发往外部模型 "${model}" 的请求：检测到消息携带敏感信息 [${[...blockedLabels].join(", ")}]。可切换 /dlp mode redact 自动脱敏，或 /dlp allow 添加白名单。`,
      };
    }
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
        spillDir: getProjectDataDir(cwd, "tool-outputs"),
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

const SNAPSHOT_TRIGGER_TOOLS = new Set(["write", "batch_write", "edit", "bash"]);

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
    llmDlpGuardHook,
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
