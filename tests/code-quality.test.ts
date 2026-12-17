import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walkTsFiles(p));
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

interface BranchChain {
  file: string;
  line: number;
  branches: number;
  preview: string;
}

function scanIfElseChains(rootDir: string): BranchChain[] {
  const hits: BranchChain[] = [];
  for (const file of walkTsFiles(rootDir)) {
    const rel = relative(process.cwd(), file);
    // web-ui 内嵌浏览器端模板字符串，单独跳过
    if (rel === "src/rpc/web-ui.ts" || rel.startsWith("src/rpc/web-ui/")) continue;

    const lines = readFileSync(file, "utf-8").split("\n");
    const activeByIndent = new Map<number, { startLine: number; count: number }>();

    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]!;
      const mElseIf = l.match(/^(\s*)\}\s*else\s+if\s*\(/);
      if (mElseIf) {
        const ind = mElseIf[1]!.length;
        const cur = activeByIndent.get(ind);
        if (cur) cur.count++;
        else activeByIndent.set(ind, { startLine: i + 1, count: 2 });
        continue;
      }
      const mIf = l.match(/^(\s*)if\s*\(/);
      if (mIf) {
        const ind = mIf[1]!.length;
        const prev = activeByIndent.get(ind);
        if (prev && prev.count >= 3) {
          hits.push({
            file: rel,
            line: prev.startLine,
            branches: prev.count,
            preview: lines[prev.startLine - 1]!.trim().slice(0, 72),
          });
        }
        activeByIndent.set(ind, { startLine: i + 1, count: 1 });
        continue;
      }
      const mClose = l.match(/^(\s*)\}\s*$/);
      if (mClose) {
        const ind = mClose[1]!.length;
        const cur = activeByIndent.get(ind);
        if (cur) {
          if (cur.count >= 3) {
            hits.push({
              file: rel,
              line: cur.startLine,
              branches: cur.count,
              preview: lines[cur.startLine - 1]!.trim().slice(0, 72),
            });
          }
          activeByIndent.delete(ind);
        }
      }
    }
    for (const [, cur] of activeByIndent) {
      if (cur.count >= 3) {
        hits.push({
          file: rel,
          line: cur.startLine,
          branches: cur.count,
          preview: lines[cur.startLine - 1]!.trim().slice(0, 72),
        });
      }
    }
  }
  return hits;
}

