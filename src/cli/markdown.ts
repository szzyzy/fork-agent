import { terminalWidth } from "./prompt-input.ts";

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  italic: "\x1b[3m",
  underline: "\x1b[4m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  bgCode: "\x1b[48;5;236m",
};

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
  // 先保护行内代码，避免内部 * 或 _ 被误渲染
  const codeSpans: string[] = [];
  let out = text.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = codeSpans.length;
    codeSpans.push(`${ANSI.bgCode}${ANSI.cyan} ${code} ${ANSI.reset}`);
    return `\x00CODE${idx}\x00`;
  });

  // Markdown 链接 [text](url)
  out = out.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (_m, label: string, url: string) =>
      `${ANSI.underline}${ANSI.blue}${label}${ANSI.reset} ${ANSI.dim}(${url})${ANSI.reset}`,
  );

  // 粗体 **text**
  out = out.replace(
    /\*\*([^*]+)\*\*/g,
    (_m, inner: string) => `${ANSI.bold}${inner}${ANSI.reset}`,
  );

  // 斜体 *text*（避开单词内下划线）
  out = out.replace(
    /(^|[^*])\*([^*\n]+)\*(?!\*)/g,
    (_m, pre: string, inner: string) =>
      `${pre}${ANSI.italic}${inner}${ANSI.reset}`,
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

function splitTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

/**
 * 渲染对齐良好的 Unicode 边框表格（兼容中文宽字符），并附带 📊 icon 与 /copy 编号提示
 */
export function renderMarkdownTable(
  rawLines: string[],
  blockId?: number,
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
  const colWidths = Array.from({ length: colCount }, (_, colIdx) =>
    Math.max(
      3,
      ...renderedRows.map((row) => terminalWidth(row[colIdx] ?? "")),
    ),
  );

  const makeBorder = (left: string, mid: string, right: string) =>
    `${ANSI.dim}${left}${colWidths.map((w) => "─".repeat(w + 2)).join(mid)}${right}${ANSI.reset}`;

  const out: string[] = [];
  if (blockId !== undefined) {
    out.push(
      `${ANSI.cyan}📊 [Table #${blockId}]${ANSI.reset} ${ANSI.dim}(/copy ${blockId} 复制表格)${ANSI.reset}`,
    );
  }
  out.push(makeBorder("┌", "┬", "┐"));

  renderedRows.forEach((row, rowIdx) => {
    const isHeader = hasHeaderSeparator && rowIdx === 0;
    const cells = row.map((cell, colIdx) => {
      const padded = padRightDisplay(cell, colWidths[colIdx]!);
      return isHeader ? `${ANSI.bold}${ANSI.cyan}${padded}${ANSI.reset}` : padded;
    });
    out.push(
      `${ANSI.dim}│${ANSI.reset} ${cells.join(` ${ANSI.dim}│${ANSI.reset} `)} ${ANSI.dim}│${ANSI.reset}`,
    );
    if (isHeader) {
      out.push(makeBorder("├", "┼", "┤"));
    }
  });

  out.push(makeBorder("└", "┴", "┘"));
  return out.join("\n");
}

function renderNormalLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) return "";

  // 分隔线
  if (/^([-*_])\1{2,}$/.test(trimmed)) {
    return `${ANSI.dim}${"─".repeat(44)}${ANSI.reset}`;
  }

  // 标题 # / ## / ###
  const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
  if (headingMatch) {
    const level = headingMatch[1]!.length;
    const title = renderInlineMarkdown(headingMatch[2]!);
    if (level === 1) {
      return `${ANSI.bold}${ANSI.cyan}◆ ${title}${ANSI.reset}`;
    }
    if (level === 2) {
      return `${ANSI.bold}${ANSI.yellow}▸ ${title}${ANSI.reset}`;
    }
    return `${ANSI.bold}${title}${ANSI.reset}`;
  }

  // 引用 >
  const quoteMatch = line.match(/^\s*>\s?(.*)$/);
  if (quoteMatch) {
    return `${ANSI.dim}│ ${ANSI.italic}${renderInlineMarkdown(quoteMatch[1]!)}${ANSI.reset}`;
  }

  // 无序列表 - / *
  const bulletMatch = line.match(/^(\s*)[-*]\s+(.+)$/);
  if (bulletMatch) {
    return `${bulletMatch[1]}${ANSI.cyan}•${ANSI.reset} ${renderInlineMarkdown(bulletMatch[2]!)}`;
  }

  // 有序列表 1.
  const orderedMatch = line.match(/^(\s*)(\d+\.)\s+(.+)$/);
  if (orderedMatch) {
    return `${orderedMatch[1]}${ANSI.cyan}${orderedMatch[2]}${ANSI.reset} ${renderInlineMarkdown(orderedMatch[3]!)}`;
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
  private mode: "normal" | "code" | "table" = "normal";
  private codeLang = "";
  private codeLines: string[] = [];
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

  private processLine(line: string): void {
    // 1. 代码块状态
    if (this.mode === "code") {
      if (/^\s*```/.test(line)) {
        this.flushCodeBlock();
        return;
      }
      this.codeLines.push(line);
      const lineNo = String(this.codeLines.length).padStart(3);
      this.writeOut(
        `${ANSI.dim}│ ${lineNo} │${ANSI.reset} ${ANSI.green}${line}${ANSI.reset}\n`,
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
      this.currentCodeBlockId = this.copyBuffer
        ? this.copyBuffer.peekNextId()
        : 0;
      const idHint =
        this.currentCodeBlockId > 0
          ? ` #${this.currentCodeBlockId} · ${this.codeLang}]  ${ANSI.dim}(/copy ${this.currentCodeBlockId} 复制)`
          : ` · ${this.codeLang}]`;
      this.writeOut(
        `${ANSI.cyan}╭─ 📋 [Code${idHint}${ANSI.reset}\n`,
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
    const rawCode = this.codeLines.join("\n");
    const saved = this.copyBuffer?.add("code", rawCode, this.codeLang);
    const footer = saved
      ? `╰─ ${ANSI.dim}✓ 已缓存，输入 /copy ${saved.id} 复制到剪贴板${ANSI.reset}\n`
      : `╰${"─".repeat(36)}\n`;
    this.writeOut(`${ANSI.cyan}${footer}${ANSI.reset}`);
    this.mode = "normal";
    this.codeLang = "";
    this.codeLines = [];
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
