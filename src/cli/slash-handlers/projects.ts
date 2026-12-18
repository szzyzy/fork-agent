import {
  cleanOrphanProjects,
  cleanProject,
  formatStorageBytes,
  getForkAgentHome,
  inspectForkAgentDiskUsage,
  inspectProject,
  listProjects,
  migrateLegacyProjectDir,
  type ProjectSummary,
} from "../../paths.ts";
import { ANSI } from "../turn-runner.ts";
import type { ParsedSlashInput, SlashCommandContext } from "./types.ts";

function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function printProjectCandidates(candidates: ProjectSummary[]): void {
  console.log(`${ANSI.dim}候选项目:${ANSI.reset}`);
  for (const p of candidates) {
    const cwdHint = p.cwd ? `  ${p.cwd}` : "";
    console.log(`  - ${ANSI.cyan}${p.id}${ANSI.reset}  (${formatStorageBytes(p.totalBytes)})${ANSI.dim}${cwdHint}${ANSI.reset}`);
  }
}

function handleDiskSummary(ctx: SlashCommandContext): boolean {
  const disk = inspectForkAgentDiskUsage(ctx.getConfig().cwd);
  console.log(
    `\n${ANSI.bold}ForkAgent 全局磁盘占用${ANSI.reset} ${ANSI.dim}— ${disk.homeDir}${ANSI.reset}`,
  );
  const warnTag = disk.exceedsThreshold ? ` ${ANSI.yellow}[超过建议阈值 ${formatStorageBytes(disk.warnThresholdBytes)}]${ANSI.reset}` : "";
  console.log(`  总占用空间 : ${ANSI.bold}${formatStorageBytes(disk.totalBytes)}${ANSI.reset}${warnTag}`);
  console.log(
    `  收纳项目   : ${disk.projectCount} 个${disk.orphanCount > 0 ? `（含 ${ANSI.yellow}${disk.orphanCount} 个僵尸项目 · ${formatStorageBytes(disk.orphanBytes)}${ANSI.reset}）` : ""}`,
  );
  if (disk.items.length > 0) {
    console.log(`  ${ANSI.bold}一级目录占用明细:${ANSI.reset}`);
    for (const item of disk.items) {
      const label = item.kind === "dir" ? `${item.name}/` : item.name;
      console.log(
        `    - ${label.padEnd(24)} ${formatStorageBytes(item.bytes).padStart(10)}  ${ANSI.dim}(${item.fileCount} 文件)${ANSI.reset}`,
      );
    }
  }
  if (disk.orphanCount > 0) {
    console.log(
      `${ANSI.dim}\n提示: 可执行 /project clean --orphans --dry-run 预览并清理僵尸项目释放空间${ANSI.reset}`,
    );
  }
  console.log("");
  return false;
}

function handleListProjects(arg: string, ctx: SlashCommandContext): boolean {
  if (arg.split(/\s+/).includes("--disk")) {
    return handleDiskSummary(ctx);
  }
  const projects = listProjects(ctx.getConfig().cwd);
  const rootDir = `${getForkAgentHome()}/projects`;
  if (projects.length === 0) {
    console.log(`${ANSI.dim}暂无项目运行态记录（目录: ${rootDir}）。${ANSI.reset}\n`);
    return false;
  }

  const totalBytes = projects.reduce((sum, p) => sum + p.totalBytes, 0);
  console.log(
    `\n${ANSI.bold}已收纳项目 (${projects.length} 个 · 共 ${formatStorageBytes(totalBytes)})${ANSI.reset} ${ANSI.dim}— ${rootDir}${ANSI.reset}`,
  );
  for (const p of projects) {
    const curBadge = p.isCurrent ? ` ${ANSI.green}[当前]${ANSI.reset}` : "";
    const missingBadge = p.cwd && !p.cwdExists ? ` ${ANSI.yellow}[原目录已删]${ANSI.reset}` : "";
    const cwdText = p.cwd ? `${ANSI.dim}${p.cwd}${ANSI.reset}` : `${ANSI.dim}(未记录工作区路径)${ANSI.reset}`;
    console.log(
      `  ${ANSI.cyan}${p.id}${ANSI.reset}${curBadge}${missingBadge}  ${formatStorageBytes(p.totalBytes)} · ${p.sessionCount} 会话 · ${ANSI.dim}${formatShortTime(p.updatedAt)}${ANSI.reset}`,
    );
    console.log(`    ${cwdText}`);
  }
  console.log(
    `${ANSI.dim}\n提示: /project disk 查看全局占用 · /project show <id> 看明细 · /project clean <id|--orphans> 清理${ANSI.reset}\n`,
  );
  return false;
}

