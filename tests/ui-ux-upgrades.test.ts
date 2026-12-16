import { describe, expect, test } from "bun:test";
import { formatHelpText } from "../src/cli/commands.ts";
import { renderToolDiffPreview } from "../src/cli/diff-render.ts";
import {
  renderMarkdownTable,
  renderMarkdownText,
} from "../src/cli/markdown.ts";
import {
  highlightQueryMatch,
  padByTerminalWidth,
  searchInputHistory,
  terminalWidth,
} from "../src/cli/prompt-input.ts";
import { renderStatusBar } from "../src/cli/status-bar.ts";
import { loadTheme } from "../src/cli/theme.ts";
import {
  formatDurationHuman,
  formatToolArgsPreview,
} from "../src/cli/turn-runner.ts";
import { WEB_UI_HTML } from "../src/rpc/web-ui.ts";

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("UI/UX 深度升级回归测试", () => {
  test("formatToolArgsPreview 表驱动语义化提炼各类工具参数并兼容非 JSON 回退", () => {
    expect(
      formatToolArgsPreview(
        JSON.stringify({ path: "src/cli/repl.ts", startLine: 10, endLine: 40 }),
        "read",
      ),
    ).toBe("src/cli/repl.ts:10-40");

    expect(
      formatToolArgsPreview(JSON.stringify({ command: "bun test" }), "bash"),
    ).toBe("`bun test`");

    expect(
      formatToolArgsPreview(
        JSON.stringify({ pattern: "renderStatusBar", path: "src/cli" }),
        "grep",
      ),
    ).toBe('"renderStatusBar" in src/cli');

    expect(
      formatToolArgsPreview(
        JSON.stringify({ paths: ["a.ts", "b.ts", "c.ts", "d.ts"] }),
        "batch_read",
      ),
    ).toBe("a.ts, b.ts (+2)");

    expect(
      formatToolArgsPreview(JSON.stringify({ path: "README.md" }), "custom_tool"),
    ).toBe("README.md");

    expect(formatToolArgsPreview("{invalid json", "read")).toBe("{invalid json");
  });

  test("formatDurationHuman 人性化格式化毫秒、秒与分钟耗时", () => {
    expect(formatDurationHuman(42)).toBe("42ms");
    expect(formatDurationHuman(1840)).toBe("1.8s");
    expect(formatDurationHuman(72_000)).toBe("1m12s");
  });

  test("renderToolDiffPreview 渲染双栏行号 gutter 与迷你变更比例条", () => {
    const out = renderToolDiffPreview(
      "edit",
      JSON.stringify({
        path: "src/app.ts",
        old_string: "const a = 1;\nconst b = 2;\nconst c = 3;",
        new_string: "const a = 1;\nconst b = 20;\nconst c = 3;\nconst d = 4;",
      }),
    );
    expect(out).not.toBeNull();
    const plain = stripAnsi(out!);
    expect(plain).toContain("╭─ src/app.ts");
    expect(plain).toContain("+2 -1");
    expect(plain).toContain("━");
    expect(plain).toContain("2    │ - const b = 2;");
    expect(plain).toContain("   2 │ + const b = 20;");
    expect(plain).toContain("╰─");
  });

  test("Markdown 渲染支持删除线、任务复选框、Callout 与窄屏表格列宽自适应", () => {
    const md = [
      "保留 ~~废弃方案~~ 并采用新方案",
      "- [x] 完成补全对齐",
      "- [ ] 补充文档示例",
      "> [!WARNING] 请勿跳过门禁",
    ].join("\n");
    const plain = stripAnsi(renderMarkdownText(md));
    expect(plain).toContain("废弃方案");
    expect(plain).not.toContain("~~");
    expect(plain).toContain("☑ 完成补全对齐");
    expect(plain).toContain("☐ 补充文档示例");
    expect(plain).toContain("┃ ▲ 注意 请勿跳过门禁");

    // 窄终端（60 列）下超宽表格自动压缩列宽且每行视觉宽度 <= 60
    const wideTable = [
      "| 模块路径 | 详细说明与实现原理介绍 | 状态 |",
      "| :--- | :--- | :--- |",
      "| src/cli/prompt-input.ts | 这是一段非常非常长的中文描述用于验证窄屏表格不会折行炸裂 | OK |",
    ];
    const rendered = renderMarkdownTable(wideTable, undefined, 60);
    for (const line of rendered.split("\n")) {
      expect(terminalWidth(line)).toBeLessThanOrEqual(60);
    }
  });

  test("padByTerminalWidth、highlightQueryMatch 与 searchInputHistory 支撑中文对齐与 Ctrl+R 搜历史", () => {
    const cjkPadded = padByTerminalWidth("中文命令", 12);
    expect(terminalWidth(cjkPadded)).toBe(12);

    const hl = highlightQueryMatch("Hello World", "world", "[", "]");
    expect(hl).toBe("Hello [World]");

    const hits = searchInputHistory(
      ["bun test", "fix ui layout", "bun test", "git status", "UI polish"],
      "ui",
    );
    expect(hits).toEqual(["UI polish", "fix ui layout"]);

    const allDedup = searchInputHistory(["a", "b", "a"], "");
    expect(allDedup).toEqual(["a", "b"]);
  });

  test("renderStatusBar 采用细实线进度条并在窄屏下严格不超宽", () => {
    const wide = renderStatusBar(
      {
        model: "deepseek-chat",
        contextUsedTokens: 32000,
        contextMaxTokens: 64000,
        gitBranch: "main",
      },
      140,
    );
    const plainWide = stripAnsi(wide);
    expect(plainWide).toContain("━━━━────");
    expect(plainWide).toContain("Ctrl+R 搜历史");
    expect(terminalWidth(wide)).toBeLessThanOrEqual(140);
  });

  test("新增 github-light 浅色主题与 nord 护眼主题可正常加载", () => {
    const light = loadTheme(process.cwd(), "github-light");
    expect(light.name).toBe("github-light");
    expect(light.colors.primary).toBe("\x1b[38;2;9;105;218m");
    expect(light.colors.statusBg).toBe("\x1b[48;2;234;238;242m");

    const nord = loadTheme(process.cwd(), "nord");
    expect(nord.name).toBe("nord");
    expect(nord.colors.primary).toBe("\x1b[38;2;136;192;208m");
  });

  test("formatHelpText 输出 A+ 分组排版并包含快捷键速查", () => {
    const help = stripAnsi(formatHelpText());
    expect(help).toContain("命令速查");
    expect(help).toContain("树形会话与分叉");
    expect(help).toContain("Ctrl+R");
    expect(help).toContain("Shift+Enter 换行");
  });

  test("Web UI 支持深浅双主题切换、Toast 通知栈、快捷 Prompt Chips 与 Esc 关弹窗", () => {
    expect(WEB_UI_HTML).toContain('html[data-theme="light"]');
    expect(WEB_UI_HTML).toContain('id="btn-theme"');
    expect(WEB_UI_HTML).toContain('id="toast-stack"');
    expect(WEB_UI_HTML).toContain("showToast(");
    expect(WEB_UI_HTML).toContain("quick-chip");
    expect(WEB_UI_HTML).toContain('e.key !== "Escape"');
  });
});
