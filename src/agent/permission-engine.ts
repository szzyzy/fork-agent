import { existsSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ToolCall } from "../llm/types.ts";
import { getActiveExecBackend } from "../tools/exec-backend.ts";
import { resolveEnvOsSandboxMode } from "../tools/os-sandbox.ts";
import {
  parseResilientToolArguments,
  tryParseToolArgsObject,
} from "../tools/types.ts";
import {
  isReadOnlyBashCommand,
  type PermissionCheckAction,
  type PermissionCheckResult,
  type PermissionCheckSource,
  type PermissionMode,
  type PermissionRulesConfig,
} from "./permission.ts";

export type PathRelation =
  | "inside_project"
  | "outside_project"
  | "non_path";

export interface PathAnalysis {
  relation: PathRelation;
  /** 项目内时为 POSIX 风格相对路径（如 `src/index.ts`），项目外时为解析后的绝对路径 */
  normalized: string;
  isSensitive: boolean;
}

export interface PermissionDecisionRecord {
  ts: number;
  /** 独立智能体身份标识（主代理 "main" 或子代理 "subagent:<role>"），用于全链路追溯 */
  actorId?: string;
  tool: string;
  target: string;
  pathRelation: PathRelation;
  action: PermissionCheckAction;
  source: PermissionCheckSource;
  matchedRule?: string;
  elapsedMs: number;
}

export interface PermissionEngineStats {
  cwd: string;
  ruleCounts: { allow: number; deny: number; total: number };
  compileMs: number;
  decisions: {
    total: number;
    accepted: number;
    rejected: number;
    asked: number;
  };
}

export interface ProjectPathImpactItem {
  path: string;
  isDir: boolean;
  action: PermissionCheckAction;
  source: PermissionCheckSource;
  matchedRule?: string;
}

export interface ProjectImpactReport {
  cwd: string;
  tool: string;
  mode: PermissionMode;
  totalPaths: number;
  dirCount: number;
  fileCount: number;
  acceptedCount: number;
  rejectedCount: number;
  askedCount: number;
  rejectedSamples: ProjectPathImpactItem[];
  acceptedByRuleSamples: ProjectPathImpactItem[];
  askedSamples: ProjectPathImpactItem[];
  elapsedMs: number;
}

interface CompiledRule {
  raw: string;
  tool: string;
  regex: RegExp | null;
}

interface CompiledRuleIndex {
  byTool: Map<string, CompiledRule[]>;
  wildcard: CompiledRule[];
}

const READ_EQUIVALENT_TOOLS = new Set([
  "batch_read", "glob", "grep", "code_outline", "find_symbol", "find_references",
  "lsp_definition", "lsp_references", "lsp_hover", "lsp_symbols",
  "lsp_call_hierarchy", "lsp_diagnostics",
]);
const PATH_TOOL_NAMES = new Set(["write", "batch_write", "edit", "read", ...READ_EQUIVALENT_TOOLS]);
const IGNORED_SCAN_DIRS = new Set([
  "node_modules", ".git", ".forkagent", "dist", "build", "coverage", ".next", ".turbo",
]);
const SENSITIVE_PATH_REGEX =
  /(?:^|\/)(?:\.env(?:\..+)?|id_rsa|id_ed25519|.*\.pem|.*\.key|credentials\.json|secrets?\.(?:ya?ml|json))$/i;
