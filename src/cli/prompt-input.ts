import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  computeSlashCompletions,
  type CompletionCandidate,
  type CompletionContext,
} from "./commands.ts";

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  bgHighlight: "\x1b[48;5;237m",
  clearToEnd: "\x1b[J",
};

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
}

/**
 * 零依赖交互式终端输入器（mini pi-tui）：
 * - TTY 模式下接管原始按键流，支持 Tab 弹出带 desc 的补全菜单 + ↑/↓ 选择 + Enter 确认 + Esc 取消
 * - 支持历史记录（菜单关闭时 ↑/↓ 翻历史）、中文/UTF-8 输入、←/→ 光标移动、Ctrl+C/D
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
    let renderedMenuLines = 0;

    const getLine = () => chars.join("");

    const setLine = (text: string) => {
      chars = [...text];
      cursor = chars.length;
    };

    const refreshMenu = (autoOpen = false) => {
      const line = getLine();
      const res = computeSlashCompletions(line, opts.completionCtx);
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

    const render = () => {
      const line = getLine();
      const promptCols = terminalWidth(opts.prompt);
      const beforeCursorCols = terminalWidth(chars.slice(0, cursor).join(""));

      // 1. 回到行首重绘提示符 + 当前输入 + 清除下方旧菜单
      let buf = `\r${opts.prompt}${line}${ANSI.clearToEnd}`;

      // 2. 若补全菜单展开，在输入行下方渲染高亮列表 + desc
      renderedMenuLines = 0;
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

        const maxCols = Math.max(40, (output.columns || 100) - 2);
        buf += `\n${ANSI.dim}  ↑/↓ 选择 · Enter 确认 · Tab 补全 · Esc 关闭 (${menuIndex + 1}/${total})${ANSI.reset}`;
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
            buf += `\n${ANSI.bgHighlight}${ANSI.cyan}${ANSI.bold} ❯ ${label}${ANSI.reset}${ANSI.bgHighlight} ${desc}${ANSI.reset}`;
          } else {
            buf += `\n   ${ANSI.cyan}${label}${ANSI.reset} ${ANSI.dim}${desc}${ANSI.reset}`;
          }
          renderedMenuLines++;
        }

        // 光标移回输入行
        buf += `\x1b[${renderedMenuLines}A`;
      }

      // 3. 精确定位光标到输入行的正确列
      const targetCol = promptCols + beforeCursorCols;
      buf += `\r`;
      if (targetCol > 0) {
        buf += `\x1b[${targetCol}C`;
      }

      output.write(buf);
    };

    const cleanupAndResolve = (result: string | null) => {
      // 清除下方菜单残留并换行
      menuOpen = false;
      render();
      output.write("\n");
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

      const nextLine = applyCompletionToLine(
        getLine(),
        menuSubstring,
        selected,
      );
      setLine(nextLine);
      menuOpen = false;
      menuIndex = 0;

      if (trigger === "enter" && selected.submitOnEnter) {
        cleanupAndResolve(nextLine.trim());
        return;
      }

      // 若刚选完一个带参数的命令（如 `/prompt `），顺手看看是否有二级参数候选可立即展示
      refreshMenu(true);
      render();
    };

    const onData = (chunk: Buffer | string) => {
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf-8");

      // Ctrl+C -> 清空当前行或退出
      if (s === "\x03") {
        if (chars.length > 0 || menuOpen) {
          setLine("");
          menuOpen = false;
          render();
        } else {
          cleanupAndResolve(null);
        }
        return;
      }

      // Ctrl+D -> 空行时退出 REPL
      if (s === "\x04") {
        if (chars.length === 0) {
          cleanupAndResolve(null);
        }
        return;
      }

      // Esc（单独按键，非方向键转义序列）-> 关闭菜单
      if (s === "\x1b") {
        if (menuOpen) {
          menuOpen = false;
          render();
        }
        return;
      }

      // Tab -> 展开菜单 / 唯一项直接补全 / 菜单已开时确认当前项
      if (s === "\t") {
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

      // Enter (\r 或 \n)
      if (s === "\r" || s === "\n") {
        if (menuOpen && menuCandidates.length > 0) {
          acceptSelection("enter");
          return;
        }
        cleanupAndResolve(getLine());
        return;
      }

      // 方向键
      if (s === "\x1b[A") {
        // Up
        if (menuOpen && menuCandidates.length > 0) {
          menuIndex = moveMenuSelection(menuIndex, -1, menuCandidates.length);
          render();
        } else if (opts.history.length > 0 && historyIdx > 0) {
          if (historyIdx === opts.history.length) {
            draftBeforeHistory = getLine();
          }
          historyIdx--;
          setLine(opts.history[historyIdx]!);
          render();
        }
        return;
      }

      if (s === "\x1b[B") {
        // Down
        if (menuOpen && menuCandidates.length > 0) {
          menuIndex = moveMenuSelection(menuIndex, 1, menuCandidates.length);
          render();
        } else if (historyIdx < opts.history.length) {
          historyIdx++;
          setLine(
            historyIdx === opts.history.length
              ? draftBeforeHistory
              : opts.history[historyIdx]!,
          );
          render();
        }
        return;
      }

      if (s === "\x1b[D") {
        // Left
        if (cursor > 0) {
          cursor--;
          render();
        }
        return;
      }

      if (s === "\x1b[C") {
        // Right
        if (cursor < chars.length) {
          cursor++;
          render();
        }
        return;
      }

      // Home / Ctrl+A
      if (s === "\x1b[H" || s === "\x01") {
        cursor = 0;
        render();
        return;
      }

      // End / Ctrl+E
      if (s === "\x1b[F" || s === "\x05") {
        cursor = chars.length;
        render();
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

      // 普通文本输入（支持中文 IME 与粘贴多字符）
      const inserted = [...s.replace(/\r?\n/g, " ")];
      chars.splice(cursor, 0, ...inserted);
      cursor += inserted.length;

      // 菜单已开时随输入实时过滤
      if (menuOpen) {
        refreshMenu(false);
      }
      render();
    };

    input.setRawMode(true);
    input.resume();
    input.on("data", onData);
    render();
  });
}
