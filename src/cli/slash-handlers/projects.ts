import {
  cleanProject,
  formatStorageBytes,
  getForkAgentHome,
  inspectProject,
  listProjects,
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

function handleListProjects(ctx: SlashCommandContext): boolean {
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
    `${ANSI.dim}\n提示: /project-show <项目id> 查看占用明细 · /project-clean <项目id> 清理指定项目运行态数据${ANSI.reset}\n`,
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
  console.log(`${ANSI.dim}\n如需清理该项目数据，可执行: /project-clean ${p.id}${ANSI.reset}\n`);
  return false;
}

function handleProjectClean(arg: string, ctx: SlashCommandContext): boolean {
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

const PROJECT_HANDLERS: Record<string, (arg: string, ctx: SlashCommandContext) => boolean> = {
  "/projects": (_arg, ctx) => handleListProjects(ctx),
  "/project-show": (arg, ctx) => handleProjectShow(arg, ctx),
  "/project-clean": (arg, ctx) => handleProjectClean(arg, ctx),
};

export async function handleProjectsSlashCommand(
  { cmd, arg }: ParsedSlashInput,
  ctx: SlashCommandContext,
): Promise<boolean | null> {
  const handler = cmd ? PROJECT_HANDLERS[cmd] : undefined;
  return handler ? handler(arg, ctx) : null;
}
