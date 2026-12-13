import { stdin as input, stdout as output } from "node:process";
import {
  parseSgrMouseEvent,
  parseTerminalKey,
  terminalWidth,
} from "./prompt-input.ts";
import { getActiveTheme } from "./theme.ts";

const CLEAR_TO_END = "\x1b[J";
const ENABLE_SGR_MOUSE = "\x1b[?1000h\x1b[?1006h";
const DISABLE_SGR_MOUSE = "\x1b[?1006l\x1b[?1000l";
const QUERY_CURSOR_POS = "\x1b[6n";

export interface ChoiceOption {
  label: string;
  description?: string;
}

export interface InteractiveChoiceOptions {
  question: string;
  options: ChoiceOption[];
  allowCustom?: boolean;
  /** 初始高亮项下标（如当前已选模型/主题） */
  initialIndex?: number;
  /** 可视区最多展示条数（超出自动滚动，默认 12，防止长模型列表撑爆终端） */
  maxVisible?: number;
}

export interface InteractiveChoiceResult {
  cancelled: boolean;
  isCustom: boolean;
  selectedIndex?: number;
  answer: string;
}

/**
 * 纯函数：解析终端光标位置报告响应（DSR: \x1b[<row>;<col>R）
 */
export function parseCursorPositionReport(
  seq: string,
): { row: number; col: number } | null {
  const m = seq.match(/\x1b\[(\d+);(\d+)R/);
  if (!m) return null;
  return { row: Number(m[1]), col: Number(m[2]) };
}

/**
 * 纯函数：根据鼠标左键点击的 1-based 行号与首选项行号，计算命中的选项索引
 */
export function resolveChoiceIndexFromClick(
  clickRow: number,
  firstOptionRow: number,
  totalOptions: number,
): number | null {
  if (firstOptionRow <= 0 || totalOptions <= 0) return null;
  const idx = clickRow - firstOptionRow;
  if (idx >= 0 && idx < totalOptions) return idx;
  return null;
}

/**
 * 零依赖交互式选择题组件（支持鼠标左键点击、↑/↓ 方向键、字母/数字快选、以及自定义文本填写）
 */
export async function promptInteractiveChoice(
  opts: InteractiveChoiceOptions,
): Promise<InteractiveChoiceResult> {
  if (!input.isTTY || !output.isTTY) {
    return {
      cancelled: true,
      isCustom: false,
      answer: "",
    };
  }

  const allowCustom = opts.allowCustom !== false;
  const allItems: Array<ChoiceOption & { isCustom?: boolean }> = [
    ...opts.options,
    ...(allowCustom
      ? [
          {
            label: "✏️  自定义输入（其他/补充说明）",
            description: "选择后直接打字填写",
            isCustom: true,
          },
        ]
      : []),
  ];

  return new Promise<InteractiveChoiceResult>((resolve) => {
    const maxVisible = Math.max(4, opts.maxVisible ?? 12);
    let selected =
      typeof opts.initialIndex === "number" &&
      opts.initialIndex >= 0 &&
      opts.initialIndex < allItems.length
        ? opts.initialIndex
        : 0;
    let windowStart = 0;
    let visibleCount = Math.min(allItems.length, maxVisible);
    let inCustomInput = false;
    let customChars: string[] = [];
    let customCursor = 0;
    let renderedLines = 0;
    let firstOptionRow = -1; // 1-based 终端行号（通过 DSR \x1b[6n 实时标定，供鼠标精准命中）

    const render = (queryPos = false) => {
      const theme = getActiveTheme();
      const c = theme.colors;
      const ic = theme.icons;
      const maxCols = Math.max(44, (output.columns || 100) - 4);

      visibleCount = Math.min(allItems.length, maxVisible);
      if (selected < windowStart) windowStart = selected;
      if (selected >= windowStart + visibleCount) {
        windowStart = selected - visibleCount + 1;
      }
      windowStart = Math.max(0, Math.min(windowStart, allItems.length - visibleCount));

      let buf = "";
      if (renderedLines > 0) {
        buf += `\x1b[${renderedLines}A`;
      }
      buf += `\r${CLEAR_TO_END}`;

      const lines: string[] = [];
      const pageHint =
        allItems.length > visibleCount
          ? ` ${c.muted}(${selected + 1}/${allItems.length})${c.reset}`
          : "";
      lines.push(
        `${c.primary}╭─ ❓ ${c.bold}${opts.question}${c.reset}${pageHint}`,
      );

      for (let offset = 0; offset < visibleCount; offset++) {
        const i = windowStart + offset;
        const item = allItems[i]!;
        const isSel = i === selected && !inCustomInput;
        const prefixNum = item.isCustom
          ? ""
          : allItems.length <= 26
            ? `${String.fromCharCode(65 + i)}. `
            : `${i + 1}. `;
        const descPart = item.description ? ` — ${item.description}` : "";
        const rawText = `${prefixNum}${item.label}${descPart}`;
        const clipped =
          terminalWidth(rawText) > maxCols - 8
            ? `${rawText.slice(0, Math.max(16, Math.floor((maxCols - 10) * 0.7)))}…`
            : rawText;

        if (isSel) {
          lines.push(
            `${c.primary}│${c.reset} ${c.highlightBg}${c.primary}${c.bold} ${ic.selected} ${clipped} ${c.reset}`,
          );
        } else {
          lines.push(
            `${c.primary}│${c.reset}    ${item.isCustom ? c.warning : c.assistant}${clipped}${c.reset}`,
          );
        }
      }

      if (inCustomInput) {
        const customStr = customChars.join("");
        lines.push(
          `${c.primary}│${c.reset} ${c.user}✎ 请输入:${c.reset} ${customStr}`,
        );
        lines.push(
          `${c.primary}╰─${c.reset} ${c.muted}Enter 提交自定义内容 · Esc 返回选项列表${c.reset}`,
        );
      } else {
        lines.push(
          `${c.primary}╰─${c.reset} ${c.muted}↑/↓ 或 鼠标左键点击选择 · Enter 确认 · A-Z/1-9 快选 · Esc 跳过${c.reset}`,
        );
      }

      buf += lines.join("\n");
      renderedLines = lines.length - 1;

      // 在自定义输入态时把光标定位到输入行精确列
      if (inCustomInput) {
        const beforeText = customChars.slice(0, customCursor).join("");
        const col = terminalWidth("│ ✎ 请输入: ") + terminalWidth(beforeText);
        buf += `\x1b[1A\r`;
        if (col > 0) buf += `\x1b[${col}C`;
        // 当前光标停在倒数第 2 行，下次渲染只需上移 renderedLines - 1 行
        renderedLines = lines.length - 2;
      }

      output.write(buf);

      // 首次渲染时查询光标行号，反推出第 0 个选项在屏幕上的精确绝对行号（1-based）
      if (queryPos && !inCustomInput) {
        output.write(QUERY_CURSOR_POS);
      }
    };

    const cleanupAndResolve = (result: InteractiveChoiceResult) => {
      // 清除交互卡片并输出一行干净的最终选择记录
      let buf = "";
      if (renderedLines > 0) {
        buf += `\x1b[${renderedLines}A`;
      }
      buf += `\r${CLEAR_TO_END}`;
      const c = getActiveTheme().colors;
      if (result.cancelled) {
        buf += `${c.muted}  ↳ [已跳过快捷选择]${c.reset}\n`;
      } else {
        buf += `${c.success}  ✓ 已选择: ${c.bold}${result.answer}${c.reset}\n`;
      }
      buf += DISABLE_SGR_MOUSE;
      output.write(buf);

      input.off("data", onData);
      if (input.isTTY) {
        input.setRawMode(false);
      }
      input.pause();
      resolve(result);
    };

    const confirmIndex = (idx: number) => {
      const item = allItems[idx];
      if (!item) return;
      if (item.isCustom) {
        inCustomInput = true;
        customChars = [];
        customCursor = 0;
        render(false);
        return;
      }
      const letter = String.fromCharCode(65 + idx);
      cleanupAndResolve({
        cancelled: false,
        isCustom: false,
        selectedIndex: idx,
        answer: `${letter}. ${item.label}`,
      });
    };

    const onData = (chunk: Buffer | string) => {
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf-8");

      // 1. 接收 DSR 光标位置报告：此时光标位于最后一行（footer），首选项位于 footerRow - visibleCount
      const posReport = parseCursorPositionReport(s);
      if (posReport) {
        firstOptionRow = posReport.row - visibleCount;
        return;
      }

      // 2. SGR 鼠标事件：左键点击直接选中并确认对应选项！
      const mouse = parseSgrMouseEvent(s);
      if (mouse) {
        if (mouse.pressed && mouse.button === 0 && !inCustomInput) {
          const hitOffset = resolveChoiceIndexFromClick(
            mouse.row,
            firstOptionRow,
            visibleCount,
          );
          if (hitOffset !== null) {
            const actualIdx = windowStart + hitOffset;
            if (actualIdx >= 0 && actualIdx < allItems.length) {
              selected = actualIdx;
              confirmIndex(actualIdx);
            }
          }
        }
        return;
      }

      const parsedKey = parseTerminalKey(s);
      if (parsedKey?.isRelease) return;

      // Ctrl+C -> 取消
      if (s === "\x03" || (parsedKey?.ctrl && parsedKey.codepoint === 99)) {
        cleanupAndResolve({ cancelled: true, isCustom: false, answer: "" });
        return;
      }

      // 自定义输入态键盘处理
      if (inCustomInput) {
        if (s === "\x1b" || parsedKey?.codepoint === 27) {
          inCustomInput = false;
          render(true);
          return;
        }
        if (s === "\r" || s === "\n" || parsedKey?.codepoint === 13) {
          const text = customChars.join("").trim();
          if (!text) {
            inCustomInput = false;
            render(true);
            return;
          }
          cleanupAndResolve({
            cancelled: false,
            isCustom: true,
            answer: text,
          });
          return;
        }
        if (s === "\x7f" || s === "\x08" || parsedKey?.codepoint === 127) {
          if (customCursor > 0) {
            customChars.splice(customCursor - 1, 1);
            customCursor--;
            render(false);
          }
          return;
        }
        if (s === "\x1b[D") {
          if (customCursor > 0) {
            customCursor--;
            render(false);
          }
          return;
        }
        if (s === "\x1b[C") {
          if (customCursor < customChars.length) {
            customCursor++;
            render(false);
          }
          return;
        }
        if (s.startsWith("\x1b") || s.charCodeAt(0) < 0x20) return;
        const ins = [...s.replace(/\r?\n/g, " ")];
        customChars.splice(customCursor, 0, ...ins);
        customCursor += ins.length;
        render(false);
        return;
      }

      // 选项列表态键盘处理
      if (s === "\x1b" || parsedKey?.codepoint === 27) {
        cleanupAndResolve({ cancelled: true, isCustom: false, answer: "" });
        return;
      }

      // ↑
      if (s === "\x1b[A") {
        selected = (selected - 1 + allItems.length) % allItems.length;
        render(false);
        return;
      }

      // ↓
      if (s === "\x1b[B") {
        selected = (selected + 1) % allItems.length;
        render(false);
        return;
      }

      // Enter 确认
      if (s === "\r" || s === "\n" || parsedKey?.codepoint === 13) {
        confirmIndex(selected);
        return;
      }

      // 快捷键：1-9 或 a-z 快速选择
      if (s.length === 1) {
        const lower = s.toLowerCase();
        if (lower >= "1" && lower <= "9") {
          const idx = Number(lower) - 1;
          if (idx < allItems.length) {
            confirmIndex(idx);
            return;
          }
        }
        if (lower >= "a" && lower <= "z") {
          const idx = lower.charCodeAt(0) - 97;
          if (idx < opts.options.length) {
            confirmIndex(idx);
            return;
          }
        }
      }
    };

    input.setRawMode(true);
    input.resume();
    output.write(ENABLE_SGR_MOUSE);
    input.on("data", onData);
    render(true);
  });
}
