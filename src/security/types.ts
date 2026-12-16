/**
 * 统一脱敏与防外泄服务（Unified DLP & Redaction Service）类型定义
 * 零第三方依赖，位于基础层（无向上依赖），供 logger / session / memory / tools / agent / eval / cli 共用。
 */

export type DlpMode = "off" | "redact" | "block" | "reversible";

export type DlpRuleCategory = "credential" | "pii" | "custom";

export interface DlpRule {
  id: string;
  label: string;
  category: DlpRuleCategory;
  regex: RegExp;
  /** 脱敏替换模板（支持 $1/$2 捕获组；若未提供则使用 [REDACTED:<ID>]） */
  replacement: string;
  /** 可逆脱敏（Vault）时用于生成占位符的短标签（如 SK_KEY） */
  vaultTag: string;
  /** 若替换模板保留前缀捕获组（如 Bearer $1 或 KEY=$1），指定需要保留的捕获组数量 */
  preservePrefixGroups?: number;
  /** 是否默认启用（PII 类默认 false，按需开启） */
  defaultEnabled: boolean;
}

export interface DlpCustomRuleConfig {
  id: string;
  label: string;
  pattern: string;
  flags?: string;
  replacement?: string;
  category?: DlpRuleCategory;
  enabled?: boolean;
}

export interface DlpConfig {
  enabled: boolean;
  mode: DlpMode;
  /** 是否启用个人敏感信息（PII：手机号/身份证/邮箱/内网 IP）脱敏，默认 false */
  pii: boolean;
  /** 是否扫描工作区 .env* 与 forkagent.local.yml 真实密钥指纹，默认 true */
  scanEnvFiles: boolean;
  /** 发往外部 LLM API 前是否执行 beforeModel 脱敏/拦截，默认 true */
  llmGuard: boolean;
  /** 写入 Session JSONL 与长期记忆 SQLite 前是否执行脱敏，默认 true */
  persistGuard: boolean;
  /** 是否在 beforeTool 拦截携带敏感凭据的出站网络/MCP/bash 工具调用，默认 true */
  outboundBlock: boolean;
  /** 是否启用高熵未知密钥识别（结合敏感键名上下文 + 香农熵阈值），默认 true */
  entropyDetection: boolean;
  /** 可选：审计日志 JSONL 落盘路径（如 ".forkagent/dlp-audit.jsonl"，留空则仅内存环形缓冲） */
  auditFile?: string;
  /** 自定义扩展规则 */
  customRules: DlpCustomRuleConfig[];
  /** 误报白名单（命中该列表的片段或正则将被放行） */
  allowlist: string[];
  /** 显式禁用的内置规则 ID 列表 */
  disabledRuleIds: string[];
}

export const DEFAULT_DLP_CONFIG: DlpConfig = {
  enabled: true,
  mode: "redact",
  pii: false,
  scanEnvFiles: true,
  llmGuard: true,
  persistGuard: true,
  outboundBlock: true,
  entropyDetection: true,
  customRules: [],
  allowlist: [],
  disabledRuleIds: [],
};

export interface DlpMatch {
  ruleId: string;
  label: string;
  category: DlpRuleCategory | "dotenv" | "entropy";
  count: number;
}

export interface RedactionResult {
  text: string;
  changed: boolean;
  totalMatches: number;
  matches: DlpMatch[];
}

export type DlpAuditStage =
  | "before_model"
  | "outbound_tool"
  | "tool_output"
  | "session_persist"
  | "memory_persist"
  | "log"
  | "manual_test";

export type DlpAuditAction = "redacted" | "tokenized" | "blocked" | "restored";

export interface DlpAuditEntry {
  ts: string;
  stage: DlpAuditStage;
  action: DlpAuditAction;
  target?: string;
  ruleIds: string[];
  labels: string[];
  count: number;
}

export interface DlpStats {
  totalHits: number;
  byStage: Record<string, number>;
  byAction: Record<string, number>;
  byRule: Record<string, number>;
  recentAuditCount: number;
}

export interface VaultMaskedEntry {
  sessionId?: string;
  token: string;
  ruleId: string;
  label: string;
  preview: string;
  createdAt: string;
}

export interface DlpRuleSummary {
  id: string;
  label: string;
  category: DlpRuleCategory;
  source: "builtin" | "custom";
  enabled: boolean;
}
