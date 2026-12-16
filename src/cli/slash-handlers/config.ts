import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  CerebellumHub,
  CerebellumReportScope,
} from "../../agent/cerebellum/index.ts";
import { discoverWorkflows } from "../../agent/patterns/workflow.ts";
import {
  renderCerebellumDashboard,
  renderCleanInfoRows,
  renderDashboardHeader,
} from "../ui-dashboard.ts";
import {
  buildSyntheticToolCall,
  savePermissionRulesToFile,
  validatePermissionRule,
  type PermissionCheckAction,
  type PermissionMode,
} from "../../agent/permission.ts";
import { listPromptProfiles } from "../../agent/prompt.ts";
import { shouldUseSkillRouter } from "../../agent/skill-router.ts";
import {
  getGlobalProviderFilePath,
  maskApiKey,
} from "../../config.ts";
import { getDefaultPreferencesPath } from "../../config/preferences.ts";
import { getModelProfile } from "../../config/model-profiles.ts";
import { resolveModelTuning } from "../../agent/model-adapter.ts";
import { defaultProtocolRegistry } from "../../llm/protocols/registry.ts";
import { getPromptCacheManager } from "../../llm/prompt-cache.ts";
import { getDlpService } from "../../security/service.ts";
import type { DlpMode } from "../../security/types.ts";
import {
  parseReasoningEffortSetting,
  type ModelInfo,
  type ReasoningEffortSetting,
} from "../../llm/types.ts";
import {
  getFastModelHealthTracker,
  type FastModelHealthSnapshot,
} from "../../llm/health.ts";
import { formatDoctorReport, runDoctorChecks } from "../doctor.ts";
import {
  getGlobalProviderConfigPath,
  persistModelSelection,
  removeProviderFromConfigFile,
  runInitWizard,
  setDefaultProviderInConfigFile,
  upsertProviderInConfigFile,
  type ModelSaveScope,
} from "../init-wizard.ts";
import { runCommandSelector } from "../selector-engine.ts";
import { listThemes } from "../theme.ts";
import { ANSI } from "../turn-runner.ts";
import {
  applyUpgrade,
  checkForUpdates,
  rollbackUpgrade,
} from "../updater.ts";
import type { ParsedSlashInput, SlashCommandContext } from "./types.ts";

/**
 * 模型、提供商、主题、角色、权限模式、意图门禁、调试与自升级相关斜杠命令；未命中返回 null。
 */
