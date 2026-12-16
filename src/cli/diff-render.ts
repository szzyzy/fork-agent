import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { getActiveTheme } from "./theme.ts";

const ANSI = {
  get reset() {
    return getActiveTheme().colors.reset;
  },
  get dim() {
    return getActiveTheme().colors.muted;
  },
  get cyan() {
    return getActiveTheme().colors.primary;
  },
  get green() {
    return getActiveTheme().colors.success;
  },
  get red() {
    return getActiveTheme().colors.error;
  },
};

const MAX_DIFF_FILE_BYTES = 256 * 1024;
const MAX_LCS_LINES = 400;

export interface DiffRenderOptions {
  cwd?: string;
  maxLines?: number;
  contextLines?: number;
}

interface DiffOp {
  kind: "same" | "del" | "add";
  line: string;
}

/**
 * 轻量行级 diff（小文本走 LCS 精确对齐，超大文本退化为公共前后缀裁剪，保证 O(1)ms 零卡顿）
 */
export function computeLineDiff(beforeText: string, afterText: string): DiffOp[] {
  const a = beforeText === "" ? [] : beforeText.split("\n");
  const b = afterText === "" ? [] : afterText.split("\n");

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) ops.push({ kind: "same", line: a[i]! });

  if (midA.length <= MAX_LCS_LINES && midB.length <= MAX_LCS_LINES) {
    ops.push(...lcsDiff(midA, midB));
  } else {
    for (const line of midA) ops.push({ kind: "del", line });
    for (const line of midB) ops.push({ kind: "add", line });
  }

  for (let i = a.length - suffix; i < a.length; i++) {
    ops.push({ kind: "same", line: a[i]! });
  }
  return ops;
}

function lcsDiff(a: string[], b: string[]): DiffOp[] {
  const m = a.length;
  const n = b.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j--) {
      row[j] =
        a[i] === b[j]
          ? nextRow[j + 1]! + 1
          : Math.max(nextRow[j]!, row[j + 1]!);
    }
  }
  const out: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", line: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: "del", line: a[i]! });
      i++;
    } else {
      out.push({ kind: "add", line: b[j]! });
      j++;
    }
  }
  while (i < m) out.push({ kind: "del", line: a[i++]! });
  while (j < n) out.push({ kind: "add", line: b[j++]! });
  return out;
}

function renderMiniDiffBar(added: number, removed: number, width = 8): string {
  const total = added + removed;
  if (total <= 0) return "";
  const addCells = added > 0 ? Math.max(1, Math.round((added / total) * width)) : 0;
  const delCells = removed > 0 ? Math.max(1, width - addCells) : 0;
  const clampedAdd = Math.min(width, addCells);
  const clampedDel = Math.min(width - clampedAdd, delCells);
  return `${ANSI.green}${"━".repeat(clampedAdd)}${ANSI.red}${"━".repeat(clampedDel)}${ANSI.reset}`;
}

