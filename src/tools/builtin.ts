import { mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getProjectDataDir } from "../paths.ts";
import { spillLargeToolOutput } from "./output-spill.ts";
import {
  getActiveExecBackend,
  getActiveShellSandboxConfig,
} from "./exec-backend.ts";
import { runShellCommand } from "./shell-exec.ts";
import {
  findNearestEditHint,
  matchAndApplyEdit,
  runQuickSyntaxCheck,
  stripReadLineNumberPrefixes,
} from "./diagnostics.ts";
import {
  createCodeOutlineTool,
  createFindReferencesTool,
  createFindSymbolTool,
  invalidateCodeIndexFile,
} from "./code-index.ts";
import { createBashJobTool, startBackgroundJob } from "./bg-jobs.ts";
import { createBatchReadTool } from "./batch-read.ts";
import { createBatchWriteTool } from "./batch-write.ts";
import { createDlpManageTool } from "./dlp-tool.ts";
import { createUpdateTasksTool } from "./tasks.ts";
import { createGitInfoTool } from "./git-info.ts";
import { createWebFetchTool } from "./web-fetch.ts";
import { createWebSearchTool } from "./web-search.ts";
import {
  resolveToolPath,
  ToolRegistry,
  type Tool,
} from "./types.ts";

/**
 * 1. read：带行号分页读取文件（Pi 极简 4 工具之一）
 */
