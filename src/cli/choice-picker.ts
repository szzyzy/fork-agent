import { stdin as input, stdout as output } from "node:process";
import {
  clipByTerminalWidth,
  parseArrowKey,
  parseSgrMouseEvent,
  parseTerminalKey,
  terminalWidth,
} from "./prompt-input.ts";
import { getBottomDockRepaintSequence } from "./bottom-dock.ts";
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
  /** 是否开启多选模式（Space 勾选/取消，Enter 提交） */
  multiSelect?: boolean;
  /** 可选进度徽章（如 "Q2/4"） */
  stepBadge?: string;
  /** 是否允许按 S 跳过后续提问直接生成 Plan */
  allowSkipToPlan?: boolean;
  /** 初始高亮项下标（如当前已选模型/主题） */
  initialIndex?: number;
  /** 可视区最多展示条数（超出自动滚动，默认 12，防止长模型列表撑爆终端） */
  maxVisible?: number;
  /** 开启实时打字过滤（长列表如 /model 可边打字边筛选，↑/↓ 选完回车确认） */
  searchable?: boolean;
}

export interface InteractiveChoiceResult {
  cancelled: boolean;
  isCustom: boolean;
  selectedIndex?: number;
  selectedIndices?: number[];
  skipToPlan?: boolean;
  answer: string;
}

/**
 * 纯函数：生成选择完成后留在终端历史中的紧凑 1 行折叠留痕
 */
