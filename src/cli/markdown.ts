import { highlightCodeLine, type HighlightState } from "./highlight.ts";
import { clipByTerminalWidth, terminalWidth } from "./prompt-input.ts";
import { getActiveTheme } from "./theme.ts";

export interface CopyableBlock {
  id: number;
  kind: "code" | "table";
  lang?: string;
  content: string;
  preview: string;
}

/**
 * 可复制块缓冲区：记录本次会话中输出过的全部代码块与表格，供 `/copy [编号]` 一键写入系统剪贴板
 */
export class CopyBuffer {
  private nextId = 1;
  private readonly blocks: CopyableBlock[] = [];

  add(kind: "code" | "table", content: string, lang?: string): CopyableBlock {
    const id = this.nextId++;
    const firstLine =
      content
        .split(/\r?\n/)
        .find((l) => l.trim().length > 0)
        ?.trim()
        .slice(0, 48) || "(空)";
    const block: CopyableBlock = {
      id,
      kind,
      lang: lang?.trim() || undefined,
      content,
      preview: firstLine,
    };
    this.blocks.push(block);
    // 最多保留最近 50 块，防止超长会话占用内存
    if (this.blocks.length > 50) {
      this.blocks.shift();
    }
    return block;
  }

  get(id?: number): CopyableBlock | undefined {
    if (this.blocks.length === 0) return undefined;
    if (id === undefined) return this.blocks[this.blocks.length - 1];
    return this.blocks.find((b) => b.id === id);
  }

  list(): CopyableBlock[] {
    return [...this.blocks];
  }

  clear(): void {
    this.blocks.length = 0;
    this.nextId = 1;
  }

  peekNextId(): number {
    return this.nextId;
  }
}

/**
 * 将文本写入系统剪贴板（macOS 使用 pbcopy，Linux 回退 wl-copy / xclip）
 */
export async function copyToClipboard(text: string): Promise<void> {
  const candidates: string[][] =
    process.platform === "darwin"
      ? [["pbcopy"]]
      : [
          ["wl-copy"],
          ["xclip", "-selection", "clipboard"],
          ["xsel", "--clipboard", "--input"],
        ];

  let lastErr: string | null = null;
  for (const cmd of candidates) {
    try {
      const proc = Bun.spawn(cmd, {
        stdin: new TextEncoder().encode(text),
        stdout: "ignore",
        stderr: "pipe",
      });
      const exitCode = await proc.exited;
      if (exitCode === 0) return;
      lastErr = await new Response(proc.stderr).text();
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
  }

  throw new Error(`写入系统剪贴板失败: ${lastErr || "未找到可用的剪贴板命令"}`);
}

/**
 * 渲染行内 Markdown：`code`、**bold**、*italic*、[label](url)
 */
export function renderInlineMarkdown(text: string): string {
  const c = getActiveTheme().colors;
  // 先保护行内代码，避免内部 * 或 _ 被误渲染
  const codeSpans: string[] = [];
  let out = text.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = codeSpans.length;
    codeSpans.push(`${c.codeBg}${c.code} ${code} ${c.reset}`);
    return `\x00CODE${idx}\x00`;
  });

  // Markdown 链接 [text](url)
  out = out.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (_m, label: string, url: string) =>
      `${c.underline}${c.link}${label}${c.reset} ${c.muted}(${url})${c.reset}`,
  );

  // 删除线 ~~text~~
  out = out.replace(
    /~~([^~\n]+)~~/g,
    (_m, inner: string) => `${c.muted}\x1b[9m${inner}${c.reset}`,
  );

  // 粗体 **text**
  out = out.replace(
    /\*\*([^*]+)\*\*/g,
    (_m, inner: string) => `${c.bold}${inner}${c.reset}`,
  );

  // 斜体 *text*（避开单词内下划线）
  out = out.replace(
    /(^|[^*])\*([^*\n]+)\*(?!\*)/g,
    (_m, pre: string, inner: string) =>
      `${pre}${c.italic}${inner}${c.reset}`,
  );

  // 还原行内代码
  out = out.replace(
    /\x00CODE(\d+)\x00/g,
    (_m, idx: string) => codeSpans[Number(idx)] ?? "",
  );

  return out;
}

