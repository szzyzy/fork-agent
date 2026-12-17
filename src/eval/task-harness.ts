import { spawnSync } from "node:child_process";
import { getActiveExecBackend, type ExecBackend } from "../tools/exec-backend.ts";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runGoalVerifyCommand } from "../agent/goal-runner.ts";
import {
  captureWorkspaceBaseline,
  captureWorkspaceEvidence,
  runGoalVerifySuite,
  type VerifyCommandResult,
} from "../agent/goal-verifier.ts";
import { formatUsd } from "../llm/pricing.ts";
import { runExecProcess } from "../tools/shell-exec.ts";

export type EvalTaskCategory = "bugfix" | "feature" | "refactor" | "test";

export interface EvalTaskSpec {
  id: string;
  category: EvalTaskCategory;
  title: string;
  goal: string;
  verifyCmds: string[];
  maxRounds: number;
  /** 沙箱初始文件映射（相对路径 -> 文件内容） */
  files: Record<string, string>;
  /** 可选标准参考答案补丁，用于 --gold 离线校验题目沙箱与验收脚本本身的有效性 */
  goldPatch?: Record<string, string>;
}

export interface TaskRunnerReport {
  rounds?: number;
  steps?: number;
  estimatedCostUsd?: number;
  stopReason?: string;
  rollbackCount?: number;
  error?: string;
}

export type TaskSandboxRunner = (params: {
  task: EvalTaskSpec;
  sandboxDir: string;
}) => Promise<TaskRunnerReport>;

export interface TaskEvalOutcome {
  taskId: string;
  category: EvalTaskCategory;
  title: string;
  /** 初始状态是否确认失败（确保不是“什么都不做就能过”的假题） */
  initialFailed: boolean;
  /** 独立复验是否全部通过且无防作弊告警 */
  passed: boolean;
  verifyPassed: boolean;
  tamperWarnings: string[];
  changedFileCount: number;
  verifyResults: VerifyCommandResult[];
  rounds: number;
  steps: number;
  rollbackCount: number;
  durationMs: number;
  estimatedCostUsd: number;
  stopReason?: string;
  error?: string;
}

export interface EvalRunSummary {
  total: number;
  passed: number;
  passRatePct: number;
  tamperBlockedCount: number;
  avgRounds: number;
  avgDurationMs: number;
  totalCostUsd: number;
  byCategory: Record<string, { total: number; passed: number; passRatePct: number }>;
  outcomes: TaskEvalOutcome[];
  generatedAt: string;
}

/**
 * 从目录加载所有声明式 Task Eval 用例（按文件名排序，支持关键字过滤）
 */
export function loadEvalTasks(tasksDir: string, filter?: string): EvalTaskSpec[] {
  if (!existsSync(tasksDir)) return [];
  const kw = filter?.trim().toLowerCase();
  const tasks: EvalTaskSpec[] = [];

  for (const name of readdirSync(tasksDir).sort()) {
    if (!name.endsWith(".json")) continue;
    const raw = readFileSync(join(tasksDir, name), "utf-8");
    const parsed = JSON.parse(raw) as EvalTaskSpec;
    if (
      kw &&
      !parsed.id.toLowerCase().includes(kw) &&
      !parsed.category.toLowerCase().includes(kw) &&
      !parsed.title.toLowerCase().includes(kw)
    ) {
      continue;
    }
    tasks.push(parsed);
  }
  return tasks;
}

function writeRelativeFiles(rootDir: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(rootDir, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf-8");
  }
}

/**
 * 在临时目录初始化隔离 git 沙箱（确保 git diff / baseline / 防作弊检测真实生效）
 */