const MAX_AUDIT_RECORDS = 50;
const MAX_IMPACT_SCAN_PATHS = 1200;

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function compileGlobRegex(pattern: string): RegExp {
  const normalized = toPosix(pattern.trim()).replace(/^\.\//, "");
  const effective = normalized.endsWith("/") ? `${normalized}*` : normalized;
  const escaped = effective
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

export function compilePermissionRule(rule: string): CompiledRule | null {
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
    const compiled = compilePermissionRule(r);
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

const EXTRA_READONLY_TOOLS = new Set([
  "read", "ask_user", "git_info", "web_fetch", "web_search", "search_tools", "inspect_ref",
  "load_skill", "read_skill", "list_skills", "memory_search", "memory_recall", "memory_stats",
  "delegate_subagent", "parallel_subagents", "run_workflow", "update_tasks",
]);
const DLP_RO_ACTIONS = new Set(["status", "test", "rules", "audit", "vault_list"]);
const JOB_RO_ACTIONS = new Set(["status", "list", "wait"]);

function isReadOnlyToolCall(call: ToolCall): boolean {
  if (READ_EQUIVALENT_TOOLS.has(call.name) || EXTRA_READONLY_TOOLS.has(call.name)) return true;
  if (call.name !== "dlp_manage" && call.name !== "bash_job") return false;
  const parsed = tryParseToolArgsObject(call.arguments);
  const action = typeof parsed?.action === "string" ? parsed.action.trim().toLowerCase() : "";
  return call.name === "dlp_manage" ? DLP_RO_ACTIONS.has(action) : JOB_RO_ACTIONS.has(action);
}

function resolveRealpathNearest(absPath: string): string {
  const tail: string[] = [];
  let cur = absPath;
  while (true) {
    try {
      if (existsSync(cur)) {
        const real = realpathSync(cur);
        return tail.length > 0 ? join(real, ...tail.reverse()) : real;
      }
    } catch {
      return absPath;
    }
    const parent = dirname(cur);
    if (parent === cur) return absPath;
    tail.push(basename(cur));
    cur = parent;
  }
}

export function analyzeProjectPath(rawPath: string, cwd: string): PathAnalysis {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { relation: "non_path", normalized: "", isSensitive: false };
  }
  const root = resolveRealpathNearest(resolve(cwd));
  const abs = resolveRealpathNearest(isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed));
  const rel = toPosix(relative(root, abs));
  const isOutside = rel === ".." || rel.startsWith("../") || isAbsolute(rel);
  const normalized = isOutside ? toPosix(abs) : rel || ".";
  return {
    relation: isOutside ? "outside_project" : "inside_project",
    normalized,
    isSensitive: SENSITIVE_PATH_REGEX.test(normalized),
  };
}

interface ExtractedTargetItem {
  raw: string;
  isPathTool: boolean;
}

function unpackMaybeJsonArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw.trim().startsWith("[")) {
    try {
      const parsed = parseResilientToolArguments(raw.trim());
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // 非合法数组字符串交由下游处理
    }
  }
  return [];
}

function extractRawTargets(call: ToolCall): ExtractedTargetItem[] {
  const argsText = call.arguments || "";
  if (call.name === "bash") {
    const parsed = tryParseToolArgsObject(argsText);
    if (!parsed) return [{ raw: argsText, isPathTool: false }];
    return [
      {
        raw: typeof parsed.command === "string" ? parsed.command.trim() : "",
        isPathTool: false,
      },
    ];
  }
  if (call.name === "batch_read" || call.name === "batch_write") {
    const parsed = tryParseToolArgsObject(argsText);
    if (!parsed) return [{ raw: argsText.trim(), isPathTool: true }];
    const items: ExtractedTargetItem[] = [];
    for (const entry of unpackMaybeJsonArray(parsed.files)) {
      if (entry && typeof entry === "object") {
        const p = (entry as Record<string, unknown>).path;
        if (typeof p === "string" && p.trim()) {
          items.push({ raw: p.trim(), isPathTool: true });
        }
      }
    }
    for (const p of unpackMaybeJsonArray(parsed.paths)) {
      if (typeof p === "string" && p.trim()) {
        items.push({ raw: p.trim(), isPathTool: true });
      }
    }
    return items.length > 0 ? items : [{ raw: "", isPathTool: true }];
  }
  if (PATH_TOOL_NAMES.has(call.name)) {
    const parsed = tryParseToolArgsObject(argsText);
    if (!parsed) return [{ raw: argsText.trim(), isPathTool: true }];
    const p =
      typeof parsed.path === "string"
        ? parsed.path
        : typeof parsed.file_path === "string"
          ? parsed.file_path
          : "";
    return [{ raw: p.trim(), isPathTool: true }];
  }
  return [{ raw: argsText, isPathTool: false }];
}

