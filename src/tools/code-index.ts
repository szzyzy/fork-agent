import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, relative, resolve } from "node:path";
import { resolveToolPath, type Tool, truncateOutput } from "./types.ts";

export type SymbolKind =
  | "function"
  | "class"
  | "method"
  | "interface"
  | "type"
  | "enum"
  | "const"
  | "struct"
  | "trait";

export interface CodeSymbol {
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  exported: boolean;
  startLine: number;
  endLine: number;
  signature: string;
}

export interface FileIndexEntry {
  relPath: string;
  mtimeMs: number;
  size: number;
  symbols: CodeSymbol[];
  imports: Array<{ line: number; source: string; text: string }>;
  lines: string[];
  /** 词法剥离字符串与注释后的代码行（供 brace 统计与 find_references 零重复扫描复用） */
  codeLines: string[];
}

const SUPPORTED_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".py", ".go", ".rs", ".java",
]);
const SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", ".next", ".nuxt", ".forkagent", "target", "__pycache__", ".venv",
]);

const MAX_INDEX_CACHE_ENTRIES = 2000;
const MAX_INDEX_CACHE_BYTES = 64 * 1024 * 1024;
const fileIndexCache = new Map<string, FileIndexEntry>();
let cachedIndexBytes = 0;

/** 在 write/edit/batch_write 落盘后主动失效对应文件的符号缓存 */
export function invalidateCodeIndexFile(absOrRelPath: string, cwd?: string): void {
  const key = cwd ? resolveToolPath(cwd, absOrRelPath) : resolve(absOrRelPath);
  const prev = fileIndexCache.get(key);
  if (prev) {
    cachedIndexBytes = Math.max(0, cachedIndexBytes - prev.size * 2);
    fileIndexCache.delete(key);
  }
}

/**
 * 提取 .vue / .svelte 单文件组件中的 <script> 块，非脚本行置空以严格保持 1-based 原始行号
 */
function maskSfcNonScriptLines(rawLines: string[]): string[] {
  const out: string[] = [];
  let inScript = false;
  for (const line of rawLines) {
    if (!inScript) {
      if (/<script\b[^>]*>/i.test(line)) {
        inScript = true;
        // 兼容单行 <script>...</script>
        if (/<\/script>/i.test(line)) {
          inScript = false;
          out.push(
            line.replace(/^[\s\S]*?<script\b[^>]*>/i, "").replace(/<\/script>[\s\S]*$/i, ""),
          );
        } else {
          out.push("");
        }
      } else {
        out.push("");
      }
      continue;
    }
    if (/<\/script>/i.test(line)) {
      inScript = false;
      out.push("");
    } else {
      out.push(line);
    }
  }
  return out;
}

interface LexState {
  inBlockComment: boolean;
  inTemplate: boolean;
  /** 模板插值 `${ ... }` 的嵌套花括号深度栈 */
  templateExprBraceDepths: number[];
}

function createLexState(): LexState {
  return {
    inBlockComment: false,
    inTemplate: false,
    templateExprBraceDepths: [],
  };
}

/**
 * 跨行词法剥离器（支持块注释、单/双引号字符串、跨行模板字符串及 `${...}` 嵌套插值）：
 * 彻底避免多行模板字符串中的 `{` / `}` 污染花括号深度或误触发符号引用匹配。
 */
function stripStringsAndComments(line: string, state: LexState): string {
  let out = "";
  let i = 0;
  let quote: '"' | "'" | null = null;

  while (i < line.length) {
    const ch = line[i]!;
    const next = line[i + 1];

    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false;
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    if (quote) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }

    if (state.inTemplate) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        state.inTemplate = false;
        out += " ";
        i++;
        continue;
      }
      if (ch === "$" && next === "{") {
        state.inTemplate = false;
        state.templateExprBraceDepths.push(0);
        out += " ";
        i += 2;
        continue;
      }
      i++;
      continue;
    }

    if (ch === "/" && next === "/") {
      break;
    }
    if (ch === "/" && next === "*") {
      state.inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += " ";
      i++;
      continue;
    }
    if (ch === "`") {
      state.inTemplate = true;
      out += " ";
      i++;
      continue;
    }

    if (state.templateExprBraceDepths.length > 0) {
      const topIdx = state.templateExprBraceDepths.length - 1;
      if (ch === "{") {
        state.templateExprBraceDepths[topIdx]!++;
        out += ch;
        i++;
        continue;
      }
      if (ch === "}") {
        if (state.templateExprBraceDepths[topIdx] === 0) {
          state.templateExprBraceDepths.pop();
          state.inTemplate = true;
          out += " ";
          i++;
          continue;
        }
        state.templateExprBraceDepths[topIdx]!--;
        out += ch;
        i++;
        continue;
      }
    }

    out += ch;
    i++;
  }
  return out;
}

