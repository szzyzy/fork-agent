import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { runQuickSyntaxCheck } from "./diagnostics.ts";
import { resolveToolPath, type Tool } from "./types.ts";

const MAX_BATCH_WRITE_FILES = 10;

interface BatchWriteItem {
  path: string;
  content: string;
}

/**
 * 零依赖批量写文件工具（写操作，非只读）：
 * 一次工具调用顺序原子创建/覆盖最多 10 个独立文件，显著减少大项目骨架搭建时的 LLM 步数与重复输入 Token。
 */
export function createBatchWriteTool(): Tool {
  return {
    definition: {
      name: "batch_write",
      description:
        "一次批量创建或覆盖多个独立文件（最多 10 个，自动创建父目录并附轻量语法预检）。适合新建多文件骨架/组件/测试集，比逐个调用 write 节省 5~8 倍步数与 Token。",
      parameters: {
        type: "object",
        properties: {
          files: {
            type: "array",
            description: "待写入文件列表，最多 10 项；每项包含 path 与 content",
            items: {
              type: "object",
              properties: {
                path: { type: "string", description: "相对工作区或绝对文件路径" },
                content: { type: "string", description: "文件完整内容" },
              },
              required: ["path", "content"],
            },
          },
        },
        required: ["files"],
      },
    },
    async execute(args, ctx) {
      const rawFiles = Array.isArray(args.files) ? (args.files as unknown[]) : [];
      if (rawFiles.length === 0) {
        return {
          output: "Error: files 参数不能为空数组（每项需包含 path 与 content）。",
          isError: true,
        };
      }

      const items: BatchWriteItem[] = [];
      for (let i = 0; i < Math.min(rawFiles.length, MAX_BATCH_WRITE_FILES); i++) {
        const entry = rawFiles[i];
        if (!entry || typeof entry !== "object") {
          return { output: `Error: 第 ${i + 1} 项不是合法对象。`, isError: true };
        }
        const obj = entry as Record<string, unknown>;
        const path = typeof obj.path === "string" ? obj.path.trim() : "";
        const content = typeof obj.content === "string" ? obj.content : null;
        if (!path || content === null) {
          return {
            output: `Error: 第 ${i + 1} 项缺少字符串类型的 path 或 content。`,
            isError: true,
          };
        }
        items.push({ path, content });
      }

      // 预校验全部路径（防止前几个写入后第 N 个越权报错导致半写入）
      const resolvedItems: Array<{ rawPath: string; absPath: string; content: string }> = [];
      for (const item of items) {
        try {
          resolvedItems.push({
            rawPath: item.path,
            absPath: resolveToolPath(ctx.cwd, item.path),
            content: item.content,
          });
        } catch (err) {
          return {
            output: `Error: 路径 "${item.path}" 校验失败: ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
          };
        }
      }

      const lines: string[] = [];
      for (const item of resolvedItems) {
        const existed = existsSync(item.absPath);
        await mkdir(dirname(item.absPath), { recursive: true });
        await Bun.write(item.absPath, item.content);
        const lineCount = item.content.split("\n").length;
        const diag = runQuickSyntaxCheck(item.absPath, item.content);
        const action = existed ? "更新" : "新建";
        lines.push(`- [${action}] ${item.rawPath}（${lineCount} 行）${diag ? `\n  ${diag}` : ""}`);
      }

      const truncatedNote =
        rawFiles.length > MAX_BATCH_WRITE_FILES
          ? `\n[提示] 单次最多写入 ${MAX_BATCH_WRITE_FILES} 个文件，已忽略超出部分（剩余 ${rawFiles.length - MAX_BATCH_WRITE_FILES} 项请分批写入）。`
          : "";

      return {
        output: `已批量写入 ${resolvedItems.length} 个文件:\n${lines.join("\n")}${truncatedNote}`,
      };
    },
  };
}
