import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  FileCerebellumStore,
  getDefaultCerebellumDir,
  type CerebellumStatsSnapshot,
} from "../agent/cerebellum/index.ts";
import { discoverWorkflows } from "../agent/patterns/workflow.ts";
import { resolveModelTuning } from "../agent/model-adapter.ts";
import type { AppConfig } from "../config.ts";
import { getModelProfile } from "../config/model-profiles.ts";
import { createFilePromptCacheProfileStore } from "../config/prompt-cache-profiles.ts";
import { DEFAULT_PROMPT_CACHE_CONFIG } from "../llm/prompt-cache.ts";
import { getForkAgentHome } from "../embedded-assets.ts";
import type { FastModelHealthSnapshot } from "../llm/health.ts";
import { LspManager, parseLspPluginConfigs } from "../lsp/registry.ts";
import { formatStorageBytes, inspectForkAgentDiskUsage } from "../paths.ts";
import { SnapshotManager } from "../snapshot/manager.ts";
import {
  BunSandboxExecBackend,
  DEFAULT_SHELL_SANDBOX_CONFIG,
  DockerExecBackend,
  resolveExecBackend,
} from "../tools/exec-backend.ts";
import { ANSI } from "./turn-runner.ts";
import {
  padEndDisplay,
  renderDashboardHeader,
  renderKpiRow,
} from "./ui-dashboard.ts";

export type DoctorStatus = "pass" | "warn" | "fail";

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: DoctorStatus;
  detail: string;
  hint?: string;
}

export interface DoctorReport {
  ok: boolean;
  passed: number;
  warnings: number;
  failures: number;
  items: DoctorCheckItem[];
}

function checkGitAvailable(cwd: string): DoctorCheckItem {
  const gitBin = Bun.which("git");
  if (!gitBin) {
    return {
      id: "git",
      label: "Git 与快照后端",
      status: "warn",
      detail: "未找到 git 命令（工作区快照将降级为文件副本后端）",
      hint: "安装 git 以启用零拷贝隐藏 ref 快照与 git_info 工具",
    };
  }
  const snap = new SnapshotManager({ cwd });
  return {
    id: "git",
    label: "Git 与快照后端",
    status: "pass",
    detail: `git 可用 · 快照后端: ${snap.backend}`,
  };
}

function checkSubagentClis(): DoctorCheckItem {
  const clis = ["claude", "codex", "gemini"];
  const found = clis.filter((c) => Boolean(Bun.which(c)));
  if (found.length === 0) {
    return {
      id: "subagents",
      label: "外部 CLI 子代理",
      status: "warn",
      detail: "未检测到 claude / codex / gemini（内置原生子代理仍可正常使用）",
    };
  }
  return {
    id: "subagents",
    label: "外部 CLI 子代理",
    status: "pass",
    detail: `已就绪: ${found.join(", ")}`,
  };
}

function checkLocalLspServers(config: AppConfig): DoctorCheckItem {
  const disabled = config.disabledPlugins.some((p) => p.toLowerCase() === "lsp-bridge");
  if (disabled) {
    return {
      id: "lsp",
      label: "本地 LSP 语义增强",
      status: "pass",
      detail: "已通过 plugins.disabled 禁用（使用内置零依赖 AST-lite 索引）",
    };
  }
  const custom = parseLspPluginConfigs(config.pluginConfigs["lsp-bridge"] ?? {});
  const mgr = new LspManager(config.cwd, { servers: custom });
  const statuses = mgr.listStatuses().filter((s) => s.enabled);
  const avail = statuses.filter((s) => s.available);
  if (avail.length === 0) {
    return {
      id: "lsp",
      label: "本地 LSP 语义增强",
      status: "pass",
      detail: `0 / ${statuses.length} 已安装（0 Token 零打扰模式，自动使用内置 AST-lite）`,
      hint: "可选安装 typescript-language-server / pyright / gopls 后用 /lsp 查看，即可自动激活跨文件类型与调用链增强",
    };
  }
  return {
    id: "lsp",
    label: "本地 LSP 语义增强",
    status: "pass",
    detail: `已就绪 ${avail.length}/${statuses.length} (${avail.map((s) => s.language).join(", ")}) · 按需懒启动`,
  };
}