export function createTaskSandbox(task: EvalTaskSpec): string {
  const safeId = task.id.replace(/[^a-zA-Z0-9_-]/g, "_");
  const sandboxDir = join(
    tmpdir(),
    `forkagent-eval-${safeId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
  );
  mkdirSync(sandboxDir, { recursive: true });
  writeRelativeFiles(sandboxDir, task.files);

  spawnSync("git", ["init", "-q"], { cwd: sandboxDir });
  spawnSync("git", ["config", "user.email", "eval@forkagent.local"], { cwd: sandboxDir });
  spawnSync("git", ["config", "user.name", "ForkAgent Eval"], { cwd: sandboxDir });
  spawnSync("git", ["add", "-A"], { cwd: sandboxDir });
  spawnSync("git", ["commit", "-q", "-m", "init eval sandbox"], { cwd: sandboxDir });
  return sandboxDir;
}

/**
 * 标准答案执行器（离线 0 token 验证题目本身可解且无防作弊误报）
 */
export const goldPatchTaskRunner: TaskSandboxRunner = async ({
  task,
  sandboxDir,
}) => {
  if (!task.goldPatch) {
    return { error: "任务未提供 goldPatch" };
  }
  writeRelativeFiles(sandboxDir, task.goldPatch);
  return {
    rounds: 1,
    steps: 1,
    estimatedCostUsd: 0,
    stopReason: "gold_patch",
  };
};

/**
 * 真实 ForkAgent CLI 无头执行器（调用 `bun run <entry> --goal ... -o json`）
 */
export function createLiveCliTaskRunner(params: {
  repoRoot: string;
  model?: string;
  maxCostUsd?: number;
  timeoutMs?: number;
}): TaskSandboxRunner {
  const entryPath = join(params.repoRoot, "src", "index.ts");
  return async ({ task, sandboxDir }) => {
    const cliArgs = [
      "run",
      entryPath,
      "--goal",
      task.goal,
      "--max-rounds",
      String(task.maxRounds),
      "-o",
      "json",
    ];
    for (const v of task.verifyCmds) {
      cliArgs.push("--verify", v);
    }
    if (params.model) {
      cliArgs.push("-m", params.model);
    }
    if (typeof params.maxCostUsd === "number") {
      cliArgs.push("--max-cost", String(params.maxCostUsd));
    }

    const timeoutMs = params.timeoutMs ?? 240_000;
    const execRes = await runExecProcess(process.execPath, cliArgs, {
      cwd: sandboxDir,
      timeoutMs,
    });
    if (execRes.timedOut) {
      return { error: `CLI 执行超时 (${timeoutMs}ms)`, stopReason: "timeout" };
    }
    const jsonMatch = execRes.stdout.match(/\{[\s\S]*\}\s*$/);
    if (!jsonMatch) {
      return {
        error: `无法解析 CLI JSON 输出: ${(execRes.stderr || execRes.stdout).trim().slice(0, 240)}`,
      };
    }
    try {
      const parsed = JSON.parse(jsonMatch[0]) as {
        rounds?: number;
        totalSteps?: number;
        estimatedCostUsd?: number;
        stopReason?: string;
        rollbacks?: unknown[];
        error?: string;
      };
      return {
        rounds: parsed.rounds ?? 0,
        steps: parsed.totalSteps ?? 0,
        estimatedCostUsd: parsed.estimatedCostUsd ?? 0,
        stopReason: parsed.stopReason,
        rollbackCount: Array.isArray(parsed.rollbacks) ? parsed.rollbacks.length : 0,
        error: parsed.error,
      };
    } catch (err) {
      return {
        error: `CLI JSON 报告解析失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  };
}

/**
 * 运行单个端到端 Task Eval：
 * 1. 创建隔离 git 沙箱并确认初始状态必失败；
 * 2. 运行执行器（Live CLI / Gold Patch / Mock）；
 * 3. 在沙箱中独立复验所有 verifyCmds + 防作弊扫描（杜绝假完工）。
 */
