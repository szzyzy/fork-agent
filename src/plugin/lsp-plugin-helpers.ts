import { existsSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import { uriToFsPath } from "../lsp/client.ts";
import type { LspManager } from "../lsp/registry.ts";
import {
  LSP_SYMBOL_KIND_LABELS,
  type LspDocumentSymbol,
  type LspHover,
  type LspLocation,
  type LspSymbolInformation,
} from "../lsp/types.ts";
import { tryParseToolArgsObject } from "../tools/types.ts";
import type { PluginContext } from "./kernel.ts";

export function extractIdentifierAt(line: string, col0: number): string {
  if (!line) return "";
  const isIdent = (ch: string | undefined) => Boolean(ch && /[A-Za-z0-9_$]/.test(ch));
  let idx = Math.min(Math.max(0, col0), line.length - 1);
  if (!isIdent(line[idx]) && idx > 0 && isIdent(line[idx - 1])) idx -= 1;
  if (!isIdent(line[idx])) {
    const first = line.match(/[A-Za-z_$][A-Za-z0-9_$]*/);
    return first?.[0] ?? "";
  }
  let start = idx;
  let end = idx + 1;
  while (start > 0 && isIdent(line[start - 1])) start--;
  while (end < line.length && isIdent(line[end])) end++;
  return line.slice(start, end);
}

export function resolveLinePosition(
  absPath: string,
  line1: number,
  column1?: number,
  symbolHint?: string,
): { line0: number; character0: number; symbolName: string; lineText: string } {
  const content = readFileSync(absPath, "utf-8");
  const lines = content.split(/\r?\n/);
  const clampedLine1 = Math.max(1, Math.min(lines.length || 1, Math.floor(line1)));
  const lineText = lines[clampedLine1 - 1] ?? "";
  const line0 = clampedLine1 - 1;

  if (symbolHint && symbolHint.trim()) {
    const sym = symbolHint.trim();
    const escaped = sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = lineText.match(new RegExp(`\\b${escaped}\\b`));
    const idx = match?.index ?? lineText.indexOf(sym);
    if (idx >= 0) return { line0, character0: idx, symbolName: sym, lineText };
  }

  const char0 =
    typeof column1 === "number" && Number.isFinite(column1) && column1 >= 1
      ? Math.min(Math.max(0, Math.floor(column1) - 1), Math.max(0, lineText.length - 1))
      : Math.max(0, lineText.search(/\S/));

  const inferredSymbol = symbolHint?.trim() || extractIdentifierAt(lineText, char0);
  return { line0, character0: char0, symbolName: inferredSymbol, lineText };
}

export function formatLocation(loc: LspLocation, cwd: string): string {
  const fsPath = uriToFsPath(loc.uri);
  const rel = fsPath.startsWith("file://")
    ? fsPath
    : relative(cwd, fsPath).replace(/\\/g, "/");
  const line1 = loc.range.start.line + 1;
  const col1 = loc.range.start.character + 1;
  let preview = "";
  try {
    if (!fsPath.startsWith("file://") && existsSync(fsPath)) {
      const lines = readFileSync(fsPath, "utf-8").split(/\r?\n/);
      const raw = lines[loc.range.start.line]?.trim() ?? "";
      if (raw) preview = ` — ${raw.slice(0, 100)}`;
    }
  } catch {
    // 忽略预览读取异常
  }
  return `  - ${rel}:${line1}:${col1}${preview}`;
}

export function formatHoverContents(hover: LspHover): string {
  const { contents } = hover;
  if (typeof contents === "string") return contents.trim();
  if (Array.isArray(contents)) {
    return contents
      .map((item) => (typeof item === "string" ? item : `\`\`\`${item.language}\n${item.value}\n\`\`\``))
      .filter(Boolean)
      .join("\n\n")
      .trim();
  }
  if ("value" in contents && typeof contents.value === "string") {
    return "language" in contents ? `\`\`\`${contents.language}\n${contents.value}\n\`\`\`` : contents.value.trim();
  }
  return "";
}

export function flattenDocumentSymbols(
  items: Array<LspDocumentSymbol | LspSymbolInformation>,
  depth = 0,
  out: string[] = [],
): string[] {
  const indent = "  ".repeat(depth + 1);
  for (const item of items) {
    const kind = LSP_SYMBOL_KIND_LABELS[item.kind] ?? `kind(${item.kind})`;
    if ("range" in item) {
      const startL = item.range.start.line + 1;
      const endL = item.range.end.line + 1;
      const rangeStr = startL === endL ? `L${startL}` : `L${startL}-L${endL}`;
      const detail = item.detail ? ` — ${item.detail}` : "";
      out.push(`${indent}- [${kind}] ${item.name} (${rangeStr})${detail}`);
      if (Array.isArray(item.children) && item.children.length > 0) {
        flattenDocumentSymbols(item.children, depth + 1, out);
      }
      continue;
    }
    const line1 = item.location.range.start.line + 1;
    const container = item.containerName ? ` (in ${item.containerName})` : "";
    out.push(`${indent}- [${kind}] ${item.name}${container} (L${line1})`);
  }
  return out;
}

export function formatFallbackNotice(reason: string, installHint?: string): string {
  const hint = installHint ? `；如需启用精准 LSP 语义分析可安装: ${installHint}` : "";
  return `[AST-lite 回退] ${reason}${hint}`;
}

export function extractWriteEditPath(rawArgs: string): string | null {
  const parsed = tryParseToolArgsObject(rawArgs);
  if (!parsed) return null;
  return typeof parsed.path === "string" && parsed.path.trim() ? parsed.path.trim() : null;
}

export function registerLspSlashCommand(
  ctx: PluginContext,
  deps: {
    manager: LspManager;
    getToolCount: () => number;
    mountToolsIfNeeded: () => boolean;
    startLanguage: (lang: string) => Promise<{ ok: boolean; message: string }>;
    stopLanguage: (lang?: string) => Promise<string[]>;
    restartLanguage: (lang: string) => Promise<{ ok: boolean; message: string }>;
  },
): void {
  const { manager, getToolCount, mountToolsIfNeeded, startLanguage, stopLanguage, restartLanguage } = deps;
  const printStatus = () => {
    const list = manager.listStatuses();
    const running = list.filter((s) => s.running).length;
    const available = list.filter((s) => s.available).length;
    const count = getToolCount();
    const toolState =
      count > 0
        ? `已挂载 ${count} 个 lsp_* 工具`
        : "0 个本地可用 LSP（未占用模型工具上下文，安装后运行 /lsp refresh 即可热挂载）";
    console.log(`本地 LSP 语义增强状态 (运行中 ${running} / 本地已安装 ${available} / 预设 ${list.length}) · ${toolState}:`);
    for (const s of list) {
      const stateTag = s.running ? "[RUN ]" : !s.enabled ? "[DIS ]" : s.available ? "[IDLE]" : "[MISS]";
      const detail = s.running
        ? `已打开 ${s.openDocuments} 篇文档`
        : s.lastError
          ? `error: ${s.lastError}`
          : s.available
            ? "本地已检测到，按需懒启动"
            : `未安装 (${s.installHint ?? s.command})`;
      console.log(`  ${stateTag} ${s.language.padEnd(10)} (${s.extensions.join(",")}) · ${s.command} — ${detail}`);
    }
    console.log("  提示: 装好对应语言服务器后自动激活；支持 /lsp start|stop|restart <lang> 或 /lsp refresh\n");
  };

  const subHandlers: Record<string, (target?: string) => Promise<void>> = {
    status: async () => printStatus(),
    refresh: async () => {
      const mounted = mountToolsIfNeeded();
      console.log(
        mounted
          ? `✓ 已检测到本地可用 LSP 并挂载 ${getToolCount()} 个 lsp_* 语义工具。\n`
          : "未检测到本地已安装的 LSP 服务器（仍保持 0 Token 零打扰模式，输入 /lsp 查看安装命令）。\n",
      );
    },
    start: async (target) => {
      if (!target) {
        console.log("用法: /lsp start <language>（例如 /lsp start typescript）\n");
        return;
      }
      console.log(`${(await startLanguage(target)).message}\n`);
    },
    stop: async (target) => {
      const stopped = await stopLanguage(target);
      console.log(
        stopped.length > 0
          ? `✓ 已停止 LSP: ${stopped.join(", ")}\n`
          : target
            ? `LSP [${target}] 当前未运行。\n`
            : "当前没有运行中的 LSP 服务器。\n",
      );
    },
    restart: async (target) => {
      if (!target) {
        console.log("用法: /lsp restart <language>\n");
        return;
      }
      console.log(`${(await restartLanguage(target)).message}\n`);
    },
  };

  const completeLanguages = () =>
    manager.listStatuses().map((s) => ({
      value: s.language,
      label: s.language,
      desc: s.running ? `[运行中 · ${s.openDocuments}文档] ${s.command}` : s.available ? `[待命] ${s.command}` : `[未安装] ${s.command}`,
      submitOnEnter: true,
    }));

  ctx.registerCommand({
    name: "/lsp",
    usage: "/lsp [status|refresh|start <lang>|stop [lang]|restart <lang>]",
    desc: "查看或管理本地 LSP 语义增强服务器（按需挂载，有则增强，无则零打扰）",
    takesArgs: true,
    subcommands: [
      { name: "status", desc: "查看各语言本地 LSP 探测与运行状态" },
      { name: "refresh", desc: "重新探测本机 PATH 并按需热挂载 lsp_* 语义工具" },
      { name: "start", usage: "start <lang>", desc: "手动预热启动指定语言的本地 LSP 服务器", takesArgs: true, args: [{ name: "lang", desc: "语言名称", required: true, complete: completeLanguages }] },
      { name: "stop", usage: "stop [lang]", desc: "停止指定或全部运行中的 LSP 进程释放内存", takesArgs: true, args: [{ name: "lang", desc: "可选：语言名称", complete: completeLanguages }] },
      { name: "restart", usage: "restart <lang>", desc: "重启指定语言的 LSP 服务器", takesArgs: true, args: [{ name: "lang", desc: "语言名称", required: true, complete: completeLanguages }] },
    ],
    async execute(rawArgs) {
      const tokens = rawArgs.trim() ? rawArgs.trim().split(/\s+/) : [];
      const sub = (tokens[0] ?? "status").toLowerCase();
      const handler = subHandlers[sub];
      if (!handler) {
        console.log(`未知子命令 "${tokens[0]}"。用法: /lsp [status|refresh|start <lang>|stop [lang]|restart <lang>]\n`);
        return;
      }
      await handler(tokens[1]?.trim());
    },
  });
}
