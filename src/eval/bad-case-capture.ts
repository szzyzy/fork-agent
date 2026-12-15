import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { captureWorkspaceEvidence } from "../agent/goal-verifier.ts";
import type { Message } from "../llm/types.ts";
import type { EvalTaskSpec } from "./task-harness.ts";

export type BadCaseType = "task" | "routing";

export interface ParsedEvalCaptureArgs {
  type: BadCaseType;
  tier: "simple" | "complex";
  readonly: boolean;
  verifyCmds: string[];
  saveRepo: boolean;
  note: string;
}

export interface CapturedRoutingCase {
  id: string;
  category:
    | "simple_readonly"
    | "complex_readonly"
    | "write_action"
    | "ambiguous_edge";
  query: string;
  expectedTier: "simple" | "complex";
  expectedReadonly: boolean;
  capturedAt: string;
  note?: string;
}

export interface CapturedBadCaseMeta {
  fileName: string;
  filePath: string;
  type: BadCaseType;
  id: string;
  title: string;
  updatedAt: string;
}

export interface CaptureBadCaseResult {
  type: BadCaseType;
  id: string;
  filePath: string;
  sanitizedQuery: string;
  changedFileCount: number;
}

/**
 * 脱敏 Bad-Case 文本中的常见敏感凭据与本机绝对路径（防止 --save-repo 意外提交密钥到仓库）
 */
