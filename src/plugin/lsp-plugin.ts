import { existsSync, readFileSync, statSync } from "node:fs";
import { relative } from "node:path";
import { uriToFsPath } from "../lsp/client.ts";
import {
  LspManager,
  parseLspPluginConfigs,
} from "../lsp/registry.ts";
import {
  LSP_DIAGNOSTIC_SEVERITY_LABELS,
  LSP_SYMBOL_KIND_LABELS,
  type LspDocumentSymbol,
  type LspHover,
  type LspLocation,
  type LspServerConfig,
  type LspServerStatus,
  type LspSymbolInformation,
} from "../lsp/types.ts";
import {
  createCodeOutlineTool,
  createFindReferencesTool,
  createFindSymbolTool,
  indexFileContent,
} from "../tools/code-index.ts";
import { runQuickSyntaxCheck } from "../tools/diagnostics.ts";
import {
  resolveToolPath,
  truncateOutput,
  tryParseToolArgsObject,
  type Tool,
  type ToolContext,
} from "../tools/types.ts";
import { definePlugin, type Disposer, type ForkPlugin } from "./kernel.ts";

export interface LspService {
  listStatuses(): LspServerStatus[];
  areToolsMounted(): boolean;
  refreshTools(): boolean;
  startLanguage(language: string): Promise<{ ok: boolean; message: string }>;
  stopLanguage(language?: string): Promise<string[]>;
  restartLanguage(language: string): Promise<{ ok: boolean; message: string }>;
  getManager(): LspManager;
}

export interface LspPluginOptions {
  servers?: LspServerConfig[];
  includeDefaults?: boolean;
  checkBinary?: (cmd: string) => boolean;
  /** 即使本地未检测到任何可用 LSP，也强制注册 lsp_* 工具（默认 false：0 可用 LSP 时不占模型 Tool Schema 上下文） */
  alwaysRegisterTools?: boolean;
}

/**
 * 在指定 1-based 行中定位 0-based 列号与标识符名称
 */
function resolveLinePosition(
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
    if (idx >= 0) {
      return { line0, character0: idx, symbolName: sym, lineText };
    }
  }

  const char0 =
    typeof column1 === "number" && Number.isFinite(column1) && column1 >= 1
      ? Math.min(Math.max(0, Math.floor(column1) - 1), Math.max(0, lineText.length - 1))
      : Math.max(0, lineText.search(/\S/));

  const inferredSymbol = symbolHint?.trim() || extractIdentifierAt(lineText, char0);
  return { line0, character0: char0, symbolName: inferredSymbol, lineText };
}