function padRightDisplay(text: string, targetWidth: number): string {
  const pad = Math.max(0, targetWidth - terminalWidth(text));
  return text + " ".repeat(pad);
}

function isTableSeparatorLine(line: string): boolean {
  return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(line.trim());
}

/**
 * 解析 Markdown 表格行单元格：
 * - 正确跳过行内反引号代码段（`...` / ``...``）内部的 `|`
 * - 将单元格内转义的 `\|` 还原为字面 `|` 而不拆列
 */
export function splitTableCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) {
    trimmed = trimmed.slice(0, -1);
  }

  const cells: string[] = [];
  let cur = "";
  let codeTicks = 0;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;

    if (ch === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }

    if (ch === "`") {
      let run = 1;
      while (trimmed[i + run] === "`") run++;
      cur += "`".repeat(run);
      if (codeTicks === 0) {
        codeTicks = run;
      } else if (codeTicks === run) {
        codeTicks = 0;
      }
      i += run - 1;
      continue;
    }

    if (ch === "|" && codeTicks === 0) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }

    cur += ch;
  }

  cells.push(cur.trim());
  return cells;
}

function fitTableColumnWidths(
  rawWidths: number[],
  maxTableWidth: number,
): number[] {
  const colCount = rawWidths.length;
  if (colCount === 0) return [];
  // 边框与内边距开销: 左 "│ " (2) + 每列间 " │ " (3*(n-1)) + 右 " │" (2) = 3*n + 1
  const chrome = colCount * 3 + 1;
  const totalWidth = rawWidths.reduce((s, w) => s + w, 0) + chrome;
  if (totalWidth <= maxTableWidth) return rawWidths;

  const available = Math.max(colCount * 4, maxTableWidth - chrome);
  const widths = [...rawWidths];
  const minColW = Math.max(3, Math.min(8, Math.floor(available / colCount)));

  // 优先从最宽的列逐步收缩，保留窄列（如状态/数字/命令）完整性
  while (widths.reduce((s, w) => s + w, 0) > available) {
    let widestIdx = -1;
    let widestVal = minColW;
    for (let i = 0; i < widths.length; i++) {
      if (widths[i]! > widestVal) {
        widestVal = widths[i]!;
        widestIdx = i;
      }
    }
    if (widestIdx === -1) break;
    widths[widestIdx] = widths[widestIdx]! - 1;
  }
  return widths;
}

/**
 * 渲染对齐良好的 Unicode 边框表格（兼容中文宽字符与终端列宽自适应），并附带 📊 icon 与 /copy 编号提示
 */
export function renderMarkdownTable(
  rawLines: string[],
  blockId?: number,
  maxWidth?: number,
): string {
  const parsedRows: string[][] = [];
  let hasHeaderSeparator = false;

  for (const line of rawLines) {
    if (isTableSeparatorLine(line)) {
      if (parsedRows.length === 1) hasHeaderSeparator = true;
      continue;
    }
    parsedRows.push(splitTableCells(line));
  }

  if (parsedRows.length === 0) return rawLines.join("\n");

  const colCount = Math.max(...parsedRows.map((r) => r.length));
  const normalizedRows = parsedRows.map((row) => {
    const padded = [...row];
    while (padded.length < colCount) padded.push("");
    return padded;
  });

  // 按渲染后的实际终端列宽计算每列最大宽度（支持中英文混排）
  const renderedRows = normalizedRows.map((row) =>
    row.map((cell) => renderInlineMarkdown(cell)),
  );
  const naturalWidths = Array.from({ length: colCount }, (_, colIdx) =>
    Math.max(
      3,
      ...renderedRows.map((row) => terminalWidth(row[colIdx] ?? "")),
    ),
  );
  const termCols =
    maxWidth ??
    (typeof process.stdout.columns === "number" && process.stdout.columns > 0
      ? Math.max(48, process.stdout.columns - 2)
      : 120);
  const colWidths = fitTableColumnWidths(naturalWidths, termCols);

  const theme = getActiveTheme();
  const c = theme.colors;
  const icons = theme.icons;

  const makeBorder = (left: string, mid: string, right: string) =>
    `${c.muted}${left}${colWidths.map((w) => "─".repeat(w + 2)).join(mid)}${right}${c.reset}`;

  const out: string[] = [];
  if (blockId !== undefined) {
    out.push(
      `${c.primary}${icons.table} [Table #${blockId}]${c.reset} ${c.muted}(/copy ${blockId} 复制表格)${c.reset}`,
    );
  }
  out.push(makeBorder("┌", "┬", "┐"));

  renderedRows.forEach((row, rowIdx) => {
    const isHeader = hasHeaderSeparator && rowIdx === 0;
    const cells = row.map((cell, colIdx) => {
      const targetW = colWidths[colIdx]!;
      const fitted =
        terminalWidth(cell) > targetW
          ? `${clipByTerminalWidth(cell, targetW)}${c.reset}`
          : cell;
      const padded = padRightDisplay(fitted, targetW);
      return isHeader ? `${c.bold}${c.heading}${padded}${c.reset}` : padded;
    });
    out.push(
      `${c.muted}│${c.reset} ${cells.join(` ${c.muted}│${c.reset} `)} ${c.muted}│${c.reset}`,
    );
    if (isHeader) {
      out.push(makeBorder("├", "┼", "┤"));
    }
  });

  out.push(makeBorder("└", "┴", "┘"));
  return out.join("\n");
}

