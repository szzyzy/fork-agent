/**
 * 统一脱敏与防外泄服务门面（DlpService）
 *
 * 集中管理：
 * - 运行时配置与预编译规则/白名单缓存（配置变更时原子失效，热路径零重复编译）
 * - 多会话隔离的可逆保险库（Map<sessionId, ReversibleVault>）
 * - 审计环形缓冲区 + 可选 JSONL 审计日志落盘（2MB 自动轮转）
 * - 配置写回 `forkagent.yml`（`/dlp save` / `dlp_manage save`）
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import {
  BUILTIN_DLP_RULES,
  clearWorkspaceSecretCache,
  compileAllowlistMatchers,
  compileCustomRule,
  isSafeRegexPattern,
  loadWorkspaceSecretFingerprints,
  redactTextWithOptions,
  type WorkspaceSecretEntry,
} from "./redactor.ts";
import {
  DEFAULT_DLP_CONFIG,
  type DlpAuditAction,
  type DlpAuditEntry,
  type DlpAuditStage,
  type DlpConfig,
  type DlpCustomRuleConfig,
  type DlpMode,
  type DlpRule,
  type DlpRuleSummary,
  type DlpStats,
  type RedactionResult,
  type VaultMaskedEntry,
} from "./types.ts";
import { ReversibleVault } from "./vault.ts";

const MAX_AUDIT_ENTRIES = 100;
const MAX_AUDIT_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_VAULT_SESSION = "default";

function formatYamlScalar(val: string): string {
  return JSON.stringify(val);
}

/**
 * 将当前 DlpConfig 安全写回目标 YAML 文件的 `security:` -> `dlp:` 区块（保留其他注释与配置段）
 */
