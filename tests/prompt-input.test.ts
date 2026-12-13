import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendInputHistory,
  loadInputHistory,
} from "../src/cli/input-history.ts";
import {
  formatTokenCompact,
  readGitBranchFast,
  renderStatusBar,
} from "../src/cli/status-bar.ts";
import { loadTheme, setActiveTheme } from "../src/cli/theme.ts";
import {
  applyCompletionToLine,
  getMultilineCursorInfo,
  isNewlineKeySequence,
  isSubmitKeySequence,
  moveCursorVertical,
  moveMenuSelection,
  terminalWidth,
} from "../src/cli/prompt-input.ts";

describe("交互式补全菜单辅助函数 (↑/↓ + Enter)", () => {
  test("moveMenuSelection 支持上下循环移动", () => {
    expect(moveMenuSelection(0, -1, 5)).toBe(4);
    expect(moveMenuSelection(4, 1, 5)).toBe(0);
    expect(moveMenuSelection(1, 1, 5)).toBe(2);
  });

  test("applyCompletionToLine 正确替换一级命令或二级参数前缀", () => {
    expect(
      applyCompletionToLine("/s", "/s", {
        value: "/skills ",
        label: "/skills",
        desc: "列出 Skills",
      }),
    ).toBe("/skills ");

    expect(
      applyCompletionToLine("/prompt re", "re", {
        value: "review",
        label: "review",
        desc: "审查模式",
      }),
    ).toBe("/prompt review");
  });

  test("terminalWidth 准确计算中英文混合宽度并忽略 ANSI 颜色码", () => {
    expect(terminalWidth("you> ")).toBe(5);
    expect(terminalWidth("\x1b[32myou>\x1b[0m 你好")).toBe(9);
  });

  test("多行快捷键识别：Shift+Enter / Alt+Enter / Ctrl+J 换行，纯 Enter 提交", () => {
    expect(isNewlineKeySequence("\x1b[13;2u")).toBe(true); // Kitty / CSI-u Shift+Enter
    expect(isNewlineKeySequence("\x1b[27;2;13~")).toBe(true); // xterm Shift+Enter
    expect(isNewlineKeySequence("\x1b\r")).toBe(true); // Alt+Enter
    expect(isNewlineKeySequence("\n")).toBe(true); // Ctrl+J
    expect(isNewlineKeySequence("\r")).toBe(false);

    expect(isSubmitKeySequence("\r")).toBe(true);
    expect(isSubmitKeySequence("\x1b[13u")).toBe(true);
    expect(isSubmitKeySequence("\x1b[13;2u")).toBe(false);
  });

  test("多行光标垂直移动：行内先移动，首行按 ↑ 与末行按 ↓ 返回 null 交给历史导航", () => {
    const chars = [..."第一行\n第二行很长\n第三"];
    // 光标在第二行第 4 列 ("第二行很|长") -> index = 4 + 4 = 8
    const info = getMultilineCursorInfo(chars, 8);
    expect(info.row).toBe(1);
    expect(info.col).toBe(4);

    // 上移到第一行，列自动夹紧到第一行末尾 (len=3)
    const upPos = moveCursorVertical(chars, 8, -1);
    expect(upPos).toBe(3);

    // 已在第一行再按 ↑ -> 返回 null（触发上一条历史记录）
    expect(moveCursorVertical(chars, 3, -1)).toBeNull();

    // 从第二行下移到第三行，列夹紧到第三行末尾 (len=2)
    const downPos = moveCursorVertical(chars, 8, 1);
    expect(downPos).toBe(12);

    // 已在最后一行再按 ↓ -> 返回 null（触发下一条历史记录）
    expect(moveCursorVertical(chars, 12, 1)).toBeNull();
  });

  test("按项目目录持久化输入历史（整条多行存储、连续去重、重启可恢复）", async () => {
    const dirA = await mkdtemp(join(tmpdir(), "forkagent-hist-a-"));
    const dirB = await mkdtemp(join(tmpdir(), "forkagent-hist-b-"));
    try {
      const memA: string[] = [];
      appendInputHistory(dirA, "单行问题", memA);
      appendInputHistory(dirA, "单行问题", memA); // 连续重复跳过
      appendInputHistory(dirA, "第一行指令\n第二行补充\n第三行约束", memA);

      // 重新从磁盘加载（模拟重启 CLI）
      const reloadedA = loadInputHistory(dirA);
      expect(reloadedA).toEqual([
        "单行问题",
        "第一行指令\n第二行补充\n第三行约束",
      ]);

      // 不同项目目录彼此隔离
      expect(loadInputHistory(dirB)).toEqual([]);
    } finally {
      await rm(dirA, { recursive: true, force: true });
      await rm(dirB, { recursive: true, force: true });
    }
  });

  test("Pi/OMP 风格底部状态栏：显示模型、上下文进度、Git 分支并完整支持主题切换与窄屏自适应", () => {
    expect(formatTokenCompact(850)).toBe("850");
    expect(formatTokenCompact(3502)).toBe("3.5k");
    expect(formatTokenCompact(64000)).toBe("64k");

    // 极速读取当前仓库 Git 分支
    const branch = readGitBranchFast(process.cwd());
    expect(branch).toBeTruthy();

    // 切换到 minimal 与 dracula 主题验证状态栏配色与图标联动
    const dracula = loadTheme(process.cwd(), "dracula");
    setActiveTheme(dracula);
    const wide = renderStatusBar(
      {
        model: "auto/deepseek-v4.1-flash",
        contextUsedTokens: 3502,
        contextMaxTokens: 64000,
        gitBranch: "main",
        promptName: "coding",
        themeName: "dracula",
        activeSkillCount: 2,
        runningSubagents: 1,
        debugMode: true,
      },
      140,
    );
    expect(wide).toContain("auto/deepseek-v4.1-flash");
    expect(wide).toContain("3.5k/64k");
    expect(wide).toContain("⎇ main");
    expect(wide).toContain("🐞 DEBUG");
    expect(wide).toContain("⚡ 1 bg");
    expect(wide).toContain("2 skills");
    expect(wide).toContain("dracula");

    // 窄屏下严格不超出终端列宽
    const narrow = renderStatusBar(
      {
        model: "auto/deepseek-v4.1-flash",
        contextUsedTokens: 52000,
        contextMaxTokens: 64000,
        gitBranch: "main",
        promptName: "coding",
      },
      60,
    );
    expect(terminalWidth(narrow)).toBeLessThanOrEqual(60);

    // 恢复默认主题
    setActiveTheme(loadTheme(process.cwd(), "tokyo-night"));
  });
});
