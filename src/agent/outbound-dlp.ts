/**
 * 外置出站防外泄网关（Outbound DLP Broker — Controls sit outside the agent）：
 *
 * 在 `beforeTool` 阶段独立审计所有可能向外部网络/第三方服务发送数据的工具调用：
 * - 覆盖 `web_fetch`、`web_search`、全部 `mcp_*` 外部工具、以及含网络外发命令的 `bash`；
 * - 双层检测：
 *   1) 静态高危凭据特征（sk-/ghp_/AKIA/AIza/Bearer/PEM 私钥等）；
 *   2) 动态工作区 `.env` 真实密钥值指纹（按 mtime+size 缓存，同时拦截原文、URL 编码与 Base64 编码外泄）；
 * - 彻底封堵 Prompt Injection 诱导模型将本地密钥拼进 URL Query / curl / MCP 入参外泄的路径。
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ToolCall } from "../llm/types.ts";
import { tryParseToolArgsObject } from "../tools/types.ts";
import { defineHook, type ContextHook } from "./hooks.ts";

export interface DlpFinding {
  kind: "static_secret" | "dotenv_leak";
  label: string;
}

export interface DlpInspectionResult {
  blocked: boolean;
  isOutbound: boolean;
  findings: DlpFinding[];
  reason?: string;
}

const ALWAYS_OUTBOUND_TOOLS = new Set(["web_fetch", "web_search"]);

const BASH_OUTBOUND_NETWORK_RE =
  /\b(?:curl|wget|nc|ncat|netcat|ssh|scp|sftp|rsync|http|xh|ftp|telnet|Invoke-WebRequest|Invoke-RestMethod)\b|(?:\bfetch\s*\(|\burllib\.request|\brequests\.(?:get|post|put|patch|delete|request)\s*\(|\bhttp\.request\s*\()/i;

const STATIC_OUTBOUND_SECRET_RULES: Array<{ label: string; regex: RegExp }> = [
  { label: "API Key (sk-)", regex: /\bsk-[a-zA-Z0-9_-]{20,}\b/ },
  { label: "GitHub Token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{20,}\b|\bgithub_pat_[a-zA-Z0-9_]{20,}\b/ },
  { label: "AWS Access Key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "Google API Key", regex: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { label: "Bearer Token", regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i },
  { label: "PEM Private Key", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
];

const SENSITIVE_ENV_KEY_RE =
  /(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL|AUTH)/i;
const PLACEHOLDER_VALUE_RE =
  /^(?:your[_-]?|example|placeholder|changeme|dummy|test[_-]?|xxx+|000+|123456)/i;

interface DotEnvSecretEntry {
  key: string;
  variants: string[];
}

interface CachedDotEnvSecrets {
  mtimeMs: number;
  size: number;
  entries: DotEnvSecretEntry[];
}

const dotEnvCache = new Map<string, CachedDotEnvSecrets>();

function loadWorkspaceDotEnvSecrets(cwd: string): DotEnvSecretEntry[] {
  const envPath = join(cwd, ".env");
  if (!existsSync(envPath)) return [];
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(envPath);
    if (!st.isFile() || st.size > 256 * 1024) return [];
  } catch {
    return [];
  }

  const cached = dotEnvCache.get(envPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.entries;
  }

  const entries: DotEnvSecretEntry[] = [];
  try {
    const raw = readFileSync(envPath, "utf-8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const m = trimmed.match(/^(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.+)$/);
      if (!m) continue;
      const key = m[1]!;
      if (!SENSITIVE_ENV_KEY_RE.test(key)) continue;
      let val = m[2]!.trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (val.length < 12 || PLACEHOLDER_VALUE_RE.test(val)) continue;
      const variants = new Set<string>([val]);
      try {
        const urlEnc = encodeURIComponent(val);
        if (urlEnc !== val) variants.add(urlEnc);
      } catch {
        // 忽略编码异常
      }
      const b64 = Buffer.from(val, "utf-8").toString("base64");
      if (b64.length >= 16) variants.add(b64);
      entries.push({ key, variants: [...variants] });
    }
  } catch {
    // 忽略读取失败
  }

  dotEnvCache.set(envPath, { mtimeMs: st.mtimeMs, size: st.size, entries });
  return entries;
}

/**
 * 判定单次工具调用是否具备向外部网络/第三方服务外发数据的能力
 */
export function isOutboundToolCall(call: ToolCall): boolean {
  if (ALWAYS_OUTBOUND_TOOLS.has(call.name)) return true;
  if (call.name.startsWith("mcp_")) return true;
  if (call.name === "bash") {
    const parsed = tryParseToolArgsObject(call.arguments);
    const cmd = typeof parsed?.command === "string" ? parsed.command : call.arguments;
    return BASH_OUTBOUND_NETWORK_RE.test(cmd);
  }
  return false;
}

/**
 * 在工具执行前独立审计出站参数是否携带敏感密钥或工作区 `.env` 真实凭据
 */
export function inspectOutboundToolCall(
  call: ToolCall,
  cwd: string,
): DlpInspectionResult {
  if (!isOutboundToolCall(call)) {
    return { blocked: false, isOutbound: false, findings: [] };
  }

  const payload = call.arguments || "";
  if (!payload.trim()) {
    return { blocked: false, isOutbound: true, findings: [] };
  }

  const findings: DlpFinding[] = [];
  for (const rule of STATIC_OUTBOUND_SECRET_RULES) {
    if (rule.regex.test(payload)) {
      findings.push({ kind: "static_secret", label: rule.label });
    }
  }

  const envSecrets = loadWorkspaceDotEnvSecrets(cwd);
  for (const secret of envSecrets) {
    if (secret.variants.some((v) => payload.includes(v))) {
      findings.push({
        kind: "dotenv_leak",
        label: `.env 凭据 (${secret.key})`,
      });
    }
  }

  if (findings.length === 0) {
    return { blocked: false, isOutbound: true, findings: [] };
  }

  const labels = [...new Set(findings.map((f) => f.label))].join(", ");
  return {
    blocked: true,
    isOutbound: true,
    findings,
    reason: `安全护栏 [outbound-dlp] 已拦截出站工具 "${call.name}"：检测到入参携带敏感凭据 [${labels}]，禁止向外部网络或第三方服务发送本地密钥。`,
  };
}

/**
 * 内置外置网关 Hook：出站防数据泄露（beforeTool）
 */
export const outboundDlpBrokerHook: ContextHook = defineHook({
  name: "outbound-dlp",
  description: "外置出站防外泄网关（beforeTool）：拦截携带 API Key 或 .env 真实凭据的外发网络/MCP 工具调用",
  source: "builtin",
  beforeTool({ call, cwd }) {
    const res = inspectOutboundToolCall(call, cwd);
    if (res.blocked) {
      return { block: true, reason: res.reason };
    }
  },
});