function findMatchedRule(
  index: CompiledRuleIndex,
  toolName: string,
  candidatesToTest: string[],
): string | null {
  const testList = (list: CompiledRule[] | undefined): string | null => {
    if (!list || list.length === 0) return null;
    for (const rule of list) {
      if (!rule.regex) return rule.raw;
      for (const candidate of candidatesToTest) {
        if (rule.regex.test(candidate)) return rule.raw;
      }
    }
    return null;
  };
  const direct = testList(index.byTool.get(toolName));
  if (direct) return direct;
  if (READ_EQUIVALENT_TOOLS.has(toolName)) {
    const readEquiv = testList(index.byTool.get("read"));
    if (readEquiv) return readEquiv;
  }
  return testList(index.wildcard);
}

export interface PermissionEngineOptions {
  cwd?: string;
  getMode: () => PermissionMode;
  getRules?: () => PermissionRulesConfig | undefined;
}

/**
 * 独立的权限判定与项目路径影响分析引擎（PermissionEngine）：
 * - 预编译按工具名分桶的 O(1) 规则索引（规则未变时热路径 0 次正则编译）
 * - 自动识别项目内/外路径并归一化相对路径，防止绝对路径与 `./` 绕过
 * - 记录运行时 accept/reject/ask 审计账本，并支持全项目关联路径影响扫描
 */
export class PermissionEngine {
  private readonly getModeFn: () => PermissionMode;
  private readonly getRulesFn?: () => PermissionRulesConfig | undefined;
  private readonly cwd: string;

  private readonly sessionAllowed = new Set<string>();
  private readonly runtimeAllowAdd = new Set<string>();
  private readonly runtimeDenyAdd = new Set<string>();
  private readonly runtimeRemovedAllow = new Set<string>();
  private readonly runtimeRemovedDeny = new Set<string>();
  /** 本会话人工覆盖放行规则（优先级高于 deny，用于拦截弹窗中用户把 xxx/xx1 放宽为 xxx/*） */
  private readonly runtimeOverrides = new Set<string>();
  /** 单轮防越权护栏临时模式覆写（回合结束自动清空，不污染全局 /mode） */
  private turnModeOverride: PermissionMode | null = null;
  private turnGuardReason: string | null = null;
  private runtimeVersion = 0;

  private cachedConfigRef: PermissionRulesConfig | undefined;
  private cachedConfigSig = "";
  private cachedVersion = -1;
  private cachedCompileMs = 0;
  private cachedRules: PermissionRulesConfig = { allow: [], deny: [] };
  private cachedAllowIndex: CompiledRuleIndex = { byTool: new Map(), wildcard: [] };
  private cachedDenyIndex: CompiledRuleIndex = { byTool: new Map(), wildcard: [] };
  private cachedOverrideIndex: CompiledRuleIndex = { byTool: new Map(), wildcard: [] };

  private readonly auditLog: PermissionDecisionRecord[] = [];
  private decisionCounts = { total: 0, accepted: 0, rejected: 0, asked: 0 };

  constructor(options: PermissionEngineOptions) {
    this.cwd = resolve(options.cwd ?? process.cwd());
    this.getModeFn = options.getMode;
    this.getRulesFn = options.getRules;
  }

  private ensureCompiled(): {
    rules: PermissionRulesConfig;
    allowIndex: CompiledRuleIndex;
    denyIndex: CompiledRuleIndex;
    overrideIndex: CompiledRuleIndex;
  } {
    const raw = this.getRulesFn?.();
    const sig =
      raw === this.cachedConfigRef
        ? this.cachedConfigSig
        : `${(raw?.allow ?? []).join("\u0000")}||${(raw?.deny ?? []).join("\u0000")}`;
    if (
      raw === this.cachedConfigRef &&
      sig === this.cachedConfigSig &&
      this.cachedVersion === this.runtimeVersion
    ) {
      return {
        rules: this.cachedRules,
        allowIndex: this.cachedAllowIndex,
        denyIndex: this.cachedDenyIndex,
        overrideIndex: this.cachedOverrideIndex,
      };
    }

    const t0 = performance.now();
    const allowSet = new Set<string>();
    for (const r of raw?.allow ?? []) {
      if (!this.runtimeRemovedAllow.has(r)) allowSet.add(r);
    }
    for (const r of this.runtimeAllowAdd) allowSet.add(r);

    const denySet = new Set<string>();
    for (const r of raw?.deny ?? []) {
      if (!this.runtimeRemovedDeny.has(r)) denySet.add(r);
    }
    for (const r of this.runtimeDenyAdd) denySet.add(r);

    this.cachedConfigRef = raw;
    this.cachedConfigSig = sig;
    this.cachedVersion = this.runtimeVersion;
    this.cachedRules = { allow: [...allowSet], deny: [...denySet] };
    this.cachedAllowIndex = buildRuleIndex(this.cachedRules.allow);
    this.cachedDenyIndex = buildRuleIndex(this.cachedRules.deny);
    this.cachedOverrideIndex = buildRuleIndex([...this.runtimeOverrides]);
    this.cachedCompileMs = Number((performance.now() - t0).toFixed(3));
    return {
      rules: this.cachedRules,
      allowIndex: this.cachedAllowIndex,
      denyIndex: this.cachedDenyIndex,
      overrideIndex: this.cachedOverrideIndex,
    };
  }

