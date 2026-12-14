import { describe, expect, test } from "bun:test";
import {
  BottomDock,
  buildAttachScrollRegionSeq,
  buildDetachScrollRegionSeq,
  buildPaintDockSeq,
  buildResizeScrollRegionSeq,
  getBottomDockRepaintSequence,
  isBottomDockActive,
  MIN_DOCK_ROWS,
  type DockOutputStream,
} from "../src/cli/bottom-dock.ts";
import { terminalWidth } from "../src/cli/prompt-input.ts";
import {
  AI_SPINNER_FRAMES,
  formatTokenCompact,
  renderStatusBar,
} from "../src/cli/status-bar.ts";

class MockTtyStream implements DockOutputStream {
  isTTY: boolean;
  rows: number;
  columns: number;
  writes: string[] = [];
  private listeners = new Set<() => void>();

  constructor(opts: { isTTY?: boolean; rows?: number; columns?: number } = {}) {
    this.isTTY = opts.isTTY ?? true;
    this.rows = opts.rows ?? 30;
    this.columns = opts.columns ?? 100;
  }

  write(chunk: string): boolean {
    this.writes.push(chunk);
    return true;
  }

  on(_event: "resize", listener: () => void): void {
    this.listeners.add(listener);
  }

  off(_event: "resize", listener: () => void): void {
    this.listeners.delete(listener);
  }

  emitResize(rows: number, columns: number): void {
    this.rows = rows;
    this.columns = columns;
    for (const fn of this.listeners) fn();
  }
}

describe("BottomDock ANSI 固定贴底状态栏", () => {
  test("纯函数生成正确的 DECSTBM 滚动区与原子重绘序列", () => {
    expect(buildAttachScrollRegionSeq(30)).toBe("\n\x1b[1A\x1b7\x1b[1;29r\x1b8");
    expect(buildResizeScrollRegionSeq(40)).toBe("\x1b7\x1b[1;39r\x1b8");
    expect(buildPaintDockSeq(30, "STATUS")).toBe("\x1b7\x1b[30;1H\x1b[2KSTATUS\x1b8");
    expect(buildDetachScrollRegionSeq(30)).toBe("\x1b7\x1b[30;1H\x1b[2K\x1b[r\x1b8");
  });

  test("非 TTY 或过矮终端自动静默退化，不输出控制序列", () => {
    const nonTty = new MockTtyStream({ isTTY: false, rows: 30, columns: 100 });
    const dock1 = new BottomDock({
      stream: nonTty,
      renderLine: () => "STATUS",
      registerExitHook: false,
    });
    dock1.attach();
    expect(dock1.isActive()).toBe(false);
    expect(isBottomDockActive()).toBe(false);
    expect(getBottomDockRepaintSequence()).toBe("");
    expect(nonTty.writes.length).toBe(0);
    dock1.detach();

    const tinyTty = new MockTtyStream({
      isTTY: true,
      rows: MIN_DOCK_ROWS - 1,
      columns: 80,
    });
    const dock2 = new BottomDock({
      stream: tinyTty,
      renderLine: () => "STATUS",
      registerExitHook: false,
    });
    dock2.attach();
    expect(dock2.isActive()).toBe(false);
    expect(tinyTty.writes.length).toBe(0);
    dock2.detach();
  });

  test("TTY 生命周期：attach 锁定滚动区、repaint 零闪烁、resize 自适应、detach 完整还原", () => {
    const tty = new MockTtyStream({ isTTY: true, rows: 30, columns: 100 });
    let label = "IDLE";
    const dock = new BottomDock({
      stream: tty,
      renderLine: (cols) => `${label}@${cols}`,
      registerExitHook: false,
    });

    dock.attach();
    expect(dock.isActive()).toBe(true);
    expect(isBottomDockActive()).toBe(true);
    expect(tty.writes[0]).toBe(
      `${buildAttachScrollRegionSeq(30)}${buildPaintDockSeq(30, "IDLE@100")}`,
    );

    // 模拟 prompt-input CLEAR_TO_END 后的原子重绘序列
    label = "AI_RUN";
    expect(getBottomDockRepaintSequence()).toBe(
      buildPaintDockSeq(30, "AI_RUN@100"),
    );

    // 终端拉高（30 -> 40）：清除旧底行 30，重设滚动区 1..39，绘制新底行 40
    tty.emitResize(40, 120);
    const resizeWrite = tty.writes[tty.writes.length - 1]!;
    expect(resizeWrite).toContain("\x1b7\x1b[30;1H\x1b[2K\x1b8");
    expect(resizeWrite).toContain("\x1b[1;39r");
    expect(resizeWrite).toContain("\x1b[40;1H\x1b[2KAI_RUN@120");

    // 终端压扁到小于最小阈值：自动解除滚动区
    tty.emitResize(5, 80);
    expect(dock.isActive()).toBe(false);
    expect(tty.writes[tty.writes.length - 1]).toBe("\x1b[r");

    // 恢复正常高度：自动重新激活
    tty.emitResize(24, 90);
    expect(dock.isActive()).toBe(true);
    expect(tty.writes[tty.writes.length - 1]).toContain("\x1b[1;23r");
    expect(tty.writes[tty.writes.length - 1]).toContain("\x1b[24;1H\x1b[2KAI_RUN@90");

    // 卸载：清理底行并恢复全屏滚动区
    dock.detach();
    expect(dock.isActive()).toBe(false);
    expect(isBottomDockActive()).toBe(false);
    expect(tty.writes[tty.writes.length - 1]).toBe(
      buildDetachScrollRegionSeq(24),
    );
  });
});

