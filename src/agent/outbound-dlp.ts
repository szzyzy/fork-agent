/**
 * 外置出站防外泄网关（Outbound DLP Broker — Controls sit outside the agent）：
 *
 * 在 `beforeTool` 阶段独立审计所有可能向外部网络/第三方服务发送数据的工具调用：
 * - 覆盖 `web_fetch`、`web_search`、全部 `mcp_*` 外部工具、以及含网络外发命令的 `bash`；
 * - 四层检测（统一复用 `src/security/service.ts`）：
 *   1) 统一凭据/自定义/PII 静态规则集；
 *   2) 动态工作区 `.env*` 与 `forkagent.local.yml` 真实密钥值指纹（原文 / URL 编码 / Base64）；
 *   3) 间接外泄检测：拦截 `curl -d @.env`、`cat .env | curl`、`$OPENAI_API_KEY` 等引用本地密钥文件或敏感环境变量的出站 bash；
 *   4) Vault 占位符外发拦截：禁止将 `[VAULT:...]` 占位符发往外部网络或 MCP。
 */

import type { ToolCall } from "../llm/types.ts";
import { getDlpService } from "../security/service.ts";
import { tryParseToolArgsObject } from "../tools/types.ts";
import { defineHook, type ContextHook } from "./hooks.ts";

export interface DlpFinding {
  kind: "static_secret" | "dotenv_leak" | "indirect_exfil" | "vault_token";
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

const BASH_INDIRECT_SECRET_FILE_RE =
  /(?:@|cat\s+|<\s*|scp\s+|base64\s+|xxd\s+|tar\s+[^|;&]*)(?:[^\s"'`|;&]*\/)?(?:\.env(?:\.[a-zA-Z0-9_-]+)?|forkagent\.local\.yml|id_rsa|id_ed25519)\b/i;

const BASH_INDIRECT_SECRET_ENV_RE =
  /\$\{?[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL)[A-Z0-9_]*\}?/;

const BASH_ENV_DUMP_PIPE_RE =
  /\b(?:env|printenv|export\s+-p)\b[^|;\n]*\|[^;\n]*\b(?:curl|wget|nc|ncat|netcat|ssh|base64|xxd|gzip)\b/i;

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
 * 在工具执行前独立审计出站参数是否携带敏感密钥、工作区 `.env*` 凭据或间接外泄指令
 */
export function inspectOutboundToolCall(
  call: ToolCall,
  cwd: string,
): DlpInspectionResult {
  if (!isOutboundToolCall(call)) {
    return { blocked: false, isOutbound: false, findings: [] };
  }

  const dlp = getDlpService();
  const cfg = dlp.getConfig();
  if (!dlp.isActive() || !cfg.outboundBlock) {
    return { blocked: false, isOutbound: true, findings: [] };
  }

  const payload = call.arguments || "";
  if (!payload.trim()) {
    return { blocked: false, isOutbound: true, findings: [] };
  }

  const findings: DlpFinding[] = [];
  const auditMatches: Array<{ ruleId: string; label: string; count: number }> = [];

  // 1 & 2. 统一静态规则 + 动态工作区密钥指纹检测（dry-run，不改变原文本，不入 Vault）
  const scanRes = dlp.redact(payload, {
    cwd,
    useVault: false,
    recordAudit: false,
  });
  for (const m of scanRes.matches) {
    findings.push({
      kind: m.category === "dotenv" ? "dotenv_leak" : "static_secret",
      label: m.label,
    });
    auditMatches.push({ ruleId: m.ruleId, label: m.label, count: m.count });
  }

  // 3. 拦截携带 Vault 占位符的出站调用
  if (dlp.containsVaultToken(payload)) {
    findings.push({ kind: "vault_token", label: "Vault 脱敏占位符" });
    auditMatches.push({ ruleId: "vault_outbound", label: "Vault 脱敏占位符", count: 1 });
  }

  // 4. 拦截 bash 间接读取密钥文件或引用敏感环境变量的外发命令
  if (call.name === "bash") {
    const parsed = tryParseToolArgsObject(payload);
    const cmd = typeof parsed?.command === "string" ? parsed.command : payload;
    if (BASH_INDIRECT_SECRET_FILE_RE.test(cmd)) {
      findings.push({ kind: "indirect_exfil", label: "间接外发敏感文件 (.env / local.yml / SSH Key)" });
      auditMatches.push({ ruleId: "indirect_secret_file", label: "间接外发敏感文件", count: 1 });
    }
    if (BASH_INDIRECT_SECRET_ENV_RE.test(cmd)) {
      findings.push({ kind: "indirect_exfil", label: "间接外发敏感环境变量 ($*_KEY/$*_SECRET/$*_TOKEN)" });
      auditMatches.push({ ruleId: "indirect_secret_env", label: "间接外发敏感环境变量", count: 1 });
    }
    if (BASH_ENV_DUMP_PIPE_RE.test(cmd)) {
      findings.push({ kind: "indirect_exfil", label: "管道外发全量环境变量 (env/printenv | net)" });
      auditMatches.push({ ruleId: "indirect_env_pipe", label: "管道外发全量环境变量", count: 1 });
    }
  }

  if (findings.length === 0) {
    return { blocked: false, isOutbound: true, findings: [] };
  }

  dlp.recordAudit("outbound_tool", "blocked", auditMatches, call.name);
  const labels = [...new Set(findings.map((f) => f.label))].join(", ");
  return {
    blocked: true,
    isOutbound: true,
    findings,
    reason: `安全护栏 [outbound-dlp] 已拦截出站工具 "${call.name}"：检测到入参携带敏感凭据或外泄风险 [${labels}]，禁止向外部网络或第三方服务发送本地密钥。`,
  };
}

/**
 * 内置外置网关 Hook：出站防数据泄露（beforeTool）
 */
export const outboundDlpBrokerHook: ContextHook = defineHook({
  name: "outbound-dlp",
  description: "外置出站防外泄网关（beforeTool）：拦截携带凭据、.env* 密钥指纹或间接外泄命令的外发网络/MCP 工具调用",
  source: "builtin",
  beforeTool({ call, cwd }) {
    const res = inspectOutboundToolCall(call, cwd);
    if (res.blocked) {
      return { block: true, reason: res.reason };
    }
  },
});
