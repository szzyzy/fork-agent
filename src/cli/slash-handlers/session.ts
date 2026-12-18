import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getProjectDataDir } from "../../paths.ts";
import {
  formatCompactCount,
  renderCleanInfoRows,
  renderDashboardHeader,
  renderKpiRow,
  renderSegmentBar,
} from "../ui-dashboard.ts";
import { compactHistoryWithFastModel } from "../../agent/compactor.ts";
import {
  analyzeContextBudget,
  estimateTokens,
  estimateToolsSchemaTokens,
  renderBudgetBar,
} from "../../agent/context.ts";
import { runContextPipeline } from "../../agent/context-pipeline.ts";
import { selectTools } from "../../agent/tool-router.ts";
import { parseSkillFrontmatter } from "../../agent/skills.ts";
import {
  formatTraceBottleneckReport,
  summarizeDailyTraces,
  summarizeTrace,
} from "../../agent/trace.ts";
import { BudgetGuard } from "../../agent/budget-guard.ts";
import { formatUsd } from "../../llm/pricing.ts";
import {
  formatPromptCacheStatusLine,
  getPromptCacheManager,
} from "../../llm/prompt-cache.ts";
import type { McpService } from "../../plugin/mcp-plugin.ts";
import { SessionTree } from "../../session/tree.ts";
import { runCommandSelector } from "../selector-engine.ts";
import { formatRelativeTime } from "../session-picker.ts";
import { ANSI, printSessionReplay } from "../turn-runner.ts";
import type { ParsedSlashInput, SlashCommandContext } from "./types.ts";

/**
 * 会话树、上下文预算、压缩与用量相关斜杠命令；未命中时返回 null 交由后续处理器。
 */