export async function handleConfigSlashCommand(
  parsed: ParsedSlashInput,
  ctx: SlashCommandContext,
): Promise<boolean | null> {
  const { cmd, rest, arg } = parsed;
  const session = ctx.getSession();
  void session;

  switch (cmd) {
    case "/models":
    case "/model":
    case "/fast-model": {
      const isFast = cmd === "/fast-model";
      const roleLabel = isFast ? "小脑模型" : "大脑模型";
      const currentVal = isFast ? ctx.getFastModel() : ctx.getModel();

      // 解析作用域标志：默认 global（全局记住），-s/--session 仅本会话，-l/--local 仅当前项目
      let scope: ModelSaveScope = "global";
      const rawTokens = arg ? arg.split(/\s+/).filter(Boolean) : [];

      if (
        isFast &&
        rawTokens.length >= 1 &&
        rawTokens[0]?.toLowerCase() === "detail"
      ) {
        const sess = ctx.getSession();
        const fh = getFastModelHealthTracker(ctx.getClient())?.getSnapshot();
        const hub = ctx.plugins.getService<CerebellumHub>("cerebellum");
        const scopeMap: Record<string, CerebellumReportScope> = {
          session: "session",
          chat: "session",
          recent: "recent",
          "24h": "24h",
          "7d": "7d",
          all: "all",
        };
        const rawScope = rawTokens[1]?.toLowerCase() ?? "session";
        const scope: CerebellumReportScope = scopeMap[rawScope] ?? "session";
        const rawLimit = rawTokens[2] ? Number.parseInt(rawTokens[2], 10) : undefined;
        const limit =
          typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit > 0
            ? rawLimit
            : undefined;

        if (hub) {
          const report = hub.queryReport({
            scope,
            sessionId: sess.sessionId,
            limit,
          });
          console.log(
            renderCerebellumDashboard(report, {
              fastModel: ctx.getFastModel(),
              isSessionOverride: Boolean(sess.fastModelOverride),
              health: fh,
            }),
          );
        } else {
          console.log(
            `  ${ANSI.dim}未挂载 cerebellum 协作中枢插件（小脑: ${ctx.getFastModel()}）${ANSI.reset}\n`,
          );
        }
        return false;
      }

      const modelArgTokens: string[] = [];
      for (const tok of rawTokens) {
        const lower = tok.toLowerCase();
        if (lower === "-s" || lower === "--session") {
          scope = "session";
        } else if (lower === "-l" || lower === "--local") {
          scope = "local";
        } else {
          modelArgTokens.push(tok);
        }
      }
      const cleanArg = modelArgTokens.join(" ").trim();

      // 无参或 /models 时主动拉取最新网关模型清单（有参直接走本地缓存 + 透传）
      let models: ModelInfo[] = ctx.getCachedModels();
      if (!cleanArg || cmd === "/models") {
        const client = ctx.getClient();
        if (client.listModels) {
          try {
            const fresh = await client.listModels();
            if (fresh.length > 0) {
              ctx.setCachedModels(fresh);
              models = ctx.getCachedModels();
            }
          } catch (err) {
            if (models.length === 0) {
              const msg = err instanceof Error ? err.message : String(err);
              console.error(`${ANSI.red}[错误] ${msg}${ANSI.reset}\n`);
              return false;
            }
          }
        }
      }

      const scopeTitle =
        scope === "session" ? "仅本会话" : scope === "local" ? "当前项目" : "全局记住";

      await runCommandSelector({
        title: `选择${roleLabel}（当前: ${currentVal} · ${scopeTitle}）`,
        arg: cmd === "/models" ? "" : cleanArg,
        usageHint: `${cmd} [-s|-l] <ID|序号>`,
        emptyMessage: `当前${roleLabel}: ${currentVal}（网关未返回可用模型列表，可直接输入 \`${cmd} <模型ID>\` 切换）。`,
        allowCustom: true,
        searchable: true,
        items: models.map((m) => ({
          id: m.id,
          isCurrent: m.id === currentVal,
          description: [
            m.label ?? "",
            m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k` : "",
            m.supportsTools ? "tools" : "",
            m.supportsReasoning ? "reasoning" : "",
          ]
            .filter(Boolean)
            .join(" · "),
        })),
        onSelect: ({ id }) => {
          const persistBase = scope !== "session";
          if (isFast) ctx.setFastModel(id, persistBase);
          else ctx.setModel(id, persistBase);

          const activeSession = ctx.getSession();
          if (scope === "session") {
            activeSession.setModelOverrides(
              isFast ? { fastModel: id } : { model: id },
            );
          } else {
            activeSession.setModelOverrides(
              isFast ? { fastModel: null } : { model: null },
            );
          }

          const cfg = ctx.getConfig();
          const saved = persistModelSelection(
            cfg.cwd,
            isFast ? { fastModel: id } : { model: id },
            scope,
          );
          if (saved.savedPaths.length > 0) {
            ctx.refreshFingerprint();
          }

          const scopeNote =
            scope === "session"
              ? "仅当前会话生效，已写入会话记录（/resume 与 -s 恢复时自动还原，子代理已同步）"
              : scope === "local"
                ? "仅当前项目生效，已写入 forkagent.local.yml（新会话与子代理已同步）"
                : saved.syncedLocal
                  ? "已全局记住 ~/.forkagent/provider.yml 并同步当前项目 forkagent.local.yml（新会话与子代理已同步）"
                  : "已全局记住 ~/.forkagent/provider.yml（新会话与子代理已同步）";

          console.log(
            `${ANSI.yellow}已切换${roleLabel}为: ${id}${ANSI.reset} ${ANSI.dim}（${scopeNote}）${ANSI.reset}`,
          );
          if (!getModelProfile(id)) {
            console.log(
              `${ANSI.dim}💡 检测到 ${id} 尚无能力档案，运行 /model-detection 探测后将自动调优。${ANSI.reset}`,
            );
          }
          console.log();
        },
      });
      return false;
    }

    case "/prompts":
    case "/prompt": {
      const cfg = ctx.getConfig();
      const profiles = listPromptProfiles(cfg.cwd);
      await runCommandSelector({
        title: `选择 System Prompt 预设（当前: ${cfg.promptName}）`,
        arg: cmd === "/prompts" ? "" : arg,
        usageHint: "/prompt <名称|序号>",
        emptyMessage: "未找到任何 prompts/*.md 预设。",
        items: profiles.map((p) => ({
          id: p.name,
          isCurrent: p.name === cfg.promptName,
          description: `${p.summary}${p.source === "project" ? " [project]" : ""}`,
        })),
        onSelect: ({ id }) => {
          try {
            const resolved = ctx.switchPrompt(id);
            getPromptCacheManager(ctx.getClient())?.invalidate("switch_prompt");
            console.log(
              `${ANSI.green}已切换 System Prompt 预设为 [${resolved.name}]${ANSI.reset} ${ANSI.dim}(${resolved.filePath}，仅本会话生效)${ANSI.reset}\n`,
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`${ANSI.red}[错误] ${msg}${ANSI.reset}\n`);
          }
        },
      });
      return false;
    }

    case "/themes":
    case "/theme": {
      const cfg = ctx.getConfig();
      const themes = listThemes(cfg.cwd);
      const isPlain = cfg.themeName === "none";
      await runCommandSelector({
        title: `选择终端配色主题（当前: ${cfg.themeName}，全局自动记忆）`,
        arg: cmd === "/themes" ? "" : arg,
        usageHint: "/theme <名称|序号>",
        allowCustom: true,
        items: themes.map((t) => ({
          id: t.name,
          label: isPlain ? t.name : `${t.swatches} ${t.name}`,
          isCurrent: t.name === cfg.themeName,
          description: `[${t.source}] ${t.description}`,
        })),
        onSelect: ({ id }) => {
          try {
            const nextTheme = ctx.switchTheme(id);
            console.log(
              `${ANSI.green}已切换并全局记住主题 [${nextTheme.name}]${ANSI.reset} ${ANSI.dim}— ${nextTheme.description} (已写入 ${getDefaultPreferencesPath()})${ANSI.reset}\n`,
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`${ANSI.red}[错误] ${msg}${ANSI.reset}\n`);
          }
        },
      });
      return false;
    }

    case "/name":
    case "/user":
    case "/whoami": {
      const cfg = ctx.getConfig();
      if (!arg) {
        console.log(
          `${ANSI.dim}当前你的显示称呼: ${ANSI.cyan}${cfg.userName}${ANSI.reset} ${ANSI.dim}（用法: /name <新称呼> 修改并全局记住所有会话，/name reset 恢复默认 you）${ANSI.reset}\n`,
        );
        return false;
      }
      const nextName = ctx.switchUserName(arg);
      console.log(
        `${ANSI.green}✓ 已切换并全局记住你的称呼为 [${nextName}]${ANSI.reset} ${ANSI.dim}(已写入 ${getDefaultPreferencesPath()}，所有项目与历史/新建会话自动生效)${ANSI.reset}\n`,
      );
      return false;
    }

    case "/init": {
      const res = await runInitWizard({ cwd: ctx.getConfig().cwd });
      if (res.saved) {
        ctx.refreshConfigNow();
        console.log(
          `${ANSI.green}✓ 已热加载新配置（当前模型: ${ctx.getModel()} · 网关: ${ctx.getConfig().baseUrl}）${ANSI.reset}\n`,
        );
      }
      return false;
    }

    case "/provider":
    case "/providers": {
      const cfg = ctx.getConfig();
      const providerFile = getGlobalProviderConfigPath();
      const parts = arg.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "list").toLowerCase();

      if (sub === "protocols" || sub === "proto") {
        const statuses = defaultProtocolRegistry.listStatuses(cfg.cwd);
        console.log(
          `${ANSI.dim}协议适配器状态（核心零负担，其余协议仅在真正配置并调用时按需懒加载）:${ANSI.reset}`,
        );
        for (const s of statuses) {
          const badge =
            s.state === "loaded"
              ? `${ANSI.green}● 已加载${ANSI.reset}`
              : `${ANSI.dim}○ 按需待加载${ANSI.reset}`;
          const srcLabel =
            s.source === "builtin"
              ? "内置核心"
              : s.source === "lazy-builtin"
                ? "内置按需模块"
                : `外部扩展 (${s.filePath})`;
          console.log(`  ${s.name.padEnd(12)} ${badge}  [${srcLabel}]  ${s.description}`);
        }
        console.log(
          `${ANSI.dim}  自定义扩展: 将协议脚本放入 ~/.forkagent/protocols/<协议名>.ts 即可按需自动加载。${ANSI.reset}\n`,
        );
        return false;
      }

      if (sub === "add") {
        if (parts.length === 1) {
          const wiz = await runInitWizard({ cwd: cfg.cwd });
          if (wiz.saved) {
            ctx.refreshConfigNow();
            console.log(
              `${ANSI.green}✓ 已热加载新提供商（当前大脑: ${ctx.getModel()} · 默认提供商: ${ctx.getConfig().defaultProvider}）${ANSI.reset}\n`,
            );
          }
          return false;
        }
        // 快捷命令行：/provider add <name> <baseUrl> [apiKey] [--api openai|anthropic|gemini] [--model m]
        const name = parts[1]!;
        const baseUrl = parts[2];
        if (!baseUrl) {
          console.log(
            `${ANSI.yellow}用法: /provider add [<名称> <BaseURL> [ApiKey] [--api openai|anthropic|gemini] [--model <模型>]]${ANSI.reset}\n`,
          );
          return false;
        }
        let api = "openai";
        let apiKey = "";
        let model: string | undefined;
        let fastModel: string | undefined;
        for (let i = 3; i < parts.length; i++) {
          const tok = parts[i]!;
          if (tok === "--api" && parts[i + 1]) {
            api = parts[++i]!;
          } else if (tok === "--model" && parts[i + 1]) {
            model = parts[++i]!;
          } else if (tok === "--fast-model" && parts[i + 1]) {
            fastModel = parts[++i]!;
          } else if (!apiKey && !tok.startsWith("--")) {
            apiKey = tok;
          }
        }
        const saved = upsertProviderInConfigFile(providerFile, {
          name,
          api,
          baseUrl,
          apiKey: apiKey || "local",
          model,
          fastModel,
          setAsDefault: false,
        });
        ctx.refreshConfigNow();
        console.log(
          `${ANSI.green}✓ 已保存提供商 [${name}] (${api}) 到 ${saved}，使用 \`/provider use ${name}\` 设为默认或 \`/model ${name}/<模型>\` 直接调用。${ANSI.reset}\n`,
        );
        return false;
      }

      if (sub === "use") {
        const provList = Object.values(cfg.providers);
        await runCommandSelector({
          title: `选择默认模型提供商（当前: ${cfg.defaultProvider}）`,
          arg: parts[1] ?? "",
          usageHint: "/provider use <提供商名称>",
          emptyMessage: "暂无已配置提供商，可用 /provider add 新增。",
          items: provList.map((p) => ({
            id: p.name,
            isCurrent: p.name === cfg.defaultProvider,
            description: `[${p.api}] ${p.baseUrl}`,
          })),
          onSelect: ({ id }) => {
            if (setDefaultProviderInConfigFile(providerFile, id)) {
              ctx.refreshConfigNow();
              console.log(
                `${ANSI.green}✓ 已切换默认提供商为 [${id}]（当前大脑: ${ctx.getModel()} · 小脑: ${ctx.getFastModel()}）${ANSI.reset}\n`,
              );
              return;
            }
            const p = cfg.providers[id];
            if (p) {
              if (p.defaultModel) ctx.setModel(`${id}/${p.defaultModel}`);
              if (p.fastModel) ctx.setFastModel(`${id}/${p.fastModel}`);
              console.log(
                `${ANSI.green}✓ 已在当前会话切换至 [${id}]（来源非 provider.yml，仅本会话生效）${ANSI.reset}\n`,
              );
            }
          },
        });
        return false;
      }

      if (sub === "rm" || sub === "remove" || sub === "del") {
        const target = (parts[1] ?? "").toLowerCase();
        if (!target) {
          console.log(`${ANSI.yellow}用法: /provider rm <提供商名称>${ANSI.reset}\n`);
          return false;
        }
        if (removeProviderFromConfigFile(providerFile, target)) {
          ctx.refreshConfigNow();
          console.log(`${ANSI.green}✓ 已从 ${providerFile} 移除提供商 [${target}]${ANSI.reset}\n`);
        } else {
          console.log(`${ANSI.yellow}在 ${providerFile} 中未找到提供商 "${target}"。${ANSI.reset}\n`);
        }
        return false;
      }

      // list (默认)
      const list = Object.values(cfg.providers);
      console.log(
        `${ANSI.dim}已配置模型提供商 (${list.length} · 独立文件: ${providerFile}):${ANSI.reset}`,
      );
      for (const p of list) {
        const isDef = p.name === cfg.defaultProvider;
        const mark = isDef ? `${ANSI.green}*${ANSI.reset}` : " ";
        const modelInfo = p.defaultModel ? ` · 默认模型=${p.defaultModel}` : "";
        console.log(
          ` ${mark} ${ANSI.cyan}${p.name}${ANSI.reset}  [${p.api}]  ${p.baseUrl}  (Key: ${maskApiKey(p.apiKey)})${modelInfo}`,
        );
      }
      console.log(
        `${ANSI.dim}  跨厂商混搭示例: /model anthropic/claude-sonnet-4-20250514 · /fast-model ollama/qwen2.5-coder:7b${ANSI.reset}`,
      );
      console.log(
        `${ANSI.dim}  管理命令: /provider add | /provider use <名> | /provider rm <名> | /provider protocols${ANSI.reset}\n`,
      );
      return false;
    }

    case "/doctor": {
      const fastHealth = getFastModelHealthTracker(ctx.getClient())?.getSnapshot();
      const cerebellumSnap = ctx.plugins
        .getService<CerebellumHub>("cerebellum")
        ?.getSnapshot();
      const report = runDoctorChecks(ctx.getConfig(), {
        fastModelHealth: fastHealth,
        activeModel: ctx.getModel(),
        activeFastModel: ctx.getFastModel(),
        cerebellum: cerebellumSnap,
      });
      console.log(formatDoctorReport(report));
      return false;
    }

    case "/config": {
      const cfg = ctx.getConfig();
      const fastHealth: FastModelHealthSnapshot | undefined =
        getFastModelHealthTracker(ctx.getClient())?.getSnapshot();
      const files =
        cfg.configFiles.length > 0
          ? cfg.configFiles.join(", ")
          : "(未加载 YAML 文件，使用内置默认/环境变量)";
      const agentsText =
        cfg.agentsMdFiles.length > 0
          ? cfg.agentsMdFiles.join(", ")
          : "(未发现)";
      const skillsText =
        cfg.skills.length > 0
          ? cfg.skills.map((s) => s.name).join(", ")
          : "(无)";
      const routerActive = shouldUseSkillRouter(
        cfg.skills.length,
        cfg.skillRouterMode,
        cfg.skillRouterThreshold,
      );
      const routerState = `${cfg.skillRouterMode} (阈值=${cfg.skillRouterThreshold}, 当前=${routerActive ? "小脑动态装配" : "静态全量索引"})`;
      const wfs = discoverWorkflows(cfg.cwd);
      const wfText = wfs.length > 0 ? wfs.map((w) => w.name).join(", ") : "(无)";
      const llmStatus = cfg.llmConfigured
        ? `${ANSI.green}✓ 已就绪${ANSI.reset} (来源: ${cfg.llmSource}, Key: ${maskApiKey(cfg.apiKey)})`
        : `${ANSI.yellow}⚠ 未配置 (${cfg.llmMissingReason ?? "输入 /init 快速配置"})${ANSI.reset}`;
      const providersSummary = Object.values(cfg.providers)
        .map((p) => `${p.name}(${p.api})${p.name === cfg.defaultProvider ? "*" : ""}`)
        .join(", ");
      const activeProfile = getModelProfile(ctx.getModel());
      const profileStatus = activeProfile
        ? `${ANSI.green}已探测 [${activeProfile.depth.toUpperCase()}]${ANSI.reset} · 自动调优 ${resolveModelTuning(activeProfile).appliedReasons.length} 项 (用 /model-detection show 查看)`
        : `${ANSI.dim}未探测 (运行 /model-detection 自动探测并调优)${ANSI.reset}`;
      const statusPill = cfg.llmConfigured
        ? `${ANSI.green}● 已就绪${ANSI.reset}`
        : `${ANSI.yellow}● 未配置${ANSI.reset}`;
      console.log(
        [
          renderDashboardHeader(
            `${ANSI.bold}配置${ANSI.reset} ${ANSI.dim}· 当前运行态${ANSI.reset}`,
            `${ANSI.dim}${cfg.themeName} · ${ctx.getActivePattern()}${ANSI.reset}  ${statusPill}`,
          ),
          "",
          `  ${ANSI.dim}模型与路由${ANSI.reset}`,
          ...renderCleanInfoRows([
            { label: "模型状态", value: llmStatus },
            {
              label: "大脑模型",
              value: `${ctx.getModel()}${session.modelOverride ? ` ${ANSI.dim}(会话覆盖)${ANSI.reset}` : ""}`,
            },
            {
              label: "小脑模型",
              value: `${ctx.getFastModel()}${session.fastModelOverride ? ` ${ANSI.dim}(会话覆盖)${ANSI.reset}` : ""}${fastHealth?.status === "error" ? `  ${ANSI.red}● 异常 (${fastHealth.shortReason ?? "错误"} ×${fastHealth.consecutiveFailures})${ANSI.reset}` : ""}`,
            },
            { label: "模型档案", value: profileStatus },
            {
              label: "思考级别",
              value: `${ctx.getReasoningEffort()}${session.reasoningOverrides[ctx.getModel()] ? ` ${ANSI.dim}(会话覆盖)${ANSI.reset}` : ""} ${ANSI.dim}· 支持 ${ctx.getModelReasoningLevels().join(" | ") || "无"}${ANSI.reset}`,
            },
            {
              label: "双控路由",
              value: `${cfg.routing.mode} ${ANSI.dim}(fast=${cfg.routing.fastReasoning}, slow=${cfg.routing.slowReasoning})${ANSI.reset}`,
            },
            {
              label: "提供商",
              value: `${providersSummary || "(无)"} ${ANSI.dim}· ${getGlobalProviderFilePath()}${ANSI.reset}`,
            },
            { label: "Endpoint", value: `${ANSI.dim}${cfg.baseUrl}${ANSI.reset}` },
          ]),
          "",
          `  ${ANSI.dim}运行态与护栏${ANSI.reset}`,
          ...renderCleanInfoRows([
            {
              label: "权限与护栏",
              value: `权限 ${ctx.getPermissionMode()} · 写护栏 ${cfg.writeGuardMode} · 意图门禁 ${cfg.intentGateMode}${session.gateOverride ? ` ${ANSI.dim}(会话覆盖)${ANSI.reset}` : ""}`,
            },
            {
              label: "执行与调试",
              value: `范式 ${ctx.getActivePattern()} · 最大 ${cfg.maxSteps} 步 · 单步调试 ${ctx.getDebugMode() ? "开启" : "关闭"}`,
            },
            {
              label: "外观与人设",
              value: `主题 ${cfg.themeName} · Prompt ${cfg.promptName}${session.promptOverride ? ` ${ANSI.dim}(会话覆盖)${ANSI.reset}` : ""} · 称呼 ${cfg.userName}`,
            },
          ]),
          "",
          `  ${ANSI.dim}工作区与扩展${ANSI.reset}`,
          ...renderCleanInfoRows([
            { label: "工作目录", value: cfg.cwd },
            { label: "配置文件", value: files },
            { label: "AGENTS.md", value: agentsText },
            { label: "Skills", value: `${skillsText} ${ANSI.dim}· ${routerState}${ANSI.reset}` },
            { label: "工作流", value: wfText },
            { label: "会话文件", value: `${ANSI.dim}${session.filePath}${ANSI.reset}` },
          ]),
          "",
        ].join("\n"),
      );
      return false;
    }

    case "/upgrade":
    case "/update": {
      const sub = (rest[0] ?? "check").toLowerCase();
      const autoStash = rest.includes("--stash");
      const githubRepo = ctx.getConfig().updateGithubRepo;
      if (sub === "rollback") {
        const res = await rollbackUpgrade();
        console.log(
          res.ok
            ? `${ANSI.green}✓ ${res.message}${ANSI.reset}\n`
            : `${ANSI.red}[回退失败] ${res.message}${ANSI.reset}\n`,
        );
        return false;
      }
      if (sub === "apply") {
        console.log(`${ANSI.dim}⬆ 正在拉取远端更新并执行安全升级...${ANSI.reset}`);
        const res = await applyUpgrade({ autoStash, githubRepo });
        if (!res.ok) {
          console.log(`${ANSI.red}[升级失败] ${res.message}${ANSI.reset}\n`);
          return false;
        }
        console.log(`${ANSI.green}✓ ${res.message}${ANSI.reset}`);
        if (res.commits && res.commits.length > 0) {
          for (const c of res.commits) console.log(`  ${ANSI.dim}- ${c}${ANSI.reset}`);
        }
        console.log();
        return false;
      }
      console.log(`${ANSI.dim}🔍 正在检查 ForkAgent 更新...${ANSI.reset}`);
      const res = await checkForUpdates({ githubRepo });
      if (res.error) {
        console.log(`${ANSI.yellow}[检查更新失败] ${res.error}${ANSI.reset}\n`);
        return false;
      }
      if (!res.hasUpdate) {
        console.log(
          `${ANSI.green}✓ 当前已是最新版本${ANSI.reset} ${ANSI.dim}(v${res.currentVersion}${res.currentCommit ? ` @ ${res.currentCommit}` : ""}${res.aheadCount > 0 ? `，本地领先 ${res.aheadCount} 个提交` : ""})${ANSI.reset}\n`,
        );
      } else if (res.mode === "github" || res.mode === "release") {
        console.log(
          `${ANSI.yellow}⬆ GitHub 发现新版本: ${res.latestVersion}（当前 v${res.currentVersion}）${ANSI.reset}`,
        );
        if (res.releaseUrl) console.log(`  ${ANSI.dim}Release: ${res.releaseUrl}${ANSI.reset}`);
        for (const c of res.commits) console.log(`  - ${c}`);
        console.log(`${ANSI.dim}输入 /upgrade apply 立即升级${ANSI.reset}\n`);
      } else {
        console.log(
          `${ANSI.yellow}⬆ 发现更新：落后远端 ${res.behindCount} 个提交 (${res.currentCommit ?? "?"} → ${res.latestCommit ?? "latest"})${ANSI.reset}`,
        );
        for (const c of res.commits) console.log(`  - ${c}`);
        console.log(
          `${ANSI.dim}输入 /upgrade apply 立即升级（本地有改动可加 --stash）${ANSI.reset}\n`,
        );
      }
      return false;
    }

    case "/gate": {
      const cfg = ctx.getConfig();
      const sub = arg.trim().toLowerCase();
      const modeDesc: Record<"auto" | "off" | "strict", string> = {
        auto: "智能分档（明确直放 / 模糊 1 题澄清 / 高模糊或高风险建议 /grill-me）",
        off: "已关闭（直接放行所有需求）",
        strict: "严格对齐（所有非琐碎首轮输入至少 1 题澄清，高风险升 /grill-me）",
      };
      if (!sub || sub === "status") {
        console.log(
          `${ANSI.cyan}🔍 意图清晰度门禁（Intent Gate）${ANSI.reset} 当前模式：${ANSI.green}[${cfg.intentGateMode}]${ANSI.reset} ${ANSI.dim}— ${modeDesc[cfg.intentGateMode]}${ANSI.reset}`,
        );
        console.log(
          `${ANSI.dim}用法：/gate [status|on|off|strict]（仅本会话生效；持久化请配置 forkagent.yml 的 agent.intent_gate）${ANSI.reset}\n`,
        );
        return false;
      }
      if (sub === "on" || sub === "auto") {
        cfg.intentGateMode = "auto";
        session.setGateOverride("auto");
        console.log(
          `${ANSI.green}已切换意图门禁为 [auto]${ANSI.reset} ${ANSI.dim}— ${modeDesc.auto}（已写入当前会话记录）${ANSI.reset}\n`,
        );
        return false;
      }
      if (sub === "off") {
        cfg.intentGateMode = "off";
        session.setGateOverride("off");
        console.log(
          `${ANSI.yellow}已关闭意图门禁 [off]${ANSI.reset} ${ANSI.dim}— ${modeDesc.off}（已写入当前会话记录）${ANSI.reset}\n`,
        );
        return false;
      }
      if (sub === "strict") {
        cfg.intentGateMode = "strict";
        session.setGateOverride("strict");
        console.log(
          `${ANSI.yellow}已切换意图门禁为 [strict]${ANSI.reset} ${ANSI.dim}— ${modeDesc.strict}（已写入当前会话记录）${ANSI.reset}\n`,
        );
        return false;
      }
      console.log(
        `${ANSI.yellow}未知参数 "${arg}"，可选：status | on | off | strict${ANSI.reset}\n`,
      );
      return false;
    }

    case "/dlp": {
      const cfg = ctx.getConfig();
      const dlp = getDlpService();
      const trimmed = arg.trim();
      const spaceIdx = trimmed.indexOf(" ");
      const sub = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase() || "status";
      const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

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
          const next = rest.toLowerCase() as DlpMode;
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
          const val = rest.toLowerCase();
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
            const mark = r.enabled ? `${ANSI.green}✓${ANSI.reset}` : `${ANSI.dim}○${ANSI.reset}`;
            console.log(
              `  ${mark} ${r.id.padEnd(24)} ${ANSI.dim}[${r.category}/${r.source}]${ANSI.reset} ${r.label}`,
            );
          }
          console.log("");
        },
        enable: () => {
          if (!rest) {
            console.log(`${ANSI.yellow}用法：/dlp enable <ruleId>${ANSI.reset}\n`);
            return;
          }
          const ok = dlp.setRuleEnabled(rest, true);
          syncConfig();
          console.log(
            ok
              ? `${ANSI.green}已启用规则 [${rest}]${ANSI.reset}\n`
              : `${ANSI.yellow}未找到规则 "${rest}"，请用 /dlp rules 查看可用 ID${ANSI.reset}\n`,
          );
        },
        disable: () => {
          if (!rest) {
            console.log(`${ANSI.yellow}用法：/dlp disable <ruleId>${ANSI.reset}\n`);
            return;
          }
          const ok = dlp.setRuleEnabled(rest, false);
          syncConfig();
          console.log(
            ok
              ? `${ANSI.yellow}已禁用规则 [${rest}]${ANSI.reset}\n`
              : `${ANSI.yellow}未找到规则 "${rest}"，请用 /dlp rules 查看可用 ID${ANSI.reset}\n`,
          );
        },
        allow: () => {
          if (!rest) {
            const list = dlp.getConfig().allowlist;
            console.log(
              list.length > 0
                ? `${ANSI.cyan}当前白名单：${ANSI.reset}${list.join(", ")}\n`
                : `${ANSI.dim}当前白名单为空，用法：/dlp allow <子串或/regex/flags>${ANSI.reset}\n`,
            );
            return;
          }
          const added = dlp.addAllowlist(rest);
          syncConfig();
          console.log(
            added
              ? `${ANSI.green}已添加白名单：${rest}${ANSI.reset}\n`
              : `${ANSI.dim}白名单中已存在：${rest}${ANSI.reset}\n`,
          );
        },
        unallow: () => {
          if (!rest) {
            console.log(`${ANSI.yellow}用法：/dlp unallow <pattern>${ANSI.reset}\n`);
            return;
          }
          const removed = dlp.removeAllowlist(rest);
          syncConfig();
          console.log(
            removed
              ? `${ANSI.green}已移除白名单：${rest}${ANSI.reset}\n`
              : `${ANSI.yellow}白名单中未找到：${rest}${ANSI.reset}\n`,
          );
        },
        test: () => {
          if (!rest) {
            console.log(`${ANSI.yellow}用法：/dlp test <待检测样本文本>${ANSI.reset}\n`);
            return;
          }
          const res = dlp.redact(rest, {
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
          if (rest.toLowerCase() === "clear") {
            const count = dlp.clearVault();
            console.log(`${ANSI.green}已清空会话 Vault 保险库（释放 ${count} 条映射）。${ANSI.reset}\n`);
            return;
          }
          const entries = dlp.listVault();
          if (entries.length === 0) {
            console.log(`${ANSI.dim}会话 Vault 保险库当前为空（切换 /dlp mode reversible 后自动启用）。${ANSI.reset}\n`);
            return;
          }
          console.log(`${ANSI.cyan}会话 Vault 掩码映射（${entries.length} 条，绝不展示完整明文）${ANSI.reset}`);
          for (const e of entries) {
            console.log(`  ${e.token} ← ${e.preview} ${ANSI.dim}(${e.ruleId}${e.sessionId ? ` · ${e.sessionId}` : ""})${ANSI.reset}`);
          }
          console.log("");
        },
        save: () => {
          const target = dlp.saveConfig(join(cfg.cwd, "forkagent.yml"));
          syncConfig();
          console.log(`${ANSI.green}已将当前 DLP 配置持久化写入 ${target}${ANSI.reset}\n`);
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

    case "/think":
    case "/reasoning": {
      const curModel = ctx.getModel();
      const cur = ctx.getReasoningEffort();
      const supportedLevels = ctx.getModelReasoningLevels(curModel);
      if (supportedLevels.length === 0) {
        console.log(
          `${ANSI.yellow}当前模型 ${curModel} 不支持思考级别调节。${ANSI.reset}\n`,
        );
        return false;
      }

      const levelDescs: Record<string, string> = {
        none: "关闭思考（thinking=off，最低延迟与成本）",
        minimal: "极简思考（最小推理预算）",
        low: "轻度思考（轻量推理预算，兼顾速度）",
        medium: "中度思考（均衡推理深度与延迟）",
        high: "深度思考（高推理预算，适合复杂任务）",
        xhigh: "超深度思考（极高推理预算，适合难题攻坚）",
        max: "极限思考（最高推理预算上限）",
      };

      const tokens = rest.filter((t) => t.trim() !== "");
      const sessionOnly = tokens.includes("-s") || tokens.includes("--session");
      const rawLevel = tokens.find((t) => !t.startsWith("-"));
      const normalizedArg = rawLevel
        ? (parseReasoningEffortSetting(rawLevel) ?? rawLevel.trim().toLowerCase())
        : "";
      const allowedAll = ["auto", ...supportedLevels];

      if (normalizedArg && !allowedAll.includes(normalizedArg)) {
        console.log(
          `${ANSI.yellow}模型 ${curModel} 不支持思考级别 "${rawLevel}"。当前模型固定支持: ${allowedAll.join(" | ")}${ANSI.reset}\n`,
        );
        return false;
      }

      await runCommandSelector({
        title: `选择模型思考级别 [${curModel}]（当前: ${cur}）`,
        arg: normalizedArg,
        usageHint: `/think [-s] <${allowedAll.join("|")}>`,
        items: [
          {
            id: "auto",
            isCurrent: cur === "auto",
            description: `自动模式（按当前模型合法档位自适应：快道 ${supportedLevels[0]} / 慢道 ${supportedLevels.includes("high") ? "high" : supportedLevels[supportedLevels.length - 1]}）`,
          },
          ...supportedLevels.map((lvl) => ({
            id: lvl,
            isCurrent: cur === lvl,
            description: levelDescs[lvl] ?? `模型固定思考档位: ${lvl}`,
          })),
        ],
        onSelect: ({ id, item }) => {
          const level = id as ReasoningEffortSetting;
          ctx.setReasoningEffort(level, !sessionOnly);
          const scopeTag = sessionOnly
            ? `仅当前会话对 ${curModel} 生效，已写入会话记录（/resume 与 -s 恢复时自动还原）`
            : `已按模型 ${curModel} 全局固定记住`;
          console.log(
            `${ANSI.green}已设置 [${curModel}] 思考级别为 [${level}]${ANSI.reset} ${ANSI.dim}(${scopeTag}) — ${item?.description ?? ""}${ANSI.reset}\n`,
          );
        },
      });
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
          console.log(
            `  ${ANSI.dim}项目根目录${ANSI.reset}: ${stats.cwd}`,
          );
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
          console.log(`${ANSI.yellow}当前环境不支持动态修改权限规则。${ANSI.reset}\n`);
          return;
        }
        const res = summary.addRule(kind, check.normalized);
        const tag = kind === "allow" ? `${ANSI.green}allow` : `${ANSI.red}deny`;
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
            console.log(`${ANSI.yellow}用法: /permissions remove <规则> [--save]${ANSI.reset}\n`);
            return;
          }
          if (!summary) return;
          const res = summary.removeRule(ruleText);
          if (res.removedFrom.length === 0) {
            console.log(`${ANSI.yellow}未在当前规则中找到 "${ruleText}"。${ANSI.reset}\n`);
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
          const ruleInfo = verdict.matchedRule ? ` · 命中规则: ${verdict.matchedRule}` : "";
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
              const rule = item.matchedRule ? ` ← ${item.matchedRule}` : ` (${item.source})`;
              console.log(`    ${icon} ${ANSI.red}${item.path}${ANSI.reset}${ANSI.dim}${rule}${ANSI.reset}`);
            }
            if (rep.rejectedCount > rep.rejectedSamples.length) {
              console.log(
                `    ${ANSI.dim}... 另有 ${rep.rejectedCount - rep.rejectedSamples.length} 条 REJECT 路径${ANSI.reset}`,
              );
            }
          }
          if (rep.acceptedByRuleSamples.length > 0) {
            console.log(`  ${ANSI.green}✓ 命中 allow 规则 (ACCEPT) 路径样本:${ANSI.reset}`);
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
          const limit = Number.isFinite(limitNum) && limitNum > 0 ? Math.min(50, Math.floor(limitNum)) : 15;
          const logs = summary.getRecentDecisions(limit);
          if (logs.length === 0) {
            console.log(`${ANSI.dim}本会话暂无工具权限判定记录。${ANSI.reset}\n`);
            return;
          }
          console.log(`\n${ANSI.cyan}🧾 最近 ${logs.length} 条权限判定审计日志${ANSI.reset}`);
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
            const rule = rec.matchedRule ? ` ← ${rec.matchedRule}` : ` (${rec.source})`;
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
            console.log(`${ANSI.green}已清空本会话临时放行并恢复为配置文件规则基线。${ANSI.reset}\n`);
            return;
          }
          console.log(`${ANSI.green}已清空本会话临时放行的工具记录（加 --all 可同步重置动态增删的规则）。${ANSI.reset}\n`);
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

    case "/mode": {
      const cur = ctx.getPermissionMode();
      await runCommandSelector({
        title: `选择权限模式（当前: ${cur}）`,
        arg,
        usageHint: "/mode <auto|plan|ask>",
        items: [
          {
            id: "auto",
            isCurrent: cur === "auto",
            description: "自动执行模式（默认，仍受 bash-guard 高危黑名单保护）",
          },
          {
            id: "plan",
            isCurrent: cur === "plan",
            description: "只读规划模式（拦截 write/edit 与写操作 bash）",
          },
          {
            id: "ask",
            isCurrent: cur === "ask",
            description: "交互审批模式（写文件与写命令执行前询问 [y/a/n]）",
          },
        ],
        onSelect: ({ id, item }) => {
          ctx.setPermissionMode(id as PermissionMode);
          console.log(
            `${ANSI.green}已切换权限模式为 [${id}]${ANSI.reset} ${ANSI.dim}— ${item?.description ?? ""}${ANSI.reset}\n`,
          );
        },
      });
      return false;
    }

    case "/debug": {
      const next =
        arg === "on"
          ? true
          : arg === "off"
            ? false
            : !ctx.getDebugMode();
      ctx.setDebugMode(next);
      console.log(
        next
          ? `${ANSI.yellow}🐞 已开启单步上下文调试模式${ANSI.reset} ${ANSI.dim}（每步发给 LLM 和工具执行前后都会暂停，按 Enter/n 下一步 / m 展开上下文 / c 放行本轮 / q 中止）${ANSI.reset}\n`
          : `${ANSI.green}已关闭单步调试模式，恢复自动连续执行。${ANSI.reset}\n`,
      );
      return false;
    }

    default:
      return null;
  }
}