/**
 * 执行 ForkAgent 环境、配置、模型、存储与扩展健康体检（零网络阻塞，表驱动）
 */
export function runDoctorChecks(
  config: AppConfig,
  runtime?: {
    fastModelHealth?: FastModelHealthSnapshot;
    activeModel?: string;
    activeFastModel?: string;
    cerebellum?: CerebellumStatsSnapshot;
  },
): DoctorReport {
  const homeDir = getForkAgentHome();
  const providerFile = join(homeDir, "provider.yml");
  const userProfileFile = config.memory.profilePath || join(homeDir, "USER.md");
  const workflows = discoverWorkflows(config.cwd);
  const effModel = runtime?.activeModel || config.model;
  const effFastModel = runtime?.activeFastModel || config.fastModel;
  const mcpNames = Object.keys(config.mcpServers ?? {});

  const checks: Array<() => DoctorCheckItem> = [
    () => {
      const [maj, min] = Bun.version.split(".").map(Number);
      const ok = (maj ?? 0) > 1 || ((maj ?? 0) === 1 && (min ?? 0) >= 2);
      return {
        id: "runtime",
        label: "Bun 运行时",
        status: ok ? "pass" : "fail",
        detail: `Bun ${Bun.version} (${process.platform}/${process.arch})`,
        ...(ok ? {} : { hint: "需要 Bun >= 1.2，请升级 Bun" }),
      };
    },
    () => {
      const fh = runtime?.fastModelHealth;
      if (fh?.status === "error") {
        return {
          id: "llm",
          label: "大模型配置",
          status: fh.isFatal ? "fail" : "warn",
          detail: `大脑=${effModel} · 小脑=${effFastModel} [⚠ 异常: ${fh.shortReason ?? "调用失败"}×${fh.consecutiveFailures}]`,
          hint: `最近报错: ${fh.lastError ?? "未知"}；可用 /fast-model 切换小脑模型`,
        };
      }
      return {
        id: "llm",
        label: "大模型配置",
        status: config.llmConfigured ? "pass" : "fail",
        detail: config.llmConfigured
          ? `大脑=${effModel} · 小脑=${effFastModel} · 路由=${config.routing.mode}`
          : `未就绪 (${config.llmMissingReason ?? "缺少 API Key 或 Base URL"})`,
        ...(config.llmConfigured
          ? {}
          : { hint: "运行 `forkagent --init` 或配置 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL" }),
      };
    },
    () => {
      const snap = runtime?.cerebellum;
      if (snap) {
        const warn = snap.backpressureActive || snap.pendingJobs > 0;
        const bp = snap.backpressureActive ? "背压激活" : "正常";
        return {
          id: "cerebellum",
          label: "小脑协作中枢",
          status: warn ? "warn" : "pass",
          detail: `${bp} · 任务=${snap.registeredTasks.length} · 规则拦截=${(snap.ruleHitRate * 100).toFixed(0)}% · 缓存=${(snap.cacheHitRate * 100).toFixed(0)}% · P3待办=${snap.pendingJobs} · 省≈${snap.totalSavedTokens}tok`,
          ...(warn ? { hint: "可运行 /cerebellum status 或 /cerebellum drain 查看并消费积压任务" } : {}),
        };
      }
      const store = new FileCerebellumStore(getDefaultCerebellumDir(config.cwd));
      const persisted = store.loadState();
      const pending = store.loadPendingJobs();
      const taskCount = Object.keys(persisted.tasks).length;
      const savedTokens = Object.values(persisted.tasks).reduce(
        (acc, m) => acc + m.estimatedSavedTokens,
        0,
      );
      return {
        id: "cerebellum",
        label: "小脑协作中枢",
        status: pending.length > 0 ? "warn" : "pass",
        detail:
          taskCount > 0 || pending.length > 0
            ? `持久化记录=${taskCount} 类任务 · P3待办=${pending.length} · 累计省≈${savedTokens}tok`
            : "已就绪（尚无历史调用记录，运行 /cerebellum 查看实时状态）",
        ...(pending.length > 0
          ? { hint: "下次启动会自动续跑 P3 待办，也可运行 /cerebellum drain 立即消费" }
          : {}),
      };
    },
    () => {
      const mainProfile = getModelProfile(effModel);
      const fastProfile = getModelProfile(effFastModel);
      if (fastProfile && !fastProfile.l1.strictJson) {
        return {
          id: "model-profile",
          label: "模型能力档案",
          status: "warn",
          detail: `小脑 ${effFastModel} 实测纯 JSON 输出偏弱（已自动偏向 0ms 规则快路径）`,
          hint: "建议切换更稳定的小脑模型，或运行 /model-detection --force 复测",
        };
      }
      if (!mainProfile) {
        return {
          id: "model-profile",
          label: "模型能力档案",
          status: "pass",
          detail: `${effModel} 尚未探测（按默认策略运行）`,
          hint: "运行 /model-detection 探测后可按模型自动调优",
        };
      }
      const tuningCount = resolveModelTuning(mainProfile).appliedReasons.length;
      return {
        id: "model-profile",
        label: "模型能力档案",
        status: "pass",
        detail: `${mainProfile.key} [${mainProfile.depth.toUpperCase()}] · tools=${mainProfile.l1.toolCalling} · 自动调优=${tuningCount}项`,
      };
    },
    () => {
      const pc = config.promptCache ?? DEFAULT_PROMPT_CACHE_CONFIG;
      const profiles = Object.values(createFilePromptCacheProfileStore().loadAll());
      const calibratedCount = profiles.filter((p) => p.calibrated).length;
      const downgradedCount = profiles.filter(
        (p) =>
          p.supportsExplicit1h === false ||
          p.supportsOpenAICacheControl === false ||
          p.supportsPromptCacheKey === false,
      ).length;
      return {
        id: "prompt-cache",
        label: "Prompt Cache",
        status: "pass",
        detail:
          `ttl=${pc.ttl} · keepalive=${pc.keepalive ? "on" : "off"} · 已学习路由=${profiles.length}条` +
          (calibratedCount > 0 ? ` (实测校准=${calibratedCount})` : "") +
          (downgradedCount > 0 ? ` (网关降级=${downgradedCount})` : ""),
        ...(profiles.length === 0
          ? { hint: "首轮多步对话后将自动按路由学习 TTL 与网关特性，可用 /cache 查看" }
          : {}),
      };
    },
    () => ({
      id: "providers",
      label: "多厂商 Provider",
      status: existsSync(providerFile) || Object.keys(config.providers).length > 0 ? "pass" : "warn",
      detail:
        Object.keys(config.providers).length > 0
          ? `${Object.keys(config.providers).length} 个提供商 (${Object.keys(config.providers).join(", ")})`
          : `未配置 ${providerFile}（当前使用单源或环境变量）`,
    }),
    () => checkGitAvailable(config.cwd),
    () => ({
      id: "memory",
      label: "记忆与用户画像",
      status: "pass",
      detail: `provider=${config.memory.provider} · USER.md=${existsSync(userProfileFile) ? "已配置" : "未创建(/profile)"}`,
    }),
    () => ({
      id: "extensions",
      label: "Skills / Workflows / AGENTS.md",
      status: "pass",
      detail: `Skills=${config.skills.length} · Workflows=${workflows.length} · AGENTS.md=${config.agentsMdFiles.length > 0 ? "已加载" : "无"}`,
    }),
    () => ({
      id: "mcp",
      label: "MCP 服务器",
      status: "pass",
      detail:
        mcpNames.length > 0
          ? `已配置 ${mcpNames.length} 个 (${mcpNames.join(", ")})`
          : "未配置（可在 forkagent.yml 的 mcp.servers 中接入）",
    }),
    () => checkSubagentClis(),
    () => checkLocalLspServers(config),
    () => {
      const cfg = config.shellSandbox ?? DEFAULT_SHELL_SANDBOX_CONFIG;
      const resolved = resolveExecBackend(cfg.backend, {
        dockerImage: cfg.dockerImage,
      });
      const avail = [
        new BunSandboxExecBackend().isAvailable() ? "bun-sandbox" : null,
        new DockerExecBackend(cfg.dockerImage).isAvailable() ? "docker" : null,
        "local",
      ].filter(Boolean);
      const netLabel = cfg.network ? "联网" : "断网隔离";
      const isIsolated = resolved.name !== "local";
      return {
        id: "sandbox",
        label: "执行沙箱 (Shell)",
        status: "pass",
        detail: `配置=${cfg.backend} · 实际=${resolved.name} (${netLabel}) · 本机可用=[${avail.join(", ")}]`,
        ...(!isIsolated && avail.length > 1
          ? {
              hint: "跑陌生仓库或 /goal 无人值守时，可加 --sandbox auto --no-network 启用隔离执行",
            }
          : {}),
      };
    },
    () => {
      const disk = inspectForkAgentDiskUsage(config.cwd);
      const warn = disk.exceedsThreshold || disk.orphanCount > 0;
      return {
        id: "storage",
        label: "全局存储 (~/.forkagent)",
        status: warn ? "warn" : "pass",
        detail: `总占用 ${formatStorageBytes(disk.totalBytes)} · ${disk.projectCount} 项目${disk.orphanCount > 0 ? `（${disk.orphanCount} 个僵尸项目 · ${formatStorageBytes(disk.orphanBytes)}）` : ""}`,
        ...(warn
          ? {
              hint:
                disk.orphanCount > 0
                  ? "可执行 /project clean --orphans 清理僵尸项目，或 /project disk 查看占用明细"
                  : "全局目录超过 500MB，可执行 /project disk 排查并清理旧项目",
            }
          : {}),
      };
    },
  ];

  const items = checks.map((fn) => fn());
  const passed = items.filter((i) => i.status === "pass").length;
  const warnings = items.filter((i) => i.status === "warn").length;
  const failures = items.filter((i) => i.status === "fail").length;

  return {
    ok: failures === 0,
    passed,
    warnings,
    failures,
    items,
  };
}

