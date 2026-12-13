import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  computeSlashCompletions,
  type CompletionCandidate,
  type CompletionContext,
} from "./commands.ts";
import { getActiveTheme } from "./theme.ts";

const CLEAR_TO_END = "\x1b[J";
const ENABLE_BRACKETED_PASTE = "\x1b[?2004h";
const DISABLE_BRACKETED_PASTE = "\x1b[?2004l";
const ENABLE_KITTY_KEYBOARD = "\x1b[>1u";
const DISABLE_KITTY_KEYBOARD = "\x1b[<u";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

const MAX_VISIBLE_MENU_ITEMS = 8;

/**
 * 估算字符串在终端里的显示列宽（处理中英文宽字符，剥离 ANSI 转义序列）
 */
export function terminalWidth(text: string): number {
  const plain = text.replace(/\x1b\[[0-9;]*m/g, "");
  let width = 0;
  for (const ch of plain) {
    const code = ch.codePointAt(0) ?? 0;
    const isWide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0x1f300 && code <= 0x1f9ff);
    width += isWide ? 2 : 1;
  }
  return width;
}

/**
 * 纯函数：识别主流终端的「换行不发送」按键序列
 * - Kitty / CSI-u (iTerm2 / Ghostty / Kitty / WezTerm / VS Code / Warp / Cursor): \x1b[13;2u
 * - xterm modifyOtherKeys: \x1b[27;2;13~
 * - Alt/Option+Enter: \x1b\r 或 \x1b\n
 * - Ctrl+J (全终端通用兜底): \n (0x0a，注意 raw mode 下纯 Enter 为 \r 0x0d)
 */
export function isNewlineKeySequence(seq: string): boolean {
  return (
    seq === "\x1b[13;2u" ||
    seq === "\x1b[27;2;13~" ||
    seq === "\x1b\r" ||
    seq === "\x1b\n" ||
    seq === "\n"
  );
}

/**
 * 纯函数：识别纯 Enter 提交键（含开启 Kitty 键盘协议后的 \x1b[13u）
 */
export function isSubmitKeySequence(seq: string): boolean {
  return seq === "\r" || seq === "\x1b[13u";
}

export interface MultilineCursorInfo {
  lines: string[];
  lineStarts: number[];
  row: number;
  col: number;
}

/**
 * 纯函数：计算多行字符数组中的逻辑行列表与当前光标的 (row, col)
 */
export function getMultilineCursorInfo(
  chars: string[],
  cursor: number,
): MultilineCursorInfo {
  const lines: string[] = [];
  const lineStarts: number[] = [0];
  let current = "";
  let row = 0;
  let col = 0;

  for (let i = 0; i < chars.length; i++) {
    if (i === cursor) {
      row = lines.length;
      col = [...current].length;
    }
    const ch = chars[i]!;
    if (ch === "\n") {
      lines.push(current);
      current = "";
      lineStarts.push(i + 1);
    } else {
      current += ch;
    }
  }
  if (cursor >= chars.length) {
    row = lines.length;
    col = [...current].length;
  }
  lines.push(current);

  return { lines, lineStarts, row, col };
}

/**
 * 纯函数：在多行输入内部上下移动光标。
 * 若已在第 0 行按 ↑ 或已在最后一行按 ↓，返回 null（交给上层翻阅整条输入历史）。
 */
export function moveCursorVertical(
  chars: string[],
  cursor: number,
  delta: -1 | 1,
): number | null {
  const info = getMultilineCursorInfo(chars, cursor);
  const targetRow = info.row + delta;
  if (targetRow < 0 || targetRow >= info.lines.length) {
    return null;
  }
  const targetLineLen = [...info.lines[targetRow]!].length;
  const targetCol = Math.min(info.col, targetLineLen);
  return info.lineStarts[targetRow]! + targetCol;
}

/**
 * 纯函数：计算选中菜单项后的新输入行内容
 */