export const readTool: Tool = {
  readOnly: true,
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
    try {
      const st = await stat(absPath);
      if (st.isDirectory()) {
        return {
          output: `Error: 目标是目录而非文件: ${absPath}（请使用 glob 查看目录文件）`,
          isError: true,
        };
      }
      if (st.size > 10_000_000) {
        return {
          output: `Error: 文件体积过大 (${(st.size / 1_000_000).toFixed(1)} MB > 10 MB 限制): ${absPath}`,
          isError: true,
        };
      }
    } catch {
      return { output: `Error: 文件不存在: ${absPath}`, isError: true };
    }

    const file = Bun.file(absPath);
    const content = await file.text();
    if (content.slice(0, 8192).includes("\x00")) {
      return {
        output: `Error: 目标文件包含 NUL 字节，疑似二进制文件，无法按纯文本读取: ${absPath}`,
        isError: true,
      };
    }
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
      spillDir: getProjectDataDir(ctx.cwd, "tool-outputs"),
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
    try {
      const existing = await stat(absPath);
      if (existing.isDirectory()) {
        return {
          output: `Error: 目标路径是目录而非文件，无法写入: ${absPath}`,
          isError: true,
        };
      }
    } catch {
      // 文件尚不存在，正常创建
    }
    await mkdir(dirname(absPath), { recursive: true });
    const bytes = await Bun.write(absPath, args.content);
    invalidateCodeIndexFile(absPath);
    const lineCount = args.content.split(/\r?\n/).length;
    const diag = runQuickSyntaxCheck(absPath, args.content);

    return {
      output: diag
        ? `已写入 ${absPath}（${lineCount} 行，${bytes} 字节）\n${diag}`
        : `已写入 ${absPath}（${lineCount} 行，${bytes} 字节）`,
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
          description: "单处替换时的原始文本（与 edits 二选一）",
        },
        newText: {
          type: "string",
          description: "单处替换后的新文本",
        },
        replaceAll: {
          type: "boolean",
          description: "是否替换全部匹配项（默认 false）",
        },
        edits: {
          type: "array",
          description: "同文件多处原子批量替换（全部校验通过才写盘）",
          items: {
            type: "object",
            properties: {
              oldText: { type: "string" },
              newText: { type: "string" },
              replaceAll: { type: "boolean" },
            },
            required: ["oldText", "newText"],
          },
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

    const editItems: Array<{
      oldText: string;
      newText: string;
      replaceAll: boolean;
    }> = [];

    if (Array.isArray(args.edits) && args.edits.length > 0) {
      for (const raw of args.edits) {
        const obj =
          typeof raw === "object" && raw !== null
            ? (raw as Record<string, unknown>)
            : {};
        if (typeof obj.oldText !== "string" || obj.oldText.length === 0) {
          return { output: "Error: edits 中存在非法的 oldText", isError: true };
        }
        if (typeof obj.newText !== "string") {
          return { output: "Error: edits 中存在非法的 newText", isError: true };
        }
        editItems.push({
          oldText: obj.oldText,
          newText: obj.newText,
          replaceAll: Boolean(obj.replaceAll),
        });
      }
    } else {
      const oldText = args.oldText;
      const newText = args.newText;
      if (typeof oldText !== "string" || oldText.length === 0) {
        return { output: "Error: 必须提供 oldText 或 edits 数组", isError: true };
      }
      if (typeof newText !== "string") {
        return { output: "Error: newText 必须是字符串", isError: true };
      }
      editItems.push({
        oldText,
        newText,
        replaceAll: Boolean(args.replaceAll),
      });
    }

    const absPath = resolveToolPath(ctx.cwd, targetPath);
    const file = Bun.file(absPath);
    if (!(await file.exists())) {
      return { output: `Error: 文件不存在: ${absPath}`, isError: true };
    }

    let content = await file.text();
    let totalReplaced = 0;

    // 原子批量校验并按序应用，任意一处失败则整文件不写入
    for (let i = 0; i < editItems.length; i++) {
      const item = editItems[i]!;
      if (item.oldText === item.newText) {
        return {
          output: `Error: 第 ${i + 1} 处修改的 oldText 与 newText 完全相同（无实质修改），已中止写入。提示：若你看到的是代理网关或 DLP 脱敏占位符（如 {{...}} / [VAULT:...]），磁盘原文可能已被自动还原且完全正确，请勿重复 edit，可用 read/bash 核对后直接进入下一步。`,
          isError: true,
        };
      }
      const matched = matchAndApplyEdit(
        content,
        item.oldText,
        item.newText,
        item.replaceAll,
      );
      if (!matched.ok) {
        if (matched.reason === "ambiguous") {
          const lineHint =
            matched.hitLines.length > 0
              ? `（位于行号: ${matched.hitLines.map((n) => `L${n}`).join(", ")}）`
              : "";
          return {
            output: `Error: 第 ${i + 1} 处 oldText 在 ${absPath} 中出现了 ${matched.occurrences} 次${lineHint}，无法唯一确定位置。请包含更多上下文行，或传 replaceAll: true。`,
            isError: true,
          };
        }
        const strippedForHint = stripReadLineNumberPrefixes(item.oldText).stripped;
        const hint = findNearestEditHint(content, strippedForHint);
        return {
          output: `Error: 第 ${i + 1} 处修改在 ${absPath} 中未找到匹配的 oldText，已中止写入，请确认原文与缩进。${hint}`,
          isError: true,
        };
      }
      content = matched.nextContent;
      totalReplaced += matched.replacedCount;
    }

    await Bun.write(absPath, content);
    invalidateCodeIndexFile(absPath);
    const diag = runQuickSyntaxCheck(absPath, content);
    return {
      output: diag
        ? `已更新 ${absPath}（共替换 ${totalReplaced} 处）\n${diag}`
        : `已更新 ${absPath}（共替换 ${totalReplaced} 处）`,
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
      "在当前工作目录下执行 bash 命令（可用于搜索文件、查看 git 状态、运行测试/构建等）。默认超时 30 秒，最大支持 600 秒；Gradle/Android/Docker 等超长构建或常驻服务可设 background: true 真后台运行并用 bash_job 查询日志。",
    parameters: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "要执行的 Shell 命令",
        },
        timeoutMs: {
          type: "integer",
          description: "超时时间（毫秒，默认 30000，最大 600000）",
        },
        background: {
          type: "boolean",
          description: "是否以真分离后台任务启动（适合 >2 分钟的冷构建或预览服务，立即返回 jobId/logFile，绝不被超时进程组误杀）",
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
    if (ctx.signal?.aborted) {
      return { output: "[已中止] 命令已被用户中断", isError: true };
    }

    if (args.background === true) {
      const rec = startBackgroundJob({ command, cwd: ctx.cwd });
      return {
        output: [
          `已启动后台任务: jobId=${rec.id} (pid=${rec.pid})`,
          `日志文件: ${rec.logFile}`,
          `提示: 使用 bash_job({ action: "status", jobId: "${rec.id}" }) 查看进度与日志尾部，或 action: "stop" 终止；无需手写 nohup &。`,
        ].join("\n"),
        isError: false,
      };
    }

    const hasExplicitTimeout =
      typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs);
    const timeoutMs = Math.min(
      600_000,
      Math.max(1_000, hasExplicitTimeout ? Number(args.timeoutMs) : 60_000),
    );
    // 活性看门狗：只要持续有输出就自动续期不中断，仅连续静默超过 idleTimeoutMs 或达到安全硬顶才终止
    const idleTimeoutMs = timeoutMs;
    const maxTimeoutMs = hasExplicitTimeout
      ? Math.max(timeoutMs, 600_000)
      : 600_000;
    const onProgress = ctx.onProgress
      ? (info: { elapsedMs: number; idleMs: number; lastLine?: string }) => {
          ctx.onProgress?.({
            type: "tool_progress",
            toolName: "bash",
            ...info,
          });
        }
      : undefined;

    const activeBackend = getActiveExecBackend();
    const sandboxCfg = getActiveShellSandboxConfig();
    const execRes =
      activeBackend.name === "local"
        ? await runShellCommand(command, {
            cwd: ctx.cwd,
            timeoutMs,
            idleTimeoutMs,
            maxTimeoutMs,
            onProgress,
            signal: ctx.signal,
          })
        : await activeBackend.spawn(command, {
            cwd: ctx.cwd,
            timeoutMs,
            idleTimeoutMs,
            maxTimeoutMs,
            onProgress,
            signal: ctx.signal,
            network: sandboxCfg.network,
            allowedDomains: sandboxCfg.allowedDomains,
          });

    const parts: string[] = [];
    if (execRes.stdout.trimEnd()) parts.push(execRes.stdout.trimEnd());
    if (execRes.stderr.trimEnd()) parts.push(`[stderr]\n${execRes.stderr.trimEnd()}`);
    if (execRes.truncated) {
      parts.push("[输出上限] 原始流超过 2MB 已安全截断");
    }

    if (execRes.idleTimedOut) {
      parts.push(`[静默停滞超时] 连续 ${idleTimeoutMs}ms 无任何新输出（疑似卡死/等待交互输入），已安全终止`);
    } else if (execRes.timedOut) {
      parts.push(`[超时] 命令达到安全硬顶 ${maxTimeoutMs}ms 已被终止`);
    } else if (execRes.aborted) {
      parts.push("[已中止] 命令已被用户中断");
    }

    const body = parts.length > 0 ? parts.join("\n\n") : "(无输出)";
    const { output: resultText } = spillLargeToolOutput(
      `exit_code=${execRes.exitCode}\n${body}`,
      {
        spillDir: getProjectDataDir(ctx.cwd, "tool-outputs"),
        toolName: "bash",
      },
    );

    return {
      output: resultText,
      isError: execRes.timedOut || execRes.aborted || execRes.exitCode !== 0,
    };
  },
};

