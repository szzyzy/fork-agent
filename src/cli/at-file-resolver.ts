import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isGoalSpecText } from "../agent/goal-spec.ts";

export interface AtRefAttachedItem {
  raw: string;
  displayPath: string;
  kind: "file" | "spec" | "dir" | "large_file" | "binary_file";
  detail: string;
}

export interface AtRefRejectedItem {
  raw: string;
  displayPath: string;
  reason: string;
  matchedRule?: string;
}

export interface AtReferenceResolution {
  injectedBlock?: string;
  attached: AtRefAttachedItem[];
  rejected: AtRefRejectedItem[];
}

export interface ResolveAtRefOptions {
  cwd: string;
  /** 要跳过的名称集合（如已启用的 subagent 名称） */
  excludeNames?: Set<string>;
  /** 权限引擎读检查回调：被 deny 规则拦截时绝不读取或注入 */
  checkReadPermission?: (targetPath: string) => {
    allowed: boolean;
    reason?: string;
    matchedRule?: string;
  };
  maxFileBytes?: number;
  maxTotalChars?: number;
  maxRefs?: number;
}

const DEFAULT_MAX_FILE_BYTES = 8 * 1024;
const DEFAULT_MAX_TOTAL_CHARS = 20_000;
const DEFAULT_MAX_REFS = 8;
const MAX_DIR_ENTRIES = 30;
const IGNORED_DIR_ENTRIES = new Set([".git", "node_modules", ".DS_Store"]);

function expandTargetPath(raw: string, cwd: string): string {
  if (raw === "~/") return homedir();
  if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
  return isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
}

function formatDisplayPath(absPath: string, cwd: string, fallback: string): string {
  const rel = relative(resolve(cwd), absPath).replace(/\\/g, "/");
  if (!rel || rel === ".") return ".";
  if (!rel.startsWith("../") && rel !== ".." && !isAbsolute(rel)) return rel;
  return fallback;
}

function looksBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 1024);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * 解析用户消息中的 `@文件` 与 `@目录/` 引用：
 * - 严格词边界匹配（不误伤邮箱与 `@subagent`）
 * - 接入 PermissionEngine 读权限校验（命中 deny 规则时拒绝注入并汇报）
 * - 小文件预注入内容、大文件/二进制仅注入元数据、目录注入一级清单
 */
export function resolveInlineAtReferences(
  prompt: string,
  opts: ResolveAtRefOptions,
): AtReferenceResolution {
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxTotalChars = opts.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;
  const maxRefs = opts.maxRefs ?? DEFAULT_MAX_REFS;

  const regex = /(?:^|\s)@([^\s,，。！？；;)"'\]>]+)/g;
  const seenAbs = new Set<string>();
  const attached: AtRefAttachedItem[] = [];
  const rejected: AtRefRejectedItem[] = [];
  const sections: string[] = [];
  let usedChars = 0;

  let match: RegExpExecArray | null;
  while ((match = regex.exec(prompt)) !== null) {
    if (attached.length + rejected.length >= maxRefs) break;
    const raw = match[1]?.trim();
    if (!raw) continue;
    if (opts.excludeNames?.has(raw)) continue;

    const abs = expandTargetPath(raw, opts.cwd);
    if (seenAbs.has(abs)) continue;
    if (!existsSync(abs)) continue;
    seenAbs.add(abs);

    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }

    const displayBase = formatDisplayPath(abs, opts.cwd, raw);
    const displayPath = st.isDirectory() && !displayBase.endsWith("/")
      ? `${displayBase}/`
      : displayBase;

    if (opts.checkReadPermission) {
      const verdict = opts.checkReadPermission(abs);
      if (!verdict.allowed) {
        rejected.push({
          raw,
          displayPath,
          reason: verdict.reason ?? "命中权限拒绝规则",
          ...(verdict.matchedRule ? { matchedRule: verdict.matchedRule } : {}),
        });
        continue;
      }
    }

    if (st.isDirectory()) {
      let children: string[] = [];
      try {
        children = readdirSync(abs, { withFileTypes: true })
          .filter((e) => !IGNORED_DIR_ENTRIES.has(e.name))
          .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
      } catch {
        continue;
      }
      const shown = children.slice(0, MAX_DIR_ENTRIES);
      const more = children.length > shown.length ? `\n... 另有 ${children.length - shown.length} 项` : "";
      const body = `### 📁 ${displayPath} (${children.length} 项)\n${shown.map((c) => `- ${c}`).join("\n")}${more}`;
      sections.push(body);
      usedChars += body.length;
      attached.push({
        raw,
        displayPath,
        kind: "dir",
        detail: `${children.length} 项`,
      });
      continue;
    }

    if (!st.isFile()) continue;

    if (st.size > maxFileBytes || usedChars + st.size > maxTotalChars) {
      const kb = (st.size / 1024).toFixed(1);
      const body = `### 📄 ${displayPath} (${kb} KB — 体积超出预装载阈值，请按需使用 read 工具分段读取)`;
      sections.push(body);
      usedChars += body.length;
      attached.push({
        raw,
        displayPath,
        kind: "large_file",
        detail: `${kb} KB (元信息)`,
      });
      continue;
    }

    let buf: Buffer;
    try {
      buf = readFileSync(abs);
    } catch {
      continue;
    }
    if (looksBinary(buf)) {
      const kb = (st.size / 1024).toFixed(1);
      const body = `### 📄 ${displayPath} (${kb} KB — 二进制文件，未内联内容)`;
      sections.push(body);
      usedChars += body.length;
      attached.push({
        raw,
        displayPath,
        kind: "binary_file",
        detail: `${kb} KB (二进制)`,
      });
      continue;
    }

    const text = buf.toString("utf-8");
    const lineCount = text === "" ? 0 : text.split("\n").length;
    const isSpec = displayPath.endsWith(".md") && isGoalSpecText(text);
    const body = isSpec
      ? `### 🎯 [Spec Contract] ${displayPath} (${lineCount} 行 — 检测到 Goal Spec 契约，建议直接调用 \`run_goal(spec_file="${displayPath}")\` 启动验收闭环)\n\`\`\`markdown\n${text}\n\`\`\``
      : `### 📄 ${displayPath} (${lineCount} 行)\n\`\`\`\n${text}\n\`\`\``;
    sections.push(body);
    usedChars += body.length;
    attached.push({
      raw,
      displayPath,
      kind: isSpec ? "spec" : "file",
      detail: isSpec ? `${lineCount} 行 · Spec 契约` : `${lineCount} 行`,
    });
  }

  if (sections.length === 0) {
    return { attached, rejected };
  }

  const injectedBlock = [
    "<referenced_workspace_paths>",
    "以下是用户通过 `@路径` 显式引用的工作区文件与目录快照（只读预装载）：",
    ...sections,
    "</referenced_workspace_paths>",
  ].join("\n\n");

  return { injectedBlock, attached, rejected };
}