describe("renderStatusBar 单行融合 AI 实时过程状态", () => {
  const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

  test("AI 执行态将 Spinner、阶段、耗时放在最左侧，并显示 Ctrl+C 中断提示", () => {
    const out = renderStatusBar(
      {
        model: "gemini-2.5-pro",
        contextUsedTokens: 12000,
        contextMaxTokens: 128000,
        gitBranch: "main",
        aiActivity: {
          label: "工具 [run_command]",
          startedAt: 0,
          elapsedMs: 2340,
          frameIndex: 2,
        },
      },
      120,
    );
    const plain = stripAnsi(out);
    const expectedFrame = AI_SPINNER_FRAMES[2]!;
    expect(plain).toContain(`${expectedFrame} 工具 [run_command] 2.3s`);
    expect(plain).toContain("Ctrl+C 中断");
    expect(plain).toContain("gemini-2.5-pro");
    expect(plain).not.toContain("Shift+Enter");
    // AI 过程状态严格位于模型名左侧
    expect(plain.indexOf(expectedFrame)).toBeLessThan(
      plain.indexOf("gemini-2.5-pro"),
    );
    expect(terminalWidth(out)).toBeLessThanOrEqual(120);
  });

  test("窄终端下优先保留 AI 实时过程与模型名，严格单行不溢出", () => {
    const out = renderStatusBar(
      {
        model: "gpt-4.1",
        contextUsedTokens: 32000,
        contextMaxTokens: 128000,
        gitBranch: "feature/very-long-branch-name",
        aiActivity: {
          label: "执行工具 [a_very_long_mcp_tool_name_that_would_overflow]",
          startedAt: 0,
          elapsedMs: 12800,
          frameIndex: 5,
        },
      },
      48,
    );
    const plain = stripAnsi(out);
    expect(plain).toContain(AI_SPINNER_FRAMES[5]!);
    expect(plain).toContain("12.8s");
    expect(terminalWidth(out)).toBeLessThanOrEqual(48);
  });

  test("空闲态（aiActivity 为空）保持原有状态栏与快捷键提示", () => {
    const out = renderStatusBar(
      {
        model: "gemini-2.5-pro",
        contextUsedTokens: 4000,
        contextMaxTokens: 128000,
        gitBranch: "main",
        aiActivity: null,
      },
      140,
    );
    const plain = stripAnsi(out);
    expect(plain).toContain("gemini-2.5-pro");
    expect(plain).toContain("Shift+Enter 换行");
    expect(plain).not.toContain("Ctrl+C 中断");
    expect(terminalWidth(out)).toBeLessThanOrEqual(140);
  });

  test("执行期间上下文占用随 usage 回调实时增长（不再冻结在轮开始值）", () => {
    const renderAt = (used: number) =>
      stripAnsi(
        renderStatusBar(
          {
            model: "gemini-2.5-pro",
            contextUsedTokens: used,
            contextMaxTokens: 64000,
            aiActivity: { label: "第 3 步推理", startedAt: 0, elapsedMs: 1500 },
          },
          120,
        ),
      );

    // 轮开始时的底厂快照
    expect(renderAt(8000)).toContain("8k/64k");
    // usage 回调推进后的实时值：数值与进度条百分比均应随之增长
    const later = renderAt(30000);
    expect(later).toContain("30k/64k");
    expect(later).toContain("47%");
    expect(later).not.toContain("8k/64k");
  });

  test("状态栏在上下文后紧跟显示最后一次输入>输出 token 与会话总输入>输出 token", () => {
    const out = renderStatusBar(
      {
        model: "gemini-2.5-pro",
        contextUsedTokens: 12000,
        contextMaxTokens: 128000,
        tokenUsage: {
          lastPromptTokens: 3502,
          lastCompletionTokens: 420,
          totalPromptTokens: 45200,
          totalCompletionTokens: 8900,
        },
        gitBranch: "main",
      },
      160,
    );
    const plain = stripAnsi(out);
    expect(plain).toContain("3.5k>420 | 总:45.2k>8.9k");
    // 严格位于上下文百分比之后、Git 分支之前
    const ctxIdx = plain.indexOf("9%");
    const tokIdx = plain.indexOf("3.5k>420 | 总:45.2k>8.9k");
    const gitIdx = plain.indexOf("⎇ main");
    expect(ctxIdx).toBeGreaterThan(-1);
    expect(tokIdx).toBeGreaterThan(ctxIdx);
    expect(gitIdx).toBeGreaterThan(tokIdx);
    expect(terminalWidth(out)).toBeLessThanOrEqual(160);

    // 百万级累计 Token 自动缩写为 M
    expect(formatTokenCompact(1_250_000)).toBe("1.3M");
    expect(formatTokenCompact(2_000_000)).toBe("2M");
  });
});
