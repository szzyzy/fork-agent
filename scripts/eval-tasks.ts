#!/usr/bin/env bun
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  compareEvalSummaries,
  createLiveCliTaskRunner,
  formatEvalComparison,
  formatEvalSummaryTable,
  goldPatchTaskRunner,
  loadEvalTasks,
  runEvalTask,
  summarizeEvalRun,
  type EvalRunSummary,
  type TaskEvalOutcome,
} from "../src/eval/task-harness.ts";

function parseEvalCliArgs(argv: string[]) {
  let goldMode = false;
  let saveReport = false;
  let filter: string | undefined;
  let model: string | undefined;
  let maxCostUsd: number | undefined;
  let compareFiles: [string, string] | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--compare" && argv[i + 1] && argv[i + 2]) {
      compareFiles = [argv[++i]!, argv[++i]!];
      continue;
    }
    if (arg === "--gold") {
      goldMode = true;
      continue;
    }
    if (arg === "--save") {
      saveReport = true;
      continue;
    }
    if (arg === "--filter" && argv[i + 1]) {
      filter = argv[++i];
      continue;
    }
    if ((arg === "-m" || arg === "--model") && argv[i + 1]) {
      model = argv[++i];
      continue;
    }
    if (arg === "--max-cost" && argv[i + 1]) {
      const v = Number(argv[++i]);
      if (Number.isFinite(v) && v > 0) maxCostUsd = v;
    }
  }
  return { goldMode, saveReport, filter, model, maxCostUsd, compareFiles };
}

async function main() {
  const opts = parseEvalCliArgs(process.argv.slice(2));
  if (opts.compareFiles) {
    const base = JSON.parse(readFileSync(opts.compareFiles[0], "utf-8")) as EvalRunSummary;
    const cand = JSON.parse(readFileSync(opts.compareFiles[1], "utf-8")) as EvalRunSummary;
    const diff = compareEvalSummaries(base, cand);
    console.log(formatEvalComparison(diff));
    if (diff.regressed.length > 0) process.exitCode = 1;
    return;
  }
  const repoRoot = join(import.meta.dir, "..");
  const tasksDir = join(repoRoot, "eval", "tasks");
  const tasks = loadEvalTasks(tasksDir, opts.filter);

  if (tasks.length === 0) {
    console.error(`未找到匹配的 Task Eval 用例（目录: ${tasksDir}）`);
    process.exitCode = 1;
    return;
  }

  const modeLabel = opts.goldMode
    ? "GOLD 离线题目有效性校验"
    : `LIVE 真实 CLI 自治闭环${opts.model ? ` · ${opts.model}` : ""}`;
  const runner = opts.goldMode
    ? goldPatchTaskRunner
    : createLiveCliTaskRunner({
        repoRoot,
        model: opts.model,
        maxCostUsd: opts.maxCostUsd,
      });

  const outcomes: TaskEvalOutcome[] = [];
  for (const task of tasks) {
    console.log(`▶ [${task.id}] ${task.title}...`);
    const res = await runEvalTask(task, runner);
    outcomes.push(res);
  }

  const summary = summarizeEvalRun(outcomes);
  console.log(`\n${formatEvalSummaryTable(summary, modeLabel)}\n`);

  if (opts.saveReport) {
    const reportsDir = join(repoRoot, ".forkagent", "eval-reports");
    mkdirSync(reportsDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const reportPath = join(
      reportsDir,
      `task-eval-${opts.goldMode ? "gold" : "live"}-${stamp}.json`,
    );
    writeFileSync(reportPath, JSON.stringify(summary, null, 2), "utf-8");
    console.log(`已保存报告: ${reportPath}`);
  }

  if (opts.goldMode && summary.passed !== summary.total) {
    process.exitCode = 1;
  }
}

await main();