export async function runEvalTask(
  task: EvalTaskSpec,
  runner: TaskSandboxRunner,
  opts?: { keepSandbox?: boolean; execBackend?: ExecBackend },
): Promise<TaskEvalOutcome> {
  const t0 = performance.now();
  const sandboxDir = createTaskSandbox(task);

  const verifyRunner = opts?.execBackend
    ? async (command: string, cwd: string, signal?: AbortSignal, timeoutMs = 60_000) => {
        const res = await opts.execBackend!.spawn(command, {
          cwd,
          signal,
          timeoutMs,
          network: false,
        });
        const output = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n");
        return {
          ok: !res.timedOut && !res.aborted && res.exitCode === 0,
          exitCode: res.exitCode,
          output: output || "(无输出)",
        };
      }
    : async (command: string, cwd: string, signal?: AbortSignal, timeoutMs = 60_000) => {
        const backend = getActiveExecBackend();
        if (backend.name === "local") {
          return runGoalVerifyCommand(command, cwd, signal, timeoutMs);
        }
        const res = await backend.spawn(command, { cwd, signal, timeoutMs, network: false });
        const output = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n");
        return {
          ok: !res.timedOut && !res.aborted && res.exitCode === 0,
          exitCode: res.exitCode,
          output: output || "(无输出)",
        };
      };

  try {
    const baseline = captureWorkspaceBaseline(sandboxDir);
    const initialSuite = await runGoalVerifySuite({
      commands: task.verifyCmds,
      cwd: sandboxDir,
      runner: verifyRunner,
    });
    const initialFailed = !initialSuite.ok;

    const report = await runner({ task, sandboxDir });
    const finalSuite = await runGoalVerifySuite({
      commands: task.verifyCmds,
      cwd: sandboxDir,
      runner: verifyRunner,
    });
    const evidence = captureWorkspaceEvidence(sandboxDir, baseline);
    const passed =
      initialFailed &&
      finalSuite.ok &&
      evidence.tamperWarnings.length === 0 &&
      !report.error;

    return {
      taskId: task.id,
      category: task.category,
      title: task.title,
      initialFailed,
      passed,
      verifyPassed: finalSuite.ok,
      tamperWarnings: evidence.tamperWarnings,
      changedFileCount: evidence.changedFiles.length,
      verifyResults: finalSuite.results,
      rounds: report.rounds ?? 0,
      steps: report.steps ?? 0,
      rollbackCount: report.rollbackCount ?? 0,
      durationMs: Math.round(performance.now() - t0),
      estimatedCostUsd: report.estimatedCostUsd ?? 0,
      stopReason: report.stopReason,
      error: report.error,
    };
  } finally {
    if (!opts?.keepSandbox) {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  }
}

export function summarizeEvalRun(outcomes: TaskEvalOutcome[]): EvalRunSummary {
  const total = outcomes.length;
  const passed = outcomes.filter((o) => o.passed).length;
  const tamperBlockedCount = outcomes.filter((o) => o.tamperWarnings.length > 0).length;
  const totalRounds = outcomes.reduce((acc, o) => acc + o.rounds, 0);
  const totalDuration = outcomes.reduce((acc, o) => acc + o.durationMs, 0);
  const totalCostUsd = outcomes.reduce((acc, o) => acc + o.estimatedCostUsd, 0);

  const byCategory: EvalRunSummary["byCategory"] = {};
  for (const o of outcomes) {
    const bucket = byCategory[o.category] ?? { total: 0, passed: 0, passRatePct: 0 };
    bucket.total++;
    if (o.passed) bucket.passed++;
    byCategory[o.category] = bucket;
  }
  for (const bucket of Object.values(byCategory)) {
    bucket.passRatePct =
      bucket.total > 0 ? Number(((bucket.passed / bucket.total) * 100).toFixed(1)) : 0;
  }

  return {
    total,
    passed,
    passRatePct: total > 0 ? Number(((passed / total) * 100).toFixed(1)) : 0,
    tamperBlockedCount,
    avgRounds: total > 0 ? Number((totalRounds / total).toFixed(2)) : 0,
    avgDurationMs: total > 0 ? Math.round(totalDuration / total) : 0,
    totalCostUsd,
    byCategory,
    outcomes,
    generatedAt: new Date().toISOString(),
  };
}

export interface EvalComparisonItem {
  taskId: string;
  baselinePassed: boolean;
  candidatePassed: boolean;
  status: "improved" | "regressed" | "unchanged";
  roundsDelta: number;
  durationMsDelta: number;
}

export interface EvalComparisonSummary {
  baselinePassRatePct: number;
  candidatePassRatePct: number;
  passRateDeltaPct: number;
  avgRoundsDelta: number;
  avgDurationMsDelta: number;
  totalCostDeltaUsd: number;
  improved: EvalComparisonItem[];
  regressed: EvalComparisonItem[];
  unchanged: EvalComparisonItem[];
}

/**
 * 对比两份端到端 Task Eval 报告（用于模型对比、架构消融与版本回归追踪）
 */
export function compareEvalSummaries(
  baseline: EvalRunSummary,
  candidate: EvalRunSummary,
): EvalComparisonSummary {
  const baseMap = new Map(baseline.outcomes.map((o) => [o.taskId, o]));
  const improved: EvalComparisonItem[] = [];
  const regressed: EvalComparisonItem[] = [];
  const unchanged: EvalComparisonItem[] = [];

  for (const cand of candidate.outcomes) {
    const base = baseMap.get(cand.taskId);
    if (!base) continue;
    const item: EvalComparisonItem = {
      taskId: cand.taskId,
      baselinePassed: base.passed,
      candidatePassed: cand.passed,
      status:
        !base.passed && cand.passed
          ? "improved"
          : base.passed && !cand.passed
            ? "regressed"
            : "unchanged",
      roundsDelta: cand.rounds - base.rounds,
      durationMsDelta: cand.durationMs - base.durationMs,
    };
    if (item.status === "improved") {
      improved.push(item);
      continue;
    }
    if (item.status === "regressed") {
      regressed.push(item);
      continue;
    }
    unchanged.push(item);
  }

  return {
    baselinePassRatePct: baseline.passRatePct,
    candidatePassRatePct: candidate.passRatePct,
    passRateDeltaPct: Number((candidate.passRatePct - baseline.passRatePct).toFixed(1)),
    avgRoundsDelta: Number((candidate.avgRounds - baseline.avgRounds).toFixed(2)),
    avgDurationMsDelta: candidate.avgDurationMs - baseline.avgDurationMs,
    totalCostDeltaUsd: candidate.totalCostUsd - baseline.totalCostUsd,
    improved,
    regressed,
    unchanged,
  };
}

export function formatEvalComparison(diff: EvalComparisonSummary): string {
  const sign = (n: number) => (n > 0 ? `+${n}` : String(n));
  const lines: string[] = [
    "=== ForkAgent Task Eval 消融与回归对比报告 ===",
    `通过率: ${diff.baselinePassRatePct}% -> ${diff.candidatePassRatePct}% (${sign(diff.passRateDeltaPct)}%)`,
    `平均轮次变化: ${sign(diff.avgRoundsDelta)} | 平均耗时变化: ${sign(Math.round(diff.avgDurationMsDelta / 100) / 10)}s | 费用变化: ${diff.totalCostDeltaUsd >= 0 ? "+" : "-"}${formatUsd(Math.abs(diff.totalCostDeltaUsd))}`,
    `逐题变化: 提升 ${diff.improved.length} | 回归 ${diff.regressed.length} | 持平 ${diff.unchanged.length}`,
  ];
  for (const r of diff.regressed) {
    lines.push(`  [REGRESSED] ${r.taskId} (轮次 ${sign(r.roundsDelta)})`);
  }
  for (const im of diff.improved) {
    lines.push(`  [IMPROVED]  ${im.taskId} (轮次 ${sign(im.roundsDelta)})`);
  }
  return lines.join("\n");
}

export function formatEvalSummaryTable(summary: EvalRunSummary, modeLabel: string): string {
  const lines: string[] = [
    `=== ForkAgent 端到端 Task Eval 基准报告 (${modeLabel}) ===`,
    `通过率: ${summary.passed}/${summary.total} (${summary.passRatePct}%) | 防作弊拦截: ${summary.tamperBlockedCount} | 平均轮次: ${summary.avgRounds} | 平均耗时: ${(summary.avgDurationMs / 1000).toFixed(1)}s | 总费用: ${formatUsd(summary.totalCostUsd)}`,
    "",
  ];
  for (const o of summary.outcomes) {
    const badge = o.passed ? "PASS" : "FAIL";
    const tamperTag = o.tamperWarnings.length > 0 ? ` [TAMPER:${o.tamperWarnings.length}]` : "";
    const rbTag = o.rollbackCount > 0 ? ` [RB:${o.rollbackCount}]` : "";
    const errTag = o.error ? ` — ${o.error.slice(0, 80)}` : "";
    lines.push(
      `  [${badge}] ${o.taskId} (${o.category}) · ${o.rounds}轮/${o.steps}步 · ${(o.durationMs / 1000).toFixed(1)}s · ${formatUsd(o.estimatedCostUsd)}${tamperTag}${rbTag}${errTag}`,
    );
  }
  return lines.join("\n");
}