export async function handleSessionSlashCommand(
  parsed: ParsedSlashInput,
  ctx: SlashCommandContext,
): Promise<boolean | null> {
  const { cmd, rest, arg } = parsed;
  const session = ctx.getSession();

  switch (cmd) {
    case "/exit":
    case "/quit":
      return true;

    case "/clear":
      session.checkout("root");
      ctx.syncWindowTokensFromSession();
      getPromptCacheManager(ctx.getClient())?.invalidate("clear");
      ctx.resetSystemPromptFreeze?.();
      ctx.deactivateSkill();
      await ctx.plugins.getService<McpService>("mcp")?.resetToDefaults();
      ctx.clearCurrentPlanFile();
      ctx.recentImages.length = 0;
      ctx.copyBuffer.clear();
      console.log(
        `${ANSI.yellow}HEAD 已回到 root（新分支从空上下文开始，已清理粘性技能/按需MCP/待办方案/图片与复制缓存，原分支仍保留在 /tree 中）。${ANSI.reset}\n`,
      );
      return false;

    case "/new": {
      getPromptCacheManager(ctx.getClient())?.invalidate("new_session", {
        resetAdaptiveTier: true,
      });
      const prevSession = session;
      const wasEmpty = prevSession.getNodeCount() === 0;
      if (wasEmpty) {
        prevSession.deleteIfEmpty();
      }
      const cfg = ctx.getConfig();
      const fresh = SessionTree.create(ctx.sessionsDir, cfg.cwd, arg || "");
      ctx.setSession(fresh);
      getPromptCacheManager(ctx.getClient())?.setSessionCacheKey(fresh.sessionId);
      ctx.snapshots.setSessionId(fresh.sessionId);
      ctx.deactivateSkill();
      await ctx.plugins.getService<McpService>("mcp")?.resetToDefaults();
      ctx.clearCurrentPlanFile();
      ctx.resetSessionUsage();
      ctx.syncWindowTokensFromSession();
      ctx.recentImages.length = 0;
      ctx.copyBuffer.clear();
      const prevHint = wasEmpty
        ? "旧空会话已自动清理"
        : `旧会话 ${prevSession.sessionId} 已保存`;
      console.log(
        `${ANSI.green}✨ 已开启全新独立会话 ${fresh.sessionId}${fresh.title ? ` (${fresh.title})` : ""}${ANSI.reset} ${ANSI.dim}(${prevHint})${ANSI.reset}\n`,
      );
      return false;
    }

    case "/rename": {
      if (!arg) {
        console.log(
          `${ANSI.dim}当前会话标题: ${session.title || "(未命名)"}（用法: /rename <新标题>）${ANSI.reset}\n`,
        );
        return false;
      }
      session.setTitle(arg);
      console.log(
        `${ANSI.green}已将会话 ${session.sessionId} 重命名为: ${session.title}${ANSI.reset}\n`,
      );
      return false;
    }

    case "/export": {
      const cfg = ctx.getConfig();
      const defaultPath = getProjectDataDir(
        cfg.cwd,
        "exports",
        `session-${session.sessionId}.md`,
      );
      const outPath = arg ? resolve(cfg.cwd, arg) : defaultPath;
      try {
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, session.exportBranchMarkdown(cfg.userName), "utf-8");
        console.log(
          `${ANSI.green}📄 已导出当前活跃分支到:${ANSI.reset} ${ANSI.cyan}${outPath}${ANSI.reset}\n`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[导出失败] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/tree":
      console.log(
        `${ANSI.dim}Session: ${session.sessionId}${session.title ? ` (${session.title})` : ""} | Nodes: ${session.getNodeCount()} | Branches: ${session.countLeaves()}${ANSI.reset}`,
      );
      console.log(session.renderTree());
      console.log();
      return false;

    case "/fork": {
      // 用法：
      //   /fork                   -> 在当前 HEAD 打分叉点（继续发消息或切走后再回来分叉）
      //   /fork <nodeId> [label]  -> 回到指定历史节点并可选贴标签，下一条消息从此长出新分支
      const [target, ...labelParts] = rest;
      const label = labelParts.join(" ").trim() || undefined;
      try {
        const res = session.fork(target, label);
        // HEAD 切换后同步新分支的窗口占用（有持久化的真实值则直接还原，否则回退本地估算）
        ctx.syncWindowTokensFromSession();
        getPromptCacheManager(ctx.getClient())?.invalidate("fork");
        if (!res.node) {
          console.log(`${ANSI.yellow}当前会话还没有消息节点，无法分叉。${ANSI.reset}\n`);
          return false;
        }
        const tagInfo = res.label ? `，已贴标签 [${res.label}]` : "";
        console.log(
          `${ANSI.green}已将 HEAD 定位到分叉点 [${res.node.id}]${tagInfo}${ANSI.reset}`,
        );
        console.log(
          `${ANSI.dim}现在发送的下一条消息将从该节点长出一条全新分支，原分支完整保留。${ANSI.reset}\n`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[错误] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/checkout":
    case "/co": {
      if (!arg) {
        console.log(
          `${ANSI.yellow}用法: /checkout <节点ID前缀|分支标签|root>（先用 /tree 查看节点）${ANSI.reset}\n`,
        );
        return false;
      }
      try {
        const node = session.checkout(arg);
        // HEAD 切换后同步目标节点的窗口占用（有持久化的真实值则直接还原，否则回退本地估算）
        ctx.syncWindowTokensFromSession();
        getPromptCacheManager(ctx.getClient())?.invalidate("checkout");
        if (!node) {
          console.log(`${ANSI.yellow}HEAD 已切换到 root（空上下文）。${ANSI.reset}\n`);
        } else {
          const kind =
            node.type === "compaction" ? "compaction" : node.message.role;
          console.log(
            `${ANSI.green}HEAD 已切换到节点 [${node.id}] (${kind})${ANSI.reset}\n`,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[错误] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/rewind": {
      const force = rest.includes("--force") || rest.includes("-f");
      const targetArg = rest.find((t) => t !== "--force" && t !== "-f")?.trim();
      if (!targetArg) {
        console.log(
          `${ANSI.yellow}用法: /rewind <节点ID前缀|分支标签|root> [--force]（同步回溯对话节点与工作区文件快照）${ANSI.reset}\n`,
        );
        return false;
      }
      try {
        const isRoot = targetArg === "root";
        const targetNode = isRoot ? null : session.resolveNode(targetArg);
        const snap = isRoot
          ? ctx.snapshots.findEarliestForSession(session.sessionId)
          : ctx.snapshots.findForNodeChain(
              session.getAncestorIds(targetNode!.id),
              session.sessionId,
            );
        if (!force && snap && (await ctx.snapshots.hasUncommittedDrift())) {
          console.log(
            `${ANSI.yellow}⚠ 检测到工作区存在未归档的手工修改（可用 /diff 查看）。为防止覆盖，已取消回溯。${ANSI.reset}`,
          );
          console.log(
            `${ANSI.dim}如确认丢弃当前手改并同步还原，请执行: /rewind ${targetArg} --force${ANSI.reset}\n`,
          );
          return false;
        }
        session.checkout(targetArg);
        ctx.syncWindowTokensFromSession();
        getPromptCacheManager(ctx.getClient())?.invalidate("rewind");
        const nodeDesc = targetNode ? `[${targetNode.id}]` : "root";
        if (!snap) {
          console.log(
            `${ANSI.green}已切换对话 HEAD 到 ${nodeDesc}${ANSI.reset}${ANSI.dim}（该节点无关联工作区快照，文件未变动）${ANSI.reset}\n`,
          );
          return false;
        }
        const restored = await ctx.snapshots.restore(snap.id);
        console.log(
          `${ANSI.green}⏪ 已同步回溯至节点 ${nodeDesc} + 快照 [${snap.id}]${ANSI.reset} ` +
            `${ANSI.dim}(还原 ${restored.restored} 个文件，移除 ${restored.deleted} 个新增文件)${ANSI.reset}\n`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.red}[错误] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/label": {
      if (!arg) {
        console.log(`${ANSI.yellow}用法: /label <标签名>（给当前 HEAD 贴书签）${ANSI.reset}\n`);
        return false;
      }
      if (!session.headId) {
        console.log(`${ANSI.yellow}当前 HEAD 为空，请先对话再贴标签。${ANSI.reset}\n`);
        return false;
      }
      session.addLabel(session.headId, arg);
      console.log(
        `${ANSI.green}已给节点 [${session.headId}] 贴上标签 [${arg}]${ANSI.reset}\n`,
      );
      return false;
    }

    case "/sessions": {
      const sub = rest[0]?.toLowerCase();
      if (sub === "find" || sub === "search" || sub === "grep") {
        const kw = rest.slice(1).join(" ").trim();
        if (!kw) {
          console.log(`${ANSI.yellow}用法: /sessions find <关键词>${ANSI.reset}\n`);
          return false;
        }
        const hits = SessionTree.searchSessions(ctx.sessionsDir, kw, 15);
        if (hits.length === 0) {
          console.log(`${ANSI.dim}未在历史会话中检索到 "${kw}"。${ANSI.reset}\n`);
          return false;
        }
        console.log(
          `\n${ANSI.cyan}跨会话检索 "${kw}"（命中 ${hits.length} 个会话）:${ANSI.reset}`,
        );
        for (const h of hits) {
          const mark =
            h.summary.sessionId === session.sessionId
              ? `${ANSI.green}*${ANSI.reset}`
              : " ";
          const titlePart = h.summary.title ? ` (${h.summary.title})` : "";
          console.log(
            `  ${mark} ${ANSI.cyan}${h.summary.sessionId}${ANSI.reset}${titlePart} ${ANSI.dim}[命中 ${h.matchCount} 处 · ${formatRelativeTime(h.summary.updatedAt)}]${ANSI.reset}\n      ${ANSI.dim}${h.snippet}${ANSI.reset}`,
          );
        }
        console.log(
          `${ANSI.dim}提示: 输入 /resume <id前缀> 可立即切换恢复对应会话${ANSI.reset}\n`,
        );
        return false;
      }
      if (sub === "rm" || sub === "delete" || sub === "del") {
        const targetId = rest[1]?.trim();
        if (!targetId) {
          console.log(`${ANSI.yellow}用法: /sessions rm <id前缀>${ANSI.reset}\n`);
          return false;
        }
        const hit = SessionTree.findSession(ctx.sessionsDir, targetId);
        if (!hit) {
          console.log(
            `${ANSI.yellow}未找到匹配的会话: ${targetId}${ANSI.reset}\n`,
          );
          return false;
        }
        if (hit.sessionId === session.sessionId) {
          console.log(
            `${ANSI.yellow}不能删除当前正在使用的会话，请先用 /new 或 /s 切换后再删除。${ANSI.reset}\n`,
          );
          return false;
        }
        const removed = SessionTree.deleteSession(ctx.sessionsDir, hit.sessionId);
        console.log(
          removed
            ? `${ANSI.green}已删除历史会话 ${removed.sessionId} (${removed.title})${ANSI.reset}\n`
            : `${ANSI.red}删除会话失败: ${targetId}${ANSI.reset}\n`,
        );
        return false;
      }

      const list = SessionTree.listSessions(ctx.sessionsDir);
      if (list.length === 0) {
        console.log(`${ANSI.dim}暂无历史会话。${ANSI.reset}\n`);
        return false;
      }
      console.log(
        `${ANSI.dim}历史会话 (${list.length}，保留 ${ctx.getConfig().sessionRetentionDays} 天)，可用 /resume <Tab> 选择切换:${ANSI.reset}`,
      );
      for (const s of list.slice(0, 15)) {
        const mark =
          s.sessionId === session.sessionId ? `${ANSI.green}*${ANSI.reset}` : " ";
        const rel = formatRelativeTime(s.updatedAt);
        console.log(
          ` ${mark} ${ANSI.cyan}${s.sessionId}${ANSI.reset}  ${s.title} ${ANSI.dim}(${rel}, nodes=${s.nodeCount}, branches=${s.branchCount})${ANSI.reset}`,
        );
      }
      console.log();
      return false;
    }

    case "/resume":
    case "/s": {
      const found = SessionTree.findSession(ctx.sessionsDir, arg || undefined);
      if (!found) {
        console.log(
          `${ANSI.yellow}未找到匹配的会话${arg ? `: ${arg}` : ""}（用 /sessions 查看列表）。${ANSI.reset}\n`,
        );
        return false;
      }
      const loaded = SessionTree.load(found.filePath);
      if (loaded.sessionId !== session.sessionId && session.getNodeCount() === 0) {
        session.deleteIfEmpty();
      }
      ctx.setSession(loaded);
      ctx.snapshots.setSessionId(loaded.sessionId);
      ctx.deactivateSkill();
      await ctx.plugins.getService<McpService>("mcp")?.resetToDefaults();
      ctx.clearCurrentPlanFile();
      ctx.syncWindowTokensFromSession();
      const cacheMgrResume = getPromptCacheManager(ctx.getClient());
      cacheMgrResume?.invalidate("resume");
      cacheMgrResume?.setSessionCacheKey(loaded.sessionId);
      ctx.recentImages.length = 0;
      ctx.copyBuffer.clear();
      console.log(
        `${ANSI.green}已切换到会话 ${loaded.sessionId}${loaded.title ? ` (${loaded.title})` : ""}${ANSI.reset} ${ANSI.dim}(nodes=${loaded.getNodeCount()}, HEAD=${loaded.headId ?? "root"})${ANSI.reset}\n`,
      );
      const restoredItems: string[] = [];
      if (loaded.modelOverride) restoredItems.push(`大脑=${loaded.modelOverride}`);
      if (loaded.fastModelOverride) restoredItems.push(`小脑=${loaded.fastModelOverride}`);
      if (loaded.promptOverride) restoredItems.push(`Prompt=${loaded.promptOverride}`);
      if (loaded.gateOverride) restoredItems.push(`门禁=${loaded.gateOverride}`);
      const activeReasoning =
        loaded.reasoningOverrides[ctx.getModel()];
      if (activeReasoning) restoredItems.push(`思考=${activeReasoning}`);
      if (restoredItems.length > 0) {
        console.log(
          `${ANSI.dim}已自动还原该会话专属配置: ${restoredItems.join(" · ")}${ANSI.reset}\n`,
        );
      }
      if (loaded.getNodeCount() > 0) {
        const cfg = ctx.getConfig();
        printSessionReplay(
          loaded.getActiveMessages(cfg.systemPrompt),
          ctx.copyBuffer,
          20,
          cfg.userName,
        );
      }
      return false;
    }

    case "/usage": {
      if (arg.toLowerCase() === "reset") {
        ctx.resetSessionUsage();
        console.log(`${ANSI.green}✓ 已清零当前会话的累计用量统计。${ANSI.reset}\n`);
        return false;
      }
      const u = ctx.getSessionUsage();
      const totalTok = u.promptTokens + u.completionTokens;
      const totalSec = (u.durationMs / 1000).toFixed(1);
      const win = ctx.getContextWindowInfo();
      const effMax = ctx.getEffectiveContextMaxTokens();
      const winPrefix = win.source === "api" ? "" : "~";
      const winTag = win.source === "api" ? "API 实测" : "本地估算";
      const cfg = ctx.getConfig();
      const tracesDir = getProjectDataDir(cfg.cwd, "traces");
      const traceSummary = summarizeTrace(
        join(tracesDir, `${session.sessionId}.jsonl`),
        cfg.pricing,
      );
      const dailySummary = summarizeDailyTraces(tracesDir, undefined, cfg.pricing);
      const budgetSnap = new BudgetGuard(tracesDir, cfg.budget, cfg.pricing).evaluate();
      const winPct = Math.round((win.tokens / Math.max(1, effMax)) * 100);
      const usageLines: string[] = [
        renderDashboardHeader(
          `${ANSI.bold}用量${ANSI.reset} ${ANSI.dim}· 本会话 (${session.sessionId.slice(-9)})${ANSI.reset}`,
          `${ANSI.dim}${ctx.getModel()} · ${cfg.routing.mode}${ANSI.reset}`,
        ),
        "",
        ...renderKpiRow([
          { value: `${u.turns} 轮`, label: `${u.steps} 步 · ${u.toolCalls} 工具` },
          { value: formatCompactCount(totalTok), label: "累计 Token" },
          {
            value: `${winPct}%`,
            label: `窗口 ${winPrefix}${formatCompactCount(win.tokens)}/${formatCompactCount(effMax)}`,
            color: winPct >= 75 ? ANSI.red : winPct >= 60 ? ANSI.yellow : ANSI.cyan,
          },
          {
            value:
              traceSummary.turns > 0
                ? formatUsd(traceSummary.estimatedCostUsd)
                : `${totalSec}s`,
            label: traceSummary.turns > 0 ? `活跃 ${totalSec}s` : "累计活跃耗时",
            color: traceSummary.turns > 0 ? ANSI.green : undefined,
          },
        ]),
        "",
        ...renderSegmentBar(
          [
            { label: "输入", count: u.promptTokens, color: ANSI.cyan },
            { label: "输出", count: u.completionTokens, color: ANSI.magenta },
          ],
          undefined,
          winTag,
        ),
        "",
      ];

      const detailRows: Array<{ label: string; value: string }> = [
        {
          label: "模型配置",
          value: `${ctx.getModel()} ${ANSI.dim}· 小脑 ${ctx.getFastModel()} · 思考 ${ctx.getReasoningEffort()}${ANSI.reset}`,
        },
      ];
      if (traceSummary.turns > 0) {
        detailRows.push({
          label: "车道分布",
          value: `fast ${traceSummary.fastTurns} · slow ${traceSummary.slowTurns}${ANSI.dim} (升档 ${traceSummary.escalatedTurns} · 降级 ${traceSummary.degradedTurns})${ANSI.reset}`,
        });
        if (traceSummary.totalCachedInputTokens > 0) {
          detailRows.push({
            label: "Prompt 缓存",
            value: `${ANSI.green}${traceSummary.cacheHitRate}%${ANSI.reset} ${ANSI.dim}(${formatCompactCount(traceSummary.totalCachedInputTokens)} tok · 已省 ${formatUsd(traceSummary.cacheSavedUsd)})${ANSI.reset}`,
          });
        }
        detailRows.push(
          {
            label: "TTFT 延迟",
            value: `avg ${traceSummary.avgTtftMs}ms · P50 ${traceSummary.p50TtftMs}ms · P95 ${traceSummary.p95TtftMs}ms`,
          },
          {
            label: "耗时剖析",
            value: formatTraceBottleneckReport(traceSummary),
          },
        );
      }
      if (dailySummary.turns > 0 || cfg.budget.dailyUsd > 0) {
        const budgetInfo =
          cfg.budget.dailyUsd > 0
            ? ` / 限额 ${formatUsd(cfg.budget.dailyUsd)} (${Math.round(budgetSnap.usageRatio * 100)}% · ${budgetSnap.status})`
            : "";
        detailRows.push({
          label: `今日 (${dailySummary.date.slice(5)})`,
          value: `${dailySummary.turns} 轮 · ${formatUsd(dailySummary.estimatedCostUsd)}${budgetInfo}`,
        });
      }
      usageLines.push(
        ...renderCleanInfoRows(detailRows),
        "",
        `  ${ANSI.dim}/usage reset 清零计数器 · /fast-model detail 查看小脑明细${ANSI.reset}`,
        "",
      );
      console.log(usageLines.join("\n"));
      return false;
    }

    case "/context": {
      const detail =
        arg === "detail" ||
        arg === "verbose" ||
        arg === "-v" ||
        arg === "--detail" ||
        arg === "--verbose";
      const cfg = ctx.getConfig();
      const msgs = session.getActiveMessages(cfg.systemPrompt);
      const toolDefs = ctx.tools.list().map((t) => t.definition);
      const lastUserText =
        [...msgs].reverse().find((m) => m.role === "user")?.content ?? "";
      const routedTools = selectTools(lastUserText, toolDefs, {
        budget: cfg.toolBudget,
      });
      const toolBreakdown = estimateToolsSchemaTokens(routedTools.selected);
      const effMax = ctx.getEffectiveContextMaxTokens();
      const pipe = runContextPipeline({
        messages: msgs,
        toolDefinitions: toolDefs,
        cwd: cfg.cwd,
        foldDuplicateReads: true,
        maxTokens: effMax,
      });
      const b = pipe.budget;

      // 估算当前会话已挂载粘性技能的正文开销（下一轮发送时随用户消息注入）
      const activeSkillsList = ctx.getActiveSkills();
      const skillSources = ctx.getActiveSkillSources();
      const sourceLabel: Record<"manual" | "inline" | "router" | "slash", string> = {
        manual: "手动 /skill",
        inline: "$点名",
        router: "小脑路由",
        slash: "/直达",
      };
      const mountedSkillStats = activeSkillsList.map((s) => {
        let bodyTokens = estimateTokens(s.description);
        try {
          const raw = readFileSync(s.filePath, "utf-8");
          const { body } = parseSkillFrontmatter(raw);
          bodyTokens = estimateTokens((body || s.description).slice(0, 6000));
        } catch {
          // 忽略读取异常
        }
        const src = skillSources.get(s.name) ?? "manual";
        return { skill: s, tokens: bodyTokens, source: sourceLabel[src] };
      });
      const mountedSkillsTokens = mountedSkillStats.reduce(
        (sum, x) => sum + x.tokens,
        0,
      );

      const totalEstimated = b.totalTokens + mountedSkillsTokens;
      const win = ctx.getContextWindowInfo();
      const displayTokens = win.source === "api" ? win.tokens : totalEstimated;
      const bar = renderBudgetBar(displayTokens, effMax);
      const autoAt = Math.floor(effMax * cfg.contextCompactThreshold);
      const headerMetric =
        win.source === "api"
          ? `${displayTokens.toLocaleString()} / ${effMax.toLocaleString()} tokens · API 实测，本地明细估算 ~${totalEstimated.toLocaleString()}`
          : `~${totalEstimated.toLocaleString()} / ${effMax.toLocaleString()} tokens`;

      const agentsLabel = cfg.agentsMdContent
        ? `AGENTS.md 已注入 (~${estimateTokens(cfg.agentsMdContent)} tok)`
        : "无 AGENTS.md";
      const skillsIndexHint =
        cfg.skills.length > 0
          ? `Skills 索引 ${cfg.skills.length} 项`
          : "无 Skills 索引";

      const lines: string[] = [
        `${ANSI.cyan}当前会话上下文总览${ANSI.reset}  ${bar}  ${ANSI.dim}(${headerMetric})${ANSI.reset}`,
        `  System Prompt:   ~${b.systemTokens} tokens ${ANSI.dim}(/prompt: ${cfg.promptName} · ${agentsLabel} · ${skillsIndexHint})${ANSI.reset}`,
        `  工具定义 Schema: ~${toolBreakdown.totalTokens} tokens ${ANSI.dim}(注入 ${routedTools.selectedCount} / 总 ${routedTools.totalCount} 个工具：内置/插件 ${toolBreakdown.builtinCount} · MCP ${toolBreakdown.mcpCount}${routedTools.omittedCount > 0 ? ` · 按需省略 ${routedTools.omittedCount} 个` : ""})${ANSI.reset}`,
        `  对话消息:        ~${b.conversationTokens} tokens`,
        `  工具输出:        ~${b.toolOutputTokens} tokens`,
        `  活跃消息数:      ${b.messageCount} 条 ${ANSI.dim}(自动压缩阈值: ~${autoAt} tokens，保留最近 ${cfg.contextKeepRecent} 条)${ANSI.reset}`,
      ];
      if (mountedSkillsTokens > 0) {
        lines.push(
          `  已挂载 Skills:   ~${mountedSkillsTokens} tokens ${ANSI.dim}(下轮随请求注入，保 System Prompt Cache)${ANSI.reset}`,
        );
      }
      if (
        pipe.foldedReadCount > 0 ||
        pipe.decayedToolCount > 0 ||
        pipe.throttledToolCount > 0
      ) {
        const parts: string[] = [];
        if (pipe.foldedReadCount > 0) {
          parts.push(`重复 read ×${pipe.foldedReadCount}`);
        }
        if (pipe.decayedToolCount > 0) {
          parts.push(`早期工具衰减 ×${pipe.decayedToolCount}`);
        }
        if (pipe.throttledToolCount > 0) {
          parts.push(`入口噪声节流 ×${pipe.throttledToolCount}`);
        }
        lines.push(
          `  上下文智能瘦身:  ${parts.join(" · ")} ${ANSI.dim}(下轮发请求约省 ~${pipe.savedTokens} tokens，磁盘历史完整保留)${ANSI.reset}`,
        );
      }
      if (pipe.slack) {
        const slackStatus = pipe.slack.slackHealthy
          ? `${ANSI.green}充裕${ANSI.reset}`
          : `${ANSI.yellow}已触及预留缓冲带，建议 /compact${ANSI.reset}`;
        lines.push(
          `  冗余缓冲 Slack:  ${slackStatus} ${ANSI.dim}(预留 15% ≈ ${pipe.slack.reservedSlackTokens.toLocaleString()} tokens)${ANSI.reset}`,
        );
      }
      if (detail && pipe.topReadFiles.length > 0) {
        lines.push("");
        lines.push(
          `${ANSI.cyan}文件读取 Token 归因 Top ${Math.min(5, pipe.topReadFiles.length)}${ANSI.reset}`,
        );
        for (const f of pipe.topReadFiles.slice(0, 5)) {
          const foldNote =
            f.foldedReads > 0 ? ` · 已折叠 ${f.foldedReads} 次` : "";
          lines.push(
            `  ${ANSI.dim}${f.path}${ANSI.reset} — ~${f.tokens} tokens ${ANSI.dim}(${f.reads} 次${foldNote})${ANSI.reset}`,
          );
        }
      }

      // Skills 装配明细
      lines.push("");
      lines.push(
        `${ANSI.cyan}已挂载 Skills${ANSI.reset} ${ANSI.dim}(当前会话 ${mountedSkillStats.length} / 已发现 ${cfg.skills.length})${ANSI.reset}`,
      );
      if (mountedSkillStats.length === 0) {
        lines.push(
          `  ${ANSI.dim}(未挂载粘性技能；${cfg.skills.length > 0 ? `其余 ${cfg.skills.length} 个按需加载，可用 /skill <名> 或 $技能名 挂载，/skills 查看` : "工作区与全局暂无技能"})${ANSI.reset}`,
        );
      } else {
        for (const item of mountedSkillStats) {
          const pathSuffix = detail
            ? ` ${ANSI.dim}${item.skill.filePath}${ANSI.reset}`
            : "";
          lines.push(
            `  ${ANSI.green}✓${ANSI.reset} ${ANSI.cyan}${item.skill.name}${ANSI.reset} ${ANSI.dim}[${item.source} · ~${item.tokens} tokens]${ANSI.reset}${pathSuffix}`,
          );
        }
        const unmountedSkills = cfg.skills.length - mountedSkillStats.length;
        if (unmountedSkills > 0) {
          lines.push(
            `  ${ANSI.dim}○ 未加载可用 Skills: ${unmountedSkills} 个（/skills 查看，/skill off 可卸载已挂载）${ANSI.reset}`,
          );
        }
      }

      // MCP 装配明细
      const mcpSvc = ctx.plugins.getService<McpService>("mcp");
      const mcpServers = mcpSvc ? mcpSvc.listServers() : [];
      const mountedMcp = mcpServers.filter((s) => s.mounted);
      const unmountedMcp = mcpServers.filter((s) => !s.mounted);

      lines.push("");
      lines.push(
        `${ANSI.cyan}已挂载 MCP${ANSI.reset} ${ANSI.dim}(当前会话 ${mountedMcp.length} / 已配置 ${mcpServers.length})${ANSI.reset}`,
      );
      if (mcpServers.length === 0) {
        lines.push(
          `  ${ANSI.dim}(未配置 MCP Server，可在 forkagent.yml 的 mcp.servers 下添加，详见 docs/MCP_GUIDE.md)${ANSI.reset}`,
        );
      } else {
        if (mountedMcp.length === 0) {
          lines.push(
            `  ${ANSI.dim}(当前会话未挂载任何 MCP Server)${ANSI.reset}`,
          );
        } else {
          for (const srv of mountedMcp) {
            const srvStats = toolBreakdown.byMcpServer[srv.name];
            const srvTok = srvStats?.tokens ?? 0;
            const lazyTag = srv.lazy ? " · lazy" : "";
            const resTag =
              srv.resourceCount > 0 ? ` · ${srv.resourceCount} 资源` : "";
            lines.push(
              `  ${ANSI.green}✓${ANSI.reset} ${ANSI.magenta}${srv.name}${ANSI.reset} ${ANSI.dim}[${srv.transport}${lazyTag}] — ${srv.tools.length} 工具${resTag} (~${srvTok} tokens)${ANSI.reset}`,
            );
            if (detail && srvStats && srvStats.tools.length > 0) {
              for (const t of srvStats.tools) {
                lines.push(
                  `      ${ANSI.dim}- ${t.name} (~${t.tokens} tokens)${ANSI.reset}`,
                );
              }
            }
          }
        }
        if (unmountedMcp.length > 0) {
          const names = unmountedMcp
            .map((s) => `${s.name}${s.lazy ? "(lazy)" : s.error ? "(连接失败)" : ""}`)
            .join(", ");
          lines.push(
            `  ${ANSI.dim}○ 未挂载 (${unmountedMcp.length}): ${names}（输入 /mcp use <名> 按需挂载）${ANSI.reset}`,
          );
        }
      }

      if (detail) {
        lines.push("");
        lines.push(
          `${ANSI.cyan}内置与插件工具明细${ANSI.reset} ${ANSI.dim}(${toolBreakdown.builtinCount} 个 · ~${toolBreakdown.builtinTokens} tokens)${ANSI.reset}`,
        );
        lines.push(
          `  ${ANSI.dim}${toolBreakdown.otherTools.map((t) => `${t.name}(~${t.tokens})`).join(", ") || "(无)"}${ANSI.reset}`,
        );
      }

      const cacheMgr = getPromptCacheManager(ctx.getClient());
      if (cacheMgr) {
        const cfgCtx = ctx.getConfig();
        const traceCtx = summarizeTrace(
          getProjectDataDir(cfgCtx.cwd, "traces", `${session.sessionId}.jsonl`),
          cfgCtx.pricing,
        );
        const savedSuffix =
          traceCtx.totalCachedInputTokens > 0
            ? ` · 本会话命中 ${traceCtx.cacheHitRate}% (已省 ${formatUsd(traceCtx.cacheSavedUsd)})`
            : "";
        lines.push(
          `${ANSI.dim}${formatPromptCacheStatusLine(cacheMgr.getSnapshot())}${savedSuffix}（/cache 管理）${ANSI.reset}`,
        );
      }
      const hookList = ctx.getHooks().list();
      const enabledHooks = hookList.filter((h) => h.enabled).length;
      const enabledPlugins = ctx.plugins.list().filter((p) => p.enabled).length;
      lines.push("");
      lines.push(
        `${ANSI.dim}运行态: /mode=${ctx.getPermissionMode()} | /pattern=${ctx.getActivePattern()} | Hooks=${enabledHooks}/${hookList.length} | Plugins=${enabledPlugins}${detail ? "" : " | 输入 /context detail 查看明细"}${ANSI.reset}`,
      );
      lines.push("");

      console.log(lines.join("\n"));
      return false;
    }

    case "/compact": {
      const cfg = ctx.getConfig();
      const msgs = session.getActiveMessages(cfg.systemPrompt);
      const historyOnly = msgs.filter((m) => m.role !== "system");
      console.log(
        `${ANSI.dim}🗜️ [小脑压缩中] 正在无损浓缩早期对话（保留最近 ${cfg.contextKeepRecent} 条）...${ANSI.reset}`,
      );
      try {
        const res = await compactHistoryWithFastModel({
          client: ctx.getClient(),
          fastModel: ctx.getFastModel(),
          historyMessages: historyOnly,
          keepRecentMessages: cfg.contextKeepRecent,
          focusHint: arg || undefined,
        });
        const node = session.appendCompaction({
          summary: res.summary,
          compactedCount: res.compactedCount,
          keptMessages: res.keptMessages,
        });
        getPromptCacheManager(ctx.getClient())?.invalidate("compact");
        ctx.resetSystemPromptFreeze?.();
        ctx.syncWindowTokensFromSession();
        console.log(
          `${ANSI.green}✓ 无损压缩完成 [${node.id}]${ANSI.reset} ${ANSI.dim}(${res.durationMs}ms，浓缩 ${res.compactedCount} 条，保留 ${res.keptMessages.length} 条，~${res.tokensBefore} -> ~${res.tokensAfter} tokens)${ANSI.reset}`,
        );
        console.log(
          `${ANSI.dim}原完整历史仍保留在 /tree，随时可 /checkout 回溯。${ANSI.reset}\n`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${ANSI.yellow}[提示] ${msg}${ANSI.reset}\n`);
      }
      return false;
    }

    case "/history": {
      const msgs = session.getActiveMessages(ctx.getConfig().systemPrompt);
      console.log(
        `${ANSI.dim}当前活跃分支消息数: ${msgs.length}（含 system，HEAD=${session.headId ?? "root"}）${ANSI.reset}`,
      );
      for (const [i, m] of msgs.entries()) {
        if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
          const names = m.toolCalls.map((c) => c.name).join(", ");
          const textPart = m.content ? ` ${m.content.slice(0, 40)}` : "";
          console.log(`  [${i}] assistant (calls: ${names}):${textPart}`);
        } else if (m.role === "tool") {
          const preview = m.content.replace(/\s+/g, " ").slice(0, 55);
          console.log(`  [${i}] tool(${m.name}): ${preview}`);
        } else {
          const preview = m.content.replace(/\s+/g, " ").slice(0, 60);
          console.log(`  [${i}] ${m.role}: ${preview}`);
        }
      }
      console.log();
      return false;
    }

    default:
      return null;
  }
}