export function sanitizeBadCaseText(input: string): string {
  return input
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "<REDACTED_PRIVATE_KEY>",
    )
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, "<REDACTED_KEY>")
    .replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, "<REDACTED_GOOGLE_KEY>")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "<REDACTED_TOKEN>")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "<REDACTED_TOKEN>")
    .replace(/\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi, "Bearer <REDACTED_TOKEN>")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "<REDACTED_AWS_KEY>")
    .replace(/(https?:\/\/)([^/\s:@"'`]+):([^/\s@"'`]+)@/gi, "$1<REDACTED_CRED>@")
    .replace(/(?:\/Users\/|\/home\/)[^/\s"'`]+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, "~")
    .trim();
}

/**
 * 解析 `/eval capture [--type task|routing] [--tier simple|complex] [--readonly] [--verify "<cmd>"] [--save-repo] [说明]`
 */
export function parseEvalCaptureArgs(raw: string): ParsedEvalCaptureArgs {
  let type: BadCaseType = "task";
  let tier: "simple" | "complex" = "complex";
  let readonly = false;
  const verifyCmds: string[] = [];
  let saveRepo = false;
  let rest = raw.trim();

  while (rest.length > 0) {
    const typeMatch = rest.match(/^--type\s+(task|routing)\b\s*/i);
    if (typeMatch) {
      type = typeMatch[1]!.toLowerCase() as BadCaseType;
      rest = rest.slice(typeMatch[0].length);
      continue;
    }
    const tierMatch = rest.match(/^--tier\s+(simple|complex)\b\s*/i);
    if (tierMatch) {
      tier = tierMatch[1]!.toLowerCase() as "simple" | "complex";
      rest = rest.slice(tierMatch[0].length);
      continue;
    }
    const roMatch = rest.match(/^--readonly\b\s*/i);
    if (roMatch) {
      readonly = true;
      rest = rest.slice(roMatch[0].length);
      continue;
    }
    const saveMatch = rest.match(/^--save-repo\b\s*/i);
    if (saveMatch) {
      saveRepo = true;
      rest = rest.slice(saveMatch[0].length);
      continue;
    }
    const verifyQuoted = rest.match(/^--verify\s+(?:"([^"]+)"|'([^']+)')\s*/);
    if (verifyQuoted) {
      const cmd = (verifyQuoted[1] ?? verifyQuoted[2] ?? "").trim();
      if (cmd) verifyCmds.push(cmd);
      rest = rest.slice(verifyQuoted[0].length);
      continue;
    }
    const verifySimple = rest.match(/^--verify\s+(\S+)\s*/);
    if (verifySimple) {
      const cmd = verifySimple[1]!.trim();
      if (cmd) verifyCmds.push(cmd);
      rest = rest.slice(verifySimple[0].length);
      continue;
    }
    break;
  }

  return {
    type,
    tier,
    readonly,
    verifyCmds,
    saveRepo,
    note: rest.trim(),
  };
}

function extractLastUserQuery(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "user") continue;
    const trimmed = m.content.trim();
    if (!trimmed || trimmed.startsWith("<context_compaction")) continue;
    return trimmed;
  }
  return "";
}

function resolveRoutingCategory(
  tier: "simple" | "complex",
  readonly: boolean,
): CapturedRoutingCase["category"] {
  if (!readonly) return "write_action";
  return tier === "simple" ? "simple_readonly" : "complex_readonly";
}

/**
 * 将当前会话的失败/纠偏场景一键脱敏沉淀为可回归 Eval 样本（支持 task 沙箱用例与 routing 路由用例）
 */
export function captureBadCaseFromSession(params: {
  cwd: string;
  messages: Message[];
  parsed: ParsedEvalCaptureArgs;
  nowMs?: number;
}): CaptureBadCaseResult {
  const nowMs = params.nowMs ?? Date.now();
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const rawQuery = extractLastUserQuery(params.messages) || params.parsed.note;
  const sanitizedQuery = sanitizeBadCaseText(rawQuery).slice(0, 600);
  const sanitizedNote = sanitizeBadCaseText(params.parsed.note).slice(0, 300);

  if (!sanitizedQuery) {
    throw new Error("当前会话暂无可捕获的用户指令，请传入简短说明，如: /eval capture 修复路由误判");
  }

  const evidence = captureWorkspaceEvidence(params.cwd);
  const captureDir = join(params.cwd, ".forkagent", "eval-captured");
  mkdirSync(captureDir, { recursive: true });

  if (params.parsed.type === "routing") {
    const id = `cap-route-${nowMs.toString(36)}`;
    const entry: CapturedRoutingCase = {
      id,
      category: resolveRoutingCategory(params.parsed.tier, params.parsed.readonly),
      query: sanitizedQuery,
      expectedTier: params.parsed.tier,
      expectedReadonly: params.parsed.readonly,
      capturedAt: new Date(nowMs).toISOString(),
      ...(sanitizedNote ? { note: sanitizedNote } : {}),
    };

    const targetFile = params.parsed.saveRepo
      ? join(params.cwd, "eval", "routing-cases.json")
      : join(captureDir, "routing-captured.json");
    mkdirSync(join(targetFile, ".."), { recursive: true });

    const existing: unknown[] = existsSync(targetFile)
      ? (() => {
          try {
            const parsed = JSON.parse(readFileSync(targetFile, "utf-8"));
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        })()
      : [];
    existing.push(entry);
    writeFileSync(targetFile, `${JSON.stringify(existing, null, 2)}\n`, "utf-8");

    return {
      type: "routing",
      id,
      filePath: targetFile,
      sanitizedQuery,
      changedFileCount: evidence.changedFiles.length,
    };
  }

  const id = `captured-${stamp}`;
  const files: Record<string, string> = {};
  for (const f of evidence.changedFiles.slice(0, 8)) {
    const abs = join(params.cwd, f.path);
    if (!existsSync(abs)) continue;
    try {
      const st = statSync(abs);
      if (st.isFile() && st.size <= 32 * 1024) {
        files[f.path] = sanitizeBadCaseText(readFileSync(abs, "utf-8"));
      }
    } catch {
      // 忽略单个文件读取异常
    }
  }
  if (Object.keys(files).length === 0) {
    files["README.md"] = `# Captured Bad-Case (${id})\n\n${sanitizedNote || sanitizedQuery}\n`;
  }

  const spec: EvalTaskSpec & { capturedAt: string; note?: string } = {
    id,
    category: "bugfix",
    title: (sanitizedNote || sanitizedQuery).slice(0, 64),
    goal: sanitizedQuery,
    verifyCmds:
      params.parsed.verifyCmds.length > 0 ? params.parsed.verifyCmds : ["bun test"],
    maxRounds: 4,
    files,
    capturedAt: new Date(nowMs).toISOString(),
    ...(sanitizedNote ? { note: sanitizedNote } : {}),
  };

  const targetDir = params.parsed.saveRepo
    ? join(params.cwd, "eval", "tasks")
    : captureDir;
  mkdirSync(targetDir, { recursive: true });
  const targetFile = join(targetDir, `${id}.json`);
  writeFileSync(targetFile, `${JSON.stringify(spec, null, 2)}\n`, "utf-8");

  return {
    type: "task",
    id,
    filePath: targetFile,
    sanitizedQuery,
    changedFileCount: evidence.changedFiles.length,
  };
}

/**
 * 列出已捕获的 Bad-Case 回归样本
 */
export function listCapturedBadCases(captureDir: string): CapturedBadCaseMeta[] {
  if (!existsSync(captureDir)) return [];
  const items: CapturedBadCaseMeta[] = [];

  for (const name of readdirSync(captureDir).sort().reverse()) {
    if (!name.endsWith(".json")) continue;
    const filePath = join(captureDir, name);
    try {
      const st = statSync(filePath);
      const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as
        | { id?: string; title?: string }
        | Array<{ id?: string; query?: string }>;
      if (Array.isArray(parsed)) {
        items.push({
          fileName: name,
          filePath,
          type: "routing",
          id: `${parsed.length} 条路由样本`,
          title: parsed[parsed.length - 1]?.query?.slice(0, 50) ?? "(空)",
          updatedAt: new Date(st.mtimeMs).toISOString(),
        });
        continue;
      }
      items.push({
        fileName: basename(filePath),
        filePath,
        type: "task",
        id: parsed.id ?? name.replace(/\.json$/, ""),
        title: parsed.title ?? "(未命名任务)",
        updatedAt: new Date(st.mtimeMs).toISOString(),
      });
    } catch {
      // 忽略损坏文件
    }
  }
  return items;
}
