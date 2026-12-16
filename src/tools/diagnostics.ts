import { extname } from "node:path";
import { parseYaml } from "../config/yaml.ts";

const EXT_TO_LOADER: Record<string, "ts" | "tsx" | "js" | "jsx"> = {
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "jsx",
};

function checkYamlSyntax(content: string): string | null {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\t+/.test(line)) {
      return `⚠ [语法诊断] YAML 第 ${i + 1} 行使用了 Tab 缩进，请改为空格缩进`;
    }
  }
  try {
    parseYaml(content);
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `⚠ [语法诊断] YAML 解析失败: ${msg}`;
  }
}

/**
 * 零子进程、<1ms 轻量语法诊断（在 write / edit 成功后立即运行）：
 * - .json: JSON.parse 校验
 * - .yml / .yaml: Tab 缩进与 YAML 结构校验
 * - .ts / .tsx / .js / .jsx: Bun.Transpiler 语法解析
 * 返回 null 表示无语法错误；否则返回精简的诊断提示供模型当场自纠。
 */
export function runQuickSyntaxCheck(
  filePath: string,
  content: string,
): string | null {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".json") {
    try {
      JSON.parse(content);
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return `⚠ [语法诊断] JSON 解析失败: ${msg}`;
    }
  }
  if (ext === ".yml" || ext === ".yaml") {
    return checkYamlSyntax(content);
  }

  const loader = EXT_TO_LOADER[ext];
  if (!loader) return null;

  try {
    const transpiler = new Bun.Transpiler({ loader });
    transpiler.transformSync(content);
    return null;
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err))
      .split(/\r?\n/)
      .slice(0, 3)
      .join(" | ");
    return `⚠ [语法诊断] ${ext} 语法错误（请立即修复）: ${msg}`;
  }
}

function tokenizeLine(line: string): Set<string> {
  return new Set(
    line
      .trim()
      .split(/[^a-zA-Z0-9_\u4e00-\u9fff]+/)
      .filter((t) => t.length >= 2),
  );
}

