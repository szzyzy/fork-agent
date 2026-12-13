import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 大工具输出自动落盘截断（Tool Output Spilling）：
 * 超过 maxInlineChars 时，将完整原文保存到 `.forkagent/tool-outputs/<ts>-<tool>.log`，
 * 上下文中只保留头尾摘要 + 落盘文件路径，模型需要时可用 read 按行号精准查阅。
 */
export function spillLargeToolOutput(
  text: string,
  options: {
    spillDir: string;
    toolName: string;
    maxInlineChars?: number;
  },
): { output: string; spilledPath?: string } {
  const maxChars = options.maxInlineChars ?? 12_000;
  if (text.length <= maxChars) {
    return { output: text };
  }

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

  const headSize = Math.floor(maxChars * 0.65);
  const tailSize = maxChars - headSize;
  const omitted = text.length - maxChars;
  const spillHint = spilledPath
    ? `完整输出已落盘: ${spilledPath}（如需中间细节请用 read 分段查看）`
    : "已截断以保护上下文窗口";

  return {
    output: `${text.slice(0, headSize)}\n\n... [已省略 ${omitted} 字符 | ${spillHint}] ...\n\n${text.slice(-tailSize)}`,
    spilledPath,
  };
}