const CALLOUT_STYLE: Record<
  string,
  { icon: string; label: string; colorKey: "primary" | "success" | "warning" | "error" | "secondary" }
> = {
  NOTE: { icon: "ℹ", label: "说明", colorKey: "primary" },
  TIP: { icon: "✦", label: "提示", colorKey: "success" },
  IMPORTANT: { icon: "◆", label: "重要", colorKey: "secondary" },
  WARNING: { icon: "▲", label: "注意", colorKey: "warning" },
  CAUTION: { icon: "⛔", label: "警告", colorKey: "error" },
};

function renderNormalLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) return "";

  const theme = getActiveTheme();
  const c = theme.colors;
  const icons = theme.icons;

  // 分隔线（随终端宽度自适应）
  if (/^([-*_])\1{2,}$/.test(trimmed)) {
    const cols =
      typeof process.stdout.columns === "number" && process.stdout.columns > 0
        ? process.stdout.columns - 4
        : 64;
    const hrWidth = Math.min(56, Math.max(32, cols - 6));
    return `${c.muted}${"─".repeat(hrWidth)}${c.reset}`;
  }

  // 标题 # / ## / ###
  const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
  if (headingMatch) {
    const level = headingMatch[1]!.length;
    const title = renderInlineMarkdown(headingMatch[2]!);
    if (level === 1) {
      return `${c.bold}${c.heading}${icons.h1} ${title}${c.reset}`;
    }
    if (level === 2) {
      return `${c.bold}${c.subheading}${icons.h2} ${title}${c.reset}`;
    }
    return `${c.bold}${title}${c.reset}`;
  }

  // GitHub 风格 Callout 引用块 > [!NOTE] / > [!WARNING]
  const calloutMatch = line.match(/^\s*>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
  if (calloutMatch) {
    const key = calloutMatch[1]!.toUpperCase();
    const spec = CALLOUT_STYLE[key] ?? CALLOUT_STYLE.NOTE!;
    const tone = c[spec.colorKey];
    const body = calloutMatch[2]?.trim()
      ? ` ${renderInlineMarkdown(calloutMatch[2]!.trim())}`
      : "";
    return `${tone}┃ ${c.bold}${spec.icon} ${spec.label}${c.reset}${body}`;
  }

  // 引用 >
  const quoteMatch = line.match(/^\s*>\s?(.*)$/);
  if (quoteMatch) {
    return `${c.muted}│ ${c.italic}${renderInlineMarkdown(quoteMatch[1]!)}${c.reset}`;
  }

  // GFM 任务列表 - [x] / - [ ]
  const taskMatch = line.match(/^(\s*)[-*]\s+\[([ xX])\]\s+(.+)$/);
  if (taskMatch) {
    const checked = taskMatch[2]!.toLowerCase() === "x";
    const box = checked
      ? `${c.success}☑${c.reset}`
      : `${c.muted}☐${c.reset}`;
    const body = checked
      ? `${c.muted}${renderInlineMarkdown(taskMatch[3]!)}${c.reset}`
      : renderInlineMarkdown(taskMatch[3]!);
    return `${taskMatch[1]}${box} ${body}`;
  }

  // 无序列表 - / *
  const bulletMatch = line.match(/^(\s*)[-*]\s+(.+)$/);
  if (bulletMatch) {
    return `${bulletMatch[1]}${c.primary}${icons.bullet}${c.reset} ${renderInlineMarkdown(bulletMatch[2]!)}`;
  }

  // 有序列表 1.
  const orderedMatch = line.match(/^(\s*)(\d+\.)\s+(.+)$/);
  if (orderedMatch) {
    return `${orderedMatch[1]}${c.primary}${orderedMatch[2]}${c.reset} ${renderInlineMarkdown(orderedMatch[3]!)}`;
  }

  return renderInlineMarkdown(line);
}

