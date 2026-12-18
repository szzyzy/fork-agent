import { getProjectDataDir } from "../paths.ts";
import { pruneExpiredGoals } from "../agent/goal-runner.ts";
import { createDefaultPatternRegistry } from "../agent/patterns/registry.ts";
import { discoverWorkflows } from "../agent/patterns/workflow.ts";
import {
  pruneExpiredPlans,
  startPlanCleanupTimer,
} from "../agent/plan-store.ts";
import { listPromptProfiles } from "../agent/prompt.ts";
import { createLLMClientFromConfig, type AppConfig } from "../config.ts";
import { SessionTree } from "../session/tree.ts";
import { pruneExpiredToolOutputs } from "../tools/output-spill.ts";
import type { CliArgs } from "./args.ts";
import { startDocsServer } from "./doc-server.ts";
import { formatDoctorReport, runDoctorChecks } from "./doctor.ts";
import { runInitWizard } from "./init-wizard.ts";
import {
  formatRelativeTime,
  renderZshCompletionScript,
} from "./session-picker.ts";
import { listThemes } from "./theme.ts";
import {
  applyUpgrade,
  checkForUpdates,
  getCurrentVersionInfo,
  rollbackUpgrade,
} from "./updater.ts";

interface EarlyCommandEntry {
  match: (args: CliArgs) => boolean;
  /** 是否需要先清理过期会话目录 */
  needsSessionPrune?: boolean;
  run: (args: CliArgs, config: AppConfig, sessionsDir: string) => Promise<void>;
}

async function handleUpgradeCommand(
  args: CliArgs,
  config: AppConfig,
): Promise<void> {
  const githubRepo = config.updateGithubRepo;
  if (args.upgradeAction === "check") {
    const res = await checkForUpdates({ githubRepo });
    if (res.error) {
      console.error(`检查更新失败: ${res.error}`);
      process.exitCode = 1;
      return;
    }
    if (!res.hasUpdate) {
      console.log(
        `✓ 当前已是最新版本 (v${res.currentVersion}${res.currentCommit ? ` @ ${res.currentCommit}` : ""}${res.aheadCount > 0 ? `，本地领先远端 ${res.aheadCount} 个提交` : ""})`,
      );
    } else if (res.mode === "github" || res.mode === "release") {
      console.log(
        `⬆ GitHub 发现新版本: ${res.latestVersion}（当前 v${res.currentVersion}）`,
      );
      if (res.releaseUrl) console.log(`  Release: ${res.releaseUrl}`);
      if (res.assetName) console.log(`  本机产物: ${res.assetName}`);
      for (const c of res.commits) console.log(`  - ${c}`);
      console.log("\n运行 `bun start -- --upgrade` 立即升级。");
    } else {
      console.log(
        `⬆ 发现更新：落后远端 ${res.behindCount} 个提交 (${res.currentCommit ?? "?"} → ${res.latestCommit ?? "latest"})`,
      );
      for (const c of res.commits) console.log(`  - ${c}`);
      console.log(
        "\n运行 `bun start -- --upgrade` 立即升级（本地有未提交改动可加 `--stash`）。",
      );
    }
    return;
  }
  if (args.upgradeAction === "rollback") {
    const res = await rollbackUpgrade();
    if (!res.ok) {
      console.error(`回退失败: ${res.message}`);
      process.exitCode = 1;
      return;
    }
    console.log(`✓ ${res.message}`);
    return;
  }
  const res = await applyUpgrade({ autoStash: args.upgradeStash, githubRepo });
  if (!res.ok) {
    console.error(`升级失败: ${res.message}`);
    process.exitCode = 1;
    return;
  }
  console.log(`✓ ${res.message}`);
  if (res.commits && res.commits.length > 0) {
    for (const c of res.commits) console.log(`  - ${c}`);
  }
}

/**
 * 启动前轻量命令注册表（无需拉起插件内核与 AgentLoop）
 */