  getRules(): PermissionRulesConfig {
    const { rules } = this.ensureCompiled();
    return { allow: [...rules.allow], deny: [...rules.deny] };
  }

  getSessionApprovals(): string[] {
    return [...this.sessionAllowed];
  }

  allowForSession(toolName: string): void {
    this.sessionAllowed.add(toolName);
  }

  resetSessionApprovals(): void {
    this.sessionAllowed.clear();
  }

  resetRuntimeRules(): void {
    this.runtimeAllowAdd.clear();
    this.runtimeDenyAdd.clear();
    this.runtimeRemovedAllow.clear();
    this.runtimeRemovedDeny.clear();
    this.runtimeOverrides.clear();
    this.runtimeVersion++;
  }

  /** 设置单轮防越权护栏临时模式覆写（仅作用于当前回合，不改写全局 /mode） */
  setTurnModeOverride(mode: PermissionMode | null, reason?: string): void {
    this.turnModeOverride = mode;
    this.turnGuardReason = mode ? (reason?.trim() || null) : null;
  }

  /** 清除单轮防越权护栏临时模式覆写 */
  clearTurnModeOverride(): void {
    this.turnModeOverride = null;
    this.turnGuardReason = null;
  }

  getTurnModeOverride(): { mode: PermissionMode; reason?: string } | null {
    if (!this.turnModeOverride) return null;
    return {
      mode: this.turnModeOverride,
      ...(this.turnGuardReason ? { reason: this.turnGuardReason } : {}),
    };
  }

  /** 添加本会话人工覆盖放行规则（优先级高于 deny 规则，同时加入 allow 列表） */
  addOverrideRule(rule: string): { added: boolean; rule: string } {
    const normalized = rule.trim();
    const existed = this.runtimeOverrides.has(normalized);
    this.runtimeOverrides.add(normalized);
    this.runtimeRemovedAllow.delete(normalized);
    this.runtimeAllowAdd.add(normalized);
    this.runtimeVersion++;
    return { added: !existed, rule: normalized };
  }

  getOverrideRules(): string[] {
    return [...this.runtimeOverrides];
  }

  addRule(kind: "allow" | "deny", rule: string): { added: boolean; rule: string } {
    const normalized = rule.trim();
    const cur = this.ensureCompiled().rules;
    const targetList = kind === "allow" ? cur.allow : cur.deny;
    const already = targetList.includes(normalized);
    if (kind === "allow") {
      this.runtimeRemovedAllow.delete(normalized);
      this.runtimeAllowAdd.add(normalized);
    } else {
      this.runtimeRemovedDeny.delete(normalized);
      this.runtimeDenyAdd.add(normalized);
    }
    this.runtimeVersion++;
    return { added: !already, rule: normalized };
  }