function formatDiffLines(
  filePath: string,
  ops: DiffOp[],
  opts: { isNewFile?: boolean; maxLines: number; contextLines: number },
): string | null {
  let added = 0;
  let removed = 0;
  const changedIndices: number[] = [];
  // 预计算每条 op 的旧/新行号，便于渲染 IDE 风格双栏行号 gutter
  const lineNums: Array<{ oldNo: number | null; newNo: number | null }> = [];
  let oldLine = 1;
  let newLine = 1;
  for (let i = 0; i < ops.length; i++) {
    const k = ops[i]!.kind;
    if (k === "add") {
      added++;
      changedIndices.push(i);
      lineNums.push({ oldNo: null, newNo: newLine++ });
    } else if (k === "del") {
      removed++;
      changedIndices.push(i);
      lineNums.push({ oldNo: oldLine++, newNo: null });
    } else {
      lineNums.push({ oldNo: oldLine++, newNo: newLine++ });
    }
  }
  if (added === 0 && removed === 0) return null;

  const visible = new Set<number>();
  for (const idx of changedIndices) {
    const lo = Math.max(0, idx - opts.contextLines);
    const hi = Math.min(ops.length - 1, idx + opts.contextLines);
    for (let k = lo; k <= hi; k++) visible.add(k);
  }
  const sorted = [...visible].sort((x, y) => x - y);

  const maxLineNo = Math.max(oldLine, newLine, 1);
  const numWidth = Math.max(2, String(maxLineNo).length);
  const fmtNo = (n: number | null) =>
    n === null ? " ".repeat(numWidth) : String(n).padStart(numWidth);

  const tag = opts.isNewFile ? " (新文件)" : "";
  const miniBar = renderMiniDiffBar(added, removed);
  const header = `  ${ANSI.cyan}╭─ ${filePath}${tag}${ANSI.reset}  ${ANSI.green}+${added}${ANSI.reset} ${ANSI.red}-${removed}${ANSI.reset}  ${miniBar}`;
  const rendered: string[] = [header];
  let shown = 0;
  let prevIdx = -1;

  for (const idx of sorted) {
    if (shown >= opts.maxLines) break;
    if (prevIdx !== -1 && idx > prevIdx + 1) {
      rendered.push(`  ${ANSI.dim}│ ${" ".repeat(numWidth * 2 + 1)} ···${ANSI.reset}`);
    }
    const op = ops[idx]!;
    const ln = lineNums[idx]!;
    const gutter = `${ANSI.dim}│ ${fmtNo(ln.oldNo)} ${fmtNo(ln.newNo)} │${ANSI.reset}`;
    const trimmedLine =
      op.line.length > 152 ? `${op.line.slice(0, 149)}...` : op.line;
    const formatByKind: Record<DiffOp["kind"], () => string> = {
      add: () => `  ${gutter} ${ANSI.green}+ ${trimmedLine}${ANSI.reset}`,
      del: () => `  ${gutter} ${ANSI.red}- ${trimmedLine}${ANSI.reset}`,
      same: () => `  ${gutter} ${ANSI.dim}  ${trimmedLine}${ANSI.reset}`,
    };
    rendered.push(formatByKind[op.kind]());
    shown++;
    prevIdx = idx;
  }

  const omitted = sorted.length - shown;
  if (omitted > 0) {
    rendered.push(
      `  ${ANSI.dim}╰─ ... 省略 ${omitted} 行（共 +${added}/-${removed}，可用 /diff 查看完整变更）${ANSI.reset}`,
    );
  } else {
    rendered.push(`  ${ANSI.dim}╰─${ANSI.reset}`);
  }
  return rendered.join("\n");
}

function safeReadExisting(filePath: string, cwd: string): { exists: boolean; content: string } {
  const abs = isAbsolute(filePath) ? filePath : resolve(cwd, filePath);
  if (!existsSync(abs)) return { exists: false, content: "" };
  try {
    if (statSync(abs).size > MAX_DIFF_FILE_BYTES) {
      return { exists: true, content: "" };
    }
    return { exists: true, content: readFileSync(abs, "utf-8") };
  } catch {
    return { exists: false, content: "" };
  }
}

/**
 * 为 write / edit 工具调用生成终端内联彩色 diff 预览。
 * 非写文件工具或无实际变更时返回 null。
 */
export function renderToolDiffPreview(
  toolName: string,
  rawArgs: string,
  opts: DiffRenderOptions = {},
): string | null {
  if (toolName !== "edit" && toolName !== "write") return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawArgs) as Record<string, unknown>;
  } catch {
    return null;
  }
  const filePath = typeof parsed.path === "string" ? parsed.path : "";
  if (!filePath) return null;

  const maxLines = opts.maxLines ?? 28;
  const contextLines = opts.contextLines ?? 2;

  if (toolName === "edit") {
    const oldStr = typeof parsed.old_string === "string" ? parsed.old_string : null;
    const newStr = typeof parsed.new_string === "string" ? parsed.new_string : null;
    if (oldStr === null || newStr === null) return null;
    const ops = computeLineDiff(oldStr, newStr);
    return formatDiffLines(filePath, ops, { maxLines, contextLines });
  }

  const content = typeof parsed.content === "string" ? parsed.content : null;
  if (content === null) return null;
  const cwd = opts.cwd ?? process.cwd();
  const existing = safeReadExisting(filePath, cwd);
  const ops = computeLineDiff(existing.content, content);
  return formatDiffLines(filePath, ops, {
    isNewFile: !existing.exists,
    maxLines,
    contextLines,
  });
}
