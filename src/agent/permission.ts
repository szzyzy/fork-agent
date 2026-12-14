import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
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

export type PermissionCheckAction = "allow" | "deny" | "ask";

export type PermissionCheckSource =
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
  reason: string;
  elapsedMs: number;
}

interface CompiledRule {
  raw: string;
  tool: string;
  /** null 表示匹配该工具的任意参数 */
  regex: RegExp | null;
}

interface CompiledRuleIndex {
  byTool: Map<string, CompiledRule[]>;
  wildcard: CompiledRule[];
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

function compileGlobRegex(pattern: string): RegExp {
  const normalized = pattern.replace(/^\.\//, "");
  // 若以 `/` 结尾（如 `docs/`），自动按目录前缀匹配该目录下全部文件
  const effective = normalized.endsWith("/") ? `${normalized}*` : normalized;
  const escaped = effective
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

function compileRule(rule: string): CompiledRule | null {
  const trimmed = rule.trim();
  if (!trimmed) return null;
  const m = trimmed.match(/^(\*|[a-zA-Z0-9_.-]+)(?:\((.*)\))?$/);
  if (!m) return null;
  const tool = m[1]!;
  const pattern = m[2]?.trim();
  const regex = !pattern || pattern === "*" ? null : compileGlobRegex(pattern);
  return { raw: trimmed, tool, regex };
}

function buildRuleIndex(rules: string[]): CompiledRuleIndex {
  const byTool = new Map<string, CompiledRule[]>();
  const wildcard: CompiledRule[] = [];
  for (const r of rules) {
    const compiled = compileRule(r);
    if (!compiled) continue;
    if (compiled.tool === "*") {
      wildcard.push(compiled);
      continue;
    }
    const bucket = byTool.get(compiled.tool);
    if (bucket) {
      bucket.push(compiled);
    } else {
      byTool.set(compiled.tool, [compiled]);
    }
  }
  return { byTool, wildcard };
}

function extractCallTarget(call: ToolCall): string {
  const raw = call.arguments || "";
  const extractor = TOOL_TARGET_EXTRACTORS[call.name];
  if (!extractor) return raw;
  try {
    const parsed = JSON.parse(raw || "{}") as Record<string, unknown>;
    return extractor(parsed);
  } catch {
    return raw;
  }
}

function findMatchedRule(
  index: CompiledRuleIndex,
  call: ToolCall,
  getTarget: () => string,
): string | null {
  const candidates = index.byTool.get(call.name);
  if (candidates) {
    for (const rule of candidates) {
      if (!rule.regex || rule.regex.test(getTarget())) return rule.raw;
    }
  }
  for (const rule of index.wildcard) {
    if (!rule.regex || rule.regex.test(getTarget())) return rule.raw;
  }
  return null;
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

  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, nextText, "utf-8");
  renameSync(tmp, filePath);
}

/**
 * 解析并匹配单条声明式权限规则：
 * - `write` / `bash` -> 匹配对应工具的任意调用
 * - `bash(bun test*)` / `write(docs/*)` -> 匹配工具名 + 目标参数 glob
 */
export function matchPermissionRule(rule: string, call: ToolCall): boolean {
  const compiled = compileRule(rule);
  if (!compiled) return false;
  if (compiled.tool !== "*" && compiled.tool !== call.name) return false;
  if (!compiled.regex) return true;
  return compiled.regex.test(extractCallTarget(call));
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
  resetRuntimeRules: () => void;
  getSessionApprovals: () => string[];
  getRules: () => PermissionRulesConfig;
  addRule: (kind: "allow" | "deny", rule: string) => { added: boolean; rule: string };
  removeRule: (rule: string) => { removedFrom: Array<"allow" | "deny"> };
  check: (call: ToolCall, modeOverride?: PermissionMode) => PermissionCheckResult;
} {
  const sessionAllowed = new Set<string>();
  const runtimeAllowAdd = new Set<string>();
  const runtimeDenyAdd = new Set<string>();
  const runtimeRemovedAllow = new Set<string>();
  const runtimeRemovedDeny = new Set<string>();
  let runtimeVersion = 0;

  // 预编译规则索引缓存：仅在配置引用/内容或运行时规则版本变化时重建，热路径零正则编译
  let cachedConfigRef: PermissionRulesConfig | undefined;
  let cachedConfigSig = "";
  let cachedVersion = -1;
  let cachedRules: PermissionRulesConfig = { allow: [], deny: [] };
  let cachedAllowIndex: CompiledRuleIndex = { byTool: new Map(), wildcard: [] };
  let cachedDenyIndex: CompiledRuleIndex = { byTool: new Map(), wildcard: [] };

  const ensureCompiled = (): {
    rules: PermissionRulesConfig;
    allowIndex: CompiledRuleIndex;
    denyIndex: CompiledRuleIndex;
  } => {
    const raw = options.getRules?.();
    const sig =
      raw === cachedConfigRef
        ? cachedConfigSig
        : `${(raw?.allow ?? []).join("\u0000")}||${(raw?.deny ?? []).join("\u0000")}`;
    if (
      raw === cachedConfigRef &&
      sig === cachedConfigSig &&
      cachedVersion === runtimeVersion
    ) {
      return {
        rules: cachedRules,
        allowIndex: cachedAllowIndex,
        denyIndex: cachedDenyIndex,
      };
    }

    const allowSet = new Set<string>();
    for (const r of raw?.allow ?? []) {
      if (!runtimeRemovedAllow.has(r)) allowSet.add(r);
    }
    for (const r of runtimeAllowAdd) allowSet.add(r);

    const denySet = new Set<string>();
    for (const r of raw?.deny ?? []) {
      if (!runtimeRemovedDeny.has(r)) denySet.add(r);
    }
    for (const r of runtimeDenyAdd) denySet.add(r);

    cachedConfigRef = raw;
    cachedConfigSig = sig;
    cachedVersion = runtimeVersion;
    cachedRules = { allow: [...allowSet], deny: [...denySet] };
    cachedAllowIndex = buildRuleIndex(cachedRules.allow);
    cachedDenyIndex = buildRuleIndex(cachedRules.deny);
    return {
      rules: cachedRules,
      allowIndex: cachedAllowIndex,
      denyIndex: cachedDenyIndex,
    };
  };

  const readRules = (): PermissionRulesConfig => {
    const { rules } = ensureCompiled();
    return { allow: [...rules.allow], deny: [...rules.deny] };
  };

  const evaluate = (
    call: ToolCall,
    modeOverride?: PermissionMode,
  ): PermissionCheckResult => {
    const t0 = performance.now();
    const done = (
      action: PermissionCheckAction,
      source: PermissionCheckSource,
      reason: string,
      matchedRule?: string,
    ): PermissionCheckResult => ({
      action,
      source,
      ...(matchedRule ? { matchedRule } : {}),
      reason,
      elapsedMs: Number((performance.now() - t0).toFixed(3)),
    });

    const { allowIndex, denyIndex } = ensureCompiled();
    let cachedTarget: string | undefined;
    const getTarget = () => {
      if (cachedTarget === undefined) cachedTarget = extractCallTarget(call);
      return cachedTarget;
    };

    const matchedDeny = findMatchedRule(denyIndex, call, getTarget);
    if (matchedDeny) {
      return done(
        "deny",
        "deny_rule",
        `[权限规则拒绝] 工具 "${call.name}" 命中了 deny 规则 "${matchedDeny}"，已拦截。`,
        matchedDeny,
      );
    }

    const mode = modeOverride ?? options.getMode();
    if (mode === "auto") {
      return done("allow", "auto_mode", `当前为 auto 模式且未命中 deny 规则，直接放行。`);
    }

    if (!WRITE_TOOL_NAMES.has(call.name)) {
      return done("allow", "readonly_tool", `工具 "${call.name}" 为只读/非写工具，直接放行。`);
    }

    if (call.name === "bash" && isReadOnlyBashCommand(getTarget())) {
      return done("allow", "readonly_bash", `只读 bash 命令，在 ${mode} 模式下直接放行。`);
    }

    if (mode === "plan") {
      return done(
        "deny",
        "plan_mode",
        `[Plan 只读模式] 当前处于只读规划模式，已拦截写操作工具 "${call.name}"。请先给出完整方案与修改计划，待用户输入 /mode auto（或 /plan 关闭只读模式）后再动手执行。`,
      );
    }

    const matchedAllow = findMatchedRule(allowIndex, call, getTarget);
    if (matchedAllow) {
      return done(
        "allow",
        "allow_rule",
        `命中 allow 规则 "${matchedAllow}"，ask 模式下免审批放行。`,
        matchedAllow,
      );
    }

    if (sessionAllowed.has(call.name)) {
      return done(
        "allow",
        "session_allowed",
        `工具 "${call.name}" 已在本会话临时放行列表中，直接放行。`,
      );
    }

    return done(
      "ask",
      "ask_prompt",
      `当前为 ask 模式且未命中 allow 规则，执行前需用户交互审批。`,
    );
  };

  const hook = defineHook({
    name: "permission-guard",
    description: "权限模式、声明式 allow/deny 规则与只读 Plan 护栏",
    source: "builtin",
    async beforeTool({ call }) {
      const verdict = evaluate(call);
      if (verdict.action === "allow") return;
      if (verdict.action === "deny") {
        return { block: true, reason: verdict.reason };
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
    resetRuntimeRules: () => {
      runtimeAllowAdd.clear();
      runtimeDenyAdd.clear();
      runtimeRemovedAllow.clear();
      runtimeRemovedDeny.clear();
      runtimeVersion++;
    },
    getSessionApprovals: () => [...sessionAllowed],
    getRules: readRules,
    addRule: (kind, rule) => {
      const normalized = rule.trim();
      const cur = ensureCompiled().rules;
      const targetList = kind === "allow" ? cur.allow : cur.deny;
      const already = targetList.includes(normalized);
      if (kind === "allow") {
        runtimeRemovedAllow.delete(normalized);
        runtimeAllowAdd.add(normalized);
      } else {
        runtimeRemovedDeny.delete(normalized);
        runtimeDenyAdd.add(normalized);
      }
      runtimeVersion++;
      return { added: !already, rule: normalized };
    },
    removeRule: (rule) => {
      const normalized = rule.trim();
      const cur = ensureCompiled().rules;
      const removedFrom: Array<"allow" | "deny"> = [];
      if (cur.allow.includes(normalized)) {
        runtimeAllowAdd.delete(normalized);
        runtimeRemovedAllow.add(normalized);
        removedFrom.push("allow");
      }
      if (cur.deny.includes(normalized)) {
        runtimeDenyAdd.delete(normalized);
        runtimeRemovedDeny.add(normalized);
        removedFrom.push("deny");
      }
      if (removedFrom.length > 0) runtimeVersion++;
      return { removedFrom };
    },
    check: evaluate,
  };
}
