import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getGlobalDataPath, getProjectDataDir } from "../paths.ts";
import { parseYaml, type YamlValue } from "../config/yaml.ts";
import type { SubagentConfigEntry } from "./types.ts";

export type SubagentStoreScope = "project" | "global";

export interface DiscoveredCliTool {
  name: string;
  command: string;
  path: string;
  description: string;
  suggestedArgs: string[];
  suggestedInputMode?: "arg" | "stdin";
  suggestedOutputMode?: "text" | "json";
}

export interface CliProbeResult {
  command: string;
  found: boolean;
  resolvedPath?: string;
  version?: string;
  helpSnippet?: string;
  error?: string;
}

/**
 * 常见外部 AI Coding CLI 候选目录（用于 /subagent scan 一键扫描本机已安装工具）
 */
const KNOWN_EXTERNAL_CLIS: Array<{
  name: string;
  command: string;
  description: string;
  suggestedArgs: string[];
  suggestedInputMode?: "arg" | "stdin";
  suggestedOutputMode?: "text" | "json";
}> = [
  {
    name: "claude",
    command: "claude",
    description: "Anthropic Claude Code CLI",
    suggestedArgs: ["-p", "{{task}}", "--output-format", "json"],
    suggestedOutputMode: "json",
  },
  {
    name: "codex",
    command: "codex",
    description: "OpenAI Codex CLI",
    suggestedArgs: ["exec", "{{task}}"],
    suggestedOutputMode: "text",
  },
  {
    name: "gemini",
    command: "gemini",
    description: "Google Gemini CLI",
    suggestedArgs: ["-p", "{{task}}"],
    suggestedOutputMode: "text",
  },
  {
    name: "opencode",
    command: "opencode",
    description: "OpenCode CLI Agent",
    suggestedArgs: ["run", "{{task}}"],
    suggestedOutputMode: "text",
  },
  {
    name: "aider",
    command: "aider",
    description: "Aider AI Pair Programmer",
    suggestedArgs: ["--message", "{{task}}", "--yes-always", "--no-auto-commits"],
    suggestedOutputMode: "text",
  },
  {
    name: "goose",
    command: "goose",
    description: "Block Goose CLI Agent",
    suggestedArgs: ["run", "--text", "{{task}}"],
    suggestedOutputMode: "text",
  },
  {
    name: "qwen",
    command: "qwen",
    description: "Qwen Code CLI",
    suggestedArgs: ["-p", "{{task}}"],
    suggestedOutputMode: "text",
  },
  {
    name: "cursor-agent",
    command: "cursor-agent",
    description: "Cursor Agent CLI",
    suggestedArgs: ["-p", "{{task}}"],
    suggestedOutputMode: "text",
  },
];

export function getSubagentStorePath(
  cwd: string,
  scope: SubagentStoreScope,
): string {
  if (scope === "global") {
    return getGlobalDataPath("subagents.yml");
  }
  return getProjectDataDir(cwd, "subagents.yml");
}

function asObj(val: YamlValue | undefined): Record<string, YamlValue> {
  return typeof val === "object" && val !== null && !Array.isArray(val)
    ? val
    : {};
}

function asStr(val: YamlValue | undefined): string | undefined {
  return typeof val === "string" && val.trim() !== "" ? val.trim() : undefined;
}

function asNum(val: YamlValue | undefined): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function asStrArray(val: YamlValue | undefined): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  return val
    .filter((x): x is string => typeof x === "string" && x.trim() !== "")
    .map((x) => x.trim());
}

