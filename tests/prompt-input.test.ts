import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractImageAttachmentsFromText } from "../src/cli/clipboard.ts";
import { computeSlashCompletions } from "../src/cli/commands.ts";
import {
  detectInlineImageProtocol,
  formatTokenPreviewLines,
  readPngDimensions,
  renderInlineImage,
} from "../src/cli/preview.ts";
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
  expandTokensForSubmit,
  findAtomicTokenSpan,
  findClickedTokenByColumn,
  formatCollapsedTextToken,
  formatImageToken,
  getMultilineCursorInfo,
  isNewlineKeySequence,
  isPasteShortcutSequence,
  isSubmitKeySequence,
  moveCursorVertical,
  moveMenuSelection,
  parseSgrMouseEvent,
  shouldCollapsePastedText,
  terminalWidth,
  unfoldTextTokensInBuffer,
  type PasteToken,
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

  test("CLI 路径 Tab 自动补全：支持句子内相对路径、目录优先、跳过 .git/node_modules 且不误拦行首 /命令", () => {
    const ctx = {
      getPromptProfiles: () => [],
      getSkills: () => [],
      getCachedModels: () => [],
      getCwd: () => process.cwd(),
    };

    // 句子中补全 src/cli/st -> src/cli/status-bar.ts
    const res1 = computeSlashCompletions("帮我看看 src/cli/st", ctx);
    expect(res1.completions).toContain("src/cli/status-bar.ts ");
    expect(res1.candidates[0]?.label).toContain("📄");

    // 补全 ./pro -> ./prompts/（目录带 📁 与尾斜杠）
    const res2 = computeSlashCompletions("/prompt ./pro", ctx);
    expect(res2.completions).toContain("./prompts/");
    expect(res2.candidates[0]?.label).toContain("📁");

    // 行首 /hel 依然走斜杠命令补全，不误当成根目录路径
    const res3 = computeSlashCompletions("/hel", ctx);
    expect(res3.completions).toEqual(["/help "]);
  });

  test("拖入/粘贴图片路径自动解析为多模态 ImageAttachment（含引号与转义空格）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "forkagent-img-"));
    try {
      // 写入极简 1x1 PNG 合法字节头
      const pngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      const imgFile = join(dir, "my screen.png");
      await writeFile(imgFile, pngBytes);

      const escapedPath = imgFile.replace(/ /g, "\\ ");
      const atts = extractImageAttachmentsFromText(
        `帮我看看这张图 ${escapedPath} 哪里错位了`,
        dir,
      );
      expect(atts.length).toBe(1);
      expect(atts[0]?.mimeType).toBe("image/png");
      expect(atts[0]?.label).toBe("my screen.png");
      expect(atts[0]?.dataBase64).toBe(pngBytes.toString("base64"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("粘贴快捷键（含 Kitty Ctrl+V/Cmd+V）、长文本折叠令牌与一键原子删除/展开", () => {
    // 兼容传统 Ctrl+V、Kitty CSI-u（含 CapsLock/NumLock 干扰位与 :1 press / :3 release）与 xterm modifyOtherKeys
    expect(isPasteShortcutSequence("\x16")).toBe(true);
    expect(isPasteShortcutSequence("\x1b[118;5u")).toBe(true);
    expect(isPasteShortcutSequence("\x1b[118;9u")).toBe(true);
    expect(isPasteShortcutSequence("\x1b[118;9:1u")).toBe(true); // Cmd+V press
    expect(isPasteShortcutSequence("\x1b[118;9:3u")).toBe(false); // key release 忽略
    expect(isPasteShortcutSequence("\x1b[118;137u")).toBe(true); // Cmd+V + NumLock(128)
    expect(isPasteShortcutSequence("\x1b[118::118;9u")).toBe(true); // 带 base layout key
    expect(isPasteShortcutSequence("\x1b[27;9;118~")).toBe(true); // xterm modifyOtherKeys Cmd+V
    expect(isPasteShortcutSequence("v")).toBe(false);
    expect(isNewlineKeySequence("\x1b[13;130u")).toBe(true); // Shift+Enter + NumLock(128)

    // 短文本不折叠；超过 6 行或超过 400 字自动折叠
    expect(shouldCollapsePastedText("短文本\n第二行")).toBe(false);
    const longByLines = Array.from({ length: 10 }, (_, i) => `line-${i + 1}`).join("\n");
    expect(shouldCollapsePastedText(longByLines)).toBe(true);
    expect(shouldCollapsePastedText("a".repeat(450))).toBe(true);

    const textTokenStr = formatCollapsedTextToken(1, longByLines);
    const imgTokenStr = formatImageToken(2, "shot.png");
    expect(textTokenStr).toContain("10行");
    expect(imgTokenStr).toBe("[🖼 #2 shot.png]");

    const tokens: PasteToken[] = [
      { id: 1, kind: "text", token: textTokenStr, text: longByLines },
      {
        id: 2,
        kind: "image",
        token: imgTokenStr,
        image: { mimeType: "image/png", dataBase64: "AAA", label: "shot.png" },
      },
    ];

    // Backspace 光标在图片令牌末尾 -> 精准命中整块范围
    const chars = [...`看看 ${textTokenStr} 和 ${imgTokenStr}`];
    const span = findAtomicTokenSpan(chars, chars.length, tokens, "backspace");
    expect(span).not.toBeNull();
    expect(span!.token.id).toBe(2);
    expect(chars.slice(span!.start, span!.end).join("")).toBe(imgTokenStr);

    // 模拟删除图片令牌后提交：只展开保留的长文本令牌，已删图片不再附带
    chars.splice(span!.start, span!.end - span!.start);
    const expanded = expandTokensForSubmit(chars.join(""), tokens);
    expect(expanded.text).toContain("line-10");
    expect(expanded.text).not.toContain(textTokenStr);
    expect(expanded.images.length).toBe(0);
  });

  test("多模态附件预览：PNG 零子进程尺寸解析、Kitty/iTerm2 内联图序列与 Ctrl+O 预览面板", () => {
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    expect(readPngDimensions(pngBytes)).toEqual({ width: 1, height: 1 });

    expect(detectInlineImageProtocol({ GHOSTTY_RESOURCES_DIR: "/app" })).toBe("kitty");
    expect(detectInlineImageProtocol({ TERM_PROGRAM: "iTerm.app" })).toBe("iterm2");
    expect(detectInlineImageProtocol({ TERM_PROGRAM: "Apple_Terminal" })).toBe("none");

    const att = {
      mimeType: "image/png",
      dataBase64: pngBytes.toString("base64"),
      label: "demo.png",
      sizeBytes: pngBytes.byteLength,
    };
    const kittySeq = renderInlineImage(att, { protocol: "kitty" });
    expect(kittySeq).toContain("\x1b_Ga=T,f=100");
    const itermSeq = renderInlineImage(att, { protocol: "iterm2" });
    expect(itermSeq).toContain("\x1b]1337;File=");

    const previewLines = formatTokenPreviewLines(
      [
        { id: 1, kind: "image", token: "[🖼 #1 demo.png]", image: att },
        {
          id: 2,
          kind: "text",
          token: "[📋 #2 8行/80字]",
          text: "L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8",
        },
      ],
      100,
    );
    const joined = previewLines.join("\n");
    expect(joined).toContain("1×1");
    expect(joined).toContain("1│ L1");
    expect(joined).toContain("Ctrl+X 展开编辑文字");
    expect(joined).toContain("Ctrl+P 弹窗看原图");

    // 验证 Ctrl+X 原地展开折叠长文本为可修改多行原文（同时保留图片令牌不动）
    const unfolded = unfoldTextTokensInBuffer(
      "请帮我改一下 [📋 #2 8行/80字] 和 [🖼 #1 demo.png]",
      [
        { id: 1, kind: "image", token: "[🖼 #1 demo.png]", image: att },
        {
          id: 2,
          kind: "text",
          token: "[📋 #2 8行/80字]",
          text: "L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8",
        },
      ],
    );
    expect(unfolded.unfoldedCount).toBe(1);
    expect(unfolded.text).toContain("L1\nL2\nL3");
    expect(unfolded.text).toContain("[🖼 #1 demo.png]");
    expect(unfolded.remainingTokens.length).toBe(1);
    expect(unfolded.remainingTokens[0]?.kind).toBe("image");

    // SGR 鼠标左键点击解析与令牌列命中
    const clickEv = parseSgrMouseEvent("\x1b[<0;15;20M");
    expect(clickEv).toEqual({ button: 0, col: 15, row: 20, pressed: true });
    expect(parseSgrMouseEvent("\x1b[<0;15;20m")?.pressed).toBe(false);

    const hitToken = findClickedTokenByColumn(
      ["看看 [📋 #2 8行/80字] 和 [🖼 #1 demo.png]"],
      6, // prompt "you> "
      4,
      [
        { id: 1, kind: "image", token: "[🖼 #1 demo.png]", image: att },
        { id: 2, kind: "text", token: "[📋 #2 8行/80字]", text: "L1\nL2" },
      ],
      14, // 落在 [📋 #2 ...] 列范围内
    );
    expect(hitToken?.id).toBe(2);
  });
});
