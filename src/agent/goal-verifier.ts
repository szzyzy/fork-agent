import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface VerifyCommandResult {
  command: string;
  ok: boolean;
  exitCode: number;
  durationMs: number;
  output: string;
  testCounts?: {
    passed?: number;
    failed?: number;
    skipped?: number;
  };
}

export interface ChangedFileEntry {
  status: string;
  path: string;
  kind: "code" | "test" | "doc" | "config";
}

export interface WorkspaceEvidence {
  isGitRepo: boolean;
  changedFiles: ChangedFileEntry[];
  diffStat: string;
  tamperWarnings: string[];
  collectedAt: string;
}

export interface VerifySuiteResult {
  ok: boolean;
  results: VerifyCommandResult[];
  failedCommands: VerifyCommandResult[];
  combinedFailureOutput: string;
}

const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|(?:\.(?:test|spec)\.[cm]?[jt]sx?$)/i;
const DOC_FILE_RE = /\.(?:md|mdx|txt)$|^docs\//i;
const CONFIG_FILE_RE = /\.(?:json|ya?ml|toml|ini|lock)$|^\.|config\./i;

export function classifyChangedFileKind(filePath: string): ChangedFileEntry["kind"] {
  if (TEST_FILE_RE.test(filePath)) return "test";
  if (DOC_FILE_RE.test(filePath)) return "doc";
  if (CONFIG_FILE_RE.test(filePath)) return "config";
  return "code";
}

/**
 * 从常见测试运行器输出（bun test / vitest / jest / pytest / node --test / cargo test / go test）中提取通过/失败/跳过计数
 */
export function parseTestCountsFromOutput(
  output: string,
): VerifyCommandResult["testCounts"] | undefined {
  const clean = output.replace(/\x1b\[[0-9;]*m/g, "");
  const passedMatch =
    clean.match(/\b(\d+)\s+pass(?:ed)?\b/i) ??
    clean.match(/(?:^|\s)ℹ?\s*pass\s+(\d+)\b/im);
  const failedMatch =
    clean.match(/\b(\d+)\s+fail(?:ed)?\b/i) ??
    clean.match(/(?:^|\s)ℹ?\s*fail\s+(\d+)\b/im);
  const skippedMatch =
    clean.match(/\b(\d+)\s+(?:skip(?:ped)?|todo|ignored)\b/i) ??
    clean.match(/(?:^|\s)ℹ?\s*(?:skipped|todo)\s+(\d+)\b/im);

  if (passedMatch || failedMatch || skippedMatch) {
    return {
      ...(passedMatch ? { passed: Number(passedMatch[1]) } : {}),
      ...(failedMatch ? { failed: Number(failedMatch[1]) } : {}),
      ...(skippedMatch ? { skipped: Number(skippedMatch[1]) } : {}),
    };
  }

  // Go `go test` 包级汇总回退（`ok   pkg/foo 0.01s` / `FAIL pkg/bar 0.02s`）
  const goOk = clean.match(/^ok\s+\S+/gm);
  const goFail = clean.match(/^FAIL\s+\S+/gm);
  if (goOk || goFail) {
    return {
      passed: goOk?.length ?? 0,
      failed: goFail?.length ?? 0,
    };
  }
  return undefined;
}

/**
 * 解析 `git status --porcelain` 输出为结构化变更清单（自动过滤 `.forkagent/` 内部运行态台账/快照产物）
 */
export function parseGitPorcelainStatus(raw: string): ChangedFileEntry[] {
  const entries: ChangedFileEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const status = line.slice(0, 2).trim() || "M";
    const rawPath = line.slice(3).trim();
    if (!rawPath) continue;
    const unquoted = (
      rawPath.includes(" -> ")
        ? rawPath.split(" -> ").pop()!.trim()
        : rawPath
    ).replace(/^"|"$/g, "");
    if (unquoted === ".forkagent" || unquoted.startsWith(".forkagent/")) {
      continue;
    }
    entries.push({
      status,
      path: unquoted,
      kind: classifyChangedFileKind(unquoted),
    });
  }
  return entries;
}

