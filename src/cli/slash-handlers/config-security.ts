import { join } from "node:path";
import {
  buildSyntheticToolCall,
  savePermissionRulesToFile,
  validatePermissionRule,
  type PermissionCheckAction,
  type PermissionMode,
} from "../../agent/permission.ts";
import { getDlpService } from "../../security/service.ts";
import type { DlpMode } from "../../security/types.ts";
import { ANSI } from "../turn-runner.ts";
import type { ParsedSlashInput, SlashCommandContext } from "./types.ts";

/**
 * 安全与治理类配置斜杠命令：`/dlp`、`/guard`、`/permissions`；未命中返回 null。
 */
export function handleConfigSecuritySlashCommand(
  parsed: ParsedSlashInput,
  ctx: SlashCommandContext,
): boolean | null {
  const { cmd, rest, arg } = parsed;

  switch (cmd) {
    case "/dlp": {
      const cfg = ctx.getConfig();
      const dlp = getDlpService();
      const trimmed = arg.trim();
      const spaceIdx = trimmed.indexOf(" ");
      const sub =
        (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase() ||
        "status";
      const subRest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

      const syncConfig = () => {
        cfg.dlp = dlp.getConfig();
      };

      const handlers: Record<string, () => void> = {
        status: () => {
          const dcfg = dlp.getConfig();
          const rules = dlp.listRules();
          const enabledCount = rules.filter((r) => r.enabled).length;
          const envSecrets = dlp.getWorkspaceSecrets(cfg.cwd);
          const stats = dlp.getStats();
          console.log(
            `${ANSI.cyan}🛡 统一脱敏与防外泄服务（DLP）${ANSI.reset} 当前模式：${ANSI.green}[${dcfg.mode}]${ANSI.reset} ${ANSI.dim}(active=${dlp.isActive()})${ANSI.reset}`,
          );
          console.log(
            `${ANSI.dim}  开关：pii=${dcfg.pii} | entropy=${dcfg.entropyDetection} | scanEnvFiles=${dcfg.scanEnvFiles} | llmGuard=${dcfg.llmGuard} | persistGuard=${dcfg.persistGuard} | outboundBlock=${dcfg.outboundBlock}${ANSI.reset}`,
          );
          console.log(
            `${ANSI.dim}  规则：${enabledCount}/${rules.length} 启用（自定义 ${dcfg.customRules.length}，白名单 ${dcfg.allowlist.length}）| 工作区密钥指纹：${envSecrets.length} 条 | Vault：${dlp.listVault().length} 条 | 累计命中：${stats.totalHits} 次${ANSI.reset}`,
          );
          console.log(
            `${ANSI.dim}  用法：/dlp [status|mode|pii|rules|enable|disable|allow|unallow|test|audit|vault|save]（/dlp save 可持久化到 forkagent.yml）${ANSI.reset}\n`,
          );
        },
        mode: () => {
          const next = subRest.toLowerCase() as DlpMode;
          const valid: Record<DlpMode, string> = {
            redact: "自动脱敏工具输出/LLM 上下文/落盘，并拦截携带密钥的出站工具",
            block: "严格模式：发往外部 LLM 检测到敏感凭据直接阻断",
            reversible: "可逆保险库：模型仅见 [VAULT:...] 占位符，本地非出站工具自动还原",
            off: "已关闭 DLP 脱敏与拦截护栏",
          };
          if (!(next in valid)) {
            console.log(
              `${ANSI.yellow}用法：/dlp mode <redact|block|reversible|off>${ANSI.reset}\n`,
            );
            return;
          }
          dlp.setMode(next);
          syncConfig();
          const color = next === "off" ? ANSI.yellow : ANSI.green;
          console.log(
            `${color}已切换 DLP 模式为 [${next}]${ANSI.reset} ${ANSI.dim}— ${valid[next]}${ANSI.reset}\n`,
          );
        },
        pii: () => {
          const val = subRest.toLowerCase();
          if (val !== "on" && val !== "off") {
            console.log(`${ANSI.yellow}用法：/dlp pii <on|off>${ANSI.reset}\n`);
            return;
          }
          dlp.setPiiEnabled(val === "on");
          syncConfig();
          console.log(
            `${ANSI.green}已${val === "on" ? "开启" : "关闭"} PII（手机号/身份证/邮箱/内网 IP）脱敏规则${ANSI.reset}\n`,
          );
        },
        rules: () => {
          const rules = dlp.listRules();
          console.log(`${ANSI.cyan}DLP 脱敏规则清单（${rules.length} 条）${ANSI.reset}`);
          for (const r of rules) {
            const mark = r.enabled
              ? `${ANSI.green}✓${ANSI.reset}`
              : `${ANSI.dim}○${ANSI.reset}`;
            console.log(
              `  ${mark} ${r.id.padEnd(24)} ${ANSI.dim}[${r.category}/${r.source}]${ANSI.reset} ${r.label}`,
            );
          }
          console.log("");
        },
        enable: () => {
          if (!subRest) {
            console.log(`${ANSI.yellow}用法：/dlp enable <ruleId>${ANSI.reset}\n`);
            return;
          }
          const ok = dlp.setRuleEnabled(subRest, true);
          syncConfig();
          console.log(
            ok
              ? `${ANSI.green}已启用规则 [${subRest}]${ANSI.reset}\n`
              : `${ANSI.yellow}未找到规则 "${subRest}"，请用 /dlp rules 查看可用 ID${ANSI.reset}\n`,
          );
        },
        disable: () => {
          if (!subRest) {
            console.log(`${ANSI.yellow}用法：/dlp disable <ruleId>${ANSI.reset}\n`);
            return;
          }
          const ok = dlp.setRuleEnabled(subRest, false);
          syncConfig();
          console.log(
            ok
              ? `${ANSI.yellow}已禁用规则 [${subRest}]${ANSI.reset}\n`
              : `${ANSI.yellow}未找到规则 "${subRest}"，请用 /dlp rules 查看可用 ID${ANSI.reset}\n`,
          );
        },
        allow: () => {
          if (!subRest) {
            const list = dlp.getConfig().allowlist;
            console.log(
              list.length > 0
                ? `${ANSI.cyan}当前白名单：${ANSI.reset}${list.join(", ")}\n`
                : `${ANSI.dim}当前白名单为空，用法：/dlp allow <子串或/regex/flags>${ANSI.reset}\n`,
            );
            return;
          }
          const added = dlp.addAllowlist(subRest);
          syncConfig();
          console.log(
            added
              ? `${ANSI.green}已添加白名单：${subRest}${ANSI.reset}\n`
              : `${ANSI.dim}白名单中已存在：${subRest}${ANSI.reset}\n`,
          );
        },
        unallow: () => {
          if (!subRest) {
            console.log(`${ANSI.yellow}用法：/dlp unallow <pattern>${ANSI.reset}\n`);
            return;
          }
          const removed = dlp.removeAllowlist(subRest);
          syncConfig();
          console.log(
            removed
              ? `${ANSI.green}已移除白名单：${subRest}${ANSI.reset}\n`
              : `${ANSI.yellow}白名单中未找到：${subRest}${ANSI.reset}\n`,
          );
        },
        test: () => {
          if (!subRest) {
            console.log(`${ANSI.yellow}用法：/dlp test <待检测样本文本>${ANSI.reset}\n`);
            return;
          }
          const res = dlp.redact(subRest, {
            stage: "manual_test",
            target: "/dlp test",
            cwd: cfg.cwd,
            useVault: false,
            recordAudit: false,
          });
          const hitText =
            res.matches.length > 0
              ? res.matches.map((m) => `${m.ruleId}×${m.count}`).join(", ")
              : "无命中";
          console.log(`${ANSI.cyan}命中规则：${ANSI.reset}${hitText}`);
          console.log(`${ANSI.cyan}脱敏结果：${ANSI.reset}${res.text}\n`);
        },
        audit: () => {
          const entries = dlp.getAuditLog(15);
          if (entries.length === 0) {
            console.log(`${ANSI.dim}暂无 DLP 脱敏或拦截审计记录。${ANSI.reset}\n`);
            return;
          }
          console.log(`${ANSI.cyan}DLP 最近审计日志（${entries.length} 条）${ANSI.reset}`);
          for (const e of entries) {
            console.log(
              `  ${ANSI.dim}${e.ts}${ANSI.reset} [${e.stage}/${e.action}]${e.target ? ` ${e.target}` : ""} count=${e.count} rules=[${e.ruleIds.join(", ")}]`,
            );
          }
          console.log("");
        },
        vault: () => {
          if (subRest.toLowerCase() === "clear") {
            const count = dlp.clearVault();
            console.log(
              `${ANSI.green}已清空会话 Vault 保险库（释放 ${count} 条映射）。${ANSI.reset}\n`,
            );
            return;
          }
          const entries = dlp.listVault();
          if (entries.length === 0) {
            console.log(
              `${ANSI.dim}会话 Vault 保险库当前为空（切换 /dlp mode reversible 后自动启用）。${ANSI.reset}\n`,
            );
            return;
          }
          console.log(
            `${ANSI.cyan}会话 Vault 掩码映射（${entries.length} 条，绝不展示完整明文）${ANSI.reset}`,
          );
          for (const e of entries) {
            console.log(
              `  ${e.token} ← ${e.preview} ${ANSI.dim}(${e.ruleId}${e.sessionId ? ` · ${e.sessionId}` : ""})${ANSI.reset}`,
            );
          }
          console.log("");
        },
        save: () => {
          const target = dlp.saveConfig(join(cfg.cwd, "forkagent.yml"));
          syncConfig();
          console.log(
            `${ANSI.green}已将当前 DLP 配置持久化写入 ${target}${ANSI.reset}\n`,
          );
        },
      };

      const fn = handlers[sub];
      if (!fn) {
        console.log(
          `${ANSI.yellow}未知子命令 "${sub}"，可选：status | mode | pii | rules | enable | disable | allow | unallow | test | audit | vault | save${ANSI.reset}\n`,
        );
        return false;
      }
      fn();
      return false;
    }

    case "/guard": {
      const cfg = ctx.getConfig();
      const sub = arg.trim().toLowerCase();
      const modeDesc: Record<"auto" | "ask" | "off", string> = {
        auto: "智能防越权（明确讨论/只读句物理裁剪写工具，边界讨论句写前弹窗确认）",
        ask: "保守确认（不隐藏写工具，凡讨论态触发写操作一律弹窗确认）",
        off: "已关闭（完全交由当前 /mode 权限模式决定）",
      };
      if (!sub || sub === "status") {
        console.log(
          `${ANSI.cyan}🛡 防越权写护栏（Write Guard）${ANSI.reset} 当前模式：${ANSI.green}[${cfg.writeGuardMode}]${ANSI.reset} ${ANSI.dim}— ${modeDesc[cfg.writeGuardMode]}${ANSI.reset}`,
        );
        console.log(
          `${ANSI.dim}用法：/guard [status|auto|ask|off]（持久化请配置 forkagent.yml 的 agent.write_guard）${ANSI.reset}\n`,
        );
        return false;
      }
      const nextModeMap: Record<string, "auto" | "ask" | "off"> = {
        auto: "auto",
        on: "auto",
        ask: "ask",
        off: "off",
      };
      const nextMode = nextModeMap[sub];
      if (!nextMode) {
        console.log(
          `${ANSI.yellow}未知参数 "${arg}"，可选：status | auto | ask | off${ANSI.reset}\n`,
        );
        return false;
      }
      cfg.writeGuardMode = nextMode;
      const color = nextMode === "off" ? ANSI.yellow : ANSI.green;
      console.log(
        `${color}已切换防越权写护栏为 [${nextMode}]${ANSI.reset} ${ANSI.dim}— ${modeDesc[nextMode]}${ANSI.reset}\n`,
      );
      return false;
    }

    case "/permissions": {
      const sub = (rest[0] ?? "list").toLowerCase();
      const summary = ctx.getPermissionSummary?.();
      const saveFlag = rest.includes("--save") || rest.includes("-s");
      const allFlag = rest.includes("--all");
      const ruleText = rest
        .slice(1)
        .filter((t) => t !== "--save" && t !== "-s" && t !== "--all")
        .join(" ")
        .trim();

      const persistIfNeeded = (): void => {
        if (!saveFlag || !summary) return;
        const localCfgPath = join(ctx.getConfig().cwd, "forkagent.local.yml");
        savePermissionRulesToFile(localCfgPath, summary.rules);
        ctx.refreshFingerprint();
        console.log(`${ANSI.dim}  已持久化至 ${localCfgPath}${ANSI.reset}`);
      };

      const printList = (): void => {
        const mode = ctx.getPermissionMode();
        const rules = summary?.rules ??
          ctx.getConfig().permissions ?? { allow: [], deny: [] };
        const sessionAllowed = summary?.sessionAllowed ?? [];
        const stats = summary?.getStats();
        console.log(
          `\n${ANSI.cyan}🛡 权限引擎概览${ANSI.reset} ${ANSI.dim}(模式: ${mode} · 规则: ${rules.allow.length + rules.deny.length} 条${stats ? ` · 编译 ${stats.compileMs}ms` : ""})${ANSI.reset}`,
        );
        if (stats) {
          console.log(`  ${ANSI.dim}项目根目录${ANSI.reset}: ${stats.cwd}`);
          console.log(
            `  ${ANSI.dim}本会话判定${ANSI.reset}: ${ANSI.green}ACCEPT ${stats.decisions.accepted}${ANSI.reset} · ` +
              `${ANSI.red}REJECT ${stats.decisions.rejected}${ANSI.reset} · ` +
              `${ANSI.yellow}ASK ${stats.decisions.asked}${ANSI.reset} ${ANSI.dim}(共 ${stats.decisions.total} 次)${ANSI.reset}`,
          );
        }
        console.log(
          `  ${ANSI.green}allow (${rules.allow.length})${ANSI.reset}: ${rules.allow.length > 0 ? rules.allow.join(", ") : `${ANSI.dim}(无)${ANSI.reset}`}`,
        );
        console.log(
          `  ${ANSI.red}deny  (${rules.deny.length})${ANSI.reset}: ${rules.deny.length > 0 ? rules.deny.join(", ") : `${ANSI.dim}(无)${ANSI.reset}`}`,
        );
        console.log(
          `  ${ANSI.yellow}本会话临时放行${ANSI.reset}: ${sessionAllowed.length > 0 ? sessionAllowed.join(", ") : `${ANSI.dim}(无)${ANSI.reset}`}`,
        );
        const overrides = summary?.overrideRules ?? [];
        if (overrides.length > 0) {
          console.log(
            `  ${ANSI.cyan}本会话范围覆盖 (${overrides.length})${ANSI.reset}: ${overrides.join(", ")}`,
          );
        }
        console.log(
          `${ANSI.dim}子命令: allow | deny | remove | check <工具> [目标] | report [--tool write|edit|read] | log [N] | reset [--all]${ANSI.reset}\n`,
        );
      };

      const addHandler = (kind: "allow" | "deny"): void => {
        const check = validatePermissionRule(ruleText);
        if (!check.ok) {
          console.log(`${ANSI.yellow}${check.error}${ANSI.reset}\n`);
          return;
        }
        if (!summary) {
          console.log(
            `${ANSI.yellow}当前环境不支持动态修改权限规则。${ANSI.reset}\n`,
          );
          return;
        }
        const res = summary.addRule(kind, check.normalized);
        const tag =
          kind === "allow" ? `${ANSI.green}allow` : `${ANSI.red}deny`;
        console.log(
          res.added
            ? `${ANSI.green}✓ 已添加 ${tag}${ANSI.reset} 规则: ${res.rule}`
            : `${ANSI.dim}规则 "${res.rule}" 已存在于 ${kind} 列表。${ANSI.reset}`,
        );
        persistIfNeeded();
        console.log();
      };

      const handlers: Record<string, () => void> = {
        list: printList,
        ls: printList,
        allow: () => addHandler("allow"),
        "add-allow": () => addHandler("allow"),
        deny: () => addHandler("deny"),
        "add-deny": () => addHandler("deny"),
        remove: () => {
          if (!ruleText) {
            console.log(
              `${ANSI.yellow}用法: /permissions remove <规则> [--save]${ANSI.reset}\n`,
            );
            return;
          }
          if (!summary) return;
          const res = summary.removeRule(ruleText);
          if (res.removedFrom.length === 0) {
            console.log(
              `${ANSI.yellow}未在当前规则中找到 "${ruleText}"。${ANSI.reset}\n`,
            );
            return;
          }
          console.log(
            `${ANSI.green}✓ 已从 [${res.removedFrom.join("/")}] 移除规则: ${ruleText}${ANSI.reset}`,
          );
          persistIfNeeded();
          console.log();
        },
        check: () => {
          if (!summary) return;
          const argsTokens = rest.slice(1);
          let modeOverride: PermissionMode | undefined;
          const positional: string[] = [];
          for (let i = 0; i < argsTokens.length; i++) {
            const tok = argsTokens[i]!;
            if (tok === "--mode" || tok === "-m") {
              const val = argsTokens[i + 1]?.toLowerCase();
              if (val === "auto" || val === "plan" || val === "ask") {
                modeOverride = val;
                i++;
              }
              continue;
            }
            positional.push(tok);
          }
          const toolName = positional[0]?.trim();
          if (!toolName) {
            console.log(
              `${ANSI.yellow}用法: /permissions check <工具名> [目标参数] [--mode auto|plan|ask]（别名 test）${ANSI.reset}\n` +
                `${ANSI.dim}示例: /permissions check bash bun test | /permissions test write .env.local --mode ask${ANSI.reset}\n`,
            );
            return;
          }
          const targetArg = positional.slice(1).join(" ").trim();
          const call = buildSyntheticToolCall(toolName, targetArg);
          const verdict = summary.check(call, modeOverride);
          const badgeMap: Record<PermissionCheckAction, string> = {
            allow: `${ANSI.green}✓ ALLOW${ANSI.reset}`,
            deny: `${ANSI.red}⛔ REJECT${ANSI.reset}`,
            ask: `${ANSI.yellow}🛡 ASK (需审批)${ANSI.reset}`,
          };
          const effMode = modeOverride ?? ctx.getPermissionMode();
          const ruleInfo = verdict.matchedRule
            ? ` · 命中规则: ${verdict.matchedRule}`
            : "";
          const scopeTag =
            verdict.pathRelation === "outside_project"
              ? ` ${ANSI.yellow}[项目外路径]${ANSI.reset}`
              : verdict.pathRelation === "inside_project"
                ? ` ${ANSI.dim}[项目内]${ANSI.reset}`
                : "";
          console.log(
            `\n${badgeMap[verdict.action]} ${ANSI.cyan}[${toolName}]${ANSI.reset} ${verdict.normalizedTarget || targetArg || `${ANSI.dim}(无参数)${ANSI.reset}`}${scopeTag} ` +
              `${ANSI.dim}(mode=${effMode} · ${verdict.elapsedMs}ms${ruleInfo})${ANSI.reset}`,
          );
          console.log(`  ${ANSI.dim}${verdict.reason}${ANSI.reset}\n`);
        },
        report: () => {
          if (!summary) return;
          const argsTokens = rest.slice(1);
          let toolName = "write";
          let modeOverride: PermissionMode | undefined;
          for (let i = 0; i < argsTokens.length; i++) {
            const tok = argsTokens[i]!;
            if (tok === "--tool" || tok === "-t") {
              const v = argsTokens[i + 1]?.trim();
              if (v) {
                toolName = v;
                i++;
              }
              continue;
            }
            if (tok === "--mode" || tok === "-m") {
              const v = argsTokens[i + 1]?.toLowerCase();
              if (v === "auto" || v === "plan" || v === "ask") {
                modeOverride = v;
                i++;
              }
            }
          }
          const rep = summary.scanProjectImpact({
            tool: toolName,
            modeOverride,
            maxSamples: 12,
          });
          console.log(
            `\n${ANSI.cyan}📊 项目关联路径权限影响报告${ANSI.reset} ` +
              `${ANSI.dim}(tool=${rep.tool} · mode=${rep.mode} · 共扫描 ${rep.totalPaths} 条路径 [${rep.dirCount} 目录 / ${rep.fileCount} 文件] · ${rep.elapsedMs}ms)${ANSI.reset}`,
          );
          console.log(
            `  汇总: ${ANSI.green}✓ ACCEPT ${rep.acceptedCount}${ANSI.reset} · ` +
              `${ANSI.red}⛔ REJECT ${rep.rejectedCount}${ANSI.reset} · ` +
              `${ANSI.yellow}🛡 ASK ${rep.askedCount}${ANSI.reset}`,
          );
          if (rep.rejectedSamples.length > 0) {
            console.log(`  ${ANSI.red}⛔ 被拒绝 (REJECT) 路径样本:${ANSI.reset}`);
            for (const item of rep.rejectedSamples) {
              const icon = item.isDir ? "📁" : "📄";
              const rule = item.matchedRule
                ? ` ← ${item.matchedRule}`
                : ` (${item.source})`;
              console.log(
                `    ${icon} ${ANSI.red}${item.path}${ANSI.reset}${ANSI.dim}${rule}${ANSI.reset}`,
              );
            }
            if (rep.rejectedCount > rep.rejectedSamples.length) {
              console.log(
                `    ${ANSI.dim}... 另有 ${rep.rejectedCount - rep.rejectedSamples.length} 条 REJECT 路径${ANSI.reset}`,
              );
            }
          }
          if (rep.acceptedByRuleSamples.length > 0) {
            console.log(
              `  ${ANSI.green}✓ 命中 allow 规则 (ACCEPT) 路径样本:${ANSI.reset}`,
            );
            for (const item of rep.acceptedByRuleSamples) {
              const icon = item.isDir ? "📁" : "📄";
              console.log(
                `    ${icon} ${ANSI.green}${item.path}${ANSI.reset}${ANSI.dim} ← ${item.matchedRule}${ANSI.reset}`,
              );
            }
          }
          console.log();
        },
        log: () => {
          if (!summary) return;
          const limitNum = Number(rest[1] ?? "15");
          const limit =
            Number.isFinite(limitNum) && limitNum > 0
              ? Math.min(50, Math.floor(limitNum))
              : 15;
          const logs = summary.getRecentDecisions(limit);
          if (logs.length === 0) {
            console.log(`${ANSI.dim}本会话暂无工具权限判定记录。${ANSI.reset}\n`);
            return;
          }
          console.log(
            `\n${ANSI.cyan}🧾 最近 ${logs.length} 条权限判定审计日志${ANSI.reset}`,
          );
          const badgeMap: Record<PermissionCheckAction, string> = {
            allow: `${ANSI.green}✓ ACCEPT${ANSI.reset}`,
            deny: `${ANSI.red}⛔ REJECT${ANSI.reset}`,
            ask: `${ANSI.yellow}🛡 ASK   ${ANSI.reset}`,
          };
          for (const rec of logs) {
            const scope =
              rec.pathRelation === "outside_project"
                ? `${ANSI.yellow}[外]${ANSI.reset} `
                : "";
            const rule = rec.matchedRule
              ? ` ← ${rec.matchedRule}`
              : ` (${rec.source})`;
            console.log(
              `  ${badgeMap[rec.action]} ${ANSI.cyan}[${rec.tool}]${ANSI.reset} ${scope}${rec.target || "(无参数)"}` +
                `${ANSI.dim}${rule} · ${rec.elapsedMs}ms${ANSI.reset}`,
            );
          }
          console.log();
        },
        reset: () => {
          summary?.resetSessionApprovals();
          if (allFlag) {
            summary?.resetRuntimeRules();
            console.log(
              `${ANSI.green}已清空本会话临时放行并恢复为配置文件规则基线。${ANSI.reset}\n`,
            );
            return;
          }
          console.log(
            `${ANSI.green}已清空本会话临时放行的工具记录（加 --all 可同步重置动态增删的规则）。${ANSI.reset}\n`,
          );
        },
      };
      handlers.rm = handlers.remove!;
      handlers.del = handlers.remove!;
      handlers.clear = handlers.reset!;
      handlers.test = handlers.check!;
      handlers.impact = handlers.report!;
      handlers.scan = handlers.report!;
      handlers.audit = handlers.log!;
      handlers.history = handlers.log!;

      const run = handlers[sub];
      if (!run) {
        console.log(
          `${ANSI.yellow}未知子命令 "${sub}"。可用: list | allow | deny | remove | check | report | log | reset${ANSI.reset}\n`,
        );
        return false;
      }
      run();
      return false;
    }

    default:
      return null;
  }
}
