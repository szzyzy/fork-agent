import { basename } from "node:path";
import { getProjectDataDir } from "../../paths.ts";
import { stdout as output } from "node:process";
import type { PermissionMode } from "../../agent/permission.ts";
import {
  cleanAllPlans,
  listPlans,
  loadPlan,
  updatePlanStatus,
} from "../../agent/plan-store.ts";
import type { CerebellumHub } from "../../agent/cerebellum/index.ts";
import { learnSkillFromSession } from "../../agent/skill-learner.ts";
import { getPromptCacheManager } from "../../llm/prompt-cache.ts";
import { formatBytesCompact } from "../clipboard.ts";
import { formatHelpText } from "../commands.ts";
import { copyToClipboard } from "../markdown.ts";
import {
  detectInlineImageProtocol,
  getImageDimensions,
  openImageExternally,
  renderInlineImage,
} from "../preview.ts";
import { runCommandSelector } from "../selector-engine.ts";
import { formatRelativeTime } from "../session-picker.ts";
import { ANSI } from "../turn-runner.ts";
import type { ParsedSlashInput, SlashCommandContext } from "./types.ts";

/**
 * 技能、插件、Hook、工具、快照回滚、Plan、图片预览、复制与插件命令兜底处理器。
 */
export async function handleExtensionsSlashCommand(
  parsed: ParsedSlashInput,
  ctx: SlashCommandContext,
): Promise<boolean> {
  const { cmd, rest, arg } = parsed;
  const session = ctx.getSession();

  switch (cmd) {
    case "/learn": {
      const subCmd = rest[0]?.toLowerCase() ?? "";
      const learnSubHandlers: Record<string, () => boolean> = {
        stats: () => {
          const sum = ctx.getAdaptiveLearnerSummary?.();
          if (!sum) {
            console.log(`${ANSI.dim}当前环境未启用自适应学习账本。${ANSI.reset}\n`);
            return false;
          }
          const envLabel = sum.envTags.length > 0 ? sum.envTags.join(", ") : "(未识别)";
          console.log(
            `\n${ANSI.cyan}🧠 自适应学习账本${ANSI.reset} ${ANSI.dim}(CLI 环境栈: ${envLabel})${ANSI.reset}`,
          );
          if (sum.projectFilePath) {
            console.log(`  ${ANSI.dim}项目层 (2x)${ANSI.reset}: ${sum.projectFilePath}`);
          }
          console.log(`  ${ANSI.dim}全局层 (1x)${ANSI.reset}: ${sum.globalFilePath}`);
          console.log(
            `  已追踪技能: ${sum.trackedSkills} 个 · 路由纠偏特征: ${sum.trackedRouteSignatures} 条 ` +
              `${ANSI.dim}(快车道偏置 ${sum.fastBiasCount} / 慢车道偏置 ${sum.slowBiasCount})${ANSI.reset}`,
          );
          if (sum.topSkills.length > 0) {
            console.log(`  ${ANSI.green}高频常用技能:${ANSI.reset}`);
            for (const s of sum.topSkills) {
              const badge =
                s.override === "pin"
                  ? " 📌pin"
                  : s.override === "mute"
                    ? " 🔇mute"
                    : s.recentStreak <= -2
                      ? " ⚠熔断"
                      : "";
              console.log(
                `    $${s.name}${badge} ${ANSI.dim}(使用 ${s.hits} 次 · 成功率 ${Math.round(s.successRate * 100)}%)${ANSI.reset}`,
              );
            }
          }
          console.log(
            `${ANSI.dim}子命令: /learn stats | pin <名> | mute <名> | unpin <名> | export [路径] | import <路径> | reset${ANSI.reset}\n`,
          );
          return false;
        },
        pin: () => {
          const name = rest[1]?.trim().replace(/^\$/, "");
          if (!name) {
            console.log(`${ANSI.yellow}用法: /learn pin <技能名>（人工置顶推荐该技能）${ANSI.reset}\n`);
            return false;
          }
          ctx.setAdaptiveSkillOverride?.(name, "pin");
          console.log(`${ANSI.green}📌 已置顶技能 [$${name}]（下次推荐与路由将优先展示）。${ANSI.reset}\n`);
          return false;
        },
        mute: () => {
          const name = rest[1]?.trim().replace(/^\$/, "");
          if (!name) {
            console.log(`${ANSI.yellow}用法: /learn mute <技能名>（人工屏蔽该技能，不再优先推荐）${ANSI.reset}\n`);
            return false;
          }
          ctx.setAdaptiveSkillOverride?.(name, "mute");
          console.log(`${ANSI.yellow}🔇 已屏蔽技能 [$${name}]（可用 /learn unpin ${name} 恢复）。${ANSI.reset}\n`);
          return false;
        },
        unpin: () => {
          const name = rest[1]?.trim().replace(/^\$/, "");
          if (!name) {
            console.log(`${ANSI.yellow}用法: /learn unpin <技能名>（取消 pin/mute 人工覆盖）${ANSI.reset}\n`);
            return false;
          }
          ctx.setAdaptiveSkillOverride?.(name, null);
          console.log(`${ANSI.green}✓ 已取消技能 [$${name}] 的人工覆盖，恢复自动学习排序。${ANSI.reset}\n`);
          return false;
        },
        export: () => {
          const isGlobal = rest.includes("--global") || rest.includes("-g");
          const isProject = rest.includes("--project") || rest.includes("-p");
          const fileArg = rest
            .slice(1)
            .find((t) => !t.startsWith("-"))
            ?.trim();
          const outPath = fileArg || "forkagent-adaptive-bundle.json";
          const scope = isGlobal ? "global" : isProject ? "project" : "merged";
          try {
            const res = ctx.exportAdaptiveBundle?.(outPath, scope);
            console.log(
              `${ANSI.green}✓ 已导出脱敏学习包至 ${outPath}${ANSI.reset} ` +
                `${ANSI.dim}(scope=${scope} · ${res?.skillsCount ?? 0} 个技能偏好 / ${res?.routesCount ?? 0} 条路由特征，不含密钥与本机路径)${ANSI.reset}\n`,
            );
          } catch (err) {
            console.error(
              `${ANSI.red}[导出失败] ${err instanceof Error ? err.message : String(err)}${ANSI.reset}\n`,
            );
          }
          return false;
        },
        import: () => {
          const isReplace = rest.includes("--replace");
          const isGlobal = rest.includes("--global") || rest.includes("-g");
          const fileArg = rest
            .slice(1)
            .find((t) => !t.startsWith("-"))
            ?.trim();
          if (!fileArg) {
            console.log(
              `${ANSI.yellow}用法: /learn import <路径.json> [--replace] [--global]${ANSI.reset}\n`,
            );
            return false;
          }
          try {
            const res = ctx.importAdaptiveBundle?.(fileArg, {
              mode: isReplace ? "replace" : "merge",
              scope: isGlobal ? "global" : "project",
            });
            console.log(
              `${ANSI.green}✓ 已${isReplace ? "替换" : "合并"}导入学习包 ${fileArg}${ANSI.reset} ` +
                `${ANSI.dim}(${res?.skillsImported ?? 0} 个技能偏好 / ${res?.routesImported ?? 0} 条路由特征)${ANSI.reset}\n`,
            );
          } catch (err) {
            console.error(
              `${ANSI.red}[导入失败] ${err instanceof Error ? err.message : String(err)}${ANSI.reset}\n`,
            );
          }
          return false;
        },
        reset: () => {
          const isGlobal = rest.includes("--global") || rest.includes("-g");
          const isProject = rest.includes("--project") || rest.includes("-p");
          const scope = isGlobal ? "global" : isProject ? "project" : "both";
          ctx.resetAdaptiveLearner?.(scope);
          console.log(
            `${ANSI.green}✓ 已清空自适应学习账本 (scope=${scope})，恢复初始排序与路由偏置。${ANSI.reset}\n`,
          );
          return false;
        },
      };
      learnSubHandlers.status = learnSubHandlers.stats!;
      learnSubHandlers.clear = learnSubHandlers.reset!;
      learnSubHandlers.unmute = learnSubHandlers.unpin!;

      const subHandler = learnSubHandlers[subCmd];
      if (subHandler) return subHandler();

      const cfg = ctx.getConfig();
      let isGlobal = false;
      let isForce = false;
      let targetSkill: string | undefined;
      const topicParts: string[] = [];

      for (let i = 0; i < rest.length; i++) {
        const tok = rest[i]!;
        if (tok === "--global" || tok === "-g") {
          isGlobal = true;
          continue;
        }
        if (tok === "--force" || tok === "-f") {
          isForce = true;
          continue;
        }
        if (tok === "--update" || tok === "-u") {
          targetSkill = rest[i + 1];
          i++;
          continue;
        }
        topicParts.push(tok);
      }
      const topic = topicParts.join(" ").trim();
      const activeNames = ctx.getActiveSkills().map((s) => s.name);

      const msgs = session.getActiveMessages(cfg.systemPrompt);
      const modeHint = targetSkill
        ? `定向更新旧技能 [${targetSkill}]`
        : `总结可复用 Skill (${isGlobal ? "全局" : "项目级"})`;
      console.log(`${ANSI.dim}🧠 [小脑提炼中] 正在${modeHint}...${ANSI.reset}`);
      try {
        const hub = ctx.plugins.getService<CerebellumHub>("cerebellum");
        const runLearn = (clientArg = ctx.getClient(), fastArg = ctx.getFastModel()) =>
          learnSkillFromSession({
            client: clientArg,
            fastModel: fastArg,
            fallbackModel: ctx.getModel(),
            messages: msgs,
            cwd: cfg.cwd,
            scope: isGlobal ? "global" : "project",
            targetSkill,
            activeSkillNames: activeNames,
            topic: topic || undefined,
            existingSkills: cfg.skills,
            force: isForce,
          });
        let res: Awaited<ReturnType<typeof learnSkillFromSession>>;
        if (hub) {
          const hubRes = await hub.runAdhoc<
            Awaited<ReturnType<typeof learnSkillFromSession>>
          >({
            id: "skill.learn",
            priority: "P3",
            degradePolicy: "fallback-main",
            timeoutMs: 25_000,
            execute: async (execCtx) => {
              const out = await runLearn(execCtx.client, execCtx.model);
              return {
                value: out,
                summary: `${out.updated ? "更新" : "新建"}技能 ${out.name}`,
              };
            },
          });
          if (!hubRes.ok || !hubRes.value) {
            throw new Error(hubRes.error ?? "小脑技能提炼降级失败");
          }
          res = hubRes.value;
        } else {
          res = await runLearn();
        }
        ctx.refreshConfigNow();
        const verb = res.updated ? "已增量更新旧技能" : "已学会新技能";
        const verifiedBadge = res.verified
          ? `${ANSI.green}[已验证]${ANSI.reset}`
          : `${ANSI.yellow}[未验证]${ANSI.reset}`;
        console.log(
          `${ANSI.green}${verb} [${res.name}]${ANSI.reset} ${verifiedBadge} ${ANSI.dim}(${res.durationMs}ms)${ANSI.reset}`,
        );
        console.log(`  描述: ${res.description}`);
        if (res.changeSummary) {
          console.log(`  变更: ${res.changeSummary}`);
        }
        console.log(`  文件: ${res.filePath}`);
        console.log(
          `${ANSI.dim}  已自动热加载，下次对话可直接自动命中或用 $${res.name} 立即调用。${ANSI.reset}\n`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[学习失败] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/skill": {
      if (!arg) {
        const current = ctx.getActiveSkills();
        if (current.length === 0) {
          console.log(
            `${ANSI.dim}当前未挂载粘性技能。用法: /skill <技能名> | /skill off [技能名]，也可在对话中直接写 $技能名。${ANSI.reset}\n`,
          );
        } else {
          console.log(
            `${ANSI.dim}当前已激活粘性技能 (${current.length}): ${current.map((s) => s.name).join(", ")}（输入 /skill off 卸载）${ANSI.reset}\n`,
          );
        }
        return false;
      }
      if (rest[0] === "off" || rest[0] === "clear") {
        const target = rest[1]?.trim();
        const removed = ctx.deactivateSkill(target);
        console.log(
          removed > 0
            ? `${ANSI.yellow}已卸载 ${removed} 个粘性技能${target ? ` (${target})` : ""}。${ANSI.reset}\n`
            : `${ANSI.dim}没有匹配的可卸载技能。${ANSI.reset}\n`,
        );
        return false;
      }
      try {
        const hit = ctx.activateSkill(arg);
        console.log(
          `${ANSI.green}已激活粘性技能 [${hit.name}]${ANSI.reset} ${ANSI.dim}(${hit.filePath}，多轮保持，/skill off 可卸载)${ANSI.reset}\n`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[错误] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/skills": {
      const cfg = ctx.getConfig();
      if (cfg.skills.length === 0) {
        console.log(`${ANSI.yellow}未发现任何 skills/<name>/SKILL.md。${ANSI.reset}\n`);
        return false;
      }
      console.log(
        `${ANSI.dim}已发现 Skills (${cfg.skills.length}，渐进式披露——任务命中时模型按需 read 正文):${ANSI.reset}`,
      );
      for (const s of cfg.skills) {
        const qualityParts: string[] = [];
        if (s.disableModelInvocation) qualityParts.push("仅手动");
        if (s.verified) qualityParts.push("✓已验证");
        if (typeof s.confidence === "number") {
          qualityParts.push(`置信:${s.confidence.toFixed(2)}`);
        }
        const qualityTag =
          qualityParts.length > 0
            ? ` ${ANSI.dim}(${qualityParts.join(" · ")})${ANSI.reset}`
            : "";
        console.log(
          `  - ${ANSI.cyan}${s.name}${ANSI.reset} ${ANSI.dim}[${s.source}]${ANSI.reset}${qualityTag}: ${s.description}`,
        );
      }
      console.log();
      return false;
    }

    case "/plugins": {
      const list = ctx.plugins.list();
      console.log(
        `${ANSI.dim}已加载插件 (${list.length}，Mini-Cordis 可逆生命周期，二开指南见 docs/PLUGIN_DEV.md):${ANSI.reset}`,
      );
      for (const p of list) {
        const badge = p.enabled
          ? `${ANSI.green}ON ${ANSI.reset}`
          : `${ANSI.red}OFF${ANSI.reset}`;
        const caps = [
          p.tools.length > 0 ? `tools:${p.tools.join(",")}` : "",
          p.hooks.length > 0 ? `hooks:${p.hooks.join(",")}` : "",
          p.commands.length > 0 ? `cmds:${p.commands.join(",")}` : "",
          p.services.length > 0 ? `svc:${p.services.join(",")}` : "",
          p.requires.length > 0 ? `req:${p.requires.join(",")}` : "",
        ]
          .filter(Boolean)
          .join(" | ");
        console.log(
          `  [${badge}] ${ANSI.cyan}${p.name}@${p.version}${ANSI.reset} ${ANSI.dim}[${p.source}] — ${p.description}${caps ? ` (${caps})` : ""}${ANSI.reset}`,
        );
      }
      console.log();
      return false;
    }

    case "/plugin": {
      if (!arg) {
        const list = ctx.plugins.list();
        console.log(
          `${ANSI.dim}已加载插件 (${list.length}，用法: /plugin <on|off|reload> <插件名>):${ANSI.reset}`,
        );
        for (const p of list) {
          const badge = p.enabled
            ? `${ANSI.green}ON ${ANSI.reset}`
            : `${ANSI.red}OFF${ANSI.reset}`;
          console.log(
            `  [${badge}] ${ANSI.cyan}${p.name}@${p.version}${ANSI.reset} ${ANSI.dim}[${p.source}] — ${p.description}${ANSI.reset}`,
          );
        }
        console.log();
        return false;
      }
      const action = rest[0]?.toLowerCase();
      const target = rest[1]?.trim();
      if (
        (action !== "on" && action !== "off" && action !== "reload") ||
        !target
      ) {
        console.log(
          `${ANSI.yellow}用法: /plugin <on|off|reload> <插件名>（输入 /plugins 查看全部插件，支持 Tab 补全）${ANSI.reset}\n`,
        );
        return false;
      }
      try {
        if (action === "off") {
          const unmounted = await ctx.plugins.unmount(target);
          if (unmounted.length > 0) {
            getPromptCacheManager(ctx.getClient())?.invalidate("plugin_unmount");
          }
          console.log(
            unmounted.length > 0
              ? `${ANSI.yellow}已可逆卸载插件: [${unmounted.join(", ")}]（工具/Hook/命令/服务已全部清理）。${ANSI.reset}\n`
              : `${ANSI.dim}插件 [${target}] 未处于挂载状态或不存在。${ANSI.reset}\n`,
          );
        } else if (action === "reload") {
          const res = await ctx.plugins.reload(target);
          getPromptCacheManager(ctx.getClient())?.invalidate("plugin_reload");
          const diskNote = res.reloadedFromDisk ? "（已重读磁盘最新代码）" : "";
          console.log(
            `${ANSI.green}已热重载插件 [${res.remounted.join(", ")}]${diskNote}${ANSI.reset}\n`,
          );
        } else {
          await ctx.plugins.mount(target);
          getPromptCacheManager(ctx.getClient())?.invalidate("plugin_mount");
          console.log(
            `${ANSI.green}已重新挂载插件 [${target}]。${ANSI.reset}\n`,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[插件操作失败] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/hooks": {
      const list = ctx.getHooks().list();
      console.log(
        `${ANSI.dim}已挂载上下文 Hook (${list.length}，可在 forkagent.yml 的 hooks.disabled 开关，自定义扩展放 hooks/*.ts):${ANSI.reset}`,
      );
      for (const h of list) {
        const badge = h.enabled
          ? `${ANSI.green}ON ${ANSI.reset}`
          : `${ANSI.red}OFF${ANSI.reset}`;
        const stages = h.stages.join(",") || "-";
        console.log(
          `  [${badge}] ${ANSI.cyan}${h.name}${ANSI.reset} ${ANSI.dim}[${h.source} · ${stages}]${ANSI.reset} — ${h.description}`,
        );
      }
      console.log();
      return false;
    }

    case "/tools":
      console.log(
        `${ANSI.dim}已注册工具 (${ctx.tools.list().length}):${ANSI.reset}`,
      );
      for (const tool of ctx.tools.list()) {
        console.log(
          `  - ${ANSI.magenta}${tool.definition.name}${ANSI.reset}: ${tool.definition.description}`,
        );
      }
      console.log();
      return false;

    case "/undo": {
      const steps = arg && /^\d+$/.test(arg) ? Math.max(1, Number(arg)) : 1;
      try {
        const outcome = await ctx.snapshots.undo(steps);
        if (!outcome.target || outcome.applied === 0) {
          console.log(
            `${ANSI.dim}没有更早的工作区快照可回滚（可用 /snapshots 查看全部快照）。${ANSI.reset}\n`,
          );
          return false;
        }
        const r = outcome.result;
        console.log(
          `${ANSI.green}⏪ 已回滚 ${outcome.applied} 步到快照 [${outcome.target.id}]${ANSI.reset} ${ANSI.dim}(恢复 ${r?.restored ?? 0} 个文件，删除 ${r?.deleted ?? 0} 个新增文件；随时可用 /restore <id> 救回)${ANSI.reset}`,
        );
        if (r && r.paths.length > 0) {
          for (const p of r.paths.slice(0, 12)) {
            console.log(`  - ${p}`);
          }
          if (r.paths.length > 12) {
            console.log(`  ${ANSI.dim}... 另有 ${r.paths.length - 12} 个文件${ANSI.reset}`);
          }
        }
        console.log();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[回滚失败] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/restore": {
      if (!arg) {
        console.log(
          `${ANSI.yellow}用法: /restore <快照ID前缀>（支持 Tab 补全，用 /snapshots 查看列表）${ANSI.reset}\n`,
        );
        return false;
      }
      try {
        const r = await ctx.snapshots.restore(arg);
        console.log(
          `${ANSI.green}⏮ 已还原工作区到快照 [${arg}]${ANSI.reset} ${ANSI.dim}(恢复 ${r.restored} 个文件，删除 ${r.deleted} 个文件)${ANSI.reset}\n`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[还原失败] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/snapshots": {
      if (arg.toLowerCase() === "clean") {
        const n = ctx.snapshots.clearAll();
        console.log(`${ANSI.green}已清空 ${n} 个工作区快照。${ANSI.reset}\n`);
        return false;
      }
      const list = ctx.snapshots.list();
      const head = ctx.snapshots.head();
      if (list.length === 0) {
        console.log(
          `${ANSI.dim}暂无工作区快照（后端: ${ctx.snapshots.backend}；AI 使用 write/edit/bash 改文件后将自动捕获）。${ANSI.reset}\n`,
        );
        return false;
      }
      console.log(
        `\n工作区快照 (${list.length} · 后端: ${ctx.snapshots.backend} · 根目录: ${ctx.snapshots.workRoot}):`,
      );
      for (const s of [...list].reverse().slice(0, 20)) {
        const mark = head?.id === s.id ? `${ANSI.green}*${ANSI.reset}` : " ";
        const rel = formatRelativeTime(s.createdAt);
        const statStr = `+${s.stats.added} ~${s.stats.modified} -${s.stats.deleted}`;
        console.log(
          ` ${mark} ${ANSI.cyan}${s.id}${ANSI.reset} ${ANSI.dim}[${s.trigger.tool}] (${statStr} · ${rel})${ANSI.reset} ${s.trigger.label ?? ""}`,
        );
      }
      console.log(
        `${ANSI.dim}提示: /undo [N] 逐步撤销 | /diff [id] 查看变更 | /restore <id> 跳转还原 | /snapshots clean 清空${ANSI.reset}\n`,
      );
      return false;
    }

    case "/diff": {
      try {
        const tokens = arg ? arg.split(/\s+/) : [];
        let fromId: string | null = tokens[0] ?? null;
        let toId: string | null = tokens[1] ?? null;
        const head = ctx.snapshots.head();

        if (!fromId) {
          if (!head) {
            console.log(`${ANSI.dim}暂无快照基线，无法生成 diff。${ANSI.reset}\n`);
            return false;
          }
          // 若当前工作区相对 head 有未捕获改动，展示 head -> 当前工作区；否则展示 parent -> head（最近一次 AI 改动）
          const liveDiff = await ctx.snapshots.diff(head.id, null);
          if (liveDiff.totalFiles > 0) {
            fromId = head.id;
            toId = null;
          } else if (head.parentId) {
            fromId = head.parentId;
            toId = head.id;
          } else {
            console.log(`${ANSI.dim}当前工作区相对最新快照 [${head.id}] 无变更。${ANSI.reset}\n`);
            return false;
          }
        }

        const diffRes = await ctx.snapshots.diff(fromId, toId);
        if (diffRes.totalFiles === 0) {
          console.log(`${ANSI.dim}无文件差异。${ANSI.reset}\n`);
          return false;
        }
        console.log(
          `\n${ANSI.cyan}变更文件 (${diffRes.totalFiles})${ANSI.reset} ${ANSI.dim}(${fromId ?? "live"} → ${toId ?? "live"})${ANSI.reset}:`,
        );
        for (const f of diffRes.files.slice(0, 30)) {
          const color =
            f.status === "A"
              ? ANSI.green
              : f.status === "D"
                ? ANSI.red
                : ANSI.yellow;
          console.log(`  ${color}${f.status}${ANSI.reset} ${f.path}`);
        }
        if (diffRes.patch.trim()) {
          console.log();
          const diffColorRules: Array<[string, () => string]> = [
            ["+++", () => ANSI.bold],
            ["---", () => ANSI.bold],
            ["+", () => ANSI.green],
            ["-", () => ANSI.red],
            ["@@", () => ANSI.cyan],
          ];
          for (const line of diffRes.patch.split("\n")) {
            const matched = diffColorRules.find(([prefix]) =>
              line.startsWith(prefix),
            );
            console.log(
              matched ? `${matched[1]()}${line}${ANSI.reset}` : line,
            );
          }
        }
        if (diffRes.truncated) {
          console.log(`${ANSI.dim}... (diff 过长已截断)${ANSI.reset}`);
        }
        console.log();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[diff 失败] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/copy": {
      const targetId = arg ? Number(arg.replace(/^#/, "")) : undefined;
      if (arg && (!Number.isInteger(targetId) || (targetId ?? 0) <= 0)) {
        console.log(
          `${ANSI.yellow}用法: /copy [编号]（不带编号复制最近一块，输入 /copy <Tab> 可上下键选择）。${ANSI.reset}\n`,
        );
        return false;
      }
      const block = ctx.copyBuffer.get(targetId);
      if (!block) {
        console.log(
          `${ANSI.yellow}${targetId ? `未找到编号 #${targetId} 的代码块或表格` : "当前会话还没有可复制的代码块或表格"}。${ANSI.reset}\n`,
        );
        return false;
      }
      try {
        await copyToClipboard(block.content);
        const icon = block.kind === "code" ? "📋" : "📊";
        const kindLabel =
          block.kind === "code"
            ? `Code #${block.id} · ${block.lang ?? "text"}`
            : `Table #${block.id}`;
        const linesCount = block.content.split(/\r?\n/).length;
        console.log(
          `${ANSI.green}${icon} 已复制 [${kindLabel}] 到系统剪贴板${ANSI.reset} ${ANSI.dim}(${linesCount} 行)${ANSI.reset}\n`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[复制失败] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/plan": {
      const target = arg.trim().toLowerCase();
      const cfg = ctx.getConfig();
      const plansDir = getProjectDataDir(cfg.cwd, "plans");

      if (target === "list") {
        const records = listPlans(plansDir, cfg.planRetentionDays);
        if (records.length === 0) {
          console.log(`${ANSI.dim}暂无已保存的 Plan 方案。${ANSI.reset}\n`);
          return false;
        }
        console.log(
          `\n已保存的 Plan 方案 (${records.length}，自动保留 ${cfg.planRetentionDays} 天) — 目录: ${plansDir}`,
        );
        for (const r of records.slice(0, 15)) {
          const badge =
            r.status === "done"
              ? `${ANSI.green}[done]${ANSI.reset}`
              : r.status === "rejected"
                ? `${ANSI.red}[rejected]${ANSI.reset}`
                : r.status === "running"
                  ? `${ANSI.yellow}[running]${ANSI.reset}`
                  : `${ANSI.cyan}[pending]${ANSI.reset}`;
          const remainText =
            r.status === "done"
              ? `剩余 ${r.remainingHours}h`
              : `剩余 ${r.remainingDays} 天`;
          console.log(
            `  - ${ANSI.cyan}${r.fileName}${ANSI.reset} ${badge} ${ANSI.dim}(${remainText}) — ${r.summary}${ANSI.reset}`,
          );
        }
        console.log(
          `${ANSI.dim}提示: /proceed <文件名> 执行指定方案 | /plan clean 清空全部${ANSI.reset}\n`,
        );
        return false;
      }

      if (target === "reject" || target === "cancel") {
        const curFile = ctx.getCurrentPlanFile();
        if (curFile && updatePlanStatus(curFile, "rejected")) {
          ctx.clearCurrentPlanFile();
          ctx.setPermissionMode("auto");
          console.log(
            `${ANSI.yellow}已拒绝当前方案 (${basename(curFile)})${ANSI.reset} ${ANSI.dim}— 已切回 auto 模式；该方案将在 ${cfg.planRetentionDays} 天后自动清理（期间可用 /plan list 找回）。${ANSI.reset}\n`,
          );
        } else {
          ctx.setPermissionMode("auto");
          console.log(
            `${ANSI.dim}当前无待处理方案，已恢复 auto 模式。${ANSI.reset}\n`,
          );
        }
        return false;
      }

      if (target === "clean") {
        const count = cleanAllPlans(plansDir);
        ctx.clearCurrentPlanFile();
        console.log(`${ANSI.green}已清理 ${count} 个 Plan 方案文件。${ANSI.reset}\n`);
        return false;
      }

      const next: PermissionMode =
        target === "off"
          ? "auto"
          : target === "on"
            ? "plan"
            : ctx.getPermissionMode() === "plan"
              ? "auto"
              : "plan";
      ctx.setPermissionMode(next);
      console.log(
        next === "plan"
          ? `${ANSI.yellow}📋 已开启只读 Plan 模式${ANSI.reset} ${ANSI.dim}（禁止改文件与写命令，再次输入 /plan 或 /mode auto 恢复）${ANSI.reset}\n`
          : `${ANSI.green}已关闭只读 Plan 模式，恢复 auto 执行模式。${ANSI.reset}\n`,
      );
      return false;
    }

    case "/preview": {
      if (ctx.recentImages.length === 0) {
        console.log(
          `${ANSI.dim}当前会话暂无可预览的图片附件（按 Ctrl+V 粘贴截图或拖入图片文件即可添加）。${ANSI.reset}\n`,
        );
        return false;
      }
      const tokens = arg.trim() ? arg.trim().split(/\s+/) : [];
      const openExternal = tokens.includes("open");
      const numTok = tokens.find((t) => /^\d+$/.test(t));
      const idx = numTok
        ? Number(numTok) - 1
        : ctx.recentImages.length - 1;
      const target = ctx.recentImages[idx];
      if (!target) {
        console.log(
          `${ANSI.yellow}未找到编号 #${numTok} 的图片（当前共 ${ctx.recentImages.length} 张）。${ANSI.reset}\n`,
        );
        return false;
      }
      const dims = getImageDimensions(target);
      const dimStr = dims ? `${dims.width}×${dims.height} · ` : "";
      console.log(
        `${ANSI.cyan}🖼 #${idx + 1} ${target.label ?? "image.png"}${ANSI.reset} ${ANSI.dim}(${dimStr}${formatBytesCompact(target.sizeBytes ?? 0)}${target.filePath ? ` · ${target.filePath}` : ""})${ANSI.reset}`,
      );

      if (openExternal) {
        if (!target.filePath) {
          console.log(`${ANSI.yellow}该图片无本地文件路径，无法外部打开。${ANSI.reset}\n`);
          return false;
        }
        const ok = await openImageExternally(target.filePath);
        console.log(
          ok
            ? `${ANSI.green}已在系统看图器中打开原图。${ANSI.reset}\n`
            : `${ANSI.red}打开系统看图器失败。${ANSI.reset}\n`,
        );
        return false;
      }

      const proto = detectInlineImageProtocol();
      const seq = renderInlineImage(target, { protocol: proto, widthCols: 36, heightRows: 14 });
      if (seq) {
        output.write(`${seq}\n\n`);
      } else {
        console.log(
          `${ANSI.dim}当前终端不支持内联图片协议，可输入 /preview open 在系统看图器中打开原图。${ANSI.reset}\n`,
        );
      }
      return false;
    }

    case "/help":
      console.log(`${formatHelpText(ctx.plugins.listCommands())}\n`);
      return false;

    default: {
      const pluginCmd = ctx.plugins.getCommand(cmd!);
      if (pluginCmd) {
        try {
          await pluginCmd.execute(arg);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`${ANSI.red}[插件命令 ${cmd} 异常] ${msg}${ANSI.reset}\n`);
        }
        return false;
      }
      console.log(
        `${ANSI.yellow}未知命令: ${cmd}，输入 /help 查看可用命令。${ANSI.reset}\n`,
      );
      return false;
    }
  }
}