const STATUS_BADGE: Record<DoctorStatus, string> = {
  pass: `${ANSI.green}●${ANSI.reset}`,
  warn: `${ANSI.yellow}●${ANSI.reset}`,
  fail: `${ANSI.red}●${ANSI.reset}`,
};

/** 格式化 Doctor 体检报告（A+ 无边框极简杂志风，供 --doctor 与 /doctor 共用） */
export function formatDoctorReport(report: DoctorReport): string {
  const overallBadge =
    report.failures > 0
      ? `${ANSI.red}● 异常${ANSI.reset}`
      : report.warnings > 0
        ? `${ANSI.yellow}● 警告${ANSI.reset}`
        : `${ANSI.green}● 全部就绪${ANSI.reset}`;

  const lines: string[] = [
    renderDashboardHeader(
      `${ANSI.bold}体检${ANSI.reset} ${ANSI.dim}· 环境与配置 (/doctor)${ANSI.reset}`,
      overallBadge,
    ),
    "",
    ...renderKpiRow([
      { value: String(report.passed), label: "通过项", color: ANSI.green },
      {
        value: String(report.warnings),
        label: "警告项",
        color: report.warnings > 0 ? ANSI.yellow : undefined,
      },
      {
        value: String(report.failures),
        label: "失败项",
        color: report.failures > 0 ? ANSI.red : undefined,
      },
      { value: String(report.items.length), label: "总计检查" },
    ]),
    "",
    `  ${ANSI.dim}检查明细${ANSI.reset}`,
  ];

  for (const item of report.items) {
    lines.push(
      `  ${STATUS_BADGE[item.status]}  ${padEndDisplay(item.label, 22)}  ${item.detail}`,
    );
    if (item.hint) {
      lines.push(`     ${ANSI.dim}↳ ${item.hint}${ANSI.reset}`);
    }
  }
  lines.push(
    "",
    `  ${ANSI.dim}结论: 通过 ${report.passed} · 警告 ${report.warnings} · 失败 ${report.failures}${ANSI.reset}`,
    "",
  );
  return lines.join("\n");
}