const EARLY_COMMANDS: EarlyCommandEntry[] = [
  {
    match: (a) => a.showVersion,
    run: async () => {
      const info = await getCurrentVersionInfo();
      const gitPart = info.isGitRepo
        ? ` (${info.commit ?? "unknown"} @ ${info.branch ?? "detached"}${info.latestTag ? ` · ${info.latestTag}` : ""})`
        : "";
      console.log(`ForkAgent v${info.version}${gitPart} | Bun ${Bun.version}`);
    },
  },
  {
    match: (a) => a.initMode,
    run: async (_args, config) => {
      await runInitWizard({ cwd: config.cwd });
    },
  },
  {
    match: (a) => a.doctorMode,
    run: async (_args, config) => {
      const report = runDoctorChecks(config);
      console.log(formatDoctorReport(report));
      if (!report.ok) {
        process.exitCode = 1;
      }
    },
  },
  {
    match: (a) => Boolean(a.upgradeAction),
    run: async (args, config) => handleUpgradeCommand(args, config),
  },
  {
    match: (a) => a.docMode,
    run: async (args, config) => {
      const handle = startDocsServer({
        cwd: config.cwd,
        port: args.docPort ?? args.servePort ?? 4322,
        autoOpen: !args.noOpen,
      });
      console.log(`📚 ForkAgent 文档中心已启动: ${handle.url}`);
      console.log(
        "   实时直读本地 README.md / docs/*.md / skills / workflows（按 Ctrl+C 退出）",
      );
      await new Promise<void>((resolve) => {
        const stop = () => {
          handle.stop();
          resolve();
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
    },
  },
  {
    match: (a) => a.listPatterns,
    run: async (_args, config) => {
      const pats = createDefaultPatternRegistry().list();
      console.log(`可用 Agent 执行范式 (${pats.length}):\n`);
      for (const p of pats) {
        console.log(`  ${p.icon} ${p.name.padEnd(14)} — ${p.description}`);
      }
      const wfs = discoverWorkflows(config.cwd);
      if (wfs.length > 0) {
        console.log(
          `\n已发现确定性工作流 (${wfs.length}，用法: --pattern workflow -p "<名称> [参数]"):\n`,
        );
        for (const w of wfs) {
          console.log(
            `  ⇢ ${w.name.padEnd(14)} [${w.source}] (${w.steps.length} 节点) — ${w.description}`,
          );
        }
      }
    },
  },
  {
    match: (a) => a.listThemes,
    run: async (_args, config) => {
      const themes = listThemes(config.cwd);
      console.log(`可用配色主题 (${themes.length}):\n`);
      for (const t of themes) {
        const mark = t.name === config.themeName ? "*" : " ";
        console.log(
          ` ${mark} ${t.swatches}  ${t.name} [${t.source}] — ${t.description}`,
        );
      }
    },
  },
  {
    match: (a) => a.listPrompts,
    run: async (_args, config) => {
      const profiles = listPromptProfiles(config.cwd);
      console.log(`可用 Prompt 预设 (${profiles.length}):\n`);
      for (const p of profiles) {
        const mark = p.name === config.promptName ? "*" : " ";
        console.log(` ${mark} ${p.name} — ${p.summary} (${p.filePath})`);
      }
    },
  },
  {
    match: (a) => a.listSkills,
    run: async (_args, config) => {
      console.log(`已发现 Skills (${config.skills.length}):\n`);
      for (const s of config.skills) {
        console.log(`  - ${s.name} [${s.source}] — ${s.description}`);
        console.log(`    ${s.filePath}`);
      }
    },
  },
  {
    match: (a) => Boolean(a.completionsShell),
    run: async () => {
      console.log(renderZshCompletionScript("forkagent"));
    },
  },
  {
    match: (a) => a.completeSessions,
    needsSessionPrune: true,
    run: async (_args, _config, sessionsDir) => {
      const list = SessionTree.listSessions(sessionsDir);
      for (const s of list) {
        const desc = `${s.title} (${formatRelativeTime(s.updatedAt)}, ${s.nodeCount}节点)`.replace(
          /:/g,
          " ",
        );
        console.log(`${s.sessionId}:${desc}`);
      }
    },
  },
  {
    match: (a) => a.listSessions,
    needsSessionPrune: true,
    run: async (_args, config, sessionsDir) => {
      const list = SessionTree.listSessions(sessionsDir);
      if (list.length === 0) {
        console.log(
          `暂无历史会话（自动保留 ${config.sessionRetentionDays} 天）。`,
        );
        return;
      }
      console.log(
        `历史会话 (${list.length}，自动保留 ${config.sessionRetentionDays} 天) — 目录: ${sessionsDir}\n`,
      );
      for (const s of list) {
        console.log(
          `  ${s.sessionId}  ${s.title}  (${formatRelativeTime(s.updatedAt)}, nodes=${s.nodeCount}, branches=${s.branchCount})`,
        );
      }
    },
  },
  {
    match: (a) => a.listModels,
    run: async (_args, config) => {
      try {
        const client = createLLMClientFromConfig(config);
        const models = client.listModels ? await client.listModels() : [];
        console.log(`Endpoint: ${config.baseUrl} (${models.length} 个模型)\n`);
        for (const m of models) {
          const mark = m.id === config.model ? "*" : " ";
          const label = m.label ? ` — ${m.label}` : "";
          console.log(` ${mark} ${m.id}${label}`);
        }
      } catch (err) {
        console.error(
          `拉取模型列表失败: ${err instanceof Error ? err.message : String(err)}`,
        );
        process.exitCode = 1;
      }
    },
  },
];

export function pruneWorkspaceArtifacts(config: AppConfig): string {
  const sessionsDir = getProjectDataDir(config.cwd, "sessions");
  const plansDir = getProjectDataDir(config.cwd, "plans");
  const goalsDir = getProjectDataDir(config.cwd, "goals");
  const toolOutputsDir = getProjectDataDir(config.cwd, "tool-outputs");
  SessionTree.pruneExpired(sessionsDir, config.sessionRetentionDays);
  pruneExpiredPlans(plansDir, config.planRetentionDays);
  pruneExpiredGoals(goalsDir);
  pruneExpiredToolOutputs(toolOutputsDir, config.sessionRetentionDays);
  startPlanCleanupTimer(plansDir, config.planRetentionDays);
  return sessionsDir;
}

/**
 * 若命中轻量命令则执行并返回 true；否则返回 false 进入完整运行时装配。
 */
export async function dispatchEarlyCommand(
  args: CliArgs,
  config: AppConfig,
): Promise<boolean> {
  const entry = EARLY_COMMANDS.find((c) => c.match(args));
  if (!entry) return false;
  const sessionsDir = entry.needsSessionPrune
    ? pruneWorkspaceArtifacts(config)
    : getProjectDataDir(config.cwd, "sessions");
  await entry.run(args, config, sessionsDir);
  return true;
}