export function saveDlpConfigToYaml(filePath: string, config: DlpConfig): void {
  const lines: string[] = [
    "security:",
    "  dlp:",
    `    enabled: ${config.enabled}`,
    `    mode: ${config.mode}`,
    `    pii: ${config.pii}`,
    `    scan_env_files: ${config.scanEnvFiles}`,
    `    llm_guard: ${config.llmGuard}`,
    `    persist_guard: ${config.persistGuard}`,
    `    outbound_block: ${config.outboundBlock}`,
    `    entropy_detection: ${config.entropyDetection}`,
  ];
  if (config.auditFile) {
    lines.push(`    audit_file: ${formatYamlScalar(config.auditFile)}`);
  }
  if (config.allowlist.length > 0) {
    lines.push("    allowlist:");
    for (const item of config.allowlist) {
      lines.push(`      - ${formatYamlScalar(item)}`);
    }
  } else {
    lines.push("    allowlist: []");
  }
  if (config.disabledRuleIds.length > 0) {
    lines.push("    disabled_rules:");
    for (const id of config.disabledRuleIds) {
      lines.push(`      - ${formatYamlScalar(id)}`);
    }
  } else {
    lines.push("    disabled_rules: []");
  }
  if (config.customRules.length > 0) {
    lines.push("    custom_rules:");
    for (const r of config.customRules) {
      lines.push(`      - id: ${formatYamlScalar(r.id)}`);
      lines.push(`        label: ${formatYamlScalar(r.label || r.id)}`);
      lines.push(`        pattern: ${formatYamlScalar(r.pattern)}`);
      if (r.replacement) {
        lines.push(`        replacement: ${formatYamlScalar(r.replacement)}`);
      }
      if (r.enabled === false) {
        lines.push("        enabled: false");
      }
    }
  }
  const block = `${lines.join("\n")}\n`;

  mkdirSync(dirname(filePath), { recursive: true });
  if (!existsSync(filePath)) {
    writeFileSync(filePath, block, "utf-8");
    return;
  }

  const raw = readFileSync(filePath, "utf-8");
  const fileLines = raw.split(/\r?\n/);
  const secStart = fileLines.findIndex((l) => /^security\s*:\s*(?:#.*)?$/.test(l));
  if (secStart === -1) {
    const sep = raw.endsWith("\n") ? "\n" : "\n\n";
    writeFileSync(filePath, `${raw}${sep}${block}`, "utf-8");
    return;
  }

  let secEnd = fileLines.length;
  for (let i = secStart + 1; i < fileLines.length; i++) {
    const line = fileLines[i]!;
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      secEnd = i;
      break;
    }
  }

  const before = fileLines.slice(0, secStart).join("\n");
  const after = fileLines.slice(secEnd).join("\n");
  const parts = [before.trimEnd(), block.trimEnd(), after.trimStart()].filter(Boolean);
  writeFileSync(filePath, `${parts.join("\n\n")}\n`, "utf-8");
}

export class DlpService {
  private config: DlpConfig;
  private cwd: string;
  private configVersion = 1;
  private cachedActiveRules: DlpRule[] | null = null;
  private cachedAllowMatchers: Array<(val: string) => boolean> | null = null;
  private readonly vaults = new Map<string, ReversibleVault>();
  private readonly auditRing: DlpAuditEntry[] = [];
  private totalHits = 0;
  private readonly byStage: Record<string, number> = {};
  private readonly byAction: Record<string, number> = {};
  private readonly byRule: Record<string, number> = {};

  constructor(config?: Partial<DlpConfig>, cwd = process.cwd()) {
    this.config = {
      ...DEFAULT_DLP_CONFIG,
      ...(config ?? {}),
      customRules: [...(config?.customRules ?? DEFAULT_DLP_CONFIG.customRules)],
      allowlist: [...(config?.allowlist ?? DEFAULT_DLP_CONFIG.allowlist)],
      disabledRuleIds: [...(config?.disabledRuleIds ?? DEFAULT_DLP_CONFIG.disabledRuleIds)],
    };
    this.cwd = cwd;
  }

  private invalidateCache(): void {
    this.configVersion++;
    this.cachedActiveRules = null;
    this.cachedAllowMatchers = null;
  }

  getConfigVersion(): number {
    return this.configVersion;
  }

  private getOrCreateVault(sessionId = DEFAULT_VAULT_SESSION): ReversibleVault {
    const key = sessionId.trim() || DEFAULT_VAULT_SESSION;
    let v = this.vaults.get(key);
    if (!v) {
      v = new ReversibleVault();
      this.vaults.set(key, v);
    }
    return v;
  }

  configure(config: Partial<DlpConfig>, cwd?: string): void {
    this.config = {
      ...this.config,
      ...config,
      customRules: config.customRules ? [...config.customRules] : this.config.customRules,
      allowlist: config.allowlist ? [...config.allowlist] : this.config.allowlist,
      disabledRuleIds: config.disabledRuleIds
        ? [...config.disabledRuleIds]
        : this.config.disabledRuleIds,
    };
    if (cwd) this.cwd = cwd;
    this.invalidateCache();
  }

  reset(cwd = process.cwd()): void {
    this.config = {
      ...DEFAULT_DLP_CONFIG,
      customRules: [],
      allowlist: [],
      disabledRuleIds: [],
    };
    this.cwd = cwd;
    this.vaults.clear();
    this.auditRing.length = 0;
    this.totalHits = 0;
    for (const k of Object.keys(this.byStage)) delete this.byStage[k];
    for (const k of Object.keys(this.byAction)) delete this.byAction[k];
    for (const k of Object.keys(this.byRule)) delete this.byRule[k];
    clearWorkspaceSecretCache();
    this.invalidateCache();
  }

  getConfig(): DlpConfig {
    return {
      ...this.config,
      customRules: [...this.config.customRules],
      allowlist: [...this.config.allowlist],
      disabledRuleIds: [...this.config.disabledRuleIds],
    };
  }

  getCwd(): string {
    return this.cwd;
  }

  setMode(mode: DlpMode): void {
    this.config.mode = mode;
    this.config.enabled = mode !== "off";
    this.invalidateCache();
  }

  setPiiEnabled(enabled: boolean): void {
    this.config.pii = enabled;
    this.invalidateCache();
  }

  setRuleEnabled(ruleId: string, enabled: boolean): boolean {
    const isBuiltin = BUILTIN_DLP_RULES.some((r) => r.id === ruleId);
    const custom = this.config.customRules.find((r) => r.id === ruleId);
    if (!isBuiltin && !custom) return false;

    if (custom) {
      custom.enabled = enabled;
      this.invalidateCache();
      return true;
    }

    const disabledSet = new Set(this.config.disabledRuleIds);
    if (enabled) {
      disabledSet.delete(ruleId);
      const rule = BUILTIN_DLP_RULES.find((r) => r.id === ruleId);
      if (rule?.category === "pii" && !this.config.pii) {
        this.config.pii = true;
      }
    } else {
      disabledSet.add(ruleId);
    }
    this.config.disabledRuleIds = [...disabledSet];
    this.invalidateCache();
    return true;
  }

  addCustomRule(rule: DlpCustomRuleConfig): { ok: boolean; error?: string } {
    const safety = isSafeRegexPattern(rule.pattern?.trim() ?? "");
    if (!safety.safe) {
      return { ok: false, error: `自定义规则被安全预检拒绝: ${safety.reason}` };
    }
    const compiled = compileCustomRule(rule);
    if (!compiled) {
      return { ok: false, error: `无效的自定义规则或正则表达式: ${rule.id}` };
    }
    const idx = this.config.customRules.findIndex((r) => r.id === compiled.id);
    if (idx >= 0) {
      this.config.customRules[idx] = { ...rule, id: compiled.id, enabled: rule.enabled !== false };
    } else {
      this.config.customRules.push({ ...rule, id: compiled.id, enabled: rule.enabled !== false });
    }
    this.invalidateCache();
    return { ok: true };
  }

  removeCustomRule(ruleId: string): boolean {
    const before = this.config.customRules.length;
    this.config.customRules = this.config.customRules.filter((r) => r.id !== ruleId);
    if (this.config.customRules.length < before) {
      this.invalidateCache();
      return true;
    }
    return false;
  }

  addAllowlist(pattern: string): boolean {
    const clean = pattern.trim();
    if (!clean || this.config.allowlist.includes(clean)) return false;
    this.config.allowlist.push(clean);
    this.invalidateCache();
    return true;
  }

  removeAllowlist(pattern: string): boolean {
    const clean = pattern.trim();
    const before = this.config.allowlist.length;
    this.config.allowlist = this.config.allowlist.filter((p) => p !== clean);
    if (this.config.allowlist.length < before) {
      this.invalidateCache();
      return true;
    }
    return false;
  }

  listRules(): DlpRuleSummary[] {
    const disabledSet = new Set(this.config.disabledRuleIds);
    const builtins: DlpRuleSummary[] = BUILTIN_DLP_RULES.map((r) => {
      const enabled =
        !disabledSet.has(r.id) &&
        (r.category === "pii" ? this.config.pii : r.defaultEnabled);
      return {
        id: r.id,
        label: r.label,
        category: r.category,
        source: "builtin",
        enabled,
      };
    });
    const customs: DlpRuleSummary[] = this.config.customRules.map((r) => ({
      id: r.id,
      label: r.label || r.id,
      category: r.category ?? "custom",
      source: "custom",
      enabled: r.enabled !== false && !disabledSet.has(r.id),
    }));
    return [...builtins, ...customs];
  }

  getActiveRules(): DlpRule[] {
    if (this.cachedActiveRules) return this.cachedActiveRules;
    const disabledSet = new Set(this.config.disabledRuleIds);
    const active: DlpRule[] = [];
    for (const r of BUILTIN_DLP_RULES) {
      if (disabledSet.has(r.id)) continue;
      if (r.category === "pii" && !this.config.pii) continue;
      if (r.category !== "pii" && !r.defaultEnabled) continue;
      active.push(r);
    }
    for (const c of this.config.customRules) {
      if (c.enabled === false || disabledSet.has(c.id)) continue;
      const compiled = compileCustomRule(c);
      if (compiled) active.push(compiled);
    }
    this.cachedActiveRules = active;
    return active;
  }

  private getCompiledAllowlist(): Array<(val: string) => boolean> {
    if (!this.cachedAllowMatchers) {
      this.cachedAllowMatchers = compileAllowlistMatchers(this.config.allowlist);
    }
    return this.cachedAllowMatchers;
  }

  getWorkspaceSecrets(cwd?: string): WorkspaceSecretEntry[] {
    if (!this.config.scanEnvFiles) return [];
    return loadWorkspaceSecretFingerprints(cwd ?? this.cwd);
  }

  isActive(): boolean {
    return this.config.enabled && this.config.mode !== "off";
  }

  private writeAuditFileSink(entry: DlpAuditEntry): void {
    const rawPath = this.config.auditFile?.trim();
    if (!rawPath) return;
    const filePath = isAbsolute(rawPath) ? rawPath : join(this.cwd, rawPath);
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      if (existsSync(filePath)) {
        const st = statSync(filePath);
        if (st.size >= MAX_AUDIT_FILE_BYTES) {
          renameSync(filePath, `${filePath}.1`);
        }
      }
      appendFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf-8");
    } catch {
      // 审计落盘异常绝不反向影响主业务
    }
  }

  recordAudit(
    stage: DlpAuditStage,
    action: DlpAuditAction,
    matches: Array<{ ruleId: string; label: string; count: number }>,
    target?: string,
  ): void {
    const count = matches.reduce((sum, m) => sum + m.count, 0);
    if (count <= 0) return;

    this.totalHits += count;
    this.byStage[stage] = (this.byStage[stage] ?? 0) + count;
    this.byAction[action] = (this.byAction[action] ?? 0) + count;
    for (const m of matches) {
      this.byRule[m.ruleId] = (this.byRule[m.ruleId] ?? 0) + m.count;
    }

    const entry: DlpAuditEntry = {
      ts: new Date().toISOString(),
      stage,
      action,
      ...(target ? { target } : {}),
      ruleIds: [...new Set(matches.map((m) => m.ruleId))],
      labels: [...new Set(matches.map((m) => m.label))],
      count,
    };
    this.auditRing.push(entry);
    if (this.auditRing.length > MAX_AUDIT_ENTRIES) {
      this.auditRing.shift();
    }
    this.writeAuditFileSink(entry);
  }

  /**
   * 通用脱敏入口（支持记录审计、按 sessionId 隔离的可逆 Vault、高熵兜底）
   */
  redact(
    text: string,
    opts?: {
      stage?: DlpAuditStage;
      target?: string;
      cwd?: string;
      sessionId?: string;
      useVault?: boolean;
      recordAudit?: boolean;
    },
  ): RedactionResult {
    if (!text || !this.isActive()) {
      return { text, changed: false, totalMatches: 0, matches: [] };
    }
    const useVault = opts?.useVault ?? this.config.mode === "reversible";
    const vault = useVault ? this.getOrCreateVault(opts?.sessionId) : undefined;
    const res = redactTextWithOptions(text, {
      rules: this.getActiveRules(),
      compiledAllowlist: this.getCompiledAllowlist(),
      workspaceSecrets: this.getWorkspaceSecrets(opts?.cwd),
      entropyDetection: this.config.entropyDetection,
      vault,
    });
    if (res.totalMatches > 0 && opts?.recordAudit !== false && opts?.stage) {
      this.recordAudit(
        opts.stage,
        useVault ? "tokenized" : "redacted",
        res.matches,
        opts.target,
      );
    }
    return res;
  }

  /**
   * 本地非出站工具调用前还原 `[VAULT:...]` 占位符（仅在 reversible 模式下生效，按 sessionId 隔离）
   */
  detokenizeForLocalTool(
    text: string,
    toolName: string,
    sessionId = DEFAULT_VAULT_SESSION,
  ): string {
    if (this.config.mode !== "reversible" || !text.includes("[VAULT:")) {
      return text;
    }
    const vault = this.vaults.get(sessionId.trim() || DEFAULT_VAULT_SESSION);
    if (!vault) return text;
    const { text: restored, restoredCount } = vault.detokenize(text);
    if (restoredCount > 0) {
      this.recordAudit(
        "tool_output",
        "restored",
        [{ ruleId: "vault_restore", label: "Vault Token Restore", count: restoredCount }],
        toolName,
      );
    }
    return restored;
  }

  containsVaultToken(text: string): boolean {
    if (!text || !text.includes("[VAULT:")) return false;
    return /\[VAULT:[A-Z0-9_]+_\d+\]/.test(text);
  }

  listVault(sessionId?: string): VaultMaskedEntry[] {
    if (sessionId) {
      const v = this.vaults.get(sessionId.trim() || DEFAULT_VAULT_SESSION);
      return v ? v.listMasked().map((e) => ({ ...e, sessionId })) : [];
    }
    const all: VaultMaskedEntry[] = [];
    for (const [sid, v] of this.vaults.entries()) {
      for (const e of v.listMasked()) {
        all.push({ ...e, sessionId: sid });
      }
    }
    return all;
  }

  clearVault(sessionId?: string): number {
    if (sessionId) {
      const key = sessionId.trim() || DEFAULT_VAULT_SESSION;
      const v = this.vaults.get(key);
      if (!v) return 0;
      const count = v.clear();
      this.vaults.delete(key);
      return count;
    }
    let total = 0;
    for (const v of this.vaults.values()) {
      total += v.clear();
    }
    this.vaults.clear();
    return total;
  }

  saveConfig(filePath?: string): string {
    const target = filePath ?? join(this.cwd, "forkagent.yml");
    saveDlpConfigToYaml(target, this.config);
    return target;
  }

  getAuditLog(limit = 20): DlpAuditEntry[] {
    const n = Math.max(1, Math.min(limit, MAX_AUDIT_ENTRIES));
    return this.auditRing.slice(-n).reverse();
  }

  getStats(): DlpStats {
    return {
      totalHits: this.totalHits,
      byStage: { ...this.byStage },
      byAction: { ...this.byAction },
      byRule: { ...this.byRule },
      recentAuditCount: this.auditRing.length,
    };
  }
}

const globalDlpService = new DlpService();

export function getDlpService(): DlpService {
  return globalDlpService;
}

export function configureDlpService(config: Partial<DlpConfig>, cwd?: string): void {
  globalDlpService.configure(config, cwd);
}