  removeRule(rule: string): { removedFrom: Array<"allow" | "deny" | "override"> } {
    const normalized = rule.trim();
    const cur = this.ensureCompiled().rules;
    const removedFrom: Array<"allow" | "deny" | "override"> = [];
    if (cur.allow.includes(normalized)) {
      this.runtimeAllowAdd.delete(normalized);
      this.runtimeRemovedAllow.add(normalized);
      removedFrom.push("allow");
    }
    if (cur.deny.includes(normalized)) {
      this.runtimeDenyAdd.delete(normalized);
      this.runtimeRemovedDeny.add(normalized);
      removedFrom.push("deny");
    }
    if (this.runtimeOverrides.delete(normalized)) {
      removedFrom.push("override");
    }
    if (removedFrom.length > 0) this.runtimeVersion++;
    return { removedFrom };
  }

  getStats(): PermissionEngineStats {
    const { rules } = this.ensureCompiled();
    return {
      cwd: this.cwd,
      ruleCounts: {
        allow: rules.allow.length,
        deny: rules.deny.length,
        total: rules.allow.length + rules.deny.length,
      },
      compileMs: this.cachedCompileMs,
      decisions: { ...this.decisionCounts },
    };
  }

  getRecentDecisions(limit = 20): PermissionDecisionRecord[] {
    return this.auditLog.slice(-Math.max(1, limit)).reverse();
  }