export function formatChoiceSummaryLine(
  opts: Pick<InteractiveChoiceOptions, "question" | "stepBadge">,
  result: InteractiveChoiceResult,
): string {
  const c = getActiveTheme().colors;
  const badge = opts.stepBadge ? `${c.primary}[${opts.stepBadge}]${c.reset} ` : "";
  const qShort = clipByTerminalWidth(opts.question.replace(/\s+/g, " ").trim(), 32);
  if (result.skipToPlan) {
    return `  ${c.warning}⚡ ${badge}${qShort} → [按当前共识直接生成 Plan]${c.reset}\n`;
  }
  if (result.cancelled) {
    return `  ${c.muted}↳ ${badge}[已跳过快捷选择]${c.reset}\n`;
  }
  return `  ${c.success}✓ ${badge}${c.muted}${qShort} → ${c.reset}${c.success}${c.bold}${result.answer}${c.reset}\n`;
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
  const searchable = Boolean(opts.searchable);
  const multiSelect = Boolean(opts.multiSelect);
  const allowSkipToPlan = Boolean(opts.allowSkipToPlan);
  const checkedIndices = new Set<number>();
  const allItems: Array<ChoiceOption & { isCustom?: boolean; origIndex: number }> = [
    ...opts.options.map((o, idx) => ({ ...o, origIndex: idx })),
    ...(allowCustom
      ? [
          {
            label: "✏️  自定义输入（其他/补充说明）",
            description: "选择后直接打字填写",
            isCustom: true,
            origIndex: -1,
          },
        ]
      : []),
  ];

  return new Promise<InteractiveChoiceResult>((resolve) => {
    const maxVisible = Math.max(4, opts.maxVisible ?? 12);
    let searchQuery = "";
    const getFilteredItems = () => {
      if (!searchable || !searchQuery.trim()) return allItems;
      const q = searchQuery.trim().toLowerCase();
      return allItems.filter(
        (item) =>
          item.isCustom ||
          item.label.toLowerCase().includes(q) ||
          (item.description?.toLowerCase().includes(q) ?? false),
      );
    };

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
      const activeItems = getFilteredItems();

      if (activeItems.length === 0) {
        selected = 0;
      } else if (selected >= activeItems.length) {
        selected = activeItems.length - 1;
      }

      visibleCount = Math.min(activeItems.length, maxVisible);
      if (selected < windowStart) windowStart = selected;
      if (selected >= windowStart + visibleCount) {
        windowStart = selected - visibleCount + 1;
      }
      windowStart = Math.max(0, Math.min(windowStart, Math.max(0, activeItems.length - visibleCount)));

      let buf = "";
      if (renderedLines > 0) {
        buf += `\x1b[${renderedLines}A`;
      }
      buf += `\r${CLEAR_TO_END}`;

      const lines: string[] = [];
      const pageHint =
        activeItems.length > visibleCount
          ? ` ${c.muted}(${selected + 1}/${activeItems.length})${c.reset}`
          : "";
      const searchHint = searchable
        ? searchQuery
          ? ` ${c.warning}[筛选: ${searchQuery}]${c.reset}`
          : ` ${c.muted}[可直接打字筛选]${c.reset}`
        : "";
      const stepPart = opts.stepBadge ? `${c.warning}[${opts.stepBadge}]${c.reset} ` : "";
      const multiTag = multiSelect ? ` ${c.primary}[多选 · 已选 ${checkedIndices.size}]${c.reset}` : "";
      lines.push(
        `${c.primary}╭─ ❓ ${stepPart}${c.bold}${opts.question}${c.reset}${multiTag}${pageHint}${searchHint}`,
      );

      for (let offset = 0; offset < visibleCount; offset++) {
        const i = windowStart + offset;
        const item = activeItems[i]!;
        const isSel = i === selected && !inCustomInput;
        const checkBox =
          multiSelect && !item.isCustom
            ? checkedIndices.has(item.origIndex)
              ? "☑ "
              : "☐ "
            : "";
        const prefixNum = item.isCustom
          ? ""
          : !searchable && activeItems.length <= 26
            ? `${String.fromCharCode(65 + i)}. `
            : `${i + 1}. `;
        const rawText = `${checkBox}${prefixNum}${item.label}`;
        const clipped = clipByTerminalWidth(rawText, Math.max(20, maxCols - 8));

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

      // 焦点说明区：只要任意选项带 description 就固定预留 1 行高度，彻底消除切换选项时的卡片跳动与鼠标行偏移
      const hasAnyDesc = allItems.some((it) => Boolean(it.description));
      const focusedItem = !inCustomInput ? activeItems[selected] : undefined;
      if (hasAnyDesc && !inCustomInput) {
        const descText = focusedItem?.description || "按 Enter 确认当前选项";
        const descLine = clipByTerminalWidth(descText, Math.max(24, maxCols - 10));
        lines.push(`${c.primary}│${c.reset}  ${c.muted}💡 ${descLine}${c.reset}`);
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
        const skipPart = allowSkipToPlan ? " · S 直接出 Plan" : "";
        const navHint = searchable
          ? `↑/↓ 或 滚轮/点击选择 · 直接打字筛选 · Enter 确认 · Esc 退出`
          : multiSelect
            ? `↑/↓ 移动 · Space/点击 勾选 · Enter 提交 · Esc 跳过${skipPart}`
            : `↑/↓ 或 点击选择 · Enter 确认 · 1-9 快选 · Esc 跳过${skipPart}`;
        lines.push(`${c.primary}╰─${c.reset} ${c.muted}${navHint}${c.reset}`);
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

      buf += getBottomDockRepaintSequence();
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
      buf += formatChoiceSummaryLine(opts, result);
      buf += DISABLE_SGR_MOUSE;
      buf += getBottomDockRepaintSequence();
      output.write(buf);

      input.off("data", onData);
      if (input.isTTY) {
        input.setRawMode(false);
      }
      input.pause();
      resolve(result);
    };

    const toggleCheckIndex = (idx: number) => {
      const activeItems = getFilteredItems();
      const item = activeItems[idx];
      if (!item || item.isCustom || item.origIndex < 0) return;
      if (checkedIndices.has(item.origIndex)) checkedIndices.delete(item.origIndex);
      else checkedIndices.add(item.origIndex);
      render(false);
    };

    const confirmIndex = (idx: number) => {
      const activeItems = getFilteredItems();
      const item = activeItems[idx];
      if (!item) return;
      if (item.isCustom) {
        inCustomInput = true;
        customChars = [];
        customCursor = 0;
        render(false);
        return;
      }
      if (multiSelect) {
        const chosen =
          checkedIndices.size > 0
            ? [...checkedIndices].sort((a, b) => a - b)
            : [item.origIndex >= 0 ? item.origIndex : idx];
        const answer = chosen
          .map((origIdx) => {
            const opt = opts.options[origIdx];
            const prefix = opts.options.length <= 26 ? `${String.fromCharCode(65 + origIdx)}. ` : "";
            return `${prefix}${opt?.label ?? ""}`;
          })
          .join("；");
        cleanupAndResolve({
          cancelled: false,
          isCustom: false,
          selectedIndex: chosen[0],
          selectedIndices: chosen,
          answer,
        });
        return;
      }
      const origIdx = item.origIndex >= 0 ? item.origIndex : idx;
      const prefix =
        opts.options.length <= 26 ? `${String.fromCharCode(65 + origIdx)}. ` : "";
      cleanupAndResolve({
        cancelled: false,
        isCustom: false,
        selectedIndex: origIdx,
        answer: `${prefix}${item.label}`,
      });
    };

    const onData = (chunk: Buffer | string) => {
      let s = typeof chunk === "string" ? chunk : chunk.toString("utf-8");

      // 1. 接收 DSR 光标位置报告并剥离（避免与紧随按键粘包导致按键被吞）
      const posReport = parseCursorPositionReport(s);
      if (posReport) {
        const footerExtraRows = allItems.some((it) => Boolean(it.description)) ? 1 : 0;
        firstOptionRow = posReport.row - visibleCount - footerExtraRows;
        s = s.replace(/\x1b\[\d+;\d+R/g, "");
        if (!s) return;
      }

      const activeItems = getFilteredItems();

      // 2. SGR 鼠标事件：支持左键点击确认 + 滚轮上下滚动！
      const mouse = parseSgrMouseEvent(s);
      if (mouse) {
        if (!inCustomInput && activeItems.length > 0) {
          if (mouse.pressed && mouse.button === 64) {
            selected = (selected - 1 + activeItems.length) % activeItems.length;
            render(false);
            return;
          }
          if (mouse.pressed && mouse.button === 65) {
            selected = (selected + 1) % activeItems.length;
            render(false);
            return;
          }
          if (mouse.pressed && mouse.button === 0) {
            const hitOffset = resolveChoiceIndexFromClick(
              mouse.row,
              firstOptionRow,
              visibleCount,
            );
            if (hitOffset !== null) {
              const actualIdx = windowStart + hitOffset;
              if (actualIdx >= 0 && actualIdx < activeItems.length) {
                selected = actualIdx;
                if (multiSelect && !activeItems[actualIdx]?.isCustom) {
                  toggleCheckIndex(actualIdx);
                } else {
                  confirmIndex(actualIdx);
                }
              }
            }
          }
        }
        return;
      }

      const parsedKey = parseTerminalKey(s);
      if (parsedKey?.isRelease) return;
      const arrow = parseArrowKey(s);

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
        if (arrow === "left") {
          if (customCursor > 0) {
            customCursor--;
            render(false);
          }
          return;
        }
        if (arrow === "right") {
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
        if (searchable && searchQuery) {
          searchQuery = "";
          selected = 0;
          render(false);
          return;
        }
        cleanupAndResolve({ cancelled: true, isCustom: false, answer: "" });
        return;
      }

      // ↑ / Ctrl+P / PageUp
      if (arrow === "up" || s === "\x10") {
        if (activeItems.length > 0) {
          selected = (selected - 1 + activeItems.length) % activeItems.length;
          render(false);
        }
        return;
      }
      if (s === "\x1b[5~") {
        if (activeItems.length > 0) {
          selected = Math.max(0, selected - 5);
          render(false);
        }
        return;
      }

      // ↓ / Ctrl+N / PageDown
      if (arrow === "down" || s === "\x0e") {
        if (activeItems.length > 0) {
          selected = (selected + 1) % activeItems.length;
          render(false);
        }
        return;
      }
      if (s === "\x1b[6~") {
        if (activeItems.length > 0) {
          selected = Math.min(activeItems.length - 1, selected + 5);
          render(false);
        }
        return;
      }

      // Space 多选勾选
      if (multiSelect && s === " ") {
        toggleCheckIndex(selected);
        return;
      }

      // Enter 确认
      if (s === "\r" || s === "\n" || parsedKey?.codepoint === 13) {
        confirmIndex(selected);
        return;
      }

      // 可搜索模式：支持边打字边实时过滤与 Backspace 删除
      if (searchable) {
        if (s === "\x7f" || s === "\x08" || parsedKey?.codepoint === 127) {
          if (searchQuery.length > 0) {
            searchQuery = searchQuery.slice(0, -1);
            selected = 0;
            render(false);
          }
          return;
        }
        if (s.length === 1 && s.charCodeAt(0) >= 0x20 && !s.startsWith("\x1b")) {
          searchQuery += s;
          selected = 0;
          render(false);
          return;
        }
        return;
      }

      // 快捷跳过后续提问直接出 Plan
      if (allowSkipToPlan && (s === "s" || s === "S")) {
        cleanupAndResolve({
          cancelled: false,
          isCustom: false,
          skipToPlan: true,
          answer: "",
        });
        return;
      }

      // 非搜索模式快捷键：仅支持 1-9 数字快选（取消盲按字母防误触提交）
      if (s.length === 1 && s >= "1" && s <= "9") {
        const idx = Number(s) - 1;
        if (idx < activeItems.length) {
          if (multiSelect && !activeItems[idx]?.isCustom) {
            selected = idx;
            toggleCheckIndex(idx);
          } else {
            confirmIndex(idx);
          }
        }
      }
    };

    // 先挂监听器再开 rawMode 与 resume，避免 Bun stdin 丢首包或未引用
    input.on("data", onData);
    input.setRawMode(true);
    input.resume();
    output.write(ENABLE_SGR_MOUSE);
    render(true);
  });
}
