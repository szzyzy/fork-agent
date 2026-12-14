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

/**
 * 当 edit 的 oldText 未命中时，按空白归一 + 词元重合度定位文件中最接近的代码片段（带行号），
 * 省去模型额外 1~2 轮盲目重读。
 */
export function findNearestEditHint(content: string, oldText: string): string {
  const anchor = oldText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length >= 4);
  if (!anchor) return "";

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
    for (const tok of anchorTokens) {
      if (lineTokens.has(tok)) overlap++;
    }
    const union = anchorTokens.size + lineTokens.size - overlap;
    const score = union > 0 ? overlap / union : 0;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  if (bestIdx === -1 || bestScore < 0.35) return "";

  const start = Math.max(0, bestIdx - 2);
  const end = Math.min(lines.length - 1, bestIdx + 4);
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