function handleProjectShow(arg: string, ctx: SlashCommandContext): boolean {
  const res = inspectProject(arg, ctx.getConfig().cwd);
  if (!res.ok) {
    console.log(`${ANSI.yellow}⚠ ${res.error}${ANSI.reset}`);
    if (res.candidates && res.candidates.length > 0) {
      printProjectCandidates(res.candidates);
    }
    console.log("");
    return false;
  }

  const { project: p, breakdown } = res;
  const curBadge = p.isCurrent ? ` ${ANSI.green}[当前项目]${ANSI.reset}` : "";
  const cwdStatus = !p.cwd
    ? `${ANSI.dim}(未记录)${ANSI.reset}`
    : p.cwdExists
      ? `${p.cwd} ${ANSI.green}(存在)${ANSI.reset}`
      : `${p.cwd} ${ANSI.yellow}(已不存在)${ANSI.reset}`;

  console.log(`\n${ANSI.bold}项目详情: ${ANSI.cyan}${p.id}${ANSI.reset}${curBadge}`);
  console.log(`  工作区路径 : ${cwdStatus}`);
  console.log(`  存储目录   : ${ANSI.dim}${p.dirPath}${ANSI.reset}`);
  console.log(`  最近活跃   : ${formatShortTime(p.updatedAt)}`);
  console.log(`  总占用空间 : ${ANSI.bold}${formatStorageBytes(p.totalBytes)}${ANSI.reset}（${p.sessionCount} 个会话）`);
  if (breakdown.length > 0) {
    console.log(`  ${ANSI.bold}子项占用明细:${ANSI.reset}`);
    for (const item of breakdown) {
      const label = item.kind === "dir" ? `${item.name}/` : item.name;
      console.log(
        `    - ${label.padEnd(24)} ${formatStorageBytes(item.bytes).padStart(10)}  ${ANSI.dim}(${item.fileCount} 文件)${ANSI.reset}`,
      );
    }
  }
  console.log(`${ANSI.dim}\n如需清理该项目数据，可执行: /project clean ${p.id}${ANSI.reset}\n`);
  return false;
}

function handleProjectClean(arg: string, ctx: SlashCommandContext): boolean {
  const tokens = arg.trim() ? arg.trim().split(/\s+/) : [];
  if (tokens.includes("--orphans")) {
    const dryRun = tokens.includes("--dry-run");
    const res = cleanOrphanProjects({ dryRun, currentCwd: ctx.getConfig().cwd });
    if (res.removed.length === 0) {
      console.log(`${ANSI.dim}未发现原目录已删除的僵尸项目，无需清理。${ANSI.reset}\n`);
      return false;
    }
    const prefix = dryRun ? `${ANSI.yellow}[预演] 将清理` : `${ANSI.green}✓ 已清理`;
    console.log(
      `${prefix} ${res.removed.length} 个僵尸项目（${dryRun ? "预计释放" : "释放"} ${formatStorageBytes(res.freedBytes)}）${ANSI.reset}`,
    );
    for (const p of res.removed) {
      console.log(`  - ${ANSI.cyan}${p.id}${ANSI.reset}  (${formatStorageBytes(p.totalBytes)}) ${ANSI.dim}${p.cwd ?? ""}${ANSI.reset}`);
    }
    if (dryRun) {
      console.log(`${ANSI.dim}确认执行请去掉 --dry-run：/project clean --orphans${ANSI.reset}`);
    }
    console.log("");
    return false;
  }

  const res = cleanProject(arg, ctx.getConfig().cwd);
  if (!res.ok) {
    console.log(`${ANSI.yellow}⚠ ${res.error}${ANSI.reset}`);
    if (res.candidates && res.candidates.length > 0) {
      printProjectCandidates(res.candidates);
    }
    console.log("");
    return false;
  }

  const { project: p, freedBytes } = res;
  console.log(
    `${ANSI.green}✓ 已清理项目 ${ANSI.cyan}${p.id}${ANSI.reset}${ANSI.green}（释放 ${formatStorageBytes(freedBytes)}）${ANSI.reset}`,
  );
  console.log(`${ANSI.dim}  已删除目录: ${p.dirPath}${ANSI.reset}`);
  if (p.isCurrent) {
    console.log(`${ANSI.dim}  提示: 该项目为当前工作区，后续写入将按需重新初始化目录。${ANSI.reset}`);
  }
  console.log("");
  return false;
}

