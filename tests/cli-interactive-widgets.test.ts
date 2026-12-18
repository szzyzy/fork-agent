import { afterEach, describe, expect, test } from "bun:test";
import { formatChoiceSummaryLine } from "../src/cli/choice-picker.ts";
import {
  formatTaskDockBadge,
  renderSubagentBoardLines,
  renderTaskListCard,
  SubagentLiveBoard,
} from "../src/cli/live-widgets.ts";
import { renderStatusBar } from "../src/cli/status-bar.ts";
import { createAskUserTool } from "../src/tools/ask-user.ts";
import { clearActiveTasks, createUpdateTasksTool, getActiveTasks } from "../src/tools/tasks.ts";

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");

afterEach(() => {
  clearActiveTasks();
});

describe("CLI 交互体验升级（Subagent 树形看板 / Task List / Grill-Me 决策卡片）", () => {
  test("SubagentLiveBoard 渲染多路树形进度、Worktree 分支与 TTY 原地刷新序列", () => {
    const lanes = [
      { id: "researcher#1", label: "researcher#1", status: "done" as const, step: 4, maxSteps: 8, elapsedMs: 3200, costUsd: 0.0012, detail: "已定位 3 处入口" },
      { id: "coder#2", label: "coder#2", status: "running" as const, step: 2, maxSteps: 10, tool: "edit", elapsedMs: 6500, worktreeBranch: "subagent/coder-1" },
    ];
    const lines = renderSubagentBoardLines(lanes, { maxCols: 100, frameIndex: 1, finalized: false });
    const plain = stripAnsi(lines.join("\n"));
    expect(plain).toContain("Subagent 进度");
    expect(plain).toContain("├─ ✓ researcher#1");
    expect(plain).toContain("└─ ◓ coder#2");
    expect(plain).toContain("[wt:subagent/coder-1]");

    const chunks: string[] = [];
    const board = new SubagentLiveBoard({ isTTY: true, columns: 100, write: (s) => chunks.push(s) });
    board.update(lanes);
    board.update([{ ...lanes[0]! }, { ...lanes[1]!, status: "done", detail: "修改完成" }]);
    board.finalize();
    // 第 2 次更新必须使用 \x1b[3A 原地上移覆盖，防止刷屏；固化后附带 Worktree 合并命令提示
    expect(chunks[1]).toContain("\x1b[3A");
    expect(stripAnsi(chunks[2]!)).toContain("2/2 成功");
    expect(stripAnsi(chunks[2]!)).toContain("git merge subagent/coder-1");
  });

  test("update_tasks 工具维护进度清单、渲染 74 列任务卡并联动 StatusBar 底栏胶囊", async () => {
    const tool = createUpdateTasksTool();
    const res = await tool.execute(
      {
        tasks: [
          { title: "修复 Web UI 语法", status: "done", detail: "12s" },
          { title: "补齐 Subagent 树形看板", status: "in_progress" },
          { title: "运行全量验证", status: "pending" },
        ],
      },
      { cwd: process.cwd() },
    );
    expect(res.isError).toBeUndefined();
    expect(res.output).toContain("1/3 已完成");

    const tasks = getActiveTasks();
    const card = stripAnsi(renderTaskListCard(tasks, { maxCols: 74 }));
    expect(card).toContain("任务进度");
    expect(card).toContain("1/3 (33%)");
    expect(card).toContain("✓ 1. 修复 Web UI 语法");
    expect(card).toContain("◐ 2. 补齐 Subagent 树形看板");

    const badge = formatTaskDockBadge(tasks);
    expect(badge).toContain("[1/3] ◐ 补齐 Subagent");

    const bar = stripAnsi(
      renderStatusBar(
        {
          model: "glm-5.4",
          contextUsedTokens: 12000,
          contextMaxTokens: 128000,
          activeTaskBadge: badge,
          runningSubagents: 2,
        },
        120,
      ),
    );
    expect(bar).toContain("[1/3] ◐");
    expect(bar).toContain("⚡ 2 bg");
  });

  test("ask_user 支持多选、结构化选项、进度徽章 Q2/4 与 skipToPlan 快捷出口，并生成带题干折叠留痕", async () => {
    let capturedReq: Record<string, unknown> | null = null;
    const tool = createAskUserTool(async (req) => {
      capturedReq = req as unknown as Record<string, unknown>;
      return { cancelled: false, answer: "", skipToPlan: true };
    });

    const res = await tool.execute(
      {
        question: "需要覆盖哪些模块？",
        options: [
          { label: "CLI 交互 (推荐)", description: "升级 ask_user 与树形看板" },
          { label: "Web UI", description: "同步多路 Subagent 渲染" },
        ],
        multiSelect: true,
        step: 2,
        totalSteps: 4,
      },
      { cwd: process.cwd() },
    );

    expect(capturedReq).not.toBeNull();
    expect((capturedReq as unknown as { multiSelect: boolean }).multiSelect).toBe(true);
    expect((capturedReq as unknown as { stepBadge: string }).stepBadge).toBe("Q2/4");
    expect(res.output).toContain("直接输出完整、可执行的最终 Plan");

    const summary = stripAnsi(
      formatChoiceSummaryLine(
        { question: "需要覆盖哪些模块？", stepBadge: "Q2/4" },
        { cancelled: false, isCustom: false, answer: "A. CLI 交互；B. Web UI" },
      ),
    );
    expect(summary).toContain("[Q2/4]");
    expect(summary).toContain("需要覆盖哪些模块？ → A. CLI 交互；B. Web UI");
  });
});