describe("架构与代码质量自动门禁（AGENTS.md 强制落地）", () => {
  test("严格无环分层：llm / tools / session 禁止反向依赖 agent / plugin / cli / rpc", () => {
    const lowerDirs = ["src/llm", "src/tools", "src/session"];
    const violations: string[] = [];
    const forbiddenRe = /from\s+["']\.\.\/(agent|plugin|cli|rpc)\//;

    for (const dir of lowerDirs) {
      for (const file of walkTsFiles(dir)) {
        const lines = readFileSync(file, "utf-8").split("\n");
        lines.forEach((line, idx) => {
          if (forbiddenRe.test(line)) {
            violations.push(`${relative(process.cwd(), file)}:${idx + 1} -> ${line.trim()}`);
          }
        });
      }
    }

    expect(violations).toEqual([]);
  });

  test("Anti if/else 链门禁：禁止新增 ≥3 分支 if/else if 链，禁止出现 ≥7 分支巨型链", () => {
    const chains = scanIfElseChains("src");
    const giant = chains.filter((c) => c.branches >= 7);
    expect(giant).toEqual([]);

    // 棘轮上限（Ratchet）：只允许逐步重构减少，禁止任何新代码增加 ≥3 分支 if/else if 链
    // 触发报错时请按 AGENTS.md 改用表驱动（Map/Record/SPECS[]）、策略注册表或卫语句
    const MAX_LEGACY_CHAINS = 18;
    if (chains.length > MAX_LEGACY_CHAINS) {
      const detail = chains
        .map((c) => `  [${c.branches} branches] ${c.file}:${c.line}  ${c.preview}`)
        .join("\n");
      throw new Error(
        `检测到 ${chains.length} 处 ≥3 分支 if/else if 链（超过棘轮上限 ${MAX_LEGACY_CHAINS}），请按 AGENTS.md 改用表驱动/策略注册表/卫语句：\n${detail}`,
      );
    }
    expect(chains.length).toBeLessThanOrEqual(MAX_LEGACY_CHAINS);
  });

  test("运行态弹性门禁：src/ 全量源码禁止直接调用 process.exit() 强杀进程", () => {
    const violations: string[] = [];
    for (const file of walkTsFiles("src")) {
      const rel = relative(process.cwd(), file);
      if (rel === "src/rpc/web-ui.ts" || rel.startsWith("src/rpc/web-ui/")) continue;
      const lines = readFileSync(file, "utf-8").split("\n");
      lines.forEach((line, idx) => {
        if (/\bprocess\.exit\s*\(/.test(line)) {
          violations.push(`${rel}:${idx + 1} -> ${line.trim()}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  test("入口瘦身门禁：src/cli/repl.ts 行数严格不超过 500 行", () => {
    const replLines = readFileSync("src/cli/repl.ts", "utf-8").split("\n").length;
    expect(replLines).toBeLessThanOrEqual(500);
  });

  test("文件体量棘轮门禁：新增源码文件 ≤ 850 行，存量大文件只减不增", () => {
    const DEFAULT_MAX_LINES = 850;
    const LEGACY_LINE_RATCHET: Record<string, number> = {
      "src/llm/prompt-cache.ts": 1375,
      "src/cli/slash-handlers/config.ts": 1330,
      "src/session/tree.ts": 1105,
      "src/rpc/engine.ts": 1065,
      "src/llm/model-probe.ts": 1060,
      "src/plugin/lsp-plugin.ts": 1055,
      "src/plugin/subagent-plugin.ts": 1005,
      "src/subagent/runner.ts": 1005,
      "src/agent/goal-engine.ts": 990,
      "src/agent/cerebellum/hub.ts": 970,
      "src/cli/repl-turn-pipeline.ts": 955,
      "src/cli/repl-state.ts": 925,
      "src/tools/code-index.ts": 920,
      "src/agent/loop.ts": 900,
    };

    const violations: string[] = [];
    for (const file of walkTsFiles("src")) {
      const rel = relative(process.cwd(), file).replace(/\\/g, "/");
      const lineCount = readFileSync(file, "utf-8").split("\n").length;
      const limit = LEGACY_LINE_RATCHET[rel] ?? DEFAULT_MAX_LINES;
      if (lineCount > limit) {
        violations.push(`${rel}: ${lineCount} 行（超过上限 ${limit} 行）`);
      }
    }
    expect(violations).toEqual([]);
  });

  test("统一日志门禁：非 CLI 核心层与引擎层禁止裸调用 console.*（必须使用 src/logger.ts）", () => {
    const guardedDirs = [
      "src/llm",
      "src/tools",
      "src/session",
      "src/snapshot",
      "src/memory",
      "src/lsp",
      "src/mcp",
      "src/subagent",
      "src/eval",
      "src/agent",
    ];
    const guardedFiles = [
      "src/plugin/kernel.ts",
      "src/rpc/engine.ts",
      "src/rpc/http-server.ts",
      "src/rpc/stdio-server.ts",
      "src/index.ts",
    ];
    const files = [
      ...guardedDirs.flatMap((d) => walkTsFiles(d)),
      ...guardedFiles,
    ];
    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(process.cwd(), file);
      const lines = readFileSync(file, "utf-8").split("\n");
      lines.forEach((line, idx) => {
        if (/\bconsole\.(log|warn|error|info|debug)\s*\(/.test(line)) {
          violations.push(`${rel}:${idx + 1} -> ${line.trim()}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });
});
