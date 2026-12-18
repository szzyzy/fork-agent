/**
 * 统一脱敏与敏感凭据检测内核（零第三方依赖）
 *
 * 能力覆盖：
 * 1. 内置凭据规则：PEM 私钥、OpenAI/DeepSeek/Anthropic/Stripe、GitHub PAT/Token、
 *    AWS/阿里云/腾讯云 AK、Google API Key、Slack Token、飞书/钉钉/企微 Webhook、
 *    数据库连接串、URL Basic Auth、Bearer Token、裸 JWT、.env 敏感赋值行；
 * 2. 可选 PII 规则（默认关闭，可按需开启）：中国大陆手机号、身份证号、邮箱、内网 IPv4；
 * 3. 动态工作区密钥指纹：自动扫描 `.env`、`.env.local`、`.env.production`、`.env.development`、
 *    `forkagent.local.yml`（按 mtime+size 缓存），识别原文、URL 编码与 Base64 编码；
 * 4. 递归对象脱敏：支持任意嵌套对象与数组（带循环引用保护与深度上限），同时拦截敏感字段名；
 * 5. 白名单与可逆 Vault 占位符模式。
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type {
  DlpCustomRuleConfig,
  DlpMatch,
  DlpRule,
  RedactionResult,
} from "./types.ts";
import type { ReversibleVault } from "./vault.ts";

export const BUILTIN_DLP_RULES: readonly DlpRule[] = [
  // ── 高危凭据（默认启用） ──
  {
    id: "pem_private_key",
    label: "PEM Private Key",
    category: "credential",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED:PRIVATE_KEY]",
    vaultTag: "PRIVATE_KEY",
    defaultEnabled: true,
  },
  {
    id: "pem_private_key_header",
    label: "PEM Private Key Header",
    category: "credential",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED:PRIVATE_KEY]",
    vaultTag: "PRIVATE_KEY",
    defaultEnabled: true,
  },
  {
    id: "db_connection_url",
    label: "Database Connection URL",
    category: "credential",
    regex:
      /((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/)([^/\s:@"'`]+):([^/\s@"'`]+)@/gi,
    replacement: "$1[REDACTED:DB_CRED]@",
    vaultTag: "DB_CRED",
    preservePrefixGroups: 1,
    defaultEnabled: true,
  },
  {
    id: "url_basic_auth",
    label: "URL Basic Auth",
    category: "credential",
    regex: /(https?:\/\/)([^/\s:@"'`]+):([^/\s@"'`]+)@/gi,
    replacement: "$1[REDACTED:URL_CRED]@",
    vaultTag: "URL_CRED",
    preservePrefixGroups: 1,
    defaultEnabled: true,
  },
  {
    id: "webhook_token",
    label: "IM Webhook Token",
    category: "credential",
    regex:
      /((?:open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/|oapi\.dingtalk\.com\/robot\/send\?access_token=|qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=))([A-Za-z0-9_-]{12,})/gi,
    replacement: "$1[REDACTED:WEBHOOK_TOKEN]",
    vaultTag: "WEBHOOK_TOKEN",
    preservePrefixGroups: 1,
    defaultEnabled: true,
  },
  {
    id: "stripe_key",
    label: "Stripe Key",
    category: "credential",
    regex: /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
    replacement: "[REDACTED:STRIPE_KEY]",
    vaultTag: "STRIPE_KEY",
    defaultEnabled: true,
  },
  {
    id: "api_key_sk",
    label: "API Key (sk-/pk-/rk-)",
    category: "credential",
    regex: /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g,
    replacement: "[REDACTED:SK_KEY]",
    vaultTag: "SK_KEY",
    defaultEnabled: true,
  },
  {
    id: "github_pat",
    label: "GitHub Fine-Grained PAT",
    category: "credential",
    regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replacement: "[REDACTED:GITHUB_TOKEN]",
    vaultTag: "GITHUB_TOKEN",
    defaultEnabled: true,
  },
  {
    id: "github_token",
    label: "GitHub Token",
    category: "credential",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replacement: "[REDACTED:GITHUB_TOKEN]",
    vaultTag: "GITHUB_TOKEN",
    defaultEnabled: true,
  },
  {
    id: "aws_access_key",
    label: "AWS Access Key",
    category: "credential",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED:AWS_KEY]",
    vaultTag: "AWS_KEY",
    defaultEnabled: true,
  },
  {
    id: "aliyun_access_key",
    label: "Aliyun AccessKey ID",
    category: "credential",
    regex: /\bLTAI[A-Za-z0-9]{16,24}\b/g,
    replacement: "[REDACTED:ALIYUN_KEY]",
    vaultTag: "ALIYUN_KEY",
    defaultEnabled: true,
  },
  {
    id: "tencent_secret_id",
    label: "Tencent Cloud SecretId",
    category: "credential",
    regex: /\bAKID[A-Za-z0-9]{20,36}\b/g,
    replacement: "[REDACTED:TENCENT_KEY]",
    vaultTag: "TENCENT_KEY",
    defaultEnabled: true,
  },
  {
    id: "google_api_key",
    label: "Google API Key",
    category: "credential",
    regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    replacement: "[REDACTED:GOOGLE_API_KEY]",
    vaultTag: "GOOGLE_KEY",
    defaultEnabled: true,
  },
  {
    id: "slack_token",
    label: "Slack Token",
    category: "credential",
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    replacement: "[REDACTED:SLACK_TOKEN]",
    vaultTag: "SLACK_TOKEN",
    defaultEnabled: true,
  },
  {
    id: "bearer_token",
    label: "Bearer Token",
    category: "credential",
    regex: /(\bBearer\s+)([A-Za-z0-9._~+/=-]{16,})/gi,
    replacement: "$1[REDACTED:BEARER_TOKEN]",
    vaultTag: "BEARER_TOKEN",
    preservePrefixGroups: 1,
    defaultEnabled: true,
  },
  {
    id: "jwt_token",
    label: "JWT Token",
    category: "credential",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: "[REDACTED:JWT]",
    vaultTag: "JWT",
    defaultEnabled: true,
  },
  {
    id: "env_secret_assignment",
    label: ".env Secret Assignment",
    category: "credential",
    regex:
      /^((?:export\s+)?[A-Z0-9_]*?(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL)[A-Z0-9_]*\s*=\s*)(['"]?)([^\s'"#]{8,})\2/gm,
    replacement: "$1$2[REDACTED]$2",
    vaultTag: "ENV_SECRET",
    preservePrefixGroups: 2,
    defaultEnabled: true,
  },

  // ── 个人敏感信息 PII（默认关闭，按需开启） ──
  {
    id: "pii_cn_id_card",
    label: "Chinese ID Card",
    category: "pii",
    regex:
      /(?<![0-9A-Za-z])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/g,
    replacement: "[REDACTED:CN_ID]",
    vaultTag: "CN_ID",
    defaultEnabled: false,
  },
  {
    id: "pii_cn_mobile",
    label: "Chinese Mobile Phone",
    category: "pii",
    regex: /(?<![0-9A-Za-z])1[3-9]\d{9}(?![0-9A-Za-z])/g,
    replacement: "[REDACTED:PHONE]",
    vaultTag: "PHONE",
    defaultEnabled: false,
  },
  {
    id: "pii_email",
    label: "Email Address",
    category: "pii",
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replacement: "[REDACTED:EMAIL]",
    vaultTag: "EMAIL",
    defaultEnabled: false,
  },
  {
    id: "pii_private_ip",
    label: "Private IPv4 Address",
    category: "pii",
    regex:
      /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g,
    replacement: "[REDACTED:PRIVATE_IP]",
    vaultTag: "PRIVATE_IP",
    defaultEnabled: false,
  },
];

export const SENSITIVE_OBJECT_KEY_RE =
  /(?:api[_-]?key|token|secret|password|passwd|authorization|private[_-]?key|credential)/i;

const SENSITIVE_ENV_KEY_RE =
  /(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL|AUTH)/i;
const PLACEHOLDER_VALUE_RE =
  /^(?:your[_-]?|example|placeholder|changeme|dummy|test[_-]?|xxx+|000+|123456|replace[_-]?me|\[REDACTED|\[VAULT:)/i;

const WORKSPACE_SECRET_FILES = [
  ".env",
  ".env.local",
  ".env.production",
  ".env.development",
  "forkagent.local.yml",
];

export interface WorkspaceSecretEntry {
  sourceFile: string;
  key: string;
  raw: string;
  variants: string[];
}

interface CachedFileSecrets {
  mtimeMs: number;
  size: number;
  entries: WorkspaceSecretEntry[];
}

const fileSecretCache = new Map<string, CachedFileSecrets>();
const cwdScanThrottleCache = new Map<
  string,
  { expiresAt: number; entries: WorkspaceSecretEntry[] }
>();
const WORKSPACE_SCAN_TTL_MS = 2_000;

function buildSecretVariants(val: string): string[] {
  const variants = new Set<string>([val]);
  try {
    const urlEnc = encodeURIComponent(val);
    if (urlEnc !== val) variants.add(urlEnc);
  } catch {
    // 忽略编码异常
  }
  const b64 = Buffer.from(val, "utf-8").toString("base64");
  if (b64.length >= 16) variants.add(b64);
  return [...variants];
}

function unquoteScalar(raw: string): string {
  const val = raw.trim();
  if (
    (val.startsWith('"') && val.endsWith('"')) ||
    (val.startsWith("'") && val.endsWith("'"))
  ) {
    return val.slice(1, -1);
  }
  return val;
}

function parseSecretsFromFile(fileName: string, raw: string): WorkspaceSecretEntry[] {
  const entries: WorkspaceSecretEntry[] = [];
  const isYaml = fileName.endsWith(".yml") || fileName.endsWith(".yaml");

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    let key = "";
    let val = "";
    if (isYaml) {
      const m = trimmed.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/);
      if (!m) continue;
      key = m[1]!;
      val = unquoteScalar(m[2]!.replace(/\s+#.*$/, ""));
    } else {
      const m = trimmed.match(/^(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.+)$/);
      if (!m) continue;
      key = m[1]!;
      val = unquoteScalar(m[2]!);
    }

    if (!SENSITIVE_ENV_KEY_RE.test(key)) continue;
    if (val.length < 12 || PLACEHOLDER_VALUE_RE.test(val)) continue;
    // 跳过 ${ENV_VAR} 占位引用
    if (/^\$\{[A-Za-z0-9_]+\}$/.test(val)) continue;

    entries.push({
      sourceFile: fileName,
      key,
      raw: val,
      variants: buildSecretVariants(val),
    });
  }
  return entries;
}

/**
 * 扫描工作区 `.env*` 与 `forkagent.local.yml` 中的真实密钥指纹（2s 轻量 TTL 节流 + mtime/size 缓存）
 */
