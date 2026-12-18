/**
 * 内置脱敏与防外泄管理工具（dlp_manage）
 *
 * 允许用户通过自然语言委托 Agent 查看/测试/管理统一脱敏服务（DlpService）：
 * - 查询状态、规则清单、审计日志与可逆 Vault 掩码条目；
 * - 干跑测试文本脱敏效果；
 * - 动态切换模式（redact / block / reversible / off）、开关 PII、启停规则、增删自定义规则与白名单、清空 Vault。
 * 绝不回显任何明文密钥。
 */

import { getDlpService } from "../security/service.ts";
import type { DlpMode } from "../security/types.ts";
import type { Tool, ToolContext, ToolResult } from "./types.ts";

type ActionHandler = (
  args: Record<string, unknown>,
  ctx: ToolContext,
) => ToolResult;

const VALID_MODES = new Set<DlpMode>(["off", "redact", "block", "reversible"]);

function handleStatus(_args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const dlp = getDlpService();
  const cfg = dlp.getConfig();
  const rules = dlp.listRules();
  const enabledCount = rules.filter((r) => r.enabled).length;
  const envSecrets = dlp.getWorkspaceSecrets(ctx.cwd);
  const stats = dlp.getStats();

  const lines = [
    `[DLP 脱敏与防外泄服务状态]`,
    `- 运行模式: ${cfg.mode} (active=${dlp.isActive()})`,
    `- 开关状态: pii=${cfg.pii} | entropy=${cfg.entropyDetection} | scanEnvFiles=${cfg.scanEnvFiles} | llmGuard=${cfg.llmGuard} | persistGuard=${cfg.persistGuard} | outboundBlock=${cfg.outboundBlock}`,
    `- 生效规则: ${enabledCount}/${rules.length} 条（自定义 ${cfg.customRules.length} 条，白名单 ${cfg.allowlist.length} 条）`,
    `- 工作区密钥指纹: ${envSecrets.length} 条（扫描 .env* 与 forkagent.local.yml）`,
    `- 会话 Vault 保险库: ${dlp.listVault().length} 条占位映射`,
    `- 累计拦截/脱敏命中: ${stats.totalHits} 次（最近审计记录 ${stats.recentAuditCount} 条${cfg.auditFile ? `，落盘: ${cfg.auditFile}` : ""}）`,
  ];
  return { output: lines.join("\n") };
}

function handleTest(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const sample = typeof args.text === "string" ? args.text : "";
  if (!sample) {
    return { output: "Error: action=test 需要提供 text 参数", isError: true };
  }
  const dlp = getDlpService();
  const res = dlp.redact(sample, {
    stage: "manual_test",
    target: "dlp_manage:test",
    cwd: ctx.cwd,
    useVault: false,
    recordAudit: false,
  });
  const matchedDesc =
    res.matches.length > 0
      ? res.matches.map((m) => `${m.ruleId} (${m.label}) ×${m.count}`).join(", ")
      : "无命中";
  return {
    output: [
      `[DLP 干跑测试结果]`,
      `- 命中规则: ${matchedDesc}`,
      `- 脱敏后文本:\n${res.text}`,
    ].join("\n"),
  };
}

function handleRules(): ToolResult {
  const rules = getDlpService().listRules();
  const lines = rules.map(
    (r) =>
      `${r.enabled ? "✓" : "○"} ${r.id} [${r.category}/${r.source}] — ${r.label}`,
  );
  return { output: [`[DLP 规则清单 (${rules.length} 条)]`, ...lines].join("\n") };
}

function handleSetMode(args: Record<string, unknown>): ToolResult {
  const mode = String(args.mode ?? "").trim().toLowerCase() as DlpMode;
  if (!VALID_MODES.has(mode)) {
    return {
      output: `Error: 无效 mode "${mode}"，可选：redact | block | reversible`,
      isError: true,
    };
  }
  if (mode === "off") {
    return {
      output:
        "Error: 安全策略禁止模型通过工具自行关闭 DLP（mode=off），请由用户在终端手动执行 `/dlp mode off`。",
      isError: true,
    };
  }
  getDlpService().setMode(mode);
  return { output: `已将 DLP 脱敏模式切换为 [${mode}]。` };
}

function handleTogglePii(args: Record<string, unknown>): ToolResult {
  if (typeof args.enabled !== "boolean") {
    return { output: "Error: action=toggle_pii 需要布尔参数 enabled", isError: true };
  }
  getDlpService().setPiiEnabled(args.enabled);
  return { output: `已${args.enabled ? "开启" : "关闭"} PII（手机号/身份证/邮箱/内网 IP）脱敏规则。` };
}

function handleToggleRule(enabled: boolean): ActionHandler {
  return (args) => {
    const ruleId = String(args.rule_id ?? "").trim();
    if (!ruleId) {
      return { output: "Error: 缺少 rule_id 参数", isError: true };
    }
    const ok = getDlpService().setRuleEnabled(ruleId, enabled);
    if (!ok) {
      return { output: `Error: 未找到规则 "${ruleId}"`, isError: true };
    }
    return { output: `已${enabled ? "启用" : "禁用"}规则 [${ruleId}]。` };
  };
}