/**
 * 流式终端 Markdown 渲染器（边收 delta 边格式化输出）：
 * - 行缓冲状态机：支持标题/列表/引用/粗体/行内代码/链接实时渲染
 * - 代码块（```lang）：实时输出带 📋 icon、语言标签、左边框和行号，结束时自动入队 CopyBuffer
 * - 表格（| a | b |）：整表对齐（兼容中文宽字符）、带 📊 icon 和 Unicode 边框，并入队 CopyBuffer
 */
export class StreamingMarkdownRenderer {
  private lineBuffer = "";
  /** 当前普通行已经提前零延迟输出到终端的前缀长度 */
  private streamedPrefixLen = 0;
  private mode: "normal" | "code" | "table" = "normal";
  private codeLang = "";
  private codeLines: string[] = [];
  private codeHighlightState: HighlightState = { inBlockComment: false };
  private currentCodeBlockId = 0;
  private tableLines: string[] = [];

  constructor(
    private readonly writeOut: (chunk: string) => void,
    private readonly copyBuffer?: CopyBuffer,
  ) {}

  push(delta: string): void {
    this.lineBuffer += delta;
    const parts = this.lineBuffer.split(/\r?\n/);
    this.lineBuffer = parts.pop() ?? "";
    for (const line of parts) {
      this.processLine(line);
    }
    this.tryStreamSafePlainText();
  }

  flush(): void {
    if (this.lineBuffer.length > 0) {
      const rem = this.lineBuffer;
      this.lineBuffer = "";
      this.processLine(rem);
    }
    if (this.mode === "table") {
      this.flushTable();
    } else if (this.mode === "code") {
      this.flushCodeBlock();
    }
  }