const BOILERPLATE_LINE_RE =
  /^(?:return\s*[{(\[]?|try\s*\{?|catch\b.*\{?|finally\s*\{?|\}?\s*else\s*\{?|if\s*\([^)]{0,12}\)\s*\{?|break;?|continue;?|\},?;?|\);?)$/;

function pickMostDistinctiveAnchor(oldLines: string[]): { line: string; offset: number } | null {
  let best: { line: string; offset: number; score: number } | null = null;
  for (let i = 0; i < oldLines.length; i++) {
    const trimmed = oldLines[i]!.trim();
    if (trimmed.length < 4) continue;
    const isBoilerplate = BOILERPLATE_LINE_RE.test(trimmed);
    const tokenCount = tokenizeLine(trimmed).size;
    // 兼顾词元丰富度与长度，显著压低 `return {` / `try {` 等高频样板行权重
    const score = (isBoilerplate ? 0.2 : 1.0) * (tokenCount * 8 + Math.min(80, trimmed.length));
    if (!best || score > best.score) {
      best = { line: trimmed, offset: i, score };
    }
  }
  return best ? { line: best.line, offset: best.offset } : null;
}

/**
 * 当 edit 的 oldText 未命中时，选取 oldText 中最具区分度的锚点行（避免 `return {`/`try {` 等样板首行误导），
 * 按空白归一 + 词元重合度定位文件中最接近的代码片段（带行号），省去模型额外 1~2 轮盲目重读。
 */
export function findNearestEditHint(content: string, oldText: string): string {
  const oldLines = oldText.split(/\r?\n/);
  const picked = pickMostDistinctiveAnchor(oldLines);
  if (!picked) return "";
  const anchor = picked.line;

  const lines = content.split(/\r?\n/);
  const anchorTokens = tokenizeLine(anchor);
  let bestIdx = -1;
  let bestScore = 0;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    if (trimmed === anchor) {
      bestIdx = i;
      bestScore = 1;
      break;
    }
    if (trimmed.includes(anchor) || anchor.includes(trimmed)) {
      const score = 0.85;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
      continue;
    }
    if (anchorTokens.size === 0) continue;
    const lineTokens = tokenizeLine(trimmed);
    let overlap = 0;
    let hasLongIdentifierHit = false;
    for (const tok of anchorTokens) {
      if (lineTokens.has(tok)) {
        overlap++;
        if (tok.length >= 8) hasLongIdentifierHit = true;
      }
    }
    const union = anchorTokens.size + lineTokens.size - overlap;
    const baseScore = union > 0 ? overlap / union : 0;
    const score = hasLongIdentifierHit ? Math.min(0.95, baseScore + 0.2) : baseScore;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  if (bestIdx === -1 || bestScore < 0.35) return "";

  const start = Math.max(0, bestIdx - Math.max(2, picked.offset));
  const end = Math.min(lines.length - 1, Math.max(bestIdx + 4, start + Math.min(10, oldLines.length + 2)));
  const snippet = lines
    .slice(start, end + 1)
    .map((l, offset) => `  ${start + offset + 1}: ${l}`)
    .join("\n");
  return `\n最接近的匹配位置 (L${start + 1}-L${end + 1}):\n${snippet}`;
}

/**
 * 当 edit 的 oldText 匹配多处时，返回各处命中的 1-based 行号，方便模型快速补上下文消歧。
 */
export function findOccurrenceLines(
  content: string,
  oldText: string,
  maxLines = 8,
): number[] {
  const out: number[] = [];
  let searchFrom = 0;
  while (out.length < maxLines) {
    const idx = content.indexOf(oldText, searchFrom);
    if (idx === -1) break;
    const lineNo = content.slice(0, idx).split(/\r?\n/).length;
    out.push(lineNo);
    searchFrom = idx + Math.max(1, oldText.length);
  }
  return out;
}

export type EditMatchTier =
  | "exact"
  | "crlf"
  | "line_number_stripped"
  | "trailing_ws"
  | "indent_shifted";

export type EditMatchResolution =
  | {
      ok: true;
      tier: EditMatchTier;
      nextContent: string;
      replacedCount: number;
    }
  | {
      ok: false;
      reason: "not_found" | "ambiguous";
      occurrences: number;
      hitLines: number[];
    };

const READ_LINE_PREFIX_RE = /^\s*(\d+):( |$)/;

/**
 * 若文本中所有非空行均携带 `read` 工具输出的行号前缀（如 `12:   const a = 1;`），
 * 且多行行号满足连续递增关系（排除 `200: "OK"\n404: "Not Found"` 等对象/YAML 数字键名），
 * 安全剥离行号前缀并完整保留冒号单空格后的原始缩进。
 */
export function stripReadLineNumberPrefixes(text: string): {
  stripped: string;
  hadPrefixes: boolean;
} {
  const lines = text.split(/\r?\n/);
  let nonEmpty = 0;
  let anchorLineNum: number | null = null;
  let anchorIdx = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim().length === 0) continue;
    const m = line.match(READ_LINE_PREFIX_RE);
    if (!m) {
      return { stripped: text, hadPrefixes: false };
    }
    const lineNum = Number(m[1]);
    if (!Number.isInteger(lineNum) || lineNum < 1) {
      return { stripped: text, hadPrefixes: false };
    }
    if (anchorLineNum === null) {
      anchorLineNum = lineNum;
      anchorIdx = i;
    } else if (lineNum !== anchorLineNum + (i - anchorIdx)) {
      return { stripped: text, hadPrefixes: false };
    }
    nonEmpty++;
  }
  if (nonEmpty === 0) return { stripped: text, hadPrefixes: false };
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const cleaned = lines.map((line) =>
    line.trim().length === 0 ? "" : line.replace(READ_LINE_PREFIX_RE, ""),
  );
  return { stripped: cleaned.join(eol), hadPrefixes: true };
}

function countLiteralOccurrences(content: string, needle: string): number {
  if (!needle) return 0;
  return content.split(needle).length - 1;
}

function tryLiteralMatch(
  content: string,
  targetOld: string,
  targetNew: string,
  replaceAll: boolean,
  tier: EditMatchTier,
): EditMatchResolution | null {
  const occurrences = countLiteralOccurrences(content, targetOld);
  if (occurrences === 0) return null;
  if (occurrences > 1 && !replaceAll) {
    return {
      ok: false,
      reason: "ambiguous",
      occurrences,
      hitLines: findOccurrenceLines(content, targetOld),
    };
  }
  const nextContent = replaceAll
    ? content.replaceAll(targetOld, () => targetNew)
    : content.replace(targetOld, () => targetNew);
  return {
    ok: true,
    tier,
    nextContent,
    replacedCount: replaceAll ? occurrences : 1,
  };
}

interface LineSpanInfo {
  lines: string[];
  /** 每行在原始 content 中的起始字符偏移 */
  starts: number[];
  /** 每行（不含换行符）在原始 content 中的结束字符偏移 */
  ends: number[];
  eol: string;
}

function buildLineSpanInfo(content: string): LineSpanInfo {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let cursor = 0;
  while (cursor <= content.length) {
    const nlIdx = content.indexOf("\n", cursor);
    if (nlIdx === -1) {
      lines.push(content.slice(cursor));
      starts.push(cursor);
      ends.push(content.length);
      break;
    }
    const lineEnd = nlIdx > cursor && content[nlIdx - 1] === "\r" ? nlIdx - 1 : nlIdx;
    lines.push(content.slice(cursor, lineEnd));
    starts.push(cursor);
    ends.push(lineEnd);
    cursor = nlIdx + 1;
    if (cursor === content.length) {
      lines.push("");
      starts.push(cursor);
      ends.push(cursor);
      break;
    }
  }
  return { lines, starts, ends, eol };
}

function computeUniformIndentShift(
  fileSlice: string[],
  oldLines: string[],
): { kind: "added" | "removed"; prefix: string } | null {
  let shift: { kind: "added" | "removed"; prefix: string } | null = null;
  let nonEmptyCount = 0;

  for (let k = 0; k < oldLines.length; k++) {
    const fLine = fileSlice[k]!.replace(/[ \t]+$/g, "");
    const oLine = oldLines[k]!.replace(/[ \t]+$/g, "");
    const fTrim = fLine.trim();
    const oTrim = oLine.trim();
    if (fTrim.length === 0 && oTrim.length === 0) continue;
    if (fTrim !== oTrim) return null;
    nonEmptyCount++;

    const fLead = fLine.slice(0, fLine.length - fTrim.length);
    const oLead = oLine.slice(0, oLine.length - oTrim.length);
    if (fLead === oLead) return null;

    let curShift: { kind: "added" | "removed"; prefix: string } | null = null;
    if (fLead.endsWith(oLead)) {
      curShift = { kind: "added", prefix: fLead.slice(0, fLead.length - oLead.length) };
    } else if (oLead.endsWith(fLead)) {
      curShift = { kind: "removed", prefix: oLead.slice(0, oLead.length - fLead.length) };
    }
    if (!curShift || !/^[ \t]+$/.test(curShift.prefix)) return null;

    if (!shift) {
      shift = curShift;
    } else if (shift.kind !== curShift.kind || shift.prefix !== curShift.prefix) {
      return null;
    }
  }

  // 要求 ≥2 条非空行满足完全恒定的整体缩进偏移，或单条 ≥16 字符高特异性代码行唯一命中
  const singleSpecificOk =
    nonEmptyCount === 1 &&
    oldLines.some((l) => l.trim().length >= 16);
  if (nonEmptyCount < 2 && !singleSpecificOk) return null;
  return shift;
}

function computeCommonLeadingWhitespace(lines: string[]): string {
  let common: string | null = null;
  for (const raw of lines) {
    if (raw.trim().length === 0) continue;
    const lead = raw.match(/^[ \t]*/)?.[0] ?? "";
    if (common === null) {
      common = lead;
      continue;
    }
    let k = 0;
    const maxLen = Math.min(common.length, lead.length);
    while (k < maxLen && common[k] === lead[k]) k++;
    common = common.slice(0, k);
  }
  return common ?? "";
}

function applyIndentShiftToNewLines(
  newLines: string[],
  fileSlice: string[],
  oldLines: string[],
  shift: { kind: "added" | "removed"; prefix: string },
): string[] {
  const fileBase = computeCommonLeadingWhitespace(fileSlice);
  const oldBase = computeCommonLeadingWhitespace(oldLines);
  const newBase = computeCommonLeadingWhitespace(newLines);

  // 若 newText 已经自带与原文件一致的基线缩进，直接原样保留，防止二次叠加缩进
  if (newBase === fileBase && newBase !== oldBase) {
    return newLines.map((l) => (l.trim().length === 0 ? "" : l));
  }

  // 若 newText 与 oldText 共享相同基线缩进，按精确 shift 偏移（保持内部相对缩进严丝合缝）
  if (newBase === oldBase) {
    const canCleanlyRemove =
      shift.kind === "removed" &&
      newLines.every(
        (l) => l.trim().length === 0 || l.startsWith(shift.prefix),
      );
    if (shift.kind === "added") {
      return newLines.map((l) =>
        l.trim().length === 0 ? "" : `${shift.prefix}${l}`,
      );
    }
    if (canCleanlyRemove) {
      return newLines.map((l) =>
        l.trim().length === 0 ? "" : l.slice(shift.prefix.length),
      );
    }
  }

  // 兜底重定基线：剥离 newLines 公共前导空白并换上原文件块级基线空白，绝不压扁内层嵌套缩进
  return newLines.map((l) =>
    l.trim().length === 0 ? "" : `${fileBase}${l.slice(newBase.length)}`,
  );
}

function tryLineBlockMatch(
  content: string,
  oldText: string,
  newText: string,
  replaceAll: boolean,
  mode: "trailing_ws" | "indent_shifted",
): EditMatchResolution | null {
  const candidates: Array<{ oldStr: string; newStr: string }> = [
    { oldStr: oldText, newStr: newText },
  ];
  if (/\r?\n$/.test(oldText)) {
    candidates.push({
      oldStr: oldText.replace(/\r?\n$/, ""),
      newStr: newText.replace(/\r?\n$/, ""),
    });
  }

  const span = buildLineSpanInfo(content);
  const fileTrimRight = span.lines.map((l) => l.replace(/[ \t]+$/g, ""));
  const fileTrim =
    mode === "indent_shifted" ? fileTrimRight.map((l) => l.trim()) : [];

  for (const cand of candidates) {
    const oldLines = cand.oldStr.split(/\r?\n/);
    const firstNonEmptyIdx = oldLines.findIndex((l) => l.trim().length > 0);
    if (oldLines.length === 0 || firstNonEmptyIdx === -1) {
      continue;
    }
    if (oldLines.length > span.lines.length) continue;
    const rawNewLines = cand.newStr.split(/\r?\n/);
    const oldTrimRight = oldLines.map((l) => l.replace(/[ \t]+$/g, ""));
    const oldTrim =
      mode === "indent_shifted" ? oldTrimRight.map((l) => l.trim()) : [];

    const hits: Array<{
      startLineIdx: number;
      endLineIdx: number;
      replacement: string;
    }> = [];

    let i = 0;
    const maxStart = span.lines.length - oldLines.length;
    while (i <= maxStart) {
      if (mode === "trailing_ws") {
        // 首行快速剪枝：O(1) 排除绝大多数不匹配位置，0 slice 数组分配
        if (fileTrimRight[i + firstNonEmptyIdx] !== oldTrimRight[firstNonEmptyIdx]) {
          i++;
          continue;
        }
        let allEqual = true;
        for (let k = 0; k < oldLines.length; k++) {
          if (fileTrimRight[i + k] !== oldTrimRight[k]) {
            allEqual = false;
            break;
          }
        }
        if (allEqual) {
          hits.push({
            startLineIdx: i,
            endLineIdx: i + oldLines.length - 1,
            replacement: rawNewLines.join(span.eol),
          });
          i += oldLines.length;
          continue;
        }
      } else {
        if (fileTrim[i + firstNonEmptyIdx] !== oldTrim[firstNonEmptyIdx]) {
          i++;
          continue;
        }
        let allTrimEqual = true;
        for (let k = 0; k < oldLines.length; k++) {
          if (fileTrim[i + k] !== oldTrim[k]) {
            allTrimEqual = false;
            break;
          }
        }
        if (allTrimEqual) {
          const slice = span.lines.slice(i, i + oldLines.length);
          const shift = computeUniformIndentShift(slice, oldLines);
          if (shift) {
            const shiftedNew = applyIndentShiftToNewLines(
              rawNewLines,
              slice,
              oldLines,
              shift,
            );
            hits.push({
              startLineIdx: i,
              endLineIdx: i + oldLines.length - 1,
              replacement: shiftedNew.join(span.eol),
            });
            i += oldLines.length;
            continue;
          }
        }
      }
      i++;
    }

    if (hits.length === 0) continue;
    if (hits.length > 1 && !replaceAll) {
      return {
        ok: false,
        reason: "ambiguous",
        occurrences: hits.length,
        hitLines: hits.slice(0, 8).map((h) => h.startLineIdx + 1),
      };
    }

    const toApply = replaceAll ? hits : [hits[0]!];
    let updated = content;
    for (let hIdx = toApply.length - 1; hIdx >= 0; hIdx--) {
      const h = toApply[hIdx]!;
      const charStart = span.starts[h.startLineIdx]!;
      const charEnd = span.ends[h.endLineIdx]!;
      updated = `${updated.slice(0, charStart)}${h.replacement}${updated.slice(charEnd)}`;
    }
    return {
      ok: true,
      tier: mode,
      nextContent: updated,
      replacedCount: toApply.length,
    };
  }

  return null;
}

/**
 * 表驱动 4 级确定性编辑匹配器（零歧义猜测，多处命中一律拒绝并报行号）：
 * 1. exact: 原生字节级精确匹配；
 * 2. crlf: LF 片段自动适配 CRLF 源码并保持原换行风格；
 * 3. line_number_stripped: 自动剥离模型误拷入的 `read` 行号前缀（如 `12:   const a = 1;`）；
 * 4. trailing_ws / indent_shifted: 行尾不可见空白归一与块级恒定整体缩进偏移对齐（自动同幅补偿 newText 缩进）。
 */
export function matchAndApplyEdit(
  content: string,
  oldText: string,
  newText: string,
  replaceAll: boolean,
): EditMatchResolution {
  const strippedOldInfo = stripReadLineNumberPrefixes(oldText);
  const strippedNewInfo = strippedOldInfo.hadPrefixes
    ? stripReadLineNumberPrefixes(newText)
    : { stripped: newText, hadPrefixes: false };
  const baseOld = strippedOldInfo.hadPrefixes ? strippedOldInfo.stripped : oldText;
  const baseNew = strippedNewInfo.hadPrefixes ? strippedNewInfo.stripped : newText;

  const strategies: Array<() => EditMatchResolution | null> = [
    () => tryLiteralMatch(content, oldText, newText, replaceAll, "exact"),
    () => {
      if (!content.includes("\r\n") || oldText.includes("\r\n") || !oldText.includes("\n")) {
        return null;
      }
      return tryLiteralMatch(
        content,
        oldText.replace(/\n/g, "\r\n"),
        newText.replace(/\r?\n/g, "\r\n"),
        replaceAll,
        "crlf",
      );
    },
    // 先对未剥离原文尝试行尾空白与整体缩进对齐（防止形如 `200: "OK"` 的单行对象键被误剥前缀）
    () => tryLineBlockMatch(content, oldText, newText, replaceAll, "trailing_ws"),
    () => tryLineBlockMatch(content, oldText, newText, replaceAll, "indent_shifted"),
    () => {
      if (!strippedOldInfo.hadPrefixes) return null;
      const direct = tryLiteralMatch(
        content,
        baseOld,
        baseNew,
        replaceAll,
        "line_number_stripped",
      );
      if (direct) return direct;
      if (content.includes("\r\n") && !baseOld.includes("\r\n") && baseOld.includes("\n")) {
        const crlfStripped = tryLiteralMatch(
          content,
          baseOld.replace(/\n/g, "\r\n"),
          baseNew.replace(/\r?\n/g, "\r\n"),
          replaceAll,
          "line_number_stripped",
        );
        if (crlfStripped) return crlfStripped;
      }
      return (
        tryLineBlockMatch(content, baseOld, baseNew, replaceAll, "trailing_ws") ??
        tryLineBlockMatch(content, baseOld, baseNew, replaceAll, "indent_shifted")
      );
    },
  ];

  for (const run of strategies) {
    const res = run();
    if (res) return res;
  }

  return {
    ok: false,
    reason: "not_found",
    occurrences: 0,
    hitLines: [],
  };
}
