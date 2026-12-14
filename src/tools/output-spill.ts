import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const SIGNAL_LINE_RE =
  /\b(error|failed|fail|exception|panic|fatal|assert|ts\d{4}|syntaxerror|referenceerror|typeerror)\b|✗|❌|错误:/i;

/**
 * 入口噪声节流（浴缸模型 · 控流入）：
 * 剥离 ANSI 颜色码并折叠连续重复行（例如进度条/重复告警 ×N），从源头提升上下文信噪比。
 */
export function compressToolOutputNoise(
  text: string,
  options?: {
    stripAnsi?: boolean;
    dedupeRepeatedLines?: boolean;
  },
): { text: string; collapsedLines: number; savedChars: number } {
  const stripAnsi = options?.stripAnsi ?? true;
  const dedupe = options?.dedupeRepeatedLines ?? true;

  let current = stripAnsi ? text.replace(ANSI_ESCAPE_RE, "") : text;
  let collapsedLines = 0;

  if (dedupe && current.includes("\n")) {
    const rawLines = current.split(/\r?\n/);
    const outLines: string[] = [];
    let i = 0;
    while (i < rawLines.length) {
      const line = rawLines[i]!;
      const norm = line.trim();
      let runEnd = i + 1;
      if (norm.length > 0) {
        while (
          runEnd < rawLines.length &&
          rawLines[runEnd]!.trim() === norm
        ) {
          runEnd++;
        }
      }
      const repeatCount = runEnd - i;
      if (repeatCount >= 3) {
        outLines.push(`${line}  [... 相同行重复 ×${repeatCount}]`);
        collapsedLines += repeatCount - 1;
      } else {
        for (let k = i; k < runEnd; k++) {
          outLines.push(rawLines[k]!);
        }
      }
      i = runEnd;
    }
    current = outLines.join("\n");
  }

  return {
    text: current,
    collapsedLines,
    savedChars: Math.max(0, text.length - current.length),
  };
}

/**
 * 从被截断的中间区域提取最多 N 条高信号行（错误/失败/异常摘要），避免关键报错淹没在省略段中
 */
function extractMiddleSignalLines(middle: string, maxLines = 8): string[] {
  const hits: string[] = [];
  const seen = new Set<string>();
  for (const line of middle.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !SIGNAL_LINE_RE.test(trimmed)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    hits.push(trimmed.slice(0, 180));
    if (hits.length >= maxLines) break;
  }
  return hits;
}

/**
 * 大工具输出入口节流与落盘截断（Tool Output Spilling）：
 * 1. 先做 ANSI 剥离 + 连续重复行折叠（完整原文在超过阈值时依然无损落盘）；
 * 2. 超过 maxInlineChars 时，将完整原文保存到 `.forkagent/tool-outputs/<ts>-<tool>.log`，
 *    上下文中只保留头尾摘要 + 中段错误关键行 + 落盘文件路径，模型需要时可用 read 按行号精准查阅。
 */
export function spillLargeToolOutput(
  text: string,
  options: {
    spillDir: string;
    toolName: string;
    maxInlineChars?: number;
    stripAnsi?: boolean;
    dedupeRepeatedLines?: boolean;
  },
): { output: string; spilledPath?: string; savedChars?: number } {
  const maxChars = options.maxInlineChars ?? 12_000;
  const compressed = compressToolOutputNoise(text, {
    stripAnsi: options.stripAnsi ?? true,
    dedupeRepeatedLines: options.dedupeRepeatedLines ?? true,
  });
  const cleanText = compressed.text;

  // 原始文本本身未超限时：直接返回噪声节流后的干净文本，无需落盘
  if (text.length <= maxChars) {
    return {
      output: cleanText,
      ...(compressed.savedChars > 0 ? { savedChars: compressed.savedChars } : {}),
    };
  }

  // 原始文本超过阈值：无损落盘完整原文，确保随时可按路径回查
  let spilledPath: string | undefined;
  try {
    mkdirSync(options.spillDir, { recursive: true });
    const stamp = Date.now().toString(36);
    const safeTool = options.toolName.replace(/[^a-zA-Z0-9_-]/g, "");
    spilledPath = join(options.spillDir, `${stamp}-${safeTool}.log`);
    writeFileSync(spilledPath, text, "utf-8");
  } catch {
    spilledPath = undefined;
  }

  // 噪声压缩后已落入安全内联长度：直接返回高信噪比压缩稿 + 落盘路径提示
  if (cleanText.length <= maxChars) {
    const spillNote = spilledPath
      ? `\n\n[入口噪声已折叠 ${compressed.collapsedLines} 行重复内容 | 完整原文已落盘: ${spilledPath}]`
      : "";
    const finalOutput = `${cleanText}${spillNote}`;
    return {
      output: finalOutput,
      spilledPath,
      savedChars: Math.max(0, text.length - finalOutput.length),
    };
  }

  const headSize = Math.floor(maxChars * 0.6);
  const tailSize = maxChars - headSize;
  const head = cleanText.slice(0, headSize);
  const middle = cleanText.slice(headSize, cleanText.length - tailSize);
  const tail = cleanText.slice(-tailSize);
  const omitted = cleanText.length - maxChars;
  const signalLines = extractMiddleSignalLines(middle);
  const signalBlock =
    signalLines.length > 0
      ? `\n[中段关键信号摘要 (${signalLines.length} 条)]\n${signalLines.map((l) => `  ! ${l}`).join("\n")}\n`
      : "";
  const spillHint = spilledPath
    ? `完整输出已落盘: ${spilledPath}（如需中间细节请用 read 分段查看）`
    : "已截断以保护上下文窗口";

  const finalOutput = `${head}\n\n... [已省略 ${omitted} 字符 | ${spillHint}] ...${signalBlock}\n${tail}`;
  return {
    output: finalOutput,
    spilledPath,
    savedChars: Math.max(0, text.length - finalOutput.length),
  };
}
