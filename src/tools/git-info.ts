import { join } from "node:path";
import { spillLargeToolOutput } from "./output-spill.ts";
import type { Tool } from "./types.ts";

export type GitInfoAction =
  | "status"
  | "diff"
  | "log"
  | "show"
  | "blame"
  | "branch";

function sanitizeArg(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-")) return undefined;
  return trimmed;
}

const ACTION_ARG_BUILDERS: Record<
  GitInfoAction,
  (args: Record<string, unknown>) => string[] | { error: string }
> = {
  status: () => ["status", "--short", "--branch"],
  branch: () => ["branch", "-vv", "--no-color"],
  log: (args) => {
    const limit = Math.min(50, Math.max(1, Number(args.limit) || 15));
    const cmd = ["log", `-n${limit}`, "--oneline", "--decorate", "--no-color"];
    const ref = sanitizeArg(args.ref);
    if (ref) cmd.push(ref);
    const path = sanitizeArg(args.path);
    if (path) cmd.push("--", path);
    return cmd;
  },
  diff: (args) => {
    const cmd = ["diff", "--no-color"];
    if (args.staged === true) cmd.push("--staged");
    if (args.stat === true) cmd.push("--stat");
    const ref = sanitizeArg(args.ref);
    if (ref) cmd.push(ref);
    const path = sanitizeArg(args.path);
    if (path) cmd.push("--", path);
    return cmd;
  },
  show: (args) => {
    const ref = sanitizeArg(args.ref) ?? "HEAD";
    const cmd = ["show", "--no-color"];
    if (args.stat === true) cmd.push("--stat");
    cmd.push(ref);
    const path = sanitizeArg(args.path);
    if (path) cmd.push("--", path);
    return cmd;
  },
  blame: (args) => {
    const path = sanitizeArg(args.path);
    if (!path) {
      return { error: "Error: action=blame 必须提供合法的 path 参数" };
    }
    const startLine = Math.max(1, Number(args.startLine) || 1);
    const endLine = Math.max(startLine, Number(args.endLine) || startLine + 80);
    return ["blame", "-L", `${startLine},${endLine}`, "--no-color", "--", path];
  },
};

/**
 * 零依赖只读 Git 洞察工具（readOnly: true）：
 * 允许快车道、/mode plan、/grill-me 与只读子代理安全并发查询仓库状态、Diff、提交历史与逐行归属，
 * 全程参数数组直传 git（无 shell 注入风险）并自动落盘防爆窗。
 */
export function createGitInfoTool(): Tool {
  return {
    readOnly: true,
    definition: {
      name: "git_info",
      description:
        "只读查询 Git 仓库信息（status / diff / log / show / blame / branch）。在只读/Plan 模式及快车道下天然放行，无需调用 bash。",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["status", "diff", "log", "show", "blame", "branch"],
            description: "只读 Git 查询动作",
          },
          path: {
            type: "string",
            description: "可选：限定文件或目录路径（blame 时必填）",
          },
          ref: {
            type: "string",
            description: "可选：分支名、Tag 或 Commit 范围（如 HEAD~3..HEAD）",
          },
          staged: {
            type: "boolean",
            description: "可选（diff）：是否查看已暂存变更（--staged）",
          },
          stat: {
            type: "boolean",
            description: "可选（diff/show）：仅查看变更文件统计（--stat）",
          },
          limit: {
            type: "integer",
            description: "可选（log）：返回最近提交条数（1~50，默认 15）",
          },
          startLine: {
            type: "integer",
            description: "可选（blame）：起始行号（默认 1）",
          },
          endLine: {
            type: "integer",
            description: "可选（blame）：结束行号（默认 startLine+80）",
          },
        },
        required: ["action"],
      },
    },
    async execute(args, ctx) {
      const actionRaw = String(args.action ?? "").trim().toLowerCase() as GitInfoAction;
      const builder = ACTION_ARG_BUILDERS[actionRaw];
      if (!builder) {
        return {
          output: `Error: 不支持的 git_info action "${actionRaw}"，仅允许: status | diff | log | show | blame | branch`,
          isError: true,
        };
      }

      const built = builder(args);
      if (!Array.isArray(built)) {
        return { output: built.error, isError: true };
      }

      try {
        const proc = Bun.spawn(["git", ...built], {
          cwd: ctx.cwd,
          stdout: "pipe",
          stderr: "pipe",
        });
        const onAbort = () => {
          try {
            proc.kill();
          } catch {
            // ignore
          }
        };
        ctx.signal?.addEventListener("abort", onAbort, { once: true });
        try {
          const [stdout, stderr, exitCode] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ]);
          const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
          if (exitCode !== 0) {
            return {
              output: `Error: git ${built[0]} 执行失败 (exit=${exitCode}): ${combined || "非 Git 仓库或参数无效"}`,
              isError: true,
            };
          }
          const body = combined || `(git ${actionRaw} 无输出)`;
          const { output } = spillLargeToolOutput(body, {
            spillDir: join(ctx.cwd, ".forkagent", "tool-outputs"),
            toolName: `git_${actionRaw}`,
          });
          return { output };
        } finally {
          ctx.signal?.removeEventListener("abort", onAbort);
        }
      } catch (err) {
        return {
          output: `Error: 调用 git 失败: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
    },
  };
}