  /**
   * 零延迟流式吐字优化：
   * 在 normal 模式下，若当前未换行缓冲区确定不是块级 Markdown 开头，
   * 将不含待闭合行内语法 (` / * / [) 的安全纯文本前缀立即刷出，彻底消除长段憋行感。
   */
  private tryStreamSafePlainText(): void {
    if (this.mode !== "normal" || this.lineBuffer.length === 0) return;

    if (this.streamedPrefixLen === 0) {
      const trimmed = this.lineBuffer.trimStart();
      if (trimmed.length === 0) return;
      // 若可能是标题/列表/引用/表格/代码块/分隔线开头，等待行结束再完整渲染
      const first = trimmed[0]!;
      if (
        first === "#" ||
        first === ">" ||
        first === "|" ||
        first === "`" ||
        first === "-" ||
        first === "*" ||
        first === "_" ||
        (first >= "0" && first <= "9")
      ) {
        return;
      }
    }

    const tail = this.lineBuffer.slice(this.streamedPrefixLen);
    if (!tail) return;

    // 遇到行内语法起始符（` / * / [ / ~）时停止提前刷出，等待闭合或换行后走 renderInlineMarkdown
    const specialIdx = tail.search(/[`*[~]/);
    const safeChunk = specialIdx >= 0 ? tail.slice(0, specialIdx) : tail;
    if (safeChunk.length > 0) {
      this.writeOut(safeChunk);
      this.streamedPrefixLen += safeChunk.length;
    }
  }

  private processLine(line: string): void {
    const alreadyStreamed = this.streamedPrefixLen;
    this.streamedPrefixLen = 0;

    if (alreadyStreamed > 0) {
      const rest = line.slice(alreadyStreamed);
      this.writeOut(`${rest ? renderInlineMarkdown(rest) : ""}\n`);
      return;
    }

    const theme = getActiveTheme();
    const c = theme.colors;
    const icons = theme.icons;

    // 1. 代码块状态
    if (this.mode === "code") {
      if (/^\s*```/.test(line)) {
        this.flushCodeBlock();
        return;
      }
      this.codeLines.push(line);
      const lineNo = String(this.codeLines.length).padStart(3);
      const highlighted = highlightCodeLine(
        line,
        this.codeLang,
        this.codeHighlightState,
      );
      this.writeOut(
        `${c.muted}│ ${lineNo} │${c.reset} ${highlighted}${c.reset}\n`,
      );
      return;
    }

    // 2. 表格状态
    if (this.mode === "table") {
      if (this.looksLikeTableRow(line)) {
        this.tableLines.push(line);
        return;
      }
      this.flushTable();
      // 继续按普通行处理当前行
    }

    // 3. 普通状态 -> 检测是否进入代码块
    const fenceMatch = line.match(/^\s*```([a-zA-Z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      this.mode = "code";
      this.codeLang = fenceMatch[1] || "text";
      this.codeLines = [];
      this.codeHighlightState = { inBlockComment: false };
      this.currentCodeBlockId = this.copyBuffer
        ? this.copyBuffer.peekNextId()
        : 0;
      const idHint =
        this.currentCodeBlockId > 0
          ? ` #${this.currentCodeBlockId} · ${this.codeLang}]  ${c.muted}(/copy ${this.currentCodeBlockId} 复制)`
          : ` · ${this.codeLang}]`;
      this.writeOut(
        `${c.primary}╭─ ${icons.code} [Code${idHint}${c.reset}\n`,
      );
      return;
    }

    // 4. 普通状态 -> 检测是否进入表格
    if (this.looksLikeTableRow(line)) {
      this.mode = "table";
      this.tableLines = [line];
      return;
    }

    // 5. 常规 Markdown 行
    this.writeOut(`${renderNormalLine(line)}\n`);
  }

  private looksLikeTableRow(line: string): boolean {
    const t = line.trim();
    return t.startsWith("|") && t.endsWith("|") && t.length >= 3;
  }

  private flushCodeBlock(): void {
    const c = getActiveTheme().colors;
    const rawCode = this.codeLines.join("\n");
    const lineCount = this.codeLines.length;
    const saved = this.copyBuffer?.add("code", rawCode, this.codeLang);
    const footer = saved
      ? `╰─ ${c.muted}${lineCount} 行 · /copy ${saved.id} 复制${c.reset}\n`
      : `╰─ ${c.muted}${lineCount} 行${c.reset}\n`;
    this.writeOut(`${c.primary}${footer}${c.reset}`);
    this.mode = "normal";
    this.codeLang = "";
    this.codeLines = [];
    this.codeHighlightState = { inBlockComment: false };
    this.currentCodeBlockId = 0;
  }

  private flushTable(): void {
    const rawTable = this.tableLines.join("\n");
    // 只有至少 2 行且含分隔线或表头才按表格渲染，否则当普通文本输出
    if (this.tableLines.length >= 2) {
      const saved = this.copyBuffer?.add("table", rawTable, "markdown-table");
      this.writeOut(`${renderMarkdownTable(this.tableLines, saved?.id)}\n`);
    } else {
      for (const l of this.tableLines) {
        this.writeOut(`${renderNormalLine(l)}\n`);
      }
    }
    this.mode = "normal";
    this.tableLines = [];
  }
}

/**
 * 一次性渲染完整 Markdown 文本（用于历史会话回放）
 */
export function renderMarkdownText(
  text: string,
  copyBuffer?: CopyBuffer,
): string {
  let out = "";
  const renderer = new StreamingMarkdownRenderer((chunk) => {
    out += chunk;
  }, copyBuffer);
  renderer.push(text);
  renderer.flush();
  return out.replace(/\n$/, "");
}