/**
 * 单次 O(N) 线性栈扫描预计算每行花括号块的闭合行号（1-based）：
 * 若同行存在多个 `{`（如参数默认对象 `fn(a = {}) {`），自动取最远闭合行，避免把参数对象误当函数体结束。
 */
function buildBraceEndTable(codeLines: string[]): Int32Array {
  const table = new Int32Array(codeLines.length).fill(-1);
  const openStack: number[] = [];

  for (let i = 0; i < codeLines.length; i++) {
    const line = codeLines[i]!;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!;
      if (ch === "{") {
        openStack.push(i);
      } else if (ch === "}" && openStack.length > 0) {
        const openLine = openStack.pop()!;
        const endLine = i + 1;
        if (endLine > table[openLine]!) {
          table[openLine] = endLine;
        }
      }
    }
  }

  // 未闭合的花括号块安全兜底到文件末尾
  for (const openLine of openStack) {
    table[openLine] = codeLines.length;
  }
  return table;
}

function findBraceBlockEnd(
  braceEndTable: Int32Array,
  startIdx: number,
): number {
  const maxProbe = Math.min(braceEndTable.length - 1, startIdx + 2);
  for (let i = startIdx; i <= maxProbe; i++) {
    const endLine = braceEndTable[i]!;
    if (endLine !== -1) return endLine;
  }
  return startIdx + 1;
}

function findPythonBlockEnd(lines: string[], startIdx: number): number {
  const baseIndent = lines[startIdx]!.match(/^ */)?.[0].length ?? 0;
  let lastNonEmpty = startIdx + 1;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = raw.match(/^ */)?.[0].length ?? 0;
    if (indent <= baseIndent) break;
    lastNonEmpty = i + 1;
  }
  return lastNonEmpty;
}

/**
 * 零依赖 AST-lite 符号与导入解析器（支持 TS/JS/Python/Go/Rust/Java）
 */
