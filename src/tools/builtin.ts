import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { spillLargeToolOutput } from "../agent/context.ts";
import {
  resolveToolPath,
  ToolRegistry,
  type Tool,
} from "./types.ts";

/**
 * 1. read：带行号分页读取文件（Pi 极简 4 工具之一）
 */
export const readTool: Tool = {
  definition: {
    name: "read",
    description:
      "读取本地文本文件内容，输出带 1-based 行号。大文件可通过 offset 和 limit 分段读取。",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "文件路径（相对当前工作目录或绝对路径）",
        },
        offset: {
          type: "integer",
          description: "起始行号（从 1 开始，默认 1）",
        },
        limit: {
          type: "integer",
          description: "最多读取的行数（默认 200）",
        },
      },
      required: ["path"],
    },
  },
  async execute(args, ctx) {
    const targetPath = String(args.path ?? "").trim();
    if (!targetPath) {
      return { output: "Error: 缺少 path 参数", isError: true };
    }

    const absPath = resolveToolPath(ctx.cwd, targetPath);
    const file = Bun.file(absPath);
    if (!(await file.exists())) {
      return { output: `Error: 文件不存在: ${absPath}`, isError: true };
    }

    const content = await file.text();
    const lines = content.split(/\r?\n/);
    const offset = Math.max(1, Number(args.offset) || 1);
    const limit = Math.max(1, Number(args.limit) || 200);

    const startIdx = offset - 1;
    const slice = lines.slice(startIdx, startIdx + limit);
    const numbered = slice
      .map((line, i) => `${offset + i}: ${line}`)
      .join("\n");

    const endLine = Math.min(lines.length, startIdx + slice.length);
    const header = `[${absPath}] 显示第 ${offset}-${endLine} 行（共 ${lines.length} 行）`;
    const { output } = spillLargeToolOutput(`${header}\n${numbered}`, {
      spillDir: join(ctx.cwd, ".forkagent", "tool-outputs"),
      toolName: "read",
    });
    return { output };
  },
};

/**
 * 2. write：创建或覆写文件（自动创建父目录）
 */
export const writeTool: Tool = {
  definition: {
    name: "write",
    description:
      "创建新文件或覆写已有文件的全部内容（会自动创建不存在的父目录）。修改已有文件局部内容时优先用 edit。",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "目标文件路径（相对当前工作目录或绝对路径）",
        },
        content: {
          type: "string",
          description: "要写入的完整文件内容",
        },
      },
      required: ["path", "content"],
    },
  },
  async execute(args, ctx) {
    const targetPath = String(args.path ?? "").trim();
    if (!targetPath) {
      return { output: "Error: 缺少 path 参数", isError: true };
    }
    if (typeof args.content !== "string") {
      return { output: "Error: content 必须是字符串", isError: true };
    }

    const absPath = resolveToolPath(ctx.cwd, targetPath);
    await mkdir(dirname(absPath), { recursive: true });
    const bytes = await Bun.write(absPath, args.content);
    const lineCount = args.content.split(/\r?\n/).length;

    return {
      output: `已写入 ${absPath}（${lineCount} 行，${bytes} 字节）`,
    };
  },
};

/**
 * 3. edit：精准文本替换（要求唯一匹配，防止模型行号飘移改错位置）
 */
export const editTool: Tool = {
  definition: {
    name: "edit",
    description:
      "对已有文件执行精准文本替换。默认要求 oldText 在文件中唯一匹配；若存在多处匹配，请补充更多上下文行或显式设置 replaceAll: true。",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "目标文件路径",
        },
        oldText: {
          type: "string",
          description: "要被替换的原始文本（必须与文件内容完全一致，含缩进）",
        },
        newText: {
          type: "string",
          description: "替换后的新文本",
        },
        replaceAll: {
          type: "boolean",
          description: "是否替换全部匹配项（默认 false，仅允许唯一匹配）",
        },
      },
      required: ["path", "oldText", "newText"],
    },
  },
  async execute(args, ctx) {
    const targetPath = String(args.path ?? "").trim();
    const oldText = args.oldText;
    const newText = args.newText;
    const replaceAll = Boolean(args.replaceAll);

    if (!targetPath) {
      return { output: "Error: 缺少 path 参数", isError: true };
    }
    if (typeof oldText !== "string" || oldText.length === 0) {
      return { output: "Error: oldText 必须是非空字符串", isError: true };
    }
    if (typeof newText !== "string") {
      return { output: "Error: newText 必须是字符串", isError: true };
    }

    const absPath = resolveToolPath(ctx.cwd, targetPath);
    const file = Bun.file(absPath);
    if (!(await file.exists())) {
      return { output: `Error: 文件不存在: ${absPath}`, isError: true };
    }

    const content = await file.text();
    const occurrences = content.split(oldText).length - 1;

    if (occurrences === 0) {
      return {
        output: `Error: 在 ${absPath} 中未找到匹配的 oldText，请先用 read 确认原文与缩进。`,
        isError: true,
      };
    }

    if (occurrences > 1 && !replaceAll) {
      return {
        output: `Error: oldText 在 ${absPath} 中出现了 ${occurrences} 次，无法唯一确定位置。请包含更多上下文行，或传 replaceAll: true。`,
        isError: true,
      };
    }

    const updated = replaceAll
      ? content.replaceAll(oldText, newText)
      : content.replace(oldText, newText);

    await Bun.write(absPath, updated);
    const count = replaceAll ? occurrences : 1;
    return {
      output: `已更新 ${absPath}（替换 ${count} 处）`,
    };
  },
};

/**
 * 4. bash：在工作目录执行 Shell 命令，带超时控制与输出截断
 */
export const bashTool: Tool = {
  definition: {
    name: "bash",
    description:
      "在当前工作目录下执行 bash 命令（可用于搜索文件、查看 git 状态、运行测试/构建等）。默认超时 30 秒。",
    parameters: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "要执行的 Shell 命令",
        },
        timeoutMs: {
          type: "integer",
          description: "超时时间（毫秒，默认 30000，最大 120000）",
        },
      },
      required: ["command"],
    },
  },
  async execute(args, ctx) {
    const command = String(args.command ?? "").trim();
    if (!command) {
      return { output: "Error: 缺少 command 参数", isError: true };
    }

    const timeoutMs = Math.min(
      120_000,
      Math.max(1_000, Number(args.timeoutMs) || 30_000),
    );

    const proc = Bun.spawn(["bash", "-lc", command], {
      cwd: ctx.cwd,
      stdout: "pipe",
      stderr: "pipe",
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, timeoutMs);

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);

      const parts: string[] = [];
      if (stdout.trimEnd()) parts.push(stdout.trimEnd());
      if (stderr.trimEnd()) parts.push(`[stderr]\n${stderr.trimEnd()}`);

      if (timedOut) {
        parts.push(`[超时] 命令超过 ${timeoutMs}ms 已被终止`);
      }

      const body = parts.length > 0 ? parts.join("\n\n") : "(无输出)";
      const { output: resultText } = spillLargeToolOutput(
        `exit_code=${exitCode}\n${body}`,
        {
          spillDir: join(ctx.cwd, ".forkagent", "tool-outputs"),
          toolName: "bash",
        },
      );

      return {
        output: resultText,
        isError: timedOut || exitCode !== 0,
      };
    } finally {
      clearTimeout(timer);
    }
  },
};

/**
 * 创建内置默认工具集（Pi 经典 4 工具：read / write / edit / bash）
 */
export function createBuiltinRegistry(): ToolRegistry {
  return new ToolRegistry()
    .register(readTool)
    .register(writeTool)
    .register(editTool)
    .register(bashTool);
}