export function loadWorkspaceSecretFingerprints(cwd: string): WorkspaceSecretEntry[] {
  if (!cwd) return [];
  const now = Date.now();
  const throttled = cwdScanThrottleCache.get(cwd);
  if (throttled && now < throttled.expiresAt) {
    return throttled.entries;
  }
  const all: WorkspaceSecretEntry[] = [];

  for (const fileName of WORKSPACE_SECRET_FILES) {
    const fullPath = join(cwd, fileName);
    if (!existsSync(fullPath)) continue;

    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(fullPath);
      if (!st.isFile() || st.size > 256 * 1024) continue;
    } catch {
      continue;
    }

    const cached = fileSecretCache.get(fullPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      all.push(...cached.entries);
      continue;
    }

    let entries: WorkspaceSecretEntry[] = [];
    try {
      const raw = readFileSync(fullPath, "utf-8");
      entries = parseSecretsFromFile(fileName, raw);
    } catch {
      entries = [];
    }
    fileSecretCache.set(fullPath, { mtimeMs: st.mtimeMs, size: st.size, entries });
    all.push(...entries);
  }

  cwdScanThrottleCache.set(cwd, {
    expiresAt: now + WORKSPACE_SCAN_TTL_MS,
    entries: all,
  });
  return all;
}

export function clearWorkspaceSecretCache(): void {
  fileSecretCache.clear();
  cwdScanThrottleCache.clear();
}