export function applyCompletionToLine(
  line: string,
  substring: string,
  selected: CompletionCandidate,
): string {
  const prefix =
    substring.length > 0 && line.endsWith(substring)
      ? line.slice(0, line.length - substring.length)
      : line;
  return `${prefix}${selected.value}`;
}

/**
 * 纯函数：上下方向键循环移动选中索引
 */
export function moveMenuSelection(
  current: number,
  delta: number,
  total: number,
): number {
  if (total <= 0) return 0;
  return (current + delta + total) % total;
}

export interface InteractivePromptOptions {
  prompt: string;
  history: string[];
  completionCtx: CompletionContext;
  /** 可选底部常驻状态栏渲染器（输入时贴底显示，补全菜单展开或提交消息时自动隐藏/擦除） */
  statusLine?: (termCols: number) => string;
  /** 可选 Ctrl+V 剪贴板粘贴回调（支持粘贴系统剪贴板截图图片或文字） */
  onClipboardPaste?: () => Promise<{ insertText?: string } | null>;
}

/**
 * 零依赖交互式多行终端输入器（mini pi-tui）：
 * - 支持 Shift+Enter / Alt+Enter / Ctrl+J / 行尾 `\`+Enter 换行，纯 Enter 提交整段多行文本
 * - 开启 Bracketed Paste：粘贴多行代码/日志自动保留换行，不会提前触发发送
 * - 菜单关闭时 ↑/↓ 在多行内移动，到达首行/末行时按「整条输入」翻阅当前项目持久化历史，回车即发出
 * - Tab 弹出带 desc 的交互式补全菜单（支持 `/`、`$`、`@`）+ ↑/↓ 选择 + Enter 确认 + Esc 关闭
 * - 非 TTY（管道/脚本）自动降级为标准 readline/promises
 */
