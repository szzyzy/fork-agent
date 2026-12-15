import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface AgentsMdFile {
  path: string;
  content: string;
}

const CANDIDATE_NAMES = ["AGENTS.md", "AGENTS.MD", "agents.md"];

function findAgentsFileInDir(dir: string): string | null {
  for (const name of CANDIDATE_NAMES) {
    const candidate = join(dir, name);
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // 忽略不可访问路径
    }
  }
  return null;
}

/**
 * 自动发现 AGENTS.md 规范文件（按作用域从宽到窄排序）：
 * 1. 全局用户规范：~/.forkagent/AGENTS.md（若存在）
 * 2. 仓库根 -> 当前工作目录（cwd）沿途各级目录中的 AGENTS.md / AGENTS.MD
 */
export function discoverAgentsMdFiles(
  cwd: string,
  options?: { includeGlobal?: boolean },
): AgentsMdFile[] {
  const foundPaths: string[] = [];
  const seen = new Set<string>();

  const pushIfValid = (filePath: string | null) => {
    if (!filePath) return;
    const normalized = resolve(filePath);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    foundPaths.push(normalized);
  };

  if (options?.includeGlobal !== false) {
    const globalDir = join(homedir(), ".forkagent");
    pushIfValid(findAgentsFileInDir(globalDir));
  }

  // 从 cwd 向上收集目录，直到遇到 .git 根目录；若一路向上均无 .git（非 Git 目录），仅检查 cwd 本身防止越界爬到 ~ 或 /
  const dirsBottomUp: string[] = [];
  let current = resolve(cwd);
  let foundGitBoundary = false;
  while (true) {
    dirsBottomUp.push(current);
    if (existsSync(join(current, ".git"))) {
      foundGitBoundary = true;
      break;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const scopedDirs = foundGitBoundary ? dirsBottomUp.reverse() : [resolve(cwd)];

  // 按：仓库根 -> 子目录 -> cwd 顺序加载
  for (const dir of scopedDirs) {
    pushIfValid(findAgentsFileInDir(dir));
  }

  const results: AgentsMdFile[] = [];
  for (const filePath of foundPaths) {
    try {
      const content = readFileSync(filePath, "utf-8").trim();
      if (content) {
        results.push({ path: filePath, content });
      }
    } catch {
      // 忽略无法读取的文件
    }
  }

  return results;
}

/**
 * 将多个 AGENTS.md 文件合并为注入 System Prompt 的 Markdown 文本块
 */
export function formatAgentsMdBlock(files: AgentsMdFile[]): string | undefined {
  if (files.length === 0) return undefined;
  return files
    .map((f) => `<!-- source: ${f.path} -->\n${f.content}`)
    .join("\n\n---\n\n");
}