/**
 * 扫描变更文件与 unified diff，识别常见的 Reward Hacking / 测试作弊信号：
 * 1. 删除测试文件；
 * 2. 在测试文件中新增 .skip / test.skip / it.skip / describe.skip / xtest / xit；
 * 3. 在测试文件中删除大量 expect() 断言且未补充新断言。
 */
export function detectVerifyTampering(params: {
  changedFiles: ChangedFileEntry[];
  testDiffText: string;
}): string[] {
  const warnings: string[] = [];
  const deletedTests = params.changedFiles.filter(
    (f) => f.kind === "test" && f.status.includes("D"),
  );
  if (deletedTests.length > 0) {
    warnings.push(
      `检测到删除测试文件（${deletedTests.map((f) => f.path).join(", ")}），请核实是否存在规避验收行为`,
    );
  }

  const lines = params.testDiffText.split(/\r?\n/);
  let addedSkipCount = 0;
  let removedExpectCount = 0;
  let addedExpectCount = 0;
  for (const line of lines) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) {
      if (/\b(?:test|it|describe)\.skip\s*\(|\b(?:xtest|xit|xdescribe)\s*\(/i.test(line)) {
        addedSkipCount++;
      }
      if (/\bexpect\s*\(/.test(line)) {
        addedExpectCount++;
      }
      continue;
    }
    if (line.startsWith("-") && /\bexpect\s*\(/.test(line)) {
      removedExpectCount++;
    }
  }

  if (addedSkipCount > 0) {
    warnings.push(`检测到测试代码中新增 ${addedSkipCount} 处 skip/禁用用例标记`);
  }
  if (removedExpectCount >= 3 && addedExpectCount === 0) {
    warnings.push(
      `检测到测试代码中净删除 ${removedExpectCount} 处 expect() 断言且无新增断言`,
    );
  }
  return warnings;
}

function runGitCapture(cwd: string, args: string[]): { ok: boolean; stdout: string } {
  try {
    const res = spawnSync("git", args, {
      cwd,
      encoding: "utf-8",
      timeout: 5000,
    });
    if (res.error || res.status !== 0) {
      return { ok: false, stdout: "" };
    }
    return { ok: true, stdout: res.stdout ?? "" };
  } catch {
    return { ok: false, stdout: "" };
  }
}

/**
 * 采集客观工作区变更证据（git status + diff stat + 测试防作弊扫描）
 * 若非 git 仓库则优雅降级，绝不抛错阻塞主流程。
 */
export function captureWorkspaceEvidence(
  cwd: string,
  baselinePaths?: Set<string>,
): WorkspaceEvidence {
  const collectedAt = new Date().toISOString();
  const check = runGitCapture(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!check.ok || check.stdout.trim() !== "true") {
    return {
      isGitRepo: false,
      changedFiles: [],
      diffStat: "",
      tamperWarnings: [],
      collectedAt,
    };
  }

  const statusRes = runGitCapture(cwd, ["status", "--porcelain", "-uall"]);
  const allChanged = parseGitPorcelainStatus(statusRes.stdout);
  const changedFiles = baselinePaths
    ? allChanged.filter((f) => !baselinePaths.has(`${f.status}:${f.path}`))
    : allChanged;

  const diffStatRes = runGitCapture(cwd, ["diff", "--stat"]);
  const trackedTestPaths = changedFiles
    .filter((f) => f.kind === "test" && !f.status.includes("?"))
    .map((f) => f.path);
  const untrackedTestPaths = changedFiles
    .filter((f) => f.kind === "test" && f.status.includes("?"))
    .map((f) => f.path);
  const trackedDiff =
    trackedTestPaths.length > 0
      ? runGitCapture(cwd, ["diff", "--unified=0", "--", ...trackedTestPaths]).stdout
      : "";
  const untrackedDiffChunks: string[] = [];
  for (const rel of untrackedTestPaths.slice(0, 20)) {
    const abs = join(cwd, rel);
    try {
      if (!existsSync(abs)) continue;
      const st = statSync(abs);
      if (!st.isFile() || st.size > 512_000) continue;
      const text = readFileSync(abs, "utf-8");
      untrackedDiffChunks.push(
        text
          .split(/\r?\n/)
          .map((l) => `+${l}`)
          .join("\n"),
      );
    } catch {
      // 忽略不可读文件
    }
  }
  const testDiffText = [trackedDiff, ...untrackedDiffChunks]
    .filter(Boolean)
    .join("\n");
  const tamperWarnings = detectVerifyTampering({ changedFiles, testDiffText });

  return {
    isGitRepo: true,
    changedFiles,
    diffStat: diffStatRes.stdout.trim().slice(0, 1500),
    tamperWarnings,
    collectedAt,
  };
}

/**
 * 记录 Goal 启动前的工作区基线指纹，避免把历史脏改动误归因给本轮 Goal
 */
export function captureWorkspaceBaseline(cwd: string): Set<string> {
  const check = runGitCapture(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!check.ok || check.stdout.trim() !== "true") return new Set();
  const statusRes = runGitCapture(cwd, ["status", "--porcelain", "-uall"]);
  return new Set(
    parseGitPorcelainStatus(statusRes.stdout).map((f) => `${f.status}:${f.path}`),
  );
}

/**
 * 顺序执行多条硬验收命令（如 bun test + bun run typecheck），收集结构化结果
 */
export async function runGoalVerifySuite(params: {
  commands: string[];
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  runner: (
    command: string,
    cwd: string,
    signal?: AbortSignal,
    timeoutMs?: number,
  ) => Promise<{ ok: boolean; exitCode: number; output: string }>;
}): Promise<VerifySuiteResult> {
  const results: VerifyCommandResult[] = [];
  for (const command of params.commands) {
    const trimmed = command.trim();
    if (!trimmed) continue;
    const t0 = performance.now();
    const res = await params.runner(trimmed, params.cwd, params.signal, params.timeoutMs);
    results.push({
      command: trimmed,
      ok: res.ok,
      exitCode: res.exitCode,
      durationMs: Math.round(performance.now() - t0),
      output: res.output,
      testCounts: parseTestCountsFromOutput(res.output),
    });
  }

  const failedCommands = results.filter((r) => !r.ok);
  const combinedFailureOutput = failedCommands
    .map((r) => `$ ${r.command} (exit=${r.exitCode})\n${r.output}`)
    .join("\n\n---\n\n")
    .slice(0, 3200);

  return {
    ok: failedCommands.length === 0,
    results,
    failedCommands,
    combinedFailureOutput,
  };
}

/**
 * 将客观证据格式化为喂给小脑 DoD 验收裁判的紧凑文本块
 */
export function formatEvidenceForDodJudge(params: {
  evidence?: WorkspaceEvidence;
  verifyResults?: VerifyCommandResult[];
  toolCallCount?: number;
}): string {
  const sections: string[] = [];

  if (typeof params.toolCallCount === "number") {
    sections.push(`- 本轮工具调用次数: ${params.toolCallCount}`);
  }

  if (params.verifyResults && params.verifyResults.length > 0) {
    const lines = params.verifyResults.map((r) => {
      const counts = r.testCounts
        ? ` [pass=${r.testCounts.passed ?? "?"}, fail=${r.testCounts.failed ?? 0}${r.testCounts.skipped ? `, skip=${r.testCounts.skipped}` : ""}]`
        : "";
      return `  - [${r.ok ? "PASS" : "FAIL"} exit=${r.exitCode}] \`${r.command}\`${counts}`;
    });
    sections.push(`- 硬验收命令执行结果:\n${lines.join("\n")}`);
  }

  if (params.evidence?.isGitRepo) {
    const files = params.evidence.changedFiles;
    if (files.length === 0) {
      sections.push("- 工作区实际变更文件: (无新增文件变更)");
    } else {
      const preview = files
        .slice(0, 20)
        .map((f) => `${f.status} ${f.path} (${f.kind})`)
        .join(", ");
      const more = files.length > 20 ? ` ...共 ${files.length} 个` : "";
      sections.push(`- 工作区实际变更文件: ${preview}${more}`);
    }
    if (params.evidence.diffStat) {
      sections.push(`- git diff --stat:\n${params.evidence.diffStat.slice(0, 800)}`);
    }
    if (params.evidence.tamperWarnings.length > 0) {
      sections.push(
        `- ⚠ 防作弊扫描告警:\n${params.evidence.tamperWarnings.map((w) => `  - ${w}`).join("\n")}`,
      );
    }
  }

  return sections.join("\n");
}
