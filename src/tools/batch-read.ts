import { statSync } from "node:fs";
import { getProjectDataDir } from "../paths.ts";
import { spillLargeToolOutput } from "./output-spill.ts";
import { resolveToolPath, type Tool } from "./types.ts";

const MAX_BATCH_FILES = 10;
const MAX_SINGLE_FILE_BYTES = 10_000_000;

/**
 * 零依赖并发批量读文件工具（readOnly: true）：
 * 一次工具调用并发读取最多 10 个文件或行段，显著减少调研阶段的 LLM 往返轮次。
 */
export function createBatchReadTool(): Tool {
  return {
    readOnly: true,
    definition: {
      name: "batch_read",
      description:
        "单次并发读取多个本地文件或指定行段（最多 10 个文件），返回带 1-based 行号的合并视图，适合多文件快速调研。",
      parameters: {
        type: "object",
        properties: {
          files: {
            type: "array",
            description: "待读取文件列表（1~10 项）",
            items: {
              type: "object",
              properties: {
                path: { type: "string", description: "文件路径" },
                offset: { type: "integer", description: "起始行号（默认 1）" },
                limit: { type: "integer", description: "最多读取行数（默认 120）" },
              },
              required: ["path"],
            },
          },
        },
        required: ["files"],
      },
    },
    async execute(args, ctx) {
      const rawFiles = Array.isArray(args.files) ? args.files : [];
      if (rawFiles.length === 0) {
        return { output: "Error: files 必须是非空数组", isError: true };
      }

      const items = rawFiles.slice(0, MAX_BATCH_FILES);
      const sections = await Promise.all(
        items.map(async (raw) => {
          const obj =
            typeof raw === "object" && raw !== null
              ? (raw as Record<string, unknown>)
              : {};
          const targetPath = String(obj.path ?? "").trim();
          if (!targetPath) {
            return "## [无效条目] 缺少 path 参数";
          }
          const absPath = resolveToolPath(ctx.cwd, targetPath);
          try {
            const st = statSync(absPath);
            if (st.isDirectory()) {
              return `## [${absPath}]\nError: 目标是目录而非文件`;
            }
            if (st.size > MAX_SINGLE_FILE_BYTES) {
              return `## [${absPath}]\nError: 文件体积过大 (${(st.size / 1_000_000).toFixed(1)} MB > 10 MB 限制)`;
            }
          } catch {
            return `## [${absPath}]\nError: 文件不存在`;
          }
          try {
            const content = await Bun.file(absPath).text();
            if (content.slice(0, 8192).includes("\x00")) {
              return `## [${absPath}]\nError: 目标文件包含 NUL 字节，疑似二进制文件，已跳过纯文本读取`;
            }
            const lines = content.split(/\r?\n/);
            const offset = Math.max(1, Number(obj.offset) || 1);
            const limit = Math.max(1, Number(obj.limit) || 120);
            const startIdx = offset - 1;
            const slice = lines.slice(startIdx, startIdx + limit);
            const endLine = Math.min(lines.length, startIdx + slice.length);
            const numbered = slice
              .map((line, i) => `${offset + i}: ${line}`)
              .join("\n");
            return `## [${absPath}] 第 ${offset}-${endLine} 行（共 ${lines.length} 行）\n${numbered}`;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return `## [${absPath}]\nError: 读取失败 (${msg})`;
          }
        }),
      );

      const truncatedNote =
        rawFiles.length > MAX_BATCH_FILES
          ? `\n\n[提示] 单次最多读取 ${MAX_BATCH_FILES} 个文件，已截断剩余 ${rawFiles.length - MAX_BATCH_FILES} 项。`
          : "";
      const { output } = spillLargeToolOutput(
        `${sections.join("\n\n")}${truncatedNote}`,
        {
          spillDir: getProjectDataDir(ctx.cwd, "tool-outputs"),
          toolName: "batch_read",
        },
      );
      return { output };
    },
  };
}