function handleAddRule(args: Record<string, unknown>): ToolResult {
  const id = String(args.rule_id ?? "").trim();
  const pattern = String(args.pattern ?? "").trim();
  const label = String(args.label ?? id).trim();
  const replacement =
    typeof args.replacement === "string" && args.replacement.trim()
      ? args.replacement.trim()
      : undefined;
  if (!id || !pattern) {
    return {
      output: "Error: action=add_rule 需要提供 rule_id 与 pattern 参数",
      isError: true,
    };
  }
  const res = getDlpService().addCustomRule({ id, label, pattern, replacement });
  if (!res.ok) {
    return { output: `Error: ${res.error}`, isError: true };
  }
  return { output: `已添加/更新自定义脱敏规则 [${id}] (${label})。` };
}

function handleRemoveRule(args: Record<string, unknown>): ToolResult {
  const id = String(args.rule_id ?? "").trim();
  if (!id) return { output: "Error: 缺少 rule_id 参数", isError: true };
  const removed = getDlpService().removeCustomRule(id);
  return removed
    ? { output: `已移除自定义规则 [${id}]。` }
    : { output: `Error: 未找到自定义规则 "${id}"`, isError: true };
}

function handleAllowlist(add: boolean): ActionHandler {
  return (args) => {
    const pattern = String(args.pattern ?? "").trim();
    if (!pattern) return { output: "Error: 缺少 pattern 参数", isError: true };
    const dlp = getDlpService();
    const changed = add ? dlp.addAllowlist(pattern) : dlp.removeAllowlist(pattern);
    if (!changed) {
      return {
        output: add ? `白名单中已存在 "${pattern}"` : `白名单中未找到 "${pattern}"`,
      };
    }
    return { output: `已${add ? "添加" : "移除"}白名单项: ${pattern}` };
  };
}

function handleAudit(args: Record<string, unknown>): ToolResult {
  const limit = Number(args.limit) || 15;
  const entries = getDlpService().getAuditLog(limit);
  if (entries.length === 0) {
    return { output: "暂无 DLP 脱敏或拦截审计记录。" };
  }
  const lines = entries.map(
    (e) =>
      `- [${e.ts}] stage=${e.stage} action=${e.action}${e.target ? ` target=${e.target}` : ""} count=${e.count} rules=[${e.ruleIds.join(", ")}]`,
  );
  return { output: [`[DLP 审计日志（最近 ${entries.length} 条）]`, ...lines].join("\n") };
}

function handleVaultList(): ToolResult {
  const entries = getDlpService().listVault();
  if (entries.length === 0) {
    return { output: "会话可逆保险库（Vault）当前为空。" };
  }
  const lines = entries.map(
    (e) => `- ${e.token} ← ${e.preview} (${e.ruleId} / ${e.label})`,
  );
  return { output: [`[会话 Vault 掩码映射 (${entries.length} 条)]`, ...lines].join("\n") };
}

function handleVaultClear(): ToolResult {
  const count = getDlpService().clearVault();
  return { output: `已清空会话 Vault 保险库（释放 ${count} 条映射）。` };
}

function handleSave(_args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const target = getDlpService().saveConfig(`${ctx.cwd}/forkagent.yml`);
  return { output: `已将当前 DLP 配置持久化写入: ${target}` };
}

const ACTION_HANDLERS: Record<string, ActionHandler> = {
  status: handleStatus,
  test: handleTest,
  rules: handleRules,
  set_mode: handleSetMode,
  toggle_pii: handleTogglePii,
  enable_rule: handleToggleRule(true),
  disable_rule: handleToggleRule(false),
  add_rule: handleAddRule,
  remove_rule: handleRemoveRule,
  allowlist_add: handleAllowlist(true),
  allowlist_remove: handleAllowlist(false),
  audit: handleAudit,
  vault_list: handleVaultList,
  vault_clear: handleVaultClear,
  save: handleSave,
};

export function createDlpManageTool(): Tool {
  return {
    readOnly: false,
    dangerous: true,
    definition: {
      name: "dlp_manage",
      description:
        "管理与诊断统一脱敏防外泄服务（DLP）：查看状态/规则/审计/Vault 掩码映射、干跑测试文本脱敏、切换模式(redact|block|reversible|off)、开关 PII、增删自定义规则与白名单。",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: Object.keys(ACTION_HANDLERS),
            description: "操作类型",
          },
          mode: {
            type: "string",
            enum: ["off", "redact", "block", "reversible"],
            description: "action=set_mode 时的目标模式",
          },
          enabled: {
            type: "boolean",
            description: "action=toggle_pii 时的开关状态",
          },
          rule_id: {
            type: "string",
            description: "规则 ID（用于 enable_rule / disable_rule / add_rule / remove_rule）",
          },
          label: {
            type: "string",
            description: "自定义规则展示名称（action=add_rule）",
          },
          pattern: {
            type: "string",
            description: "正则表达式或白名单匹配项（add_rule / allowlist_add / allowlist_remove）",
          },
          replacement: {
            type: "string",
            description: "自定义规则替换占位符（可选，action=add_rule）",
          },
          text: {
            type: "string",
            description: "待测试脱敏效果的样本文本（action=test）",
          },
          limit: {
            type: "integer",
            description: "审计日志返回条数（默认 15，action=audit）",
          },
        },
        required: ["action"],
      },
    },
    async execute(args, ctx) {
      const action = String(args.action ?? "").trim().toLowerCase();
      const handler = ACTION_HANDLERS[action];
      if (!handler) {
        return {
          output: `Error: 未知 action "${action}"，可选：${Object.keys(ACTION_HANDLERS).join(" | ")}`,
          isError: true,
        };
      }
      return handler(args, ctx);
    },
  };
}