  /**
   * 极速判定单次工具调用。
   * `recordAudit = true` 时记入运行时审计账本（真实工具执行时开启，check/report 模拟时不污染账本）。
   */
  evaluate(
    call: ToolCall,
    opts?: { modeOverride?: PermissionMode; recordAudit?: boolean; actorId?: string },
  ): PermissionCheckResult {
    const t0 = performance.now();
    const { allowIndex, denyIndex, overrideIndex } = this.ensureCompiled();
    const extractedList = extractRawTargets(call);
    const evaluatedTargets = extractedList.map((extracted) => {
      const pathInfo = extracted.isPathTool
        ? analyzeProjectPath(extracted.raw, this.cwd)
        : {
            relation: "non_path" as PathRelation,
            normalized: extracted.raw,
            isSensitive: false,
          };
      const matchTargets: string[] = [];
      if (pathInfo.normalized) matchTargets.push(pathInfo.normalized);
      if (extracted.raw && extracted.raw !== pathInfo.normalized) {
        matchTargets.push(extracted.raw.replace(/^\.\//, ""));
      }
      if (matchTargets.length === 0) matchTargets.push("");
      return { extracted, pathInfo, matchTargets };
    });

    let activeTarget = evaluatedTargets[0]!;

    const finalize = (
      action: PermissionCheckAction,
      source: PermissionCheckSource,
      reason: string,
      matchedRule?: string,
      guardTriggered?: boolean,
    ): PermissionCheckResult => {
      const elapsedMs = Number((performance.now() - t0).toFixed(3));
      const { extracted, pathInfo } = activeTarget;
      if (opts?.recordAudit) {
        this.decisionCounts.total++;
        const counterKey: Record<PermissionCheckAction, "accepted" | "rejected" | "asked"> = {
          allow: "accepted",
          deny: "rejected",
          ask: "asked",
        };
        this.decisionCounts[counterKey[action]]++;
        this.auditLog.push({
          ts: Date.now(),
          actorId: opts.actorId?.trim() || "main",
          tool: call.name,
          target: pathInfo.normalized || extracted.raw,
          pathRelation: pathInfo.relation,
          action,
          source,
          ...(matchedRule ? { matchedRule } : {}),
          elapsedMs,
        });
        if (this.auditLog.length > MAX_AUDIT_RECORDS) {
          this.auditLog.splice(0, this.auditLog.length - MAX_AUDIT_RECORDS);
        }
      }
      return {
        action,
        source,
        ...(matchedRule ? { matchedRule } : {}),
        ...(guardTriggered ? { guardTriggered: true } : {}),
        pathRelation: pathInfo.relation,
        normalizedTarget: pathInfo.normalized,
        reason,
        elapsedMs,
      };
    };

    let rescuedOverrideRule: string | null = null;
    let rescuedOverrideTarget: (typeof evaluatedTargets)[number] | null = null;
    let allTargetsOverridden = evaluatedTargets.length > 0;
    for (const item of evaluatedTargets) {
      const ov = findMatchedRule(overrideIndex, call.name, item.matchTargets);
      if (ov) {
        if (!rescuedOverrideRule) {
          rescuedOverrideRule = ov;
          rescuedOverrideTarget = item;
        }
        continue;
      }
      allTargetsOverridden = false;
      const matchedDeny = findMatchedRule(denyIndex, call.name, item.matchTargets);
      if (matchedDeny) {
        activeTarget = item;
        return finalize(
          "deny",
          "deny_rule",
          `[权限规则拒绝] 工具 "${call.name}" 的目标 "${item.pathInfo.normalized || item.extracted.raw}" 命中了 deny 规则 "${matchedDeny}"，已拦截。`,
          matchedDeny,
        );
      }
    }

    const outsideTarget = evaluatedTargets.find(
      (t) => t.pathInfo.relation === "outside_project",
    );
    if (outsideTarget) {
      activeTarget = outsideTarget;
    }

    const { extracted, pathInfo } = activeTarget;
    const readOnlyCall =
      isReadOnlyToolCall(call) ||
      (call.name === "bash" && isReadOnlyBashCommand(extracted.raw));

    // 沙箱激活时强制工作区文件边界（防写/敏感读绕过宿主机文件工具）
    const sandboxActive =
      getActiveExecBackend().name !== "local" || resolveEnvOsSandboxMode() !== "off";
    if (
      sandboxActive &&
      outsideTarget &&
      (!readOnlyCall || outsideTarget.pathInfo.isSensitive)
    ) {
      return finalize(
        "deny",
        "deny_rule",
        `[沙箱边界拒绝] 已启用执行沙箱，禁止工具 "${call.name}" 访问项目外目标 "${outsideTarget.pathInfo.normalized}"。`,
        "sandbox_boundary",
      );
    }

    const baseMode = this.getModeFn();
    const isTurnGuarded = opts?.modeOverride === undefined && this.turnModeOverride !== null;
    const mode = opts?.modeOverride ?? this.turnModeOverride ?? baseMode;

    if (
      rescuedOverrideRule &&
      rescuedOverrideTarget &&
      (mode === "auto" || readOnlyCall || (mode === "ask" && allTargetsOverridden))
    ) {
      activeTarget = rescuedOverrideTarget;
      return finalize(
        "allow",
        "user_override",
        `命中本会话人工授权范围 "${rescuedOverrideRule}"，覆盖拦截直接放行。`,
        rescuedOverrideRule,
      );
    }

    if (mode === "auto") {
      const scopeHint =
        pathInfo.relation === "outside_project" ? "（注意：目标位于项目目录之外）" : "";
      return finalize(
        "allow",
        "auto_mode",
        `当前为 auto 模式且未命中 deny 规则，直接放行${scopeHint}。`,
      );
    }

    if (readOnlyCall) {
      return finalize(
        "allow",
        call.name === "bash" ? "readonly_bash" : "readonly_tool",
        call.name === "bash"
          ? `只读 bash 命令，在 ${mode} 模式下直接放行。`
          : `工具 "${call.name}" 为只读/非写工具，直接放行。`,
      );
    }

    if (mode === "plan") {
      if (isTurnGuarded && baseMode !== "plan") {
        const detail = this.turnGuardReason ? `（${this.turnGuardReason}）` : "";
        return finalize(
          "deny",
          "plan_mode",
          `[防越权护栏] 本轮处于方案讨论/只读态${detail}，已拦截写操作工具 "${call.name}"。请勿重试写操作，请基于已读代码直接输出方案对比与建议，并在结尾询问用户是否确认执行修改。`,
          undefined,
          true,
        );
      }
      return finalize(
        "deny",
        "plan_mode",
        `[Plan 只读模式] 当前处于只读规划模式，已拦截写操作工具 "${call.name}"。请先给出完整方案与修改计划，待用户输入 /mode auto（或 /plan 关闭只读模式）后再动手执行。`,
      );
    }

    // 多目标工具（如 batch_read）要求所有目标均命中 allow 规则才在 ask 模式下免审批
    let firstAllowRule: string | null = null;
    const allAllowedByRule = evaluatedTargets.every((item) => {
      const hit = findMatchedRule(allowIndex, call.name, item.matchTargets);
      if (hit && !firstAllowRule) firstAllowRule = hit;
      return Boolean(hit);
    });
    if (allAllowedByRule && firstAllowRule) {
      return finalize(
        "allow",
        "allow_rule",
        `命中 allow 规则 "${firstAllowRule}"，ask 模式下免审批放行。`,
        firstAllowRule,
      );
    }

    if (this.sessionAllowed.has(call.name) && !isTurnGuarded) {
      return finalize(
        "allow",
        "session_allowed",
        `工具 "${call.name}" 已在本会话临时放行列表中，直接放行。`,
      );
    }

    if (isTurnGuarded && baseMode !== "ask") {
      const detail = this.turnGuardReason ? `（${this.turnGuardReason}）` : "";
      return finalize(
        "ask",
        "ask_prompt",
        `[防越权护栏] 检测到本轮疑似方案讨论${detail}，执行写操作 "${call.name}" 前需用户确认。`,
        undefined,
        true,
      );
    }

    return finalize(
      "ask",
      "ask_prompt",
      `当前为 ask 模式且未命中 allow 规则，执行前需用户交互审批。`,
    );
  }

  /**
   * 扫描当前项目所有关联路径，批量通过预编译引擎判定，
   * 汇报总路径数以及哪些是 REJECT / ACCEPT / ASK。
   */
  scanProjectImpact(opts?: {
    tool?: string;
    modeOverride?: PermissionMode;
    maxSamples?: number;
  }): ProjectImpactReport {
    const t0 = performance.now();
    const tool = (opts?.tool ?? "write").trim() || "write";
    const mode = opts?.modeOverride ?? this.getModeFn();
    const maxSamples = opts?.maxSamples ?? 15;

    const entries: Array<{ rel: string; isDir: boolean }> = [];
    const walk = (dir: string, relPrefix: string, depth: number): void => {
      if (depth > 5 || entries.length >= MAX_IMPACT_SCAN_PATHS) return;
      let items;
      try {
        items = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of items) {
        if (entries.length >= MAX_IMPACT_SCAN_PATHS) break;
        if (IGNORED_SCAN_DIRS.has(item.name) || item.name === ".DS_Store") {
          continue;
        }
        const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
        if (item.isDirectory()) {
          entries.push({ rel: `${rel}/`, isDir: true });
          walk(join(dir, item.name), rel, depth + 1);
        } else if (item.isFile()) {
          entries.push({ rel, isDir: false });
        }
      }
    };
    walk(this.cwd, "", 0);

    let dirCount = 0;
    let fileCount = 0;
    let acceptedCount = 0;
    let rejectedCount = 0;
    let askedCount = 0;
    const rejectedSamples: ProjectPathImpactItem[] = [];
    const acceptedByRuleSamples: ProjectPathImpactItem[] = [];
    const askedSamples: ProjectPathImpactItem[] = [];

    for (const entry of entries) {
      if (entry.isDir) dirCount++;
      else fileCount++;
      const verdict = this.evaluate(
        {
          id: "impact-scan",
          name: tool,
          arguments: JSON.stringify({ path: entry.rel }),
        },
        { modeOverride: mode, recordAudit: false },
      );
      const record: ProjectPathImpactItem = {
        path: entry.rel,
        isDir: entry.isDir,
        action: verdict.action,
        source: verdict.source,
        ...(verdict.matchedRule ? { matchedRule: verdict.matchedRule } : {}),
      };
      const onAction: Record<PermissionCheckAction, () => void> = {
        deny: () => {
          rejectedCount++;
          if (rejectedSamples.length < maxSamples) rejectedSamples.push(record);
        },
        allow: () => {
          acceptedCount++;
          if (verdict.matchedRule && acceptedByRuleSamples.length < maxSamples) {
            acceptedByRuleSamples.push(record);
          }
        },
        ask: () => {
          askedCount++;
          if (askedSamples.length < maxSamples) askedSamples.push(record);
        },
      };
      onAction[verdict.action]();
    }

    return {
      cwd: this.cwd,
      tool,
      mode,
      totalPaths: entries.length,
      dirCount,
      fileCount,
      acceptedCount,
      rejectedCount,
      askedCount,
      rejectedSamples,
      acceptedByRuleSamples,
      askedSamples,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
    };
  }
}