function extractIdentifierAt(line: string, col0: number): string {
  if (!line) return "";
  const isIdent = (ch: string | undefined) => Boolean(ch && /[A-Za-z0-9_$]/.test(ch));
  let idx = Math.min(Math.max(0, col0), line.length - 1);
  if (!isIdent(line[idx]) && idx > 0 && isIdent(line[idx - 1])) {
    idx -= 1;
  }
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

function formatLocation(loc: LspLocation, cwd: string): string {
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

function formatHoverContents(hover: LspHover): string {
  const { contents } = hover;
  if (typeof contents === "string") return contents.trim();
  if (Array.isArray(contents)) {
    return contents
      .map((item) =>
        typeof item === "string" ? item : `\`\`\`${item.language}\n${item.value}\n\`\`\``,
      )
      .filter(Boolean)
      .join("\n\n")
      .trim();
  }
  if ("value" in contents && typeof contents.value === "string") {
    return "language" in contents
      ? `\`\`\`${contents.language}\n${contents.value}\n\`\`\``
      : contents.value.trim();
  }
  return "";
}

function flattenDocumentSymbols(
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

function formatFallbackNotice(reason: string, installHint?: string): string {
  const hint = installHint ? `；如需启用精准 LSP 语义分析可安装: ${installHint}` : "";
  return `[AST-lite 回退] ${reason}${hint}`;
}

function extractWriteEditPath(rawArgs: string): string | null {
  const parsed = tryParseToolArgsObject(rawArgs);
  if (!parsed) return null;
  return typeof parsed.path === "string" && parsed.path.trim()
    ? parsed.path.trim()
    : null;
}

/**
 * 可选内置插件：零依赖本地 LSP 语义增强桥接（lsp-bridge）
 *
 * 完整闭环设计：
 * 1. 零打扰按需挂载：本地 0 个可用 LSP 时默认不向模型注入 Tool Schema（0 Token 浪费）；检测到可用 LSP 时自动挂载并按需懒启动
 * 2. B 层自声明感知：通过 beforeModel Hook 首步幂等注入本机可用语言清单，引导模型精准路由
 * 3. 有则增强、无则回退：6 个语义工具（Definition/References/Hover/Symbols/CallHierarchy/Diagnostics）在无 LSP 时无缝回退 AST-lite
 * 4. 改码自纠闭环：afterTool Hook 在 write/edit 修改已运行 LSP 的文件后自动回传新增 ERROR 级类型诊断
 */
export function createLspPlugin(options?: LspPluginOptions): ForkPlugin {
  return definePlugin({
    name: "lsp-bridge",
    version: "0.2.0",
    description:
      "零依赖本地 LSP 语义增强桥接（TS/JS/Python/Go/Rust/Java；按需挂载、有则增强、无则回退 AST-lite、改码实时类型自纠）",
    source: "builtin",

    setup(ctx) {
      const configServers = parseLspPluginConfigs(ctx.config);
      const mergedServers = [...configServers, ...(options?.servers ?? [])];
      const alwaysRegisterTools =
        options?.alwaysRegisterTools ?? Boolean(ctx.config.always_register_tools);
      const manager = new LspManager(ctx.cwd, {
        servers: mergedServers,
        includeDefaults: options?.includeDefaults,
        checkBinary: options?.checkBinary,
      });

      const astOutlineTool = createCodeOutlineTool();
      const astFindSymbolTool = createFindSymbolTool();
      const astFindRefsTool = createFindReferencesTool();

      const resolveExistingFile = (
        rawPath: unknown,
        toolCtx: ToolContext,
        opts?: { allowDirectory?: boolean },
      ): { absPath?: string; relPath?: string; isDirectory?: boolean; error?: string } => {
        const target = String(rawPath ?? "").trim();
        if (!target) return { error: "Error: path 不能为空" };
        const absPath = resolveToolPath(toolCtx.cwd, target);
        if (!existsSync(absPath)) {
          return { error: `Error: 文件不存在: ${target}` };
        }
        try {
          const st = statSync(absPath);
          if (st.isDirectory()) {
            if (opts?.allowDirectory) {
              return {
                absPath,
                relPath: relative(toolCtx.cwd, absPath).replace(/\\/g, "/") || ".",
                isDirectory: true,
              };
            }
            return { error: `Error: 目标是目录而非文件: ${target}（请传入具体源文件路径）` };
          }
          if (st.size > 2 * 1024 * 1024) {
            return { error: `Error: 文件体积超过 2MB 上限，跳过语义解析: ${target}` };
          }
        } catch (err) {
          return { error: `Error: 无法读取路径状态: ${err instanceof Error ? err.message : String(err)}` };
        }
        return { absPath, relPath: relative(toolCtx.cwd, absPath).replace(/\\/g, "/") };
      };

      const fallbackDefinition = async (
        symbolName: string,
        reason: string,
        installHint: string | undefined,
        toolCtx: ToolContext,
      ) => {
        const notice = formatFallbackNotice(reason, installHint);
        if (!symbolName) {
          return { output: `${notice}\n未能从目标行推断出符号名，请补充 symbol 参数。` };
        }
        const res = await astFindSymbolTool.execute({ name: symbolName }, toolCtx);
        return { output: `${notice}\n${res.output}`, isError: res.isError };
      };

      const fallbackReferences = async (
        symbolName: string,
        maxResults: number,
        reason: string,
        installHint: string | undefined,
        toolCtx: ToolContext,
      ) => {
        const notice = formatFallbackNotice(reason, installHint);
        if (!symbolName) {
          return { output: `${notice}\n未能从目标行推断出符号名，请补充 symbol 参数。` };
        }
        const res = await astFindRefsTool.execute(
          { symbol: symbolName, maxResults },
          toolCtx,
        );
        return { output: `${notice}\n${res.output}`, isError: res.isError };
      };

      const fallbackHover = (
        absPath: string,
        relPath: string,
        line1: number,
        lineText: string,
        reason: string,
        installHint: string | undefined,
      ) => {
        const notice = formatFallbackNotice(reason, installHint);
        const content = readFileSync(absPath, "utf-8");
        const entry = indexFileContent(relPath, content);
        const enclosing = entry.symbols
          .filter((s) => line1 >= s.startLine && line1 <= s.endLine)
          .sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0];

        const detail = enclosing
          ? `所在符号: [${enclosing.kind}] ${enclosing.qualifiedName} (L${enclosing.startLine}-L${enclosing.endLine})\n签名: ${enclosing.signature}`
          : `第 ${line1} 行源码: ${lineText.trim()}`;
        return { output: `${notice}\n${detail}` };
      };

      const fallbackDiagnostics = (
        absPath: string,
        relPath: string,
        reason: string,
        installHint: string | undefined,
      ) => {
        const notice = formatFallbackNotice(reason, installHint);
        const content = readFileSync(absPath, "utf-8");
        const syntaxErr = runQuickSyntaxCheck(absPath, content);
        const summary = syntaxErr ?? `${relPath} 轻量语法检查通过（完整类型检查需安装对应本地 LSP）。`;
        return { output: `${notice}\n${summary}` };
      };

      const buildLspTools = (): Tool[] => [
        // 1. lsp_definition
        {
          readOnly: true,
          definition: {
            name: "lsp_definition",
            description:
              "通过本地 LSP 精准跳转到指定文件行/符号的定义位置（跨文件类型推导级精准度）；若本地未安装对应 LSP，自动回退到内置 AST-lite find_symbol。",
            parameters: {
              type: "object",
              properties: {
                path: { type: "string", description: "源文件路径（相对工作目录或绝对路径）" },
                line: { type: "integer", description: "1-based 行号" },
                column: { type: "integer", description: "可选：1-based 列号（传入 symbol 时可省略）" },
                symbol: { type: "string", description: "可选：该行中的符号名称，自动定位列号并用于 AST-lite 回退" },
              },
              required: ["path", "line"],
            },
          },
          async execute(args, toolCtx) {
            const resolved = resolveExistingFile(args.path, toolCtx);
            if (resolved.error || !resolved.absPath) {
              return { output: resolved.error ?? "Error: 无效路径", isError: true };
            }
            const pos = resolveLinePosition(
              resolved.absPath,
              Number(args.line) || 1,
              typeof args.column === "number" ? args.column : undefined,
              typeof args.symbol === "string" ? args.symbol : undefined,
            );
            const acquired = await manager.acquireForFile(resolved.absPath);
            if (acquired.client) {
              try {
                const locs = await acquired.client.definition(resolved.absPath, pos.line0, pos.character0);
                if (locs.length > 0) {
                  const body = locs.map((l) => formatLocation(l, toolCtx.cwd)).join("\n");
                  return {
                    output: truncateOutput(
                      `[LSP:${acquired.language}] 找到 ${locs.length} 处定义 (${resolved.relPath}:${pos.line0 + 1}):\n${body}`,
                    ),
                  };
                }
                return {
                  output: `[LSP:${acquired.language}] 未找到 ${resolved.relPath}:${pos.line0 + 1}:${pos.character0 + 1} 处的定义。`,
                };
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                return fallbackDefinition(pos.symbolName, reason, acquired.installHint, toolCtx);
              }
            }
            return fallbackDefinition(
              pos.symbolName,
              acquired.fallbackReason ?? "LSP 不可用",
              acquired.installHint,
              toolCtx,
            );
          },
        },

        // 2. lsp_references
        {
          readOnly: true,
          definition: {
            name: "lsp_references",
            description:
              "通过本地 LSP 跨文件精准查找符号的全部语义引用（区分同名无关标识符，适合精准重构与影响面分析）；无本地 LSP 时自动回退到 AST-lite find_references。",
            parameters: {
              type: "object",
              properties: {
                path: { type: "string", description: "源文件路径" },
                line: { type: "integer", description: "1-based 行号" },
                column: { type: "integer", description: "可选：1-based 列号（传入 symbol 时可省略）" },
                symbol: { type: "string", description: "可选：符号名称" },
                includeDeclaration: { type: "boolean", description: "是否包含声明位置（默认 true）" },
                maxResults: { type: "integer", description: "最多返回条数（默认 60）" },
              },
              required: ["path", "line"],
            },
          },
          async execute(args, toolCtx) {
            const resolved = resolveExistingFile(args.path, toolCtx);
            if (resolved.error || !resolved.absPath) {
              return { output: resolved.error ?? "Error: 无效路径", isError: true };
            }
            const pos = resolveLinePosition(
              resolved.absPath,
              Number(args.line) || 1,
              typeof args.column === "number" ? args.column : undefined,
              typeof args.symbol === "string" ? args.symbol : undefined,
            );
            const maxResults = Math.max(1, Math.min(200, Number(args.maxResults) || 60));
            const acquired = await manager.acquireForFile(resolved.absPath);
            if (acquired.client) {
              try {
                const locs = await acquired.client.references(
                  resolved.absPath,
                  pos.line0,
                  pos.character0,
                  args.includeDeclaration !== false,
                );
                if (locs.length === 0) {
                  return {
                    output: `[LSP:${acquired.language}] 未找到 ${resolved.relPath}:${pos.line0 + 1} 处符号的引用。`,
                  };
                }
                const shown = locs.slice(0, maxResults).map((l) => formatLocation(l, toolCtx.cwd));
                const more = locs.length > maxResults ? `（仅展示前 ${maxResults} 条）` : "";
                return {
                  output: truncateOutput(
                    `[LSP:${acquired.language}] 共找到 ${locs.length} 处语义引用${more}:\n${shown.join("\n")}`,
                  ),
                };
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                return fallbackReferences(pos.symbolName, maxResults, reason, acquired.installHint, toolCtx);
              }
            }
            return fallbackReferences(
              pos.symbolName,
              maxResults,
              acquired.fallbackReason ?? "LSP 不可用",
              acquired.installHint,
              toolCtx,
            );
          },
        },

        // 3. lsp_hover
        {
          readOnly: true,
          definition: {
            name: "lsp_hover",
            description:
              "通过本地 LSP 获取指定位置符号的精确类型推导信息与文档注释（Hover）；若本地未安装 LSP，自动回退提取 AST-lite 所在符号签名。",
            parameters: {
              type: "object",
              properties: {
                path: { type: "string", description: "源文件路径" },
                line: { type: "integer", description: "1-based 行号" },
                column: { type: "integer", description: "可选：1-based 列号" },
                symbol: { type: "string", description: "可选：目标符号名" },
              },
              required: ["path", "line"],
            },
          },
          async execute(args, toolCtx) {
            const resolved = resolveExistingFile(args.path, toolCtx);
            if (resolved.error || !resolved.absPath || !resolved.relPath) {
              return { output: resolved.error ?? "Error: 无效路径", isError: true };
            }
            const pos = resolveLinePosition(
              resolved.absPath,
              Number(args.line) || 1,
              typeof args.column === "number" ? args.column : undefined,
              typeof args.symbol === "string" ? args.symbol : undefined,
            );
            const acquired = await manager.acquireForFile(resolved.absPath);
            if (acquired.client) {
              try {
                const hover = await acquired.client.hover(resolved.absPath, pos.line0, pos.character0);
                const text = hover ? formatHoverContents(hover) : "";
                if (text) {
                  return {
                    output: truncateOutput(
                      `[LSP:${acquired.language}] ${resolved.relPath}:${pos.line0 + 1}:${pos.character0 + 1}\n${text}`,
                    ),
                  };
                }
                return {
                  output: `[LSP:${acquired.language}] ${resolved.relPath}:${pos.line0 + 1} 处无 Hover 类型信息。`,
                };
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                return fallbackHover(resolved.absPath, resolved.relPath, pos.line0 + 1, pos.lineText, reason, acquired.installHint);
              }
            }
            return fallbackHover(
              resolved.absPath,
              resolved.relPath,
              pos.line0 + 1,
              pos.lineText,
              acquired.fallbackReason ?? "LSP 不可用",
              acquired.installHint,
            );
          },
        },

        // 4. lsp_symbols
        {
          readOnly: true,
          definition: {
            name: "lsp_symbols",
            description:
              "通过本地 LSP 获取单文件层级符号大纲（传 path）或跨工作区符号检索（传 query）；传目录或无本地 LSP 时自动回退到 AST-lite code_outline / find_symbol。",
            parameters: {
              type: "object",
              properties: {
                path: { type: "string", description: "可选：文件或目录路径" },
                query: { type: "string", description: "可选：工作区符号搜索关键词（当省略 path 时使用）" },
                language: { type: "string", description: "可选：全局搜索时指定语言服务器（如 typescript / python / go）" },
              },
            },
          },
          async execute(args, toolCtx) {
            const rawPath = typeof args.path === "string" ? args.path.trim() : "";
            const query = typeof args.query === "string" ? args.query.trim() : "";
            if (!rawPath && !query) {
              return { output: "Error: 请至少提供 path 或 query 参数之一", isError: true };
            }

            if (rawPath) {
              const resolved = resolveExistingFile(rawPath, toolCtx, { allowDirectory: true });
              if (resolved.error || !resolved.absPath || !resolved.relPath) {
                return { output: resolved.error ?? "Error: 无效路径", isError: true };
              }
              if (resolved.isDirectory) {
                const fallback = await astOutlineTool.execute({ path: rawPath }, toolCtx);
                return {
                  output: `${formatFallbackNotice("目录级大纲由 AST-lite code_outline 批量提取")}\n${fallback.output}`,
                  isError: fallback.isError,
                };
              }
              const acquired = await manager.acquireForFile(resolved.absPath);
              if (acquired.client) {
                try {
                  const syms = await acquired.client.documentSymbols(resolved.absPath);
                  if (syms.length === 0) {
                    return {
                      output: `[LSP:${acquired.language}] ${resolved.relPath} 未检测到顶层符号。`,
                    };
                  }
                  const lines = flattenDocumentSymbols(syms);
                  return {
                    output: truncateOutput(
                      `[LSP:${acquired.language}] ${resolved.relPath} (${lines.length} 个符号):\n${lines.join("\n")}`,
                    ),
                  };
                } catch (err) {
                  const reason = err instanceof Error ? err.message : String(err);
                  const fallback = await astOutlineTool.execute({ path: rawPath }, toolCtx);
                  return {
                    output: `${formatFallbackNotice(reason, acquired.installHint)}\n${fallback.output}`,
                    isError: fallback.isError,
                  };
                }
              }
              const fallback = await astOutlineTool.execute({ path: rawPath }, toolCtx);
              return {
                output: `${formatFallbackNotice(acquired.fallbackReason ?? "LSP 不可用", acquired.installHint)}\n${fallback.output}`,
                isError: fallback.isError,
              };
            }

            const lang = typeof args.language === "string" ? args.language.trim() : "";
            const targets: Array<{ language: string; client: NonNullable<Awaited<ReturnType<LspManager["acquireByLanguage"]>>["client"]> }> = [];
            if (lang) {
              const acq = await manager.acquireByLanguage(lang);
              if (acq.client) targets.push({ language: lang, client: acq.client });
            } else {
              targets.push(...manager.getRunningClients());
            }

            if (targets.length > 0) {
              const hits: string[] = [];
              for (const t of targets) {
                try {
                  const syms = await t.client.workspaceSymbols(query);
                  for (const s of syms.slice(0, 40)) {
                    const kind = LSP_SYMBOL_KIND_LABELS[s.kind] ?? `kind(${s.kind})`;
                    const loc = formatLocation(s.location, toolCtx.cwd).trim().replace(/^-\s*/, "");
                    hits.push(`  - [${t.language}:${kind}] ${s.name} — ${loc}`);
                  }
                } catch {
                  // 单语言失败继续其余语言
                }
              }
              if (hits.length > 0) {
                return {
                  output: truncateOutput(
                    `[LSP] 工作区搜索 "${query}" 命中 ${hits.length} 条:\n${hits.join("\n")}`,
                  ),
                };
              }
            }

            const fallback = await astFindSymbolTool.execute({ name: query }, toolCtx);
            return {
              output: `${formatFallbackNotice("当前无匹配运行中的 LSP 或未命中，已回退全仓 AST-lite 检索")}\n${fallback.output}`,
              isError: fallback.isError,
            };
          },
        },

        // 5. lsp_call_hierarchy
        {
          readOnly: true,
          definition: {
            name: "lsp_call_hierarchy",
            description:
              "通过本地 LSP 追踪函数/方法的精准上下游调用链（direction=incoming 查谁调用了它，outgoing 查它调用了谁）；无本地 LSP 或不支持时自动回退到 AST-lite find_references。",
            parameters: {
              type: "object",
              properties: {
                path: { type: "string", description: "源文件路径" },
                line: { type: "integer", description: "1-based 行号" },
                column: { type: "integer", description: "可选：1-based 列号" },
                symbol: { type: "string", description: "可选：目标函数/方法名" },
                direction: {
                  type: "string",
                  enum: ["incoming", "outgoing"],
                  description: "incoming=上游调用者（默认），outgoing=下游被调用函数",
                },
              },
              required: ["path", "line"],
            },
          },
          async execute(args, toolCtx) {
            const resolved = resolveExistingFile(args.path, toolCtx);
            if (resolved.error || !resolved.absPath) {
              return { output: resolved.error ?? "Error: 无效路径", isError: true };
            }
            const direction = args.direction === "outgoing" ? "outgoing" : "incoming";
            const pos = resolveLinePosition(
              resolved.absPath,
              Number(args.line) || 1,
              typeof args.column === "number" ? args.column : undefined,
              typeof args.symbol === "string" ? args.symbol : undefined,
            );
            const acquired = await manager.acquireForFile(resolved.absPath);
            if (acquired.client) {
              try {
                const res = await acquired.client.callHierarchy(
                  resolved.absPath,
                  pos.line0,
                  pos.character0,
                  direction,
                );
                if (!res) {
                  return {
                    output: `[LSP:${acquired.language}] ${resolved.relPath}:${pos.line0 + 1} 处未解析到可追踪的调用链节点。`,
                  };
                }
                if (direction === "outgoing") {
                  const list = res.outgoing ?? [];
                  if (list.length === 0) {
                    return { output: `[LSP:${acquired.language}] ${res.item.name} 无下游调用（outgoing=0）。` };
                  }
                  const lines = list.slice(0, 50).map((c) => {
                    const kind = LSP_SYMBOL_KIND_LABELS[c.to.kind] ?? `kind(${c.to.kind})`;
                    const loc = formatLocation({ uri: c.to.uri, range: c.to.selectionRange }, toolCtx.cwd)
                      .trim()
                      .replace(/^-\s*/, "");
                    return `  - -> [${kind}] ${c.to.name} (${loc})`;
                  });
                  return {
                    output: truncateOutput(
                      `[LSP:${acquired.language}] ${res.item.name} 的下游调用链 (${list.length} 处):\n${lines.join("\n")}`,
                    ),
                  };
                }
                const list = res.incoming ?? [];
                if (list.length === 0) {
                  return { output: `[LSP:${acquired.language}] ${res.item.name} 无上游调用者（incoming=0）。` };
                }
                const lines = list.slice(0, 50).map((c) => {
                  const kind = LSP_SYMBOL_KIND_LABELS[c.from.kind] ?? `kind(${c.from.kind})`;
                  const loc = formatLocation({ uri: c.from.uri, range: c.from.selectionRange }, toolCtx.cwd)
                    .trim()
                    .replace(/^-\s*/, "");
                  return `  - <- [${kind}] ${c.from.name} (${loc})`;
                });
                return {
                  output: truncateOutput(
                    `[LSP:${acquired.language}] ${res.item.name} 的上游调用链 (${list.length} 处):\n${lines.join("\n")}`,
                  ),
                };
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                return fallbackReferences(pos.symbolName, 50, reason, acquired.installHint, toolCtx);
              }
            }
            return fallbackReferences(
              pos.symbolName,
              50,
              acquired.fallbackReason ?? "LSP 不可用",
              acquired.installHint,
              toolCtx,
            );
          },
        },

        // 6. lsp_diagnostics
        {
          readOnly: true,
          definition: {
            name: "lsp_diagnostics",
            description:
              "通过本地 LSP 获取指定文件的实时类型错误、未定义引用与编译警告；若本地未安装 LSP，自动回退到零依赖语法快检并给出安装指引。",
            parameters: {
              type: "object",
              properties: {
                path: { type: "string", description: "目标文件路径" },
              },
              required: ["path"],
            },
          },
          async execute(args, toolCtx) {
            const resolved = resolveExistingFile(args.path, toolCtx);
            if (resolved.error || !resolved.absPath || !resolved.relPath) {
              return { output: resolved.error ?? "Error: 无效路径", isError: true };
            }
            const acquired = await manager.acquireForFile(resolved.absPath);
            if (acquired.client) {
              try {
                const diags = await acquired.client.diagnostics(resolved.absPath);
                if (diags.length === 0) {
                  return { output: `[LSP:${acquired.language}] ${resolved.relPath} 无诊断错误或警告。` };
                }
                const lines = diags.slice(0, 50).map((d) => {
                  const sev = LSP_DIAGNOSTIC_SEVERITY_LABELS[d.severity ?? 1] ?? "INFO";
                  const line1 = d.range.start.line + 1;
                  const col1 = d.range.start.character + 1;
                  const code = d.code !== undefined ? ` [${d.code}]` : "";
                  const src = d.source ? ` (${d.source})` : "";
                  return `  - [${sev}] ${resolved.relPath}:${line1}:${col1}${code}${src} — ${d.message}`;
                });
                return {
                  output: truncateOutput(
                    `[LSP:${acquired.language}] ${resolved.relPath} 检测到 ${diags.length} 条诊断:\n${lines.join("\n")}`,
                  ),
                };
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                return fallbackDiagnostics(resolved.absPath, resolved.relPath, reason, acquired.installHint);
              }
            }
            return fallbackDiagnostics(
              resolved.absPath,
              resolved.relPath,
              acquired.fallbackReason ?? "LSP 不可用",
              acquired.installHint,
            );
          },
        },
      ];

      let toolDisposers: Disposer[] = [];

      const mountToolsIfNeeded = (): boolean => {
        if (toolDisposers.length > 0) return true;
        const hasAvailable = manager.listStatuses().some((s) => s.enabled && s.available);
        if (!hasAvailable && !alwaysRegisterTools) return false;
        for (const tool of buildLspTools()) {
          toolDisposers.push(ctx.registerTool(tool));
        }
        return true;
      };

      // 启动时仅当本机存在可用 LSP（或显式开启 alwaysRegisterTools）才挂载工具，做到 0 可用 LSP 时 0 Token 浪费
      mountToolsIfNeeded();

      // Layer B 插件自声明感知 Hook（冻结首轮前缀保护 Prompt Cache，中途新启 LSP 走尾部 <lsp_delta>）
      const frozenLspByCwd = new Map<
        string,
        { block: string; langs: Set<string> }
      >();

      ctx.registerHook({
        name: "lsp-bridge-guidance",
        description: "按需注入本机可用 LSP 语言清单，指导模型在跨文件类型/调用链分析时优先使用 lsp_*",
        source: "builtin",
        beforeModel(hookCtx) {
          if (hookCtx.step !== 1) return;
          if (hookCtx.toolNames && !hookCtx.toolNames.includes("lsp_definition")) return;
          const availableLangs = manager
            .listStatuses()
            .filter((s) => s.enabled && s.available)
            .map((s) => `${s.language}(${s.extensions.join("/")})`);
          if (availableLangs.length === 0) return;

          const sysMsg = hookCtx.messages[0];
          if (!sysMsg || sysMsg.role !== "system") return;

          const hasPriorTurns = hookCtx.messages.some(
            (m) => m.role === "assistant" || m.role === "tool",
          );
          if (!hasPriorTurns || !frozenLspByCwd.has(hookCtx.cwd)) {
            const block =
              `\n\n<lsp_guidance>\n` +
              `- **本地 LSP 语义增强已就绪**：可用语言 ${availableLangs.join("、")}。\n` +
              `- 对上述语言进行跨文件跳转定义、精准引用、类型推导（Hover）、上下游调用链或实时类型诊断时，优先调用 \`lsp_definition\` / \`lsp_references\` / \`lsp_hover\` / \`lsp_call_hierarchy\` / \`lsp_diagnostics\`；其他语言仍使用轻量内置工具。\n` +
              `</lsp_guidance>`;
            frozenLspByCwd.set(hookCtx.cwd, {
              block,
              langs: new Set(availableLangs),
            });
          }

          const baseline = frozenLspByCwd.get(hookCtx.cwd)!;
          if (!sysMsg.content.includes("<lsp_guidance>")) {
            sysMsg.content = `${sysMsg.content}${baseline.block}`;
          }

          if (hasPriorTurns) {
            const newlyAdded = availableLangs.filter((l) => !baseline.langs.has(l));
            const tailMsg = hookCtx.messages[hookCtx.messages.length - 1];
            if (newlyAdded.length > 0 && tailMsg?.role === "user") {
              const deltaBlock = `<lsp_delta>\n会话中途新增可用 LSP 语言：${newlyAdded.join("、")}。\n</lsp_delta>`;
              const alreadyInHistory = hookCtx.messages.some(
                (m) => m.role === "user" && m.content.includes(deltaBlock),
              );
              if (!alreadyInHistory && !tailMsg.content.includes("<lsp_delta>")) {
                hookCtx.messages[hookCtx.messages.length - 1] = {
                  ...tailMsg,
                  content: `${tailMsg.content}\n\n${deltaBlock}`,
                };
              }
            }
          }
        },
      });

      // 改码自纠闭环 Hook：当 write/edit 修改了“已有运行中 LSP”的源码文件时，自动回传新增 ERROR 级类型诊断
      ctx.registerHook({
        name: "lsp-auto-diagnostics",
        description: "write/edit 成功后若对应语言 LSP 已在运行，自动附加 ERROR 级实时类型诊断供模型当场自纠",
        source: "builtin",
        async afterTool(hookCtx) {
          const toolName = hookCtx.call.name;
          if (toolName !== "write" && toolName !== "edit") return;
          if (hookCtx.result.isError) return;

          const relTarget = extractWriteEditPath(hookCtx.call.arguments);
          if (!relTarget) return;
          const absPath = resolveToolPath(hookCtx.cwd, relTarget);
          if (!existsSync(absPath)) return;

          const running = manager.getRunningClientForFile(absPath);
          if (!running) return;

          try {
            const diags = await running.client.diagnostics(absPath, 300, { forceSync: true });
            const errors = diags.filter((d) => (d.severity ?? 1) === 1);
            if (errors.length === 0) return;

            const rel = relative(hookCtx.cwd, absPath).replace(/\\/g, "/");
            const lines = errors.slice(0, 12).map((d) => {
              const line1 = d.range.start.line + 1;
              const col1 = d.range.start.character + 1;
              const code = d.code !== undefined ? ` [${d.code}]` : "";
              return `  - [ERROR] ${rel}:${line1}:${col1}${code} — ${d.message}`;
            });
            const extra =
              `\n\n[LSP:${running.language} 实时类型诊断] 检测到 ${errors.length} 个类型/编译错误（请当场修复）：\n` +
              lines.join("\n");
            return {
              result: {
                ...hookCtx.result,
                output: truncateOutput(`${hookCtx.result.output}${extra}`),
              },
            };
          } catch {
            // 诊断异常绝不干扰主编辑流程
          }
        },
      });

      const startLanguage = async (language: string): Promise<{ ok: boolean; message: string }> => {
        const res = await manager.acquireByLanguage(language);
        if (res.client) {
          mountToolsIfNeeded();
          return { ok: true, message: `✓ LSP [${language}] 已启动就绪（lsp_* 工具已挂载）` };
        }
        const hint = res.installHint ? `（安装提示: ${res.installHint}）` : "";
        return { ok: false, message: `✗ ${res.fallbackReason ?? "启动失败"}${hint}` };
      };

      const stopLanguage = async (language?: string): Promise<string[]> => {
        if (language) {
          const ok = await manager.stopLanguage(language);
          return ok ? [language] : [];
        }
        return manager.stopAll();
      };

      const restartLanguage = async (language: string): Promise<{ ok: boolean; message: string }> => {
        await manager.stopLanguage(language);
        return startLanguage(language);
      };

      const service: LspService = {
        listStatuses: () => manager.listStatuses(),
        areToolsMounted: () => toolDisposers.length > 0,
        refreshTools: () => mountToolsIfNeeded(),
        startLanguage,
        stopLanguage,
        restartLanguage,
        getManager: () => manager,
      };
      ctx.provide("lsp", service);

      ctx.onDispose(async () => {
        toolDisposers = [];
        await manager.stopAll();
      });

      const printStatus = () => {
        const list = manager.listStatuses();
        const running = list.filter((s) => s.running).length;
        const available = list.filter((s) => s.available).length;
        const toolState =
          toolDisposers.length > 0
            ? `已挂载 ${toolDisposers.length} 个 lsp_* 工具`
            : "0 个本地可用 LSP（未占用模型工具上下文，安装后运行 /lsp refresh 即可热挂载）";
        console.log(
          `本地 LSP 语义增强状态 (运行中 ${running} / 本地已安装 ${available} / 预设 ${list.length}) · ${toolState}:`,
        );
        for (const s of list) {
          const stateTag = s.running
            ? "[RUN ]"
            : !s.enabled
              ? "[DIS ]"
              : s.available
                ? "[IDLE]"
                : "[MISS]";
          const detail = s.running
            ? `已打开 ${s.openDocuments} 篇文档`
            : s.lastError
              ? `error: ${s.lastError}`
              : s.available
                ? "本地已检测到，按需懒启动"
                : `未安装 (${s.installHint ?? s.command})`;
          console.log(
            `  ${stateTag} ${s.language.padEnd(10)} (${s.extensions.join(",")}) · ${s.command} — ${detail}`,
          );
        }
        console.log(
          "  提示: 装好对应语言服务器后自动激活；支持 /lsp start|stop|restart <lang> 或 /lsp refresh\n",
        );
      };

      const subHandlers: Record<string, (target?: string) => Promise<void>> = {
        status: async () => {
          printStatus();
        },
        refresh: async () => {
          const mounted = mountToolsIfNeeded();
          console.log(
            mounted
              ? `✓ 已检测到本地可用 LSP 并挂载 ${toolDisposers.length} 个 lsp_* 语义工具。\n`
              : "未检测到本地已安装的 LSP 服务器（仍保持 0 Token 零打扰模式，输入 /lsp 查看安装命令）。\n",
          );
        },
        start: async (target) => {
          if (!target) {
            console.log("用法: /lsp start <language>（例如 /lsp start typescript）\n");
            return;
          }
          const res = await startLanguage(target);
          console.log(`${res.message}\n`);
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
          const res = await restartLanguage(target);
          console.log(`${res.message}\n`);
        },
      };

      const completeLanguages = () =>
        manager.listStatuses().map((s) => ({
          value: s.language,
          label: s.language,
          desc: s.running
            ? `[运行中 · ${s.openDocuments}文档] ${s.command}`
            : s.available
              ? `[待命] ${s.command}`
              : `[未安装] ${s.command}`,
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
          {
            name: "start",
            usage: "start <lang>",
            desc: "手动预热启动指定语言的本地 LSP 服务器",
            takesArgs: true,
            args: [{ name: "lang", desc: "语言名称", required: true, complete: completeLanguages }],
          },
          {
            name: "stop",
            usage: "stop [lang]",
            desc: "停止指定或全部运行中的 LSP 进程释放内存",
            takesArgs: true,
            args: [{ name: "lang", desc: "可选：语言名称", complete: completeLanguages }],
          },
          {
            name: "restart",
            usage: "restart <lang>",
            desc: "重启指定语言的 LSP 服务器",
            takesArgs: true,
            args: [{ name: "lang", desc: "语言名称", required: true, complete: completeLanguages }],
          },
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
    },
  });
}
