import { existsSync } from "node:fs";
import { basename } from "node:path";
import { getProjectDataDir } from "../paths.ts";
import type { PermissionMode } from "../agent/permission.ts";
import { loadPlan, updatePlanStatus } from "../agent/plan-store.ts";
import { ANSI } from "./turn-runner.ts";

export function buildGrillMePrompt(rawTopic: string): string {
  const topicText =
    rawTopic.trim() || "当前项目架构与下一步改造需求（请先了解现状后向我提问）";
  return (
    `[Grill-Me 逐题交互式设计拷问指令] 当前处于只读 Plan 模式，严禁修改任何文件或执行写命令。\n` +
    `严格遵守「一次只问一题（One Question at a Time）」访谈纪律：\n` +
    `1. 如需了解代码现状，最多用 1~3 步并行只读工具（glob / grep / read / batch_read / git_info）快速摸底，不要过度调研；\n` +
    `2. **每次提问请优先直接调用 ask_user 工具**（终端会自动弹出支持单选/多选、焦点说明区、鼠标点击与自定义填写的交互卡片！），每次只抛 1 个最核心的问题（2~4 个简洁选项，每项建议传 \`{ label, description }\` 说明利弊，推荐项排第 1 并标「(推荐)」，同时传 \`step\` 与 \`totalSteps\` 展示进度；若需用户多选请设 \`multiSelect: true\`），严禁一次塞多道题；\n` +
    `3. 拿到 ask_user 返回的用户决定后，根据该决定**动态调整下一个 ask_user 问题和选项**（剪掉无关分支，深入已选方向的关键取舍）；\n` +
    `4. 通常 2~4 轮把核心决策对齐后，停止调用 ask_user，输出完整、可直接 /proceed 执行的结构化最终 Plan。\n\n` +
    `待拷问主题：${topicText}`
  );
}

export interface PlanSlashOutcome {
  handled: true;
  nextPermissionMode: PermissionMode;
  userInputForTurn: string;
  executingPlanFile?: string | null;
}

const PLAN_CONTROL_SUBCMDS = new Set([
  "on",
  "off",
  "list",
  "reject",
  "cancel",
  "clean",
]);

/**
 * 解析并处理 `/grill-me`、`/plan <任务>` 与 `/proceed` 规划执行闭环指令；
 * 未命中时返回 null 交由后续斜杠命令处理。
 */
export function resolvePlanSlashDirective(params: {
  trimmed: string;
  firstTok: string;
  restToks: string[];
  cwd: string;
  currentPlanFile: string | null;
  planRetentionDays: number;
}): PlanSlashOutcome | null {
  const { trimmed, firstTok, restToks, cwd, currentPlanFile, planRetentionDays } =
    params;
  const cmd = firstTok.toLowerCase();

  // 1. /grill-me <需求> 或 /plan /grill-me <需求>
  if (
    cmd === "/grill-me" ||
    (cmd === "/plan" &&
      restToks.length > 0 &&
      restToks[0]!.toLowerCase() === "/grill-me")
  ) {
    const rawTopic =
      cmd === "/plan"
        ? trimmed.replace(/^\/plan\s+\/grill-me\b/i, "").trim()
        : trimmed.replace(/^\/grill-me\b/i, "").trim();
    console.log(
      `${ANSI.yellow}🔥 [Grill-Me 逐题拷问 · 只读 Plan 模式]${ANSI.reset} ${ANSI.dim}每轮只问 1 个关键决策，根据你的回答动态推进，对齐后再出最终 Plan${ANSI.reset}`,
    );
    return {
      handled: true,
      nextPermissionMode: "plan",
      userInputForTurn: buildGrillMePrompt(rawTopic),
    };
  }

  // 2. /plan <任务描述>（非控制子命令）
  if (
    cmd === "/plan" &&
    restToks.length > 0 &&
    !PLAN_CONTROL_SUBCMDS.has(restToks[0]!.toLowerCase())
  ) {
    const planTask = trimmed.slice(firstTok.length).trim();
    console.log(
      `${ANSI.yellow}📋 [已开启只读 Plan 模式]${ANSI.reset} ${ANSI.dim}正在只读调研并制定方案（不会修改文件，确认后可输入 /plan off 恢复执行）${ANSI.reset}`,
    );
    return {
      handled: true,
      nextPermissionMode: "plan",
      userInputForTurn:
        `[Plan 只读规划指令] 当前处于只读 Plan 模式，禁止修改任何文件或执行写命令。` +
        `调研纪律：最多用 3~5 步并行只读工具（glob / grep / read / batch_read / git_info）快速摸清核心结构，不要陷入逐文件精读，尽快收束并输出结构清晰的实施计划（包含：现状诊断、按优先级排列的改造方案、涉及文件与步骤、验证方式），末尾等待用户确认后再动手。\n\n` +
        `用户需求：${planTask}`,
    };
  }

  // 3. /proceed / /plando / /go
  if (cmd === "/proceed" || cmd === "/plando" || cmd === "/go") {
    let rawNote = trimmed.slice(firstTok.length).trim();
    let nextMode: PermissionMode = "auto";
    if (rawNote === "--ask" || rawNote.startsWith("--ask ")) {
      nextMode = "ask";
      rawNote = rawNote.slice("--ask".length).trim();
    }
    const modeLabel =
      nextMode === "ask" ? "ask（每步写操作询问审批）" : "auto（自动执行）";

    let planFileToRun = currentPlanFile;
    const firstNoteTok = rawNote.split(/\s+/)[0] ?? "";
    if (firstNoteTok.endsWith(".md")) {
      const safeFileName = basename(firstNoteTok);
      const candidate = getProjectDataDir(cwd, "plans", safeFileName);
      if (safeFileName === firstNoteTok && existsSync(candidate)) {
        planFileToRun = candidate;
        rawNote = rawNote.slice(firstNoteTok.length).trim();
      }
    }

    let planContext = "";
    let executingPlanFile: string | null | undefined;
    if (planFileToRun && existsSync(planFileToRun)) {
      const rec = loadPlan(planFileToRun, planRetentionDays);
      if (rec?.body) {
        updatePlanStatus(planFileToRun, "running");
        executingPlanFile = planFileToRun;
        planContext = `\n\n[已批准的方案原文 (${rec.fileName})]:\n${rec.body}`;
      }
    }

    console.log(
      `${ANSI.green}🚀 [已批准计划 · 切换至 ${modeLabel}]${ANSI.reset} ${ANSI.dim}${planFileToRun ? `(${planFileToRun}) ` : ""}开始按方案逐步实现并运行测试验证...${ANSI.reset}`,
    );
    const scopeClause = rawNote ? `\n用户补充执行范围/要求：${rawNote}` : "";
    return {
      handled: true,
      nextPermissionMode: nextMode,
      executingPlanFile,
      userInputForTurn:
        `[执行批准指令] 用户已批准本会话的 Plan 方案，已自动解除只读限制（当前模式: ${nextMode}）。` +
        `请先调用 update_tasks 建立 3~8 项核心步骤清单，随后严格按计划逐步实现并在每完成一步时更新 update_tasks 状态，每阶段务必运行测试确保通过。${scopeClause}${planContext}`,
    };
  }

  return null;
}