function asStrRecord(
  val: YamlValue | undefined,
): Record<string, string> | undefined {
  if (typeof val !== "object" || val === null || Array.isArray(val)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * 从托管 YAML 文件加载子代理配置映射（不存在时返回空对象）
 */
export function loadSubagentStore(
  filePath: string,
): Record<string, SubagentConfigEntry> {
  if (!existsSync(filePath)) return {};
  try {
    const raw = readFileSync(filePath, "utf-8");
    const parsed = parseYaml(raw);
    const root = asObj(parsed.subagents ?? parsed);
    const result: Record<string, SubagentConfigEntry> = {};

    for (const [name, val] of Object.entries(root)) {
      const obj = asObj(val);
      const entry: SubagentConfigEntry = {};
      const desc = asStr(obj.description);
      if (desc) entry.description = desc;
      const backend = asStr(obj.backend);
      if (backend === "native" || backend === "cli") entry.backend = backend;
      if (typeof obj.disabled === "boolean") entry.disabled = obj.disabled;
      const prompt = asStr(obj.prompt);
      if (prompt) entry.promptProfile = prompt;
      const systemPrompt = asStr(obj.system_prompt);
      if (systemPrompt) entry.systemPrompt = systemPrompt;
      const model = asStr(obj.model);
      if (model) entry.model = model;
      const tools = asStrArray(obj.tools);
      if (tools) entry.tools = tools;
      const maxSteps = asNum(obj.max_steps);
      if (maxSteps !== undefined) entry.maxSteps = maxSteps;
      const command = asStr(obj.command);
      if (command) entry.command = command;
      const args = asStrArray(obj.args);
      if (args) entry.args = args;
      const inputMode = asStr(obj.input_mode);
      if (inputMode === "arg" || inputMode === "stdin") entry.inputMode = inputMode;
      const outputMode = asStr(obj.output_mode);
      if (outputMode === "text" || outputMode === "json") {
        entry.outputMode = outputMode;
      }
      const env = asStrRecord(obj.env);
      if (env) entry.env = env;
      if (typeof obj.worktree === "boolean") entry.worktree = obj.worktree;
      const timeoutMs = asNum(obj.timeout_ms);
      if (timeoutMs !== undefined) entry.timeoutMs = timeoutMs;

      if (Object.keys(entry).length > 0) {
        result[name] = entry;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function quoteYamlString(val: string): string {
  return JSON.stringify(val);
}

/**
 * 零依赖将子代理配置序列化为整洁可读的 YAML 文本
 */
export function serializeSubagentStore(
  entries: Record<string, SubagentConfigEntry>,
): string {
  const lines: string[] = [
    "# ForkAgent Subagent 托管配置（由 /subagent 或 AI 自动对接维护，也可直接手改）",
    "subagents:",
  ];

  const names = Object.keys(entries).sort();
  if (names.length === 0) {
    lines.push("  # 暂无自定义子代理");
    return `${lines.join("\n")}\n`;
  }

  for (const name of names) {
    const e = entries[name]!;
    lines.push(`  ${name}:`);
    if (e.backend) lines.push(`    backend: ${e.backend}`);
    if (e.description) {
      lines.push(`    description: ${quoteYamlString(e.description)}`);
    }
    if (e.disabled !== undefined) lines.push(`    disabled: ${e.disabled}`);
    if (e.promptProfile) lines.push(`    prompt: ${e.promptProfile}`);
    if (e.systemPrompt) {
      if (e.systemPrompt.includes("\n")) {
        lines.push("    system_prompt: |");
        for (const l of e.systemPrompt.split("\n")) {
          lines.push(`      ${l}`);
        }
      } else {
        lines.push(`    system_prompt: ${quoteYamlString(e.systemPrompt)}`);
      }
    }
    if (e.model) lines.push(`    model: ${quoteYamlString(e.model)}`);
    if (e.tools && e.tools.length > 0) {
      lines.push(`    tools: [${e.tools.map(quoteYamlString).join(", ")}]`);
    }
    if (e.maxSteps !== undefined) lines.push(`    max_steps: ${e.maxSteps}`);
    if (e.command) lines.push(`    command: ${quoteYamlString(e.command)}`);
    if (e.args && e.args.length > 0) {
      lines.push(`    args: [${e.args.map(quoteYamlString).join(", ")}]`);
    }
    if (e.inputMode) lines.push(`    input_mode: ${e.inputMode}`);
    if (e.outputMode) lines.push(`    output_mode: ${e.outputMode}`);
    if (e.env && Object.keys(e.env).length > 0) {
      lines.push("    env:");
      for (const [k, v] of Object.entries(e.env)) {
        lines.push(`      ${k}: ${quoteYamlString(v)}`);
      }
    }
    if (e.worktree !== undefined) lines.push(`    worktree: ${e.worktree}`);
    if (e.timeoutMs !== undefined) lines.push(`    timeout_ms: ${e.timeoutMs}`);
  }

  return `${lines.join("\n")}\n`;
}

export function saveSubagentStore(
  filePath: string,
  entries: Record<string, SubagentConfigEntry>,
): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, serializeSubagentStore(entries), "utf-8");
}

/**
 * 扫描当前本机 PATH 中已安装的外部 AI CLI 工具（用于一键发现与接入）
 */
export function scanLocalCliAgents(): DiscoveredCliTool[] {
  const found: DiscoveredCliTool[] = [];
  for (const item of KNOWN_EXTERNAL_CLIS) {
    const resolved = Bun.which(item.command);
    if (resolved) {
      found.push({
        ...item,
        path: resolved,
      });
    }
  }
  return found;
}

async function runQuickCommand(
  argv: string[],
  timeoutMs = 3000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(argv, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => {
    try {
      proc.kill();
    } catch {
      // 忽略
    }
  }, timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 探测任意外部 CLI 可执行文件：检查路径、版本与 --help 用法（供 AI 自动阅读并完成接入配置）
 */
export async function probeCliCommand(command: string): Promise<CliProbeResult> {
  const trimmed = command.trim();
  if (!trimmed) {
    return { command, found: false, error: "命令不能为空" };
  }

  const resolvedPath = Bun.which(trimmed);
  if (!resolvedPath) {
    return {
      command: trimmed,
      found: false,
      error: `未在 PATH 中找到可执行文件 "${trimmed}"`,
    };
  }

  let version: string | undefined;
  try {
    const verRes = await runQuickCommand([trimmed, "--version"], 2500);
    const firstLine = (verRes.stdout || verRes.stderr).split(/\r?\n/)[0]?.trim();
    if (firstLine && firstLine.length <= 160) {
      version = firstLine;
    }
  } catch {
    // 忽略不支持 --version 的工具
  }

  let helpSnippet: string | undefined;
  try {
    const helpRes = await runQuickCommand([trimmed, "--help"], 3000);
    const rawHelp = helpRes.stdout || helpRes.stderr;
    if (rawHelp) {
      helpSnippet = rawHelp.slice(0, 2800);
    }
  } catch {
    // 忽略
  }

  return {
    command: trimmed,
    found: true,
    resolvedPath,
    version,
    helpSnippet,
  };
}
