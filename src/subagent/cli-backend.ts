import { runExecProcess } from "../tools/shell-exec.ts";
import {
  expandEnvMap,
  type SubagentProfile,
} from "./types.ts";

export interface CliSubagentOptions {
  profile: SubagentProfile;
  prompt: string;
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** 可选：透传给嵌套子进程的日志作用域（如 subagent:claude:r1） */
  logScope?: string;
}

export interface CliSubagentOutput {
  ok: boolean;
  output: string;
  error?: string;
  exitCode: number;
}

const MAX_OUTPUT_CHARS = 16_000;

/**
 * 检查外部 CLI 可执行文件是否可用（支持绝对路径或 PATH 查找）
 */
export function isCliCommandAvailable(command?: string): boolean {
  if (!command || !command.trim()) return false;
  if (command.includes("/") || command.includes("\\")) {
    return Bun.file(command).size >= 0 && Boolean(Bun.which(command));
  }
  return Boolean(Bun.which(command));
}

/**
 * 从 JSON 输出中提取常见外部 CLI Agent（如 Claude Code --output-format json）的正文文本
 */
export function extractJsonCliOutput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const candidates = [trimmed];
  // 兼容 JSONL（如某些 CLI 先输出进度事件、最后一行才是最终 result 对象）
  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().startsWith("{"));
  if (lines.length > 1) {
    candidates.push(lines[lines.length - 1]!);
  }

  for (const text of candidates) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      for (const key of ["result", "content", "message", "text", "output", "response"]) {
        const val = parsed[key];
        if (typeof val === "string" && val.trim()) {
          return val.trim();
        }
      }
      return JSON.stringify(parsed, null, 2);
    } catch {
      // 尝试下一个候选
    }
  }
  return trimmed;
}

function truncateTail(text: string, maxChars = MAX_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `[...已省略前 ${omitted} 字符...]\n${text.slice(-maxChars)}`;
}

/**
 * 执行外部 CLI Agent 子进程（安全数组传参，零 shell 拼接注入）
 */
export async function runCliSubagent(
  options: CliSubagentOptions,
): Promise<CliSubagentOutput> {
  const { profile, prompt, cwd, timeoutMs, signal } = options;
  const command = profile.command?.trim();
  if (!command) {
    return {
      ok: false,
      output: "",
      error: `CLI 子代理 "${profile.name}" 缺少 command 配置`,
      exitCode: -1,
    };
  }

  if (!isCliCommandAvailable(command)) {
    return {
      ok: false,
      output: "",
      error: `外部 CLI "${command}" 未安装在 PATH 中，无法调用子代理 "${profile.name}"`,
      exitCode: -1,
    };
  }

  if (signal?.aborted) {
    return {
      ok: false,
      output: "",
      error: `CLI 子代理 "${profile.name}" 已被用户中止`,
      exitCode: -1,
    };
  }

  const rawArgs = profile.args ?? [];
  const hasPromptPlaceholder = rawArgs.some(
    (a) => a.includes("{{task}}") || a.includes("{{prompt}}"),
  );
  const inputMode =
    profile.inputMode ?? (hasPromptPlaceholder ? "arg" : "stdin");

  // 使用 replacer 回调防止 prompt/cwd 中的 $& / $$ 被 String.replace 误解析
  const resolvedArgs = rawArgs.map((arg) =>
    arg
      .replace(/\{\{task\}\}/g, () => prompt)
      .replace(/\{\{prompt\}\}/g, () => prompt)
      .replace(/\{\{cwd\}\}/g, () => cwd),
  );

  const env: Record<string, string | undefined> = {
    ...process.env,
    ...(options.logScope ? { FORKAGENT_LOG_SCOPE: options.logScope } : {}),
    ...expandEnvMap(profile.env),
  };

  const execRes = await runExecProcess(command, resolvedArgs, {
    cwd,
    env,
    timeoutMs,
    signal,
    ...(inputMode === "stdin" ? { stdinText: prompt } : {}),
  });

  if (execRes.timedOut) {
    return {
      ok: false,
      output: truncateTail(execRes.stdout.trim()),
      error: `CLI 子代理 "${profile.name}" 执行超时 (${timeoutMs}ms)`,
      exitCode: execRes.exitCode,
    };
  }

  if (execRes.aborted) {
    return {
      ok: false,
      output: truncateTail(execRes.stdout.trim()),
      error: `CLI 子代理 "${profile.name}" 已被用户中止`,
      exitCode: execRes.exitCode,
    };
  }

  const rawOut = execRes.stdout.trim();
  const parsedOut =
    profile.outputMode === "json" ? extractJsonCliOutput(rawOut) : rawOut;

  if (execRes.exitCode !== 0) {
    const errDetail =
      execRes.stderr.trim() || parsedOut || `exit_code=${execRes.exitCode}`;
    return {
      ok: false,
      output: truncateTail(parsedOut),
      error: `CLI 子代理 "${profile.name}" 返回非零退出码 (${execRes.exitCode}): ${truncateTail(errDetail, 1200)}`,
      exitCode: execRes.exitCode,
    };
  }

  return {
    ok: true,
    output: truncateTail(parsedOut || execRes.stderr.trim() || "(无输出)"),
    exitCode: execRes.exitCode,
  };
}