export async function readInteractiveLine(
  opts: InteractivePromptOptions,
): Promise<string | null> {
  if (!input.isTTY || !output.isTTY) {
    const rl = readline.createInterface({ input, output });
    try {
      return await rl.question(opts.prompt);
    } catch {
      return null;
    } finally {
      rl.close();
    }
  }

  return new Promise<string | null>((resolve) => {
    let chars: string[] = [];
    let cursor = 0;
    let historyIdx = opts.history.length;
    let draftBeforeHistory = "";

    let menuOpen = false;
    let menuCandidates: CompletionCandidate[] = [];
    let menuSubstring = "";
    let menuIndex = 0;
    let lastCursorVisualRow = 0;
    let lastInputVisualRows = 1;

    // Bracketed Paste 状态缓冲
    let inPaste = false;
    let pasteBuffer = "";

    const getText = () => chars.join("");

    const setText = (text: string, cursorAtStart = false) => {
      chars = [...text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")];
      cursor = cursorAtStart ? 0 : chars.length;
    };

    const refreshMenu = (autoOpen = false) => {
      const text = getText();
      // 补全基于光标之前的文本（或在单行末尾）
      const prefixText = chars.slice(0, cursor).join("");
      const lineForComp = prefixText.includes("\n")
        ? prefixText.slice(prefixText.lastIndexOf("\n") + 1)
        : text;
      const res = computeSlashCompletions(lineForComp, opts.completionCtx);
      menuCandidates = res.candidates;
      menuSubstring = res.substring;
      if (menuCandidates.length === 0) {
        menuOpen = false;
        menuIndex = 0;
      } else {
        if (autoOpen) menuOpen = true;
        if (menuIndex >= menuCandidates.length) menuIndex = 0;
      }
    };

    let renderedStatusVisible = true;

    const render = () => {
      const theme = getActiveTheme();
      const c = theme.colors;
      const termCols = Math.max(20, output.columns || 100);
      const info = getMultilineCursorInfo(chars, cursor);

      const promptCols = terminalWidth(opts.prompt);
      const contPrompt = `${c.muted}  │ ${c.reset}`;
      const contCols = terminalWidth(contPrompt);

      // 1. 先将光标精确拉回整个输入块的第 0 行行首，清除旧内容与旧菜单
      let buf = "";
      if (lastCursorVisualRow > 0) {
        buf += `\x1b[${lastCursorVisualRow}A`;
      }
      buf += `\r${CLEAR_TO_END}`;

      // 2. 逐行渲染多行输入，并计算每一行在终端宽度下的物理行数与光标物理位置
      let totalInputVisualRows = 0;
      let cursorVisualRow = 0;
      let cursorVisualCol = 0;

      for (let i = 0; i < info.lines.length; i++) {
        const lineText = info.lines[i]!;
        const prefix = i === 0 ? opts.prompt : contPrompt;
        const prefixCols = i === 0 ? promptCols : contCols;

        if (i > 0) buf += "\n";
        buf += `${prefix}${lineText}`;

        const lineVisualWidth = prefixCols + terminalWidth(lineText);
        const wrappedRows = Math.max(
          1,
          Math.ceil(Math.max(1, lineVisualWidth) / termCols),
        );

        if (i === info.row) {
          const lineChars = [...lineText];
          const beforeColWidth =
            prefixCols + terminalWidth(lineChars.slice(0, info.col).join(""));
          cursorVisualRow =
            totalInputVisualRows + Math.floor(beforeColWidth / termCols);
          cursorVisualCol = beforeColWidth % termCols;
        }

        totalInputVisualRows += wrappedRows;
      }

      // 3. 若补全菜单展开，在输入块下方渲染高亮列表 + desc
      let renderedMenuLines = 0;
      if (menuOpen && menuCandidates.length > 0) {
        const total = menuCandidates.length;
        const visibleCount = Math.min(total, MAX_VISIBLE_MENU_ITEMS);
        const start = Math.max(
          0,
          Math.min(
            menuIndex - Math.floor(visibleCount / 2),
            total - visibleCount,
          ),
        );
        const slice = menuCandidates.slice(start, start + visibleCount);

        const maxCols = Math.max(40, termCols - 2);
        buf += `\n${c.muted}  ↑/↓ 选择 · Enter 确认 · Tab 补全 · Esc 关闭 (${menuIndex + 1}/${total})${c.reset}`;
        renderedMenuLines++;

        for (let i = 0; i < slice.length; i++) {
          const item = slice[i]!;
          const absIdx = start + i;
          const isSelected = absIdx === menuIndex;
          const label = item.label.padEnd(26);
          const descBudget = Math.max(12, maxCols - 32);
          const desc =
            item.desc.length > descBudget
              ? `${item.desc.slice(0, descBudget - 1)}…`
              : item.desc;

          if (isSelected) {
            buf += `\n${c.highlightBg}${c.primary}${c.bold} ${theme.icons.selected} ${label}${c.reset}${c.highlightBg} ${desc}${c.reset}`;
          } else {
            buf += `\n   ${c.primary}${label}${c.reset} ${c.muted}${desc}${c.reset}`;
          }
          renderedMenuLines++;
        }
      } else if (renderedStatusVisible && opts.statusLine) {
        const footer = opts.statusLine(termCols);
        if (footer) {
          buf += `\n${footer}`;
          renderedMenuLines++;
        }
      }

      // 4. 将光标从底部精确移回目标逻辑光标位置
      const bottomVisualRow = totalInputVisualRows - 1 + renderedMenuLines;
      const moveUp = bottomVisualRow - cursorVisualRow;
      if (moveUp > 0) {
        buf += `\x1b[${moveUp}A`;
      }
      buf += "\r";
      if (cursorVisualCol > 0) {
        buf += `\x1b[${cursorVisualCol}C`;
      }

      lastCursorVisualRow = cursorVisualRow;
      lastInputVisualRows = totalInputVisualRows;
      output.write(buf);
    };

    const cleanupAndResolve = (result: string | null) => {
      menuOpen = false;
      renderedStatusVisible = false;
      render();
      // 光标移到多行输入的最后一行末尾后再换行，完整保留本次输入在终端屏幕上
      const moveDown = lastInputVisualRows - 1 - lastCursorVisualRow;
      let tail = "";
      if (moveDown > 0) {
        tail += `\x1b[${moveDown}B`;
      }
      tail += `\n${DISABLE_KITTY_KEYBOARD}${DISABLE_BRACKETED_PASTE}`;
      output.write(tail);

      input.off("data", onData);
      if (input.isTTY) {
        input.setRawMode(false);
      }
      input.pause();
      resolve(result);
    };

    const acceptSelection = (trigger: "enter" | "tab") => {
      const selected = menuCandidates[menuIndex];
      if (!selected) return;

      const beforeCursor = chars.slice(0, cursor).join("");
      const afterCursor = chars.slice(cursor).join("");
      const nextBefore = applyCompletionToLine(
        beforeCursor,
        menuSubstring,
        selected,
      );
      chars = [...nextBefore, ...afterCursor];
      cursor = [...nextBefore].length;
      menuOpen = false;
      menuIndex = 0;

      if (trigger === "enter" && selected.submitOnEnter && !afterCursor.trim()) {
        cleanupAndResolve(getText().trim());
        return;
      }

      refreshMenu(true);
      render();
    };

    const insertText = (raw: string) => {
      const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      const inserted = [...normalized];
      chars.splice(cursor, 0, ...inserted);
      cursor += inserted.length;
      if (menuOpen) refreshMenu(false);
      render();
    };

    const onData = (chunk: Buffer | string) => {
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf-8");

      // 优先处理 Bracketed Paste（支持多行粘贴不误提交）
      if (inPaste || s.includes(PASTE_START)) {
        let work = s;
        if (!inPaste) {
          const idx = work.indexOf(PASTE_START);
          inPaste = true;
          pasteBuffer = "";
          work = work.slice(idx + PASTE_START.length);
        }
        const endIdx = work.indexOf(PASTE_END);
        if (endIdx >= 0) {
          pasteBuffer += work.slice(0, endIdx);
          inPaste = false;
          const pasted = pasteBuffer;
          pasteBuffer = "";
          insertText(pasted);
        } else {
          pasteBuffer += work;
        }
        return;
      }

      // Ctrl+C -> 清空当前输入或退出
      if (s === "\x03") {
        if (chars.length > 0 || menuOpen) {
          setText("");
          menuOpen = false;
          render();
        } else {
          cleanupAndResolve(null);
        }
        return;
      }

      // Ctrl+D -> 空输入时退出 REPL
      if (s === "\x04") {
        if (chars.length === 0) {
          cleanupAndResolve(null);
        }
        return;
      }

      // Esc（单独按键）-> 关闭菜单
      if (s === "\x1b" || s === "\x1b[27u") {
        if (menuOpen) {
          menuOpen = false;
          render();
        }
        return;
      }

      // Tab -> 展开菜单 / 唯一项直接补全 / 菜单已开时确认当前项
      if (s === "\t" || s === "\x1b[9u") {
        if (!menuOpen) {
          refreshMenu(true);
          if (menuCandidates.length === 1) {
            acceptSelection("tab");
            return;
          }
          render();
        } else {
          acceptSelection("tab");
        }
        return;
      }

      // Shift+Enter / Alt+Enter / Ctrl+J -> 插入换行符进入下一行（不发送！）
      if (isNewlineKeySequence(s)) {
        menuOpen = false;
        insertText("\n");
        return;
      }

      // 纯 Enter -> 菜单确认 或 提交整段输入（若行尾为 `\` 则视为续行兜底）
      if (isSubmitKeySequence(s)) {
        if (menuOpen && menuCandidates.length > 0) {
          acceptSelection("enter");
          return;
        }
        if (cursor > 0 && chars[cursor - 1] === "\\") {
          chars.splice(cursor - 1, 1, "\n");
          render();
          return;
        }
        cleanupAndResolve(getText());
        return;
      }

      // 方向键 ↑
      if (s === "\x1b[A") {
        if (menuOpen && menuCandidates.length > 0) {
          menuIndex = moveMenuSelection(menuIndex, -1, menuCandidates.length);
          render();
          return;
        }
        // 多行内部先上移一行；若已在第 1 行则呼出上一条整条历史
        const moved = moveCursorVertical(chars, cursor, -1);
        if (moved !== null) {
          cursor = moved;
          render();
          return;
        }
        if (opts.history.length > 0 && historyIdx > 0) {
          if (historyIdx === opts.history.length) {
            draftBeforeHistory = getText();
          }
          historyIdx--;
          setText(opts.history[historyIdx]!);
          render();
        }
        return;
      }

      // 方向键 ↓
      if (s === "\x1b[B") {
        if (menuOpen && menuCandidates.length > 0) {
          menuIndex = moveMenuSelection(menuIndex, 1, menuCandidates.length);
          render();
          return;
        }
        // 多行内部先下移一行；若已在最后一行则呼出下一条历史或恢复草稿
        const moved = moveCursorVertical(chars, cursor, 1);
        if (moved !== null) {
          cursor = moved;
          render();
          return;
        }
        if (historyIdx < opts.history.length) {
          historyIdx++;
          setText(
            historyIdx === opts.history.length
              ? draftBeforeHistory
              : opts.history[historyIdx]!,
          );
          render();
        }
        return;
      }

      // 方向键 ←
      if (s === "\x1b[D") {
        if (cursor > 0) {
          cursor--;
          render();
        }
        return;
      }

      // 方向键 →
      if (s === "\x1b[C") {
        if (cursor < chars.length) {
          cursor++;
          render();
        }
        return;
      }

      // Home / Ctrl+A -> 当前逻辑行首
      if (s === "\x1b[H" || s === "\x01") {
        const info = getMultilineCursorInfo(chars, cursor);
        cursor = info.lineStarts[info.row]!;
        render();
        return;
      }

      // End / Ctrl+E -> 当前逻辑行尾
      if (s === "\x1b[F" || s === "\x05") {
        const info = getMultilineCursorInfo(chars, cursor);
        cursor =
          info.lineStarts[info.row]! + [...info.lines[info.row]!].length;
        render();
        return;
      }

      // Ctrl+U -> 清空当前整段输入
      if (s === "\x15") {
        setText("");
        menuOpen = false;
        render();
        return;
      }

      // Ctrl+V -> 智能粘贴系统剪贴板（有截图图片则保存为多模态附件并插入占位标签，否则粘贴文字）
      if (s === "\x16" && opts.onClipboardPaste) {
        void opts.onClipboardPaste().then((res) => {
          if (res?.insertText) {
            menuOpen = false;
            insertText(res.insertText);
          }
        });
        return;
      }

      // Backspace (\x7f 或 \x08)
      if (s === "\x7f" || s === "\x08") {
        if (cursor > 0) {
          chars.splice(cursor - 1, 1);
          cursor--;
          if (menuOpen) refreshMenu(false);
          render();
        }
        return;
      }

      // Delete (\x1b[3~)
      if (s === "\x1b[3~") {
        if (cursor < chars.length) {
          chars.splice(cursor, 1);
          if (menuOpen) refreshMenu(false);
          render();
        }
        return;
      }

      // 忽略其他未处理的转义控制序列
      if (s.startsWith("\x1b") || s.charCodeAt(0) < 0x20) {
        return;
      }

      // 普通文本输入（支持中文 IME 与直接粘贴的多行文本）
      insertText(s);
    };

    input.setRawMode(true);
    input.resume();
    output.write(`${ENABLE_BRACKETED_PASTE}${ENABLE_KITTY_KEYBOARD}`);
    input.on("data", onData);
    render();
  });
}