function handleProjectMigrate(arg: string, ctx: SlashCommandContext): boolean {
  const tokens = arg.trim() ? arg.trim().split(/\s+/) : [];
  const dryRun = tokens.includes("--dry-run");
  const removeLegacy = tokens.includes("--remove-old");
  const res = migrateLegacyProjectDir(ctx.getConfig().cwd, { dryRun, removeLegacy });

  if (res.migrated.length === 0 && res.skipped.length === 0) {
    console.log(`${ANSI.dim}当前项目不存在旧版 ${res.legacyDir} 目录，无需迁移。${ANSI.reset}\n`);
    return false;
  }

  const title = dryRun ? `${ANSI.yellow}[预演] 迁移计划` : `${ANSI.green}✓ 迁移完成`;
  console.log(`${title}${ANSI.reset} ${ANSI.dim}(${res.legacyDir} → ${res.targetDir})${ANSI.reset}`);
  console.log(`  运行态数据 (${res.migrated.length} 项): ${res.migrated.length > 0 ? res.migrated.join(", ") : "(无)"}`);
  if (res.skipped.length > 0) {
    console.log(`  保留仓库扩展 (${res.skipped.length} 项): ${res.skipped.join(", ")}`);
  }
  if (!dryRun && removeLegacy) {
    console.log(
      `${ANSI.dim}  旧数据清理: ${res.removedLegacyDir ? "已移除空的 .forkagent/ 目录" : "已移除已迁移运行态子项（保留仓库扩展目录）"}${ANSI.reset}`,
    );
  } else if (!dryRun && res.migrated.length > 0) {
    console.log(`${ANSI.dim}  提示: 确认无误后可追加 --remove-old 清理旧目录：/project migrate --remove-old${ANSI.reset}`);
  }
  console.log("");
  return false;
}

const PROJECT_SUBCOMMANDS: Record<string, (subArg: string, ctx: SlashCommandContext) => boolean> = {
  "": (_a, ctx) => handleListProjects("", ctx),
  list: (subArg, ctx) => handleListProjects(subArg, ctx),
  disk: (_a, ctx) => handleDiskSummary(ctx),
  show: (subArg, ctx) => handleProjectShow(subArg, ctx),
  clean: (subArg, ctx) => handleProjectClean(subArg, ctx),
  migrate: (subArg, ctx) => handleProjectMigrate(subArg, ctx),
};

function handleProjectNamespace(arg: string, ctx: SlashCommandContext): boolean {
  const trimmed = arg.trim();
  if (!trimmed || trimmed.startsWith("--")) {
    return handleListProjects(trimmed, ctx);
  }
  const spaceIdx = trimmed.indexOf(" ");
  const sub = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const subArg = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
  const fn = PROJECT_SUBCOMMANDS[sub];
  if (fn) return fn(subArg, ctx);
  // 容错：直接传项目 ID 时视为 /project show <id>
  return handleProjectShow(trimmed, ctx);
}

const PROJECT_HANDLERS: Record<string, (arg: string, ctx: SlashCommandContext) => boolean> = {
  "/project": (arg, ctx) => handleProjectNamespace(arg, ctx),
  // 向后兼容隐藏别名
  "/projects": (arg, ctx) => handleListProjects(arg, ctx),
  "/project-show": (arg, ctx) => handleProjectShow(arg, ctx),
  "/project-clean": (arg, ctx) => handleProjectClean(arg, ctx),
  "/project-migrate": (arg, ctx) => handleProjectMigrate(arg, ctx),
};

export async function handleProjectsSlashCommand(
  { cmd, arg }: ParsedSlashInput,
  ctx: SlashCommandContext,
): Promise<boolean | null> {
  const handler = cmd ? PROJECT_HANDLERS[cmd] : undefined;
  return handler ? handler(arg, ctx) : null;
}