const MAX_CUSTOM_REGEX_LENGTH = 256;
// 拦截典型灾难回溯嵌套量词，如 (a+)+ / (.*)* / (\w+){2,}
const NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)\s*(?:[+*]|\{\s*\d+\s*,)/;

/**
 * 静态防 ReDoS 预检：拒绝超长正则或含嵌套量词的潜在灾难回溯表达式
 */
export function isSafeRegexPattern(pattern: string): { safe: boolean; reason?: string } {
  if (pattern.length > MAX_CUSTOM_REGEX_LENGTH) {
    return {
      safe: false,
      reason: `正则长度超出上限 (${pattern.length} > ${MAX_CUSTOM_REGEX_LENGTH})`,
    };
  }
  if (NESTED_QUANTIFIER_RE.test(pattern)) {
    return {
      safe: false,
      reason: "检测到嵌套量词（存在 ReDoS 灾难回溯风险），请改写为线性正则",
    };
  }
  return { safe: true };
}

export function compileCustomRule(cfg: DlpCustomRuleConfig): DlpRule | null {
  const id = cfg.id.trim();
  const pattern = cfg.pattern.trim();
  if (!id || !pattern) return null;
  if (!isSafeRegexPattern(pattern).safe) return null;
  const rawFlags = (cfg.flags ?? "g").replace(/[^gimsuy]/g, "");
  const flags = rawFlags.includes("g") ? rawFlags : `${rawFlags}g`;
  try {
    const regex = new RegExp(pattern, flags);
    const tag = id.replace(/[^A-Za-z0-9_]/g, "_").toUpperCase();
    return {
      id,
      label: cfg.label?.trim() || id,
      category: cfg.category ?? "custom",
      regex,
      replacement: cfg.replacement ?? `[REDACTED:${tag}]`,
      vaultTag: tag,
      defaultEnabled: cfg.enabled !== false,
    };
  } catch {
    return null;
  }
}

/**
 * 计算字符串香农信息熵（bits/char）
 */
export function computeShannonEntropy(input: string): number {
  if (!input) return 0;
  const freq = new Map<string, number>();
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const len = input.length;
  for (const count of freq.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

const HIGH_ENTROPY_KV_RE =
  /(["']?[a-zA-Z0-9_.-]*(?:secret|token|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key|credential|auth)[a-zA-Z0-9_.-]*["']?\s*[:=]\s*)(['"]?)([A-Za-z0-9_+/\-=.]{16,128})\2/gi;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** JS/TS/Python 成员访问表达式（如 process.env.FLOWBOARD_SECRET、config.auth.jwtSecret） */
const CODE_MEMBER_EXPR_RE =
  /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+$/;

function isLikelyCodeExpression(val: string, quote: string): boolean {
  // 未加引号的成员访问链（排除 eyJ 开头的 JWT，JWT 另有专属规则）
  if (!quote && CODE_MEMBER_EXPR_RE.test(val) && !val.startsWith("eyJ")) {
    return true;
  }
  // 不含数字的纯标识符/连接词（如 FlowBoard-Dev-Secret、My_Secret_Constant），除非极长高熵随机串
  if (!/\d/.test(val) && val.length < 32) {
    return true;
  }
  return false;
}

function hasMixedCharClasses(val: string): boolean {
  let classes = 0;
  if (/[a-z]/.test(val)) classes++;
  if (/[A-Z]/.test(val)) classes++;
  if (/[0-9]/.test(val)) classes++;
  if (/[_+\-=/]/.test(val)) classes++;
  return classes >= 3;
}

function redactHighEntropyAssignments(
  text: string,
  allowMatchers: Array<(v: string) => boolean>,
  vault?: ReversibleVault,
): { text: string; count: number } {
  HIGH_ENTROPY_KV_RE.lastIndex = 0;
  let count = 0;
  const out = text.replace(
    HIGH_ENTROPY_KV_RE,
    (full, prefix: string, quote: string, val: string, offset: number, source: string) => {
      // 未加引号且紧跟 '(' 说明是函数调用表达式（如 secret = getSecretKey(...)）
      const nextChar = source[offset + full.length];
      if (!quote && nextChar === "(") {
        return full;
      }
      if (
        !val ||
        val.includes("[REDACTED") ||
        val.includes("[VAULT:") ||
        PLACEHOLDER_VALUE_RE.test(val) ||
        UUID_RE.test(val) ||
        isLikelyCodeExpression(val, quote) ||
        val.startsWith("http://") ||
        val.startsWith("https://") ||
        (val.includes("/") && val.split("/").length > 3)
      ) {
        return full;
      }
      if (isAllowlisted(full, allowMatchers) || isAllowlisted(val, allowMatchers)) {
        return full;
      }
      if (!hasMixedCharClasses(val) || computeShannonEntropy(val) < 3.6) {
        return full;
      }
      count++;
      if (vault) {
        const token = vault.tokenize(
          val,
          "high_entropy_secret",
          "High-Entropy Secret",
          "ENTROPY_SECRET",
        );
        return `${prefix}${quote}${token}${quote}`;
      }
      return `${prefix}${quote}[REDACTED:HIGH_ENTROPY]${quote}`;
    },
  );
  return { text: out, count };
}

export interface RedactOptions {
  rules: DlpRule[];
  allowlist?: string[];
  /** 可选：调用方预编译好的白名单匹配器，避免热路径重复编译 */
  compiledAllowlist?: Array<(val: string) => boolean>;
  workspaceSecrets?: WorkspaceSecretEntry[];
  entropyDetection?: boolean;
  vault?: ReversibleVault;
}

export function compileAllowlistMatchers(
  allowlist: string[] | undefined,
): Array<(val: string) => boolean> {
  if (!allowlist || allowlist.length === 0) return [];
  const matchers: Array<(val: string) => boolean> = [];
  for (const item of allowlist) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("/") && trimmed.lastIndexOf("/") > 0) {
      const last = trimmed.lastIndexOf("/");
      try {
        const re = new RegExp(trimmed.slice(1, last), trimmed.slice(last + 1));
        matchers.push((val) => re.test(val));
        continue;
      } catch {
        // 回退字面量匹配
      }
    }
    matchers.push((val) => val.includes(trimmed));
  }
  return matchers;
}

function isAllowlisted(val: string, matchers: Array<(v: string) => boolean>): boolean {
  return matchers.some((fn) => fn(val));
}

function applyRuleToText(
  text: string,
  rule: DlpRule,
  allowMatchers: Array<(v: string) => boolean>,
  vault?: ReversibleVault,
): { text: string; count: number } {
  const re = rule.regex;
  re.lastIndex = 0;
  let count = 0;

  const out = text.replace(re, (...args: unknown[]) => {
    const fullMatch = String(args[0] ?? "");
    if (!fullMatch || fullMatch.includes("[REDACTED") || fullMatch.includes("[VAULT:")) {
      return fullMatch;
    }
    if (isAllowlisted(fullMatch, allowMatchers)) {
      return fullMatch;
    }

    count++;
    if (vault) {
      if (rule.preservePrefixGroups === 1) {
        const prefix = String(args[1] ?? "");
        const secretPart = fullMatch.slice(prefix.length);
        const token = vault.tokenize(secretPart, rule.id, rule.label, rule.vaultTag);
        return `${prefix}${token}`;
      }
      if (rule.preservePrefixGroups === 2) {
        const p1 = String(args[1] ?? "");
        const quote = String(args[2] ?? "");
        const secretPart = String(args[3] ?? "");
        const token = vault.tokenize(secretPart, rule.id, rule.label, rule.vaultTag);
        return `${p1}${quote}${token}${quote}`;
      }
      return vault.tokenize(fullMatch, rule.id, rule.label, rule.vaultTag);
    }

    return rule.replacement.replace(/\$(\d+)/g, (_, idxStr: string) => {
      const idx = Number(idxStr);
      return typeof args[idx] === "string" ? (args[idx] as string) : "";
    });
  });

  return { text: out, count };
}

/**
 * 执行文本脱敏（支持静态规则 + 动态工作区密钥指纹 + 白名单 + 可逆 Vault）
 */
export function redactTextWithOptions(text: string, options: RedactOptions): RedactionResult {
  if (!text) {
    return { text, changed: false, totalMatches: 0, matches: [] };
  }

  const allowMatchers =
    options.compiledAllowlist ?? compileAllowlistMatchers(options.allowlist);
  const matches: DlpMatch[] = [];
  let current = text;
  let totalMatches = 0;

  // 1. 先运行静态与自定义规则
  for (const rule of options.rules) {
    const res = applyRuleToText(current, rule, allowMatchers, options.vault);
    if (res.count > 0) {
      current = res.text;
      totalMatches += res.count;
      matches.push({
        ruleId: rule.id,
        label: rule.label,
        category: rule.category,
        count: res.count,
      });
    }
  }

  // 2. 再运行动态工作区密钥指纹匹配（覆盖非标准格式与 URL/Base64 编码外泄）
  if (options.workspaceSecrets && options.workspaceSecrets.length > 0) {
    for (const secret of options.workspaceSecrets) {
      let secretHits = 0;
      for (const variant of secret.variants) {
        if (!current.includes(variant)) continue;
        if (isAllowlisted(variant, allowMatchers)) continue;
        const replacement = options.vault
          ? options.vault.tokenize(
              variant,
              `dotenv:${secret.key}`,
              `${secret.sourceFile} (${secret.key})`,
              "DOTENV_SECRET",
            )
          : `[REDACTED:DOTENV_${secret.key}]`;
        const parts = current.split(variant);
        secretHits += parts.length - 1;
        current = parts.join(replacement);
      }
      if (secretHits > 0) {
        totalMatches += secretHits;
        matches.push({
          ruleId: `dotenv:${secret.key}`,
          label: `${secret.sourceFile} (${secret.key})`,
          category: "dotenv",
          count: secretHits,
        });
      }
    }
  }

  // 3. 高熵未知密钥兜底检测（结合敏感键名上下文 + 香农熵 >= 3.6）
  if (options.entropyDetection) {
    const entRes = redactHighEntropyAssignments(current, allowMatchers, options.vault);
    if (entRes.count > 0) {
      current = entRes.text;
      totalMatches += entRes.count;
      matches.push({
        ruleId: "high_entropy_secret",
        label: "High-Entropy Secret",
        category: "entropy",
        count: entRes.count,
      });
    }
  }

  return {
    text: current,
    changed: current !== text,
    totalMatches,
    matches,
  };
}

const ANGLE_STYLE_MAP: Record<string, string> = {
  "[REDACTED:PRIVATE_KEY]": "<REDACTED_PRIVATE_KEY>",
  "[REDACTED:SK_KEY]": "<REDACTED_KEY>",
  "[REDACTED:GOOGLE_API_KEY]": "<REDACTED_GOOGLE_KEY>",
  "[REDACTED:GITHUB_TOKEN]": "<REDACTED_TOKEN>",
  "[REDACTED:BEARER_TOKEN]": "<REDACTED_TOKEN>",
  "[REDACTED:AWS_KEY]": "<REDACTED_AWS_KEY>",
  "[REDACTED:URL_CRED]": "<REDACTED_CRED>",
  "[REDACTED:DB_CRED]": "<REDACTED_CRED>",
  "[REDACTED]": "<REDACTED>",
};

export function toAngleRedactionStyle(text: string): string {
  return text.replace(/\[REDACTED(?::[A-Z0-9_]+)?\]/g, (tag) => {
    if (tag in ANGLE_STYLE_MAP) return ANGLE_STYLE_MAP[tag]!;
    return `<${tag.slice(1, -1).replace(":", "_")}>`;
  });
}

/**
 * 便捷函数：使用默认凭据规则脱敏文本（供 logger / 静态工具无状态调用）
 */
export function redactText(
  text: string,
  extraRules?: DlpRule[],
  style: "bracket" | "angle" = "bracket",
): string {
  const rules = extraRules
    ? [...BUILTIN_DLP_RULES.filter((r) => r.defaultEnabled), ...extraRules]
    : BUILTIN_DLP_RULES.filter((r) => r.defaultEnabled);
  const out = redactTextWithOptions(text, { rules }).text;
  return style === "angle" ? toAngleRedactionStyle(out) : out;
}

const MAX_OBJECT_DEPTH = 8;

/**
 * 递归脱敏任意对象/数组（修复 logger.redactMeta 仅脱敏第一层的盲区，含循环引用保护）
 */
export function redactValueRecursive(
  value: unknown,
  options?: RedactOptions,
  depth = 0,
  seen = new WeakSet<object>(),
  style: "bracket" | "angle" = "bracket",
): unknown {
  if (typeof value === "string") {
    const out = options ? redactTextWithOptions(value, options).text : redactText(value);
    return style === "angle" ? toAngleRedactionStyle(out) : out;
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth >= MAX_OBJECT_DEPTH) {
    return style === "angle" ? "<REDACTED_MAX_DEPTH>" : "[REDACTED:MAX_DEPTH]";
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactValueRecursive(item, options, depth + 1, seen, style));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_OBJECT_KEY_RE.test(k)) {
      out[k] = style === "angle" ? "<REDACTED>" : "[REDACTED]";
      continue;
    }
    out[k] = redactValueRecursive(v, options, depth + 1, seen, style);
  }
  return out;
}