const IGNORED_SCAN_SEGMENTS = new Set([
  ".git",
  "node_modules",
  ".forkagent",
  "dist",
  ".next",
]);

function shouldSkipRelPath(relPath: string): boolean {
  const parts = relPath.split(/[\\/]/);
  return parts.some((p) => IGNORED_SCAN_SEGMENTS.has(p));
}

/**
 * 5. glob：零依赖快速文件路径检索（自动跳过 .git / node_modules）
 */
export const globTool: Tool = {
  readOnly: true,
  definition: {
    name: "glob",
    description: "按 glob 模式快速查找文件（如 src/**/*.ts），自动跳过 .git 和 node_modules。",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "glob 匹配模式（如 **/*.ts）" },
        path: { type: "string", description: "可选起始子目录（默认 cwd）" },
        maxResults: { type: "integer", description: "最多返回条数（默认 100）" },
      },
      required: ["pattern"],
    },
  },
  async execute(args, ctx) {
    const pattern = String(args.pattern ?? "").trim();
    if (!pattern) return { output: "Error: 缺少 pattern 参数", isError: true };

    const baseDir = args.path ? resolveToolPath(ctx.cwd, String(args.path)) : ctx.cwd;
    const maxResults = Math.min(500, Math.max(1, Number(args.maxResults) || 100));
    const glob = new Bun.Glob(pattern);
    const matches: string[] = [];

    try {
      for await (const rawRel of glob.scan({ cwd: baseDir, onlyFiles: true })) {
        if (ctx.signal?.aborted) break;
        const rel = rawRel.replace(/\\/g, "/");
        if (shouldSkipRelPath(rel)) continue;
        matches.push(rel);
        if (matches.length >= maxResults) break;
      }
    } catch (err) {
      return {
        output: `Error: glob 扫描失败: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }

    matches.sort();
    if (matches.length === 0) {
      return { output: `未找到匹配 "${pattern}" 的文件。` };
    }
    const suffix =
      matches.length >= maxResults ? `\n...（已达上限 ${maxResults} 条）` : "";
    return { output: `${matches.join("\n")}${suffix}` };
  },
};

/**
 * 6. grep：零依赖快速内容搜索（支持纯文本或正则，自动跳过二进制与锁文件）
 */
export const grepTool: Tool = {
  readOnly: true,
  definition: {
    name: "grep",
    description: "在项目文件中快速搜索文本或正则，返回 file:line: content（只读、可并发）。",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "搜索关键词或正则表达式" },
        path: { type: "string", description: "可选搜索目录（默认 cwd）" },
        glob: { type: "string", description: "可选文件过滤模式（默认 **/*）" },
        regex: { type: "boolean", description: "是否按正则表达式匹配（默认 false）" },
        caseSensitive: { type: "boolean", description: "是否区分大小写（默认 true）" },
        contextLines: {
          type: "integer",
          description: "可选：附带匹配行上下各 N 行上下文（0~5，默认 0），减少二次 read 往返",
        },
        maxResults: { type: "integer", description: "最多返回匹配行数（默认 60）" },
      },
      required: ["pattern"],
    },
  },
  async execute(args, ctx) {
    const pattern = String(args.pattern ?? "");
    if (!pattern) return { output: "Error: 缺少 pattern 参数", isError: true };

    const baseDir = args.path ? resolveToolPath(ctx.cwd, String(args.path)) : ctx.cwd;
    const fileGlob = String(args.glob ?? "**/*").trim() || "**/*";
    const useRegex = Boolean(args.regex);
    const caseSensitive = args.caseSensitive !== false;
    const contextLines = Math.min(5, Math.max(0, Math.floor(Number(args.contextLines) || 0)));
    const maxResults = Math.min(200, Math.max(1, Number(args.maxResults) || 60));

    let matcher: (line: string) => boolean;
    let quickFileMatch: (text: string) => boolean;
    if (useRegex) {
      try {
        const re = new RegExp(pattern, caseSensitive ? "" : "i");
        matcher = (line) => re.test(line);
        quickFileMatch = (text) => re.test(text);
      } catch (err) {
        return {
          output: `Error: 非法正则表达式: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
    } else {
      const needle = caseSensitive ? pattern : pattern.toLowerCase();
      matcher = (line) =>
        (caseSensitive ? line : line.toLowerCase()).includes(needle);
      quickFileMatch = (text) =>
        (caseSensitive ? text : text.toLowerCase()).includes(needle);
    }

    let matchCount = 0;
    const hits: string[] = [];

    // 兼容 path 直接指向单个文件（避免传给 Bun.Glob.scan 报 ENOTDIR）
    let targetIsFile = false;
    try {
      const st = await stat(baseDir);
      targetIsFile = st.isFile();
    } catch {
      return { output: `Error: 路径不存在: ${baseDir}`, isError: true };
    }

    const formatLine = (displayPath: string, idx: number, raw: string, isMatch: boolean) => {
      const clipped = raw.length > 220 ? `${raw.slice(0, 220)}…` : raw;
      const sep = isMatch ? ":" : "-";
      return `${displayPath}${sep}${idx + 1}${sep} ${clipped}`;
    };

    const searchOneFile = async (
      abs: string,
      displayPath: string,
      budget: number,
    ): Promise<{ matched: number; lines: string[] }> => {
      if (budget <= 0) return { matched: 0, lines: [] };
      const file = Bun.file(abs);
      if (file.size > 1_500_000) return { matched: 0, lines: [] };
      let text: string;
      try {
        text = await file.text();
      } catch {
        return { matched: 0, lines: [] };
      }
      if (text.slice(0, 8192).includes("\x00")) return { matched: 0, lines: [] };
      // 整文件快速预筛：未命中时跳过 split(/\r?\n/) 大数组分配
      if (!quickFileMatch(text)) return { matched: 0, lines: [] };

      const lines = text.split(/\r?\n/);
      const matchedIndices: number[] = [];
      for (let i = 0; i < lines.length; i++) {
        if (matcher(lines[i]!)) {
          matchedIndices.push(i);
          if (matchedIndices.length >= budget) break;
        }
      }
      if (matchedIndices.length === 0) return { matched: 0, lines: [] };

      const outLines: string[] = [];
      if (contextLines === 0) {
        for (const idx of matchedIndices) {
          outLines.push(formatLine(displayPath, idx, lines[idx]!, true));
        }
        return { matched: matchedIndices.length, lines: outLines };
      }
      // 带上下文行模式：自动合并相邻/重叠区间，命中行用 `:`、上下文行用 `-` 区分
      const matchSet = new Set(matchedIndices);
      const ranges: Array<[number, number]> = [];
      for (const idx of matchedIndices) {
        const start = Math.max(0, idx - contextLines);
        const end = Math.min(lines.length - 1, idx + contextLines);
        const prev = ranges[ranges.length - 1];
        if (prev && start <= prev[1] + 1) {
          prev[1] = Math.max(prev[1], end);
        } else {
          ranges.push([start, end]);
        }
      }
      for (let r = 0; r < ranges.length; r++) {
        const [start, end] = ranges[r]!;
        if (r > 0) outLines.push("--");
        for (let k = start; k <= end; k++) {
          outLines.push(formatLine(displayPath, k, lines[k]!, matchSet.has(k)));
        }
      }
      return { matched: matchedIndices.length, lines: outLines };
    };

    if (targetIsFile) {
      const res = await searchOneFile(baseDir, String(args.path ?? baseDir), maxResults);
      matchCount += res.matched;
      hits.push(...res.lines);
    } else {
      const glob = new Bun.Glob(fileGlob);
      const BATCH_SIZE = 8;
      let batch: Array<{ abs: string; rel: string }> = [];

      const flushBatch = async () => {
        if (batch.length === 0 || matchCount >= maxResults) {
          batch = [];
          return;
        }
        const remaining = maxResults - matchCount;
        const settled = await Promise.all(
          batch.map((item) => searchOneFile(item.abs, item.rel, remaining)),
        );
        batch = [];
        for (const res of settled) {
          if (res.matched === 0) continue;
          if (contextLines > 0 && hits.length > 0) hits.push("--");
          hits.push(...res.lines);
          matchCount += res.matched;
          if (matchCount >= maxResults) break;
        }
      };

      for await (const rawRel of glob.scan({ cwd: baseDir, onlyFiles: true })) {
        if (ctx.signal?.aborted) break;
        const rel = rawRel.replace(/\\/g, "/");
        if (shouldSkipRelPath(rel)) continue;
        if (
          /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|wasm|sqlite|db|lock)$/i.test(rel)
        ) {
          continue;
        }
        batch.push({ abs: join(baseDir, rel), rel });
        if (batch.length >= BATCH_SIZE) {
          await flushBatch();
          if (matchCount >= maxResults) break;
        }
      }
      await flushBatch();
    }

    if (matchCount === 0) {
      return { output: `未找到包含 "${pattern}" 的匹配项。` };
    }
    const suffix =
      matchCount >= maxResults ? `\n...（已达上限 ${maxResults} 条）` : "";
    const { output } = spillLargeToolOutput(`${hits.join("\n")}${suffix}`, {
      spillDir: getProjectDataDir(ctx.cwd, "tool-outputs"),
      toolName: "grep",
    });
    return { output };
  },
};

/**
 * 创建内置默认工具集（read / batch_read / write / edit / bash / grep / glob / git_info / code_outline / find_symbol / find_references / web_fetch / web_search）
 */
export function createBuiltinRegistry(): ToolRegistry {
  return new ToolRegistry()
    .register(readTool)
    .register(createBatchReadTool())
    .register(writeTool)
    .register(createBatchWriteTool())
    .register(editTool)
    .register(bashTool)
    .register(createBashJobTool())
    .register(grepTool)
    .register(globTool)
    .register(createGitInfoTool())
    .register(createCodeOutlineTool())
    .register(createFindSymbolTool())
    .register(createFindReferencesTool())
    .register(createWebFetchTool())
    .register(createWebSearchTool())
    .register(createDlpManageTool())
    .register(createUpdateTasksTool());
}