export function indexFileContent(
  relPath: string,
  content: string,
  mtimeMs = 0,
  size = content.length,
): FileIndexEntry {
  const ext = extname(relPath).toLowerCase();
  const lines = content.split(/\r?\n/);
  const symbols: CodeSymbol[] = [];
  const imports: Array<{ line: number; source: string; text: string }> = [];

  if (ext === ".py") {
    let currentClass: { name: string; endLine: number } | null = null;
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i]!;
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;

      const imp = trimmed.match(/^(?:from\s+([\w.]+)\s+import\s+.+|import\s+([\w.,\s]+))$/);
      if (imp) {
        imports.push({
          line: i + 1,
          source: (imp[1] ?? imp[2] ?? "").trim(),
          text: trimmed.slice(0, 100),
        });
        continue;
      }

      if (currentClass && i + 1 > currentClass.endLine) currentClass = null;

      const cls = raw.match(/^(\s*)class\s+([A-Za-z_][A-Za-z0-9_]*)/);
      if (cls) {
        const endLine = findPythonBlockEnd(lines, i);
        const name = cls[2]!;
        symbols.push({
          name,
          qualifiedName: name,
          kind: "class",
          exported: !name.startsWith("_"),
          startLine: i + 1,
          endLine,
          signature: trimmed.slice(0, 100),
        });
        currentClass = { name, endLine };
        continue;
      }

      const fn = raw.match(/^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
      if (fn) {
        const indent = fn[1]!.length;
        const name = fn[2]!;
        const endLine = findPythonBlockEnd(lines, i);
        const isMethod = Boolean(currentClass && indent > 0);
        symbols.push({
          name,
          qualifiedName: isMethod ? `${currentClass!.name}.${name}` : name,
          kind: isMethod ? "method" : "function",
          exported: !name.startsWith("_"),
          startLine: i + 1,
          endLine,
          signature: trimmed.slice(0, 100),
        });
      }
    }
    const pyCodeLines = lines.map((raw) => raw.replace(/#.*$/, ""));
    return { relPath, mtimeMs, size, symbols, imports, lines, codeLines: pyCodeLines };
  }

  // C-family / Brace-delimited languages: TS/JS/Vue/Svelte/Go/Rust/Java
  const isSfc = ext === ".vue" || ext === ".svelte";
  const effectiveLines = isSfc ? maskSfcNonScriptLines(lines) : lines;
  const codeLines: string[] = [];
  const lexState = createLexState();
  for (const line of effectiveLines) {
    codeLines.push(stripStringsAndComments(line, lexState));
  }
  const braceEndTable = buildBraceEndTable(codeLines);

  let braceDepth = 0;
  const classStack: Array<{ name: string; endLine: number; depth: number }> = [];

  for (let i = 0; i < effectiveLines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    const code = codeLines[i]!;

    while (
      classStack.length > 0 &&
      i + 1 > classStack[classStack.length - 1]!.endLine
    ) {
      classStack.pop();
    }

    // 导入提取
    if (ext === ".go") {
      const goImp = trimmed.match(/^import\s+(?:[A-Za-z0-9_.]+\s+)?"([^"]+)"/);
      if (goImp) {
        imports.push({ line: i + 1, source: goImp[1]!, text: trimmed.slice(0, 100) });
      }
    } else if (ext === ".rs") {
      const rsImp = trimmed.match(/^(?:pub\s+)?use\s+([^;]+);/);
      if (rsImp) {
        imports.push({ line: i + 1, source: rsImp[1]!.trim(), text: trimmed.slice(0, 100) });
      }
    } else {
      const esImp = trimmed.match(/^import\s+[\s\S]*?from\s+["']([^"']+)["']/);
      const sideImp = !esImp ? trimmed.match(/^import\s+["']([^"']+)["']/) : null;
      const reqImp = !esImp && !sideImp ? trimmed.match(/require\(\s*["']([^"']+)["']\s*\)/) : null;
      const src = esImp?.[1] ?? sideImp?.[1] ?? reqImp?.[1];
      if (src) {
        imports.push({ line: i + 1, source: src, text: trimmed.slice(0, 100) });
      }
    }

    const activeClass = classStack[classStack.length - 1];

    if (ext === ".go") {
      const mFn = trimmed.match(/^func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
      const mType = !mFn ? trimmed.match(/^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)\b/) : null;
      if (mFn) {
        const name = mFn[1]!;
        symbols.push({
          name,
          qualifiedName: name,
          kind: trimmed.startsWith("func (") ? "method" : "function",
          exported: /^[A-Z]/.test(name),
          startLine: i + 1,
          endLine: findBraceBlockEnd(braceEndTable, i),
          signature: trimmed.replace(/\s*\{\s*$/, "").slice(0, 100),
        });
      } else if (mType) {
        const name = mType[1]!;
        const kind = mType[2] === "struct" ? "struct" : "interface";
        symbols.push({
          name,
          qualifiedName: name,
          kind,
          exported: /^[A-Z]/.test(name),
          startLine: i + 1,
          endLine: findBraceBlockEnd(braceEndTable, i),
          signature: trimmed.replace(/\s*\{\s*$/, "").slice(0, 100),
        });
      }
    } else if (ext === ".rs") {
      const rsFn = trimmed.match(/^(pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/);
      const rsType = !rsFn
        ? trimmed.match(/^(pub(?:\([^)]*\))?\s+)?(struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/)
        : null;
      if (rsFn) {
        const name = rsFn[2]!;
        symbols.push({
          name,
          qualifiedName: name,
          kind: "function",
          exported: Boolean(rsFn[1]),
          startLine: i + 1,
          endLine: findBraceBlockEnd(braceEndTable, i),
          signature: trimmed.replace(/\s*\{\s*$/, "").slice(0, 100),
        });
      } else if (rsType) {
        const name = rsType[3]!;
        symbols.push({
          name,
          qualifiedName: name,
          kind: rsType[2] as SymbolKind,
          exported: Boolean(rsType[1]),
          startLine: i + 1,
          endLine: findBraceBlockEnd(braceEndTable, i),
          signature: trimmed.replace(/\s*\{\s*$/, "").slice(0, 100),
        });
      }
    } else {
      // TS / JS / Java
      if (braceDepth === 0) {
        const fnMatch = trimmed.match(
          /^(export\s+(?:default\s+)?)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)/,
        );
        const clsMatch = !fnMatch
          ? trimmed.match(
              /^(export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/,
            )
          : null;
        const ifaceMatch =
          !fnMatch && !clsMatch
            ? trimmed.match(/^(export\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)/)
            : null;
        const typeMatch =
          !fnMatch && !clsMatch && !ifaceMatch
            ? trimmed.match(/^(export\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*=/)
            : null;
        const enumMatch =
          !fnMatch && !clsMatch && !ifaceMatch && !typeMatch
            ? trimmed.match(/^(export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)/)
            : null;
        const constMatch =
          !fnMatch && !clsMatch && !ifaceMatch && !typeMatch && !enumMatch
            ? trimmed.match(/^export\s+(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=/)
            : null;

        if (fnMatch) {
          const name = fnMatch[2]!;
          symbols.push({
            name,
            qualifiedName: name,
            kind: "function",
            exported: Boolean(fnMatch[1]),
            startLine: i + 1,
            endLine: findBraceBlockEnd(braceEndTable, i),
            signature: trimmed.replace(/\s*\{\s*$/, "").slice(0, 100),
          });
        } else if (clsMatch) {
          const name = clsMatch[2]!;
          const endLine = findBraceBlockEnd(braceEndTable, i);
          symbols.push({
            name,
            qualifiedName: name,
            kind: "class",
            exported: Boolean(clsMatch[1]),
            startLine: i + 1,
            endLine,
            signature: trimmed.replace(/\s*\{\s*$/, "").slice(0, 100),
          });
          classStack.push({ name, endLine, depth: braceDepth + 1 });
        } else if (ifaceMatch) {
          const name = ifaceMatch[2]!;
          symbols.push({
            name,
            qualifiedName: name,
            kind: "interface",
            exported: Boolean(ifaceMatch[1]),
            startLine: i + 1,
            endLine: findBraceBlockEnd(braceEndTable, i),
            signature: trimmed.replace(/\s*\{\s*$/, "").slice(0, 100),
          });
        } else if (typeMatch) {
          const name = typeMatch[2]!;
          symbols.push({
            name,
            qualifiedName: name,
            kind: "type",
            exported: Boolean(typeMatch[1]),
            startLine: i + 1,
            endLine: findBraceBlockEnd(braceEndTable, i),
            signature: trimmed.slice(0, 100),
          });
        } else if (enumMatch) {
          const name = enumMatch[2]!;
          symbols.push({
            name,
            qualifiedName: name,
            kind: "enum",
            exported: Boolean(enumMatch[1]),
            startLine: i + 1,
            endLine: findBraceBlockEnd(braceEndTable, i),
            signature: trimmed.replace(/\s*\{\s*$/, "").slice(0, 100),
          });
        } else if (constMatch) {
          const name = constMatch[1]!;
          const isArrowFn = /=>\s*\{?/.test(trimmed);
          symbols.push({
            name,
            qualifiedName: name,
            kind: isArrowFn ? "function" : "const",
            exported: true,
            startLine: i + 1,
            endLine: findBraceBlockEnd(braceEndTable, i),
            signature: trimmed.replace(/\s*\{\s*$/, "").slice(0, 100),
          });
        }
      } else if (activeClass && braceDepth === activeClass.depth) {
        const methMatch = trimmed.match(
          /^(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::[^{=]+)?\{/,
        );
        const reserved = new Set(["if", "for", "while", "switch", "catch", "else"]);
        if (methMatch && !reserved.has(methMatch[1]!)) {
          const name = methMatch[1]!;
          symbols.push({
            name,
            qualifiedName: `${activeClass.name}.${name}`,
            kind: "method",
            exported: !trimmed.startsWith("private "),
            startLine: i + 1,
            endLine: findBraceBlockEnd(braceEndTable, i),
            signature: trimmed.replace(/\s*\{\s*$/, "").slice(0, 100),
          });
        }
      }
    }

    for (let j = 0; j < code.length; j++) {
      if (code[j] === "{") braceDepth++;
      else if (code[j] === "}") braceDepth = Math.max(0, braceDepth - 1);
    }
  }

  return { relPath, mtimeMs, size, symbols, imports, lines, codeLines };
}

function getOrIndexFile(absPath: string, rootCwd: string): FileIndexEntry | null {
  const ext = extname(absPath).toLowerCase();
  if (!SUPPORTED_EXTS.has(ext)) return null;
  const normalizedAbs = resolve(absPath);
  const relPath = relative(rootCwd, normalizedAbs).replace(/\\/g, "/");
  try {
    const st = statSync(normalizedAbs);
    if (!st.isFile() || st.size > 1024 * 1024) return null;
    const cached = fileIndexCache.get(normalizedAbs);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      // 真 LRU：命中时刷新节点至队尾，防止高频热点文件被 FIFO 误淘汰
      fileIndexCache.delete(normalizedAbs);
      fileIndexCache.set(normalizedAbs, cached);
      return cached.relPath === relPath ? cached : { ...cached, relPath };
    }
    const content = readFileSync(normalizedAbs, "utf-8");
    const entry = indexFileContent(relPath, content, st.mtimeMs, st.size);
    const prevEntry = fileIndexCache.get(normalizedAbs);
    if (prevEntry) {
      cachedIndexBytes = Math.max(0, cachedIndexBytes - prevEntry.size * 2);
      fileIndexCache.delete(normalizedAbs);
    }
    const entryBytes = entry.size * 2;
    while (fileIndexCache.size >= MAX_INDEX_CACHE_ENTRIES || (fileIndexCache.size > 0 && cachedIndexBytes + entryBytes > MAX_INDEX_CACHE_BYTES)) {
      const oldestKey = fileIndexCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = fileIndexCache.get(oldestKey);
      if (oldest) cachedIndexBytes = Math.max(0, cachedIndexBytes - oldest.size * 2);
      fileIndexCache.delete(oldestKey);
    }
    fileIndexCache.set(normalizedAbs, entry);
    cachedIndexBytes += entryBytes;
    return entry;
  } catch {
    return null;
  }
}

async function scanIndexedFiles(
  cwd: string,
  subPath?: string,
  maxFiles = 600,
  signal?: AbortSignal,
): Promise<FileIndexEntry[]> {
  if (signal?.aborted) return [];
  const targetAbs = subPath ? resolveToolPath(cwd, subPath) : cwd;
  if (!existsSync(targetAbs)) return [];
  const st = statSync(targetAbs);
  if (st.isFile()) {
    const one = getOrIndexFile(targetAbs, cwd);
    return one ? [one] : [];
  }

  const glob = new Bun.Glob("**/*");
  const results: FileIndexEntry[] = [];
  for await (const rel of glob.scan({ cwd: targetAbs, onlyFiles: true })) {
    if (signal?.aborted || results.length >= maxFiles) break;
    const parts = rel.split(/[\\/]/);
    if (parts.some((p) => SKIP_DIRS.has(p))) continue;
    const abs = resolveToolPath(targetAbs, rel);
    const indexed = getOrIndexFile(abs, cwd);
    if (indexed) results.push(indexed);
  }
  return results.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function findEnclosingSymbol(
  symbols: CodeSymbol[],
  lineNo: number,
): CodeSymbol | undefined {
  // 优先匹配范围最窄（最内层，如 method）的符号
  let best: CodeSymbol | undefined;
  for (const s of symbols) {
    if (lineNo >= s.startLine && lineNo <= s.endLine) {
      if (!best || s.endLine - s.startLine < best.endLine - best.startLine) {
        best = s;
      }
    }
  }
  return best;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 内置语义工具 #1：code_outline — 提取文件或目录的符号结构大纲（类/函数/接口/方法与精确行号范围）
 */
export function createCodeOutlineTool(): Tool {
  return {
    readOnly: true,
    definition: {
      name: "code_outline",
      description:
        "零依赖 AST-lite 符号大纲提取（支持 TS/JS/Python/Go/Rust/Java）：返回文件或目录中的类、函数、方法、接口、类型及精确起止行号，读大文件前先用它快速定位。",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "目标文件或子目录路径（相对工作目录）",
          },
          includeImports: {
            type: "boolean",
            description: "是否附带导入依赖清单（默认 false）",
          },
        },
        required: ["path"],
      },
    },
    async execute(args, ctx) {
      const target = String(args.path ?? "").trim();
      if (!target) return { output: "Error: path 不能为空", isError: true };
      const includeImports = Boolean(args.includeImports);
      const entries = await scanIndexedFiles(ctx.cwd, target, 40, ctx.signal);
      if (entries.length === 0) {
        return {
          output: `未在 "${target}" 中找到支持解析的源码文件（支持 TS/JS/Py/Go/Rust/Java）。`,
          isError: false,
        };
      }

      const chunks: string[] = [];
      for (const e of entries) {
        const lines: string[] = [`[${e.relPath}] (${e.lines.length} 行 · ${e.symbols.length} 个符号)`];
        if (includeImports && e.imports.length > 0) {
          lines.push(
            `  imports: ${e.imports.map((im) => im.source).slice(0, 12).join(", ")}`,
          );
        }
        for (const s of e.symbols) {
          const exp = s.exported ? "export " : "";
          const range = s.startLine === s.endLine ? `L${s.startLine}` : `L${s.startLine}-L${s.endLine}`;
          lines.push(`  - [${s.kind}] ${exp}${s.qualifiedName} (${range}): ${s.signature}`);
        }
        chunks.push(lines.join("\n"));
      }
      return { output: truncateOutput(chunks.join("\n\n")), isError: false };
    },
  };
}

/**
 * 内置语义工具 #2：find_symbol — 跨仓库精准定位函数/类/接口/方法定义
 */
export function createFindSymbolTool(): Tool {
  return {
    readOnly: true,
    definition: {
      name: "find_symbol",
      description:
        "按符号名（支持精确、模糊或正则）跨仓库定位函数/类/方法/接口/类型定义，精确匹配优先排序并返回文件行号与签名。",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "符号名称关键词或正则（如 runAgentLoop 或 .*Pattern.*）",
          },
          kind: {
            type: "string",
            description: "可选：按符号类型过滤（function/class/method/interface/type/enum/const/struct/trait）",
          },
          path: {
            type: "string",
            description: "可选：限定搜索子目录",
          },
          maxResults: {
            type: "number",
            description: "最多返回条数（默认 30）",
          },
        },
        required: ["name"],
      },
    },
    async execute(args, ctx) {
      const query = String(args.name ?? "").trim();
      if (!query) return { output: "Error: name 不能为空", isError: true };
      const kindFilter =
        typeof args.kind === "string" && args.kind.trim()
          ? args.kind.trim().toLowerCase()
          : undefined;
      const maxResults = Math.max(1, Math.min(100, Number(args.maxResults) || 30));
      const entries = await scanIndexedFiles(
        ctx.cwd,
        typeof args.path === "string" ? args.path : undefined,
        600,
        ctx.signal,
      );

      let regex: RegExp;
      try {
        regex = new RegExp(query, "i");
      } catch {
        regex = new RegExp(escapeRegExp(query), "i");
      }

      const hits: Array<{ score: number; line: string }> = [];
      const qLower = query.toLowerCase();

      for (const e of entries) {
        for (const s of e.symbols) {
          if (kindFilter && s.kind !== kindFilter) continue;
          const nLower = s.name.toLowerCase();
          const qnLower = s.qualifiedName.toLowerCase();
          if (!regex.test(s.name) && !regex.test(s.qualifiedName)) continue;

          const score =
            nLower === qLower
              ? 3
              : qnLower === qLower || nLower.startsWith(qLower)
                ? 2
                : 1;
          const range =
            s.startLine === s.endLine
              ? `L${s.startLine}`
              : `L${s.startLine}-L${s.endLine}`;
          const exp = s.exported ? "export " : "";
          hits.push({
            score,
            line: `${e.relPath}:${range} [${s.kind}] ${exp}${s.qualifiedName} — ${s.signature}`,
          });
        }
      }

      if (hits.length === 0) {
        return { output: `未找到匹配 "${query}" 的符号定义。`, isError: false };
      }

      hits.sort((a, b) => b.score - a.score || a.line.localeCompare(b.line));
      const sliced = hits.slice(0, maxResults).map((h) => h.line);
      const header = `找到 ${hits.length} 处符号定义${hits.length > maxResults ? `（展示前 ${maxResults} 条）` : ""}：`;
      return { output: truncateOutput(`${header}\n${sliced.join("\n")}`), isError: false };
    },
  };
}

/**
 * 内置语义工具 #3：find_references — 跨文件追踪符号定义、导入与所有调用/引用位置（附带外层函数名）
 */
export function createFindReferencesTool(): Tool {
  return {
    readOnly: true,
    definition: {
      name: "find_references",
      description:
        "跨文件语义引用追踪：区分符号定义、import 导入点与实际调用/引用点（自动跳过注释与字符串，并标注所在外层函数/类），重构与影响面分析首选。",
      parameters: {
        type: "object",
        properties: {
          symbol: {
            type: "string",
            description: "要追踪的精确标识符名称（如 runAgentLoop 或 SnapshotManager）",
          },
          path: {
            type: "string",
            description: "可选：限定搜索子目录",
          },
          maxResults: {
            type: "number",
            description: "最多返回引用条数（默认 50）",
          },
        },
        required: ["symbol"],
      },
    },
    async execute(args, ctx) {
      const sym = String(args.symbol ?? "").trim();
      if (!sym) return { output: "Error: symbol 不能为空", isError: true };
      const maxResults = Math.max(1, Math.min(150, Number(args.maxResults) || 50));
      const entries = await scanIndexedFiles(
        ctx.cwd,
        typeof args.path === "string" ? args.path : undefined,
        600,
        ctx.signal,
      );

      const wordRe = new RegExp(`\\b${escapeRegExp(sym)}\\b`);
      const defs: string[] = [];
      const imps: string[] = [];
      const refs: string[] = [];

      for (const e of entries) {
        const defLines = new Set<number>();
        for (const s of e.symbols) {
          if (s.name === sym) {
            defLines.add(s.startLine);
            defs.push(
              `  - ${e.relPath}:${s.startLine}-L${s.endLine} [${s.kind}] ${s.signature}`,
            );
          }
        }
        const impLines = new Set<number>();
        for (const im of e.imports) {
          if (wordRe.test(im.text)) {
            impLines.add(im.line);
            imps.push(`  - ${e.relPath}:${im.line} — ${im.text}`);
          }
        }

        for (let i = 0; i < e.lines.length; i++) {
          const raw = e.lines[i]!;
          const code = e.codeLines[i] ?? raw;
          const lineNo = i + 1;
          if (defLines.has(lineNo) || impLines.has(lineNo)) continue;
          if (!wordRe.test(code)) continue;

          const enclosing = findEnclosingSymbol(e.symbols, lineNo);
          const scope = enclosing ? ` (in ${enclosing.qualifiedName})` : "";
          refs.push(
            `  - ${e.relPath}:${lineNo}${scope} — ${raw.trim().slice(0, 100)}`,
          );
        }
      }

      if (defs.length === 0 && imps.length === 0 && refs.length === 0) {
        return { output: `未找到符号 "${sym}" 的定义或引用。`, isError: false };
      }

      const sections: string[] = [`符号 "${sym}" 跨文件引用图谱：`];
      if (defs.length > 0) {
        sections.push(`\n[定义 Definitions (${defs.length})]\n${defs.slice(0, 20).join("\n")}`);
      }
      if (imps.length > 0) {
        sections.push(`\n[导入 Imports (${imps.length})]\n${imps.slice(0, 25).join("\n")}`);
      }
      if (refs.length > 0) {
        const shown = refs.slice(0, maxResults);
        sections.push(
          `\n[调用/引用 References (${refs.length}${refs.length > maxResults ? `，展示前 ${maxResults} 条` : ""})]\n${shown.join("\n")}`,
        );
      }
      return { output: truncateOutput(sections.join("\n")), isError: false };
    },
  };
}
