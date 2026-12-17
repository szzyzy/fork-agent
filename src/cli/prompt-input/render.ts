import { stdout as output } from "node:process";
import type { CompletionCandidate } from "../commands.ts";
import {
  getBottomDockRepaintSequence,
  isBottomDockActive,
} from "../bottom-dock.ts";
import { formatTokenPreviewLines } from "../preview.ts";
import { getActiveTheme } from "../theme.ts";
import {
  clipByTerminalWidth,
  getMultilineCursorInfo,
  highlightQueryMatch,
  padByTerminalWidth,
  terminalWidth,
} from "./keys.ts";
import type { PasteToken } from "./tokens.ts";

const CLEAR_TO_END = "\x1b[J";
const MAX_VISIBLE_MENU_ITEMS = 8;

export interface PromptRenderState {
  prompt: string;
  placeholder?: string;
  statusLine?: (termCols: number) => string;
  chars: string[];
  cursor: number;
  lastCursorVisualRow: number;
  historySearchOpen: boolean;
  historySearchQuery: string;
  historySearchMatches: string[];
  historySearchIdx: number;
  menuOpen: boolean;
  menuCandidates: CompletionCandidate[];
  menuIndex: number;
  menuSubstring: string;
  renderedStatusVisible: boolean;
  tokens: PasteToken[];
  previewOpen: boolean;
}

export interface PromptRenderResult {
  cursorVisualRow: number;
  totalInputVisualRows: number;
}

/**
 * 渲染交互式输入框、补全菜单、Ctrl+R 历史搜索面板与附件预览区。
 * 返回最新视觉光标行与输入总行数供下一次重绘定位。
 */
export function renderPromptFrame(state: PromptRenderState): PromptRenderResult {
  const theme = getActiveTheme();
  const c = theme.colors;
  const termCols = Math.max(20, output.columns || 100);
  const info = getMultilineCursorInfo(state.chars, state.cursor);

  const promptCols = terminalWidth(state.prompt);
  const isMultiline = info.lines.length > 1;
  const lineNoWidth = Math.max(2, String(info.lines.length).length);
  const makeContPrompt = (rowIdx: number) =>
    isMultiline
      ? `${c.muted}${String(rowIdx + 1).padStart(lineNoWidth)} │ ${c.reset}`
      : `${c.muted}  │ ${c.reset}`;
  const contCols = terminalWidth(makeContPrompt(1));

  let buf = "";
  if (state.lastCursorVisualRow > 0) {
    buf += `\x1b[${state.lastCursorVisualRow}A`;
  }
  buf += `\r${CLEAR_TO_END}`;

  let totalInputVisualRows = 0;
  let cursorVisualRow = 0;
  let cursorVisualCol = 0;

  for (let i = 0; i < info.lines.length; i++) {
    const lineText = info.lines[i]!;
    const prefix = i === 0 ? state.prompt : makeContPrompt(i);
    const prefixCols = i === 0 ? promptCols : contCols;

    if (i > 0) buf += "\n";
    if (
      i === 0 &&
      state.chars.length === 0 &&
      state.placeholder &&
      !state.menuOpen &&
      !state.historySearchOpen &&
      state.renderedStatusVisible
    ) {
      const placeholderBudget = Math.max(0, termCols - promptCols - 1);
      const ghost =
        placeholderBudget >= 8
          ? `${c.muted}${clipByTerminalWidth(state.placeholder, placeholderBudget)}${c.reset}`
          : "";
      buf += `${prefix}${ghost}`;
    } else {
      buf += `${prefix}${lineText}`;
    }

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

  let renderedMenuLines = 0;
  if (state.historySearchOpen) {
    const maxCols = Math.max(40, termCols - 2);
    const total = state.historySearchMatches.length;
    const countTag =
      total > 0 ? `${state.historySearchIdx + 1}/${total}` : "无匹配";
    const queryView = state.historySearchQuery
      ? `${c.primary}${c.bold}${state.historySearchQuery}${c.reset}`
      : `${c.muted}输入关键词过滤历史…${c.reset}`;
    const header = clipByTerminalWidth(
      `  ${c.primary}⌕ 历史搜索${c.reset} ${queryView}  ${c.muted}(${countTag} · Ctrl+R 下一条 · Enter 填入 · Esc 取消)${c.reset}`,
      maxCols,
    );
    buf += `\n${header}`;
    renderedMenuLines++;

    const visibleHits = Math.min(total, 5);
    const start = Math.max(
      0,
      Math.min(state.historySearchIdx - 2, Math.max(0, total - visibleHits)),
    );
    for (let i = 0; i < visibleHits; i++) {
      const absIdx = start + i;
      const rawEntry = state.historySearchMatches[absIdx]!;
      const singleLine = rawEntry.replace(/\r?\n/g, " ↵ ");
      const clipped = clipByTerminalWidth(singleLine, Math.max(16, maxCols - 6));
      const isSel = absIdx === state.historySearchIdx;
      if (isSel) {
        const hl = highlightQueryMatch(
          clipped,
          state.historySearchQuery,
          `${c.underline}`,
          `${c.reset}${c.highlightBg}${c.primary}${c.bold}`,
        );
        buf += `\n${c.highlightBg}${c.primary}${c.bold} ${theme.icons.selected} ${hl}${c.reset}`;
      } else {
        const hl = highlightQueryMatch(
          clipped,
          state.historySearchQuery,
          `${c.primary}${c.bold}`,
          `${c.reset}${c.muted}`,
        );
        buf += `\n   ${c.muted}${hl}${c.reset}`;
      }
      renderedMenuLines++;
    }
  } else if (state.menuOpen && state.menuCandidates.length > 0) {
    const total = state.menuCandidates.length;
    const visibleCount = Math.min(total, MAX_VISIBLE_MENU_ITEMS);
    const start = Math.max(
      0,
      Math.min(
        state.menuIndex - Math.floor(visibleCount / 2),
        total - visibleCount,
      ),
    );
    const slice = state.menuCandidates.slice(start, start + visibleCount);

    const maxCols = Math.max(40, termCols - 2);
    const currentItem = state.menuCandidates.find((it) => it.isCurrent);
    const currentHint = currentItem ? ` · 当前: ${currentItem.label}` : "";
    let headerLine = `  ↑/↓ 选择 · Enter 确认 · Tab 补全 · Esc 关闭 (${state.menuIndex + 1}/${total})${currentHint}`;
    if (terminalWidth(headerLine) > maxCols) {
      const compact = `  ↑/↓ 选择 · Enter 确认 (${state.menuIndex + 1}/${total})${currentHint}`;
      headerLine =
        terminalWidth(compact) <= maxCols
          ? compact
          : clipByTerminalWidth(`  (${state.menuIndex + 1}/${total})${currentHint}`, maxCols);
    }
    buf += `\n${c.muted}${headerLine}${c.reset}`;
    renderedMenuLines++;

    const labelColWidth = Math.min(
      28,
      Math.max(18, ...slice.map((it) => Math.min(28, terminalWidth(it.label) + 2))),
    );
    const descBudget = Math.max(12, maxCols - labelColWidth - 6);
    const matchNeedle = state.menuSubstring.replace(/^[/$\-@]+/, "");

    for (let i = 0; i < slice.length; i++) {
      const item = slice[i]!;
      const absIdx = start + i;
      const isSelected = absIdx === state.menuIndex;
      const clippedLabel = clipByTerminalWidth(item.label, labelColWidth);
      const paddedLabel = padByTerminalWidth(clippedLabel, labelColWidth);
      const desc = clipByTerminalWidth(item.desc, descBudget);

      if (isSelected) {
        const hlLabel = highlightQueryMatch(
          paddedLabel,
          matchNeedle,
          c.underline,
          `${c.reset}${c.highlightBg}${c.primary}${c.bold}`,
        );
        buf += `\n${c.highlightBg}${c.primary}${c.bold} ${theme.icons.selected} ${hlLabel}${c.reset}${c.highlightBg} ${desc}${c.reset}`;
      } else if (item.isCurrent) {
        buf += `\n ${c.success}✓${c.reset} ${c.success}${c.bold}${paddedLabel}${c.reset} ${c.muted}${desc}${c.reset}`;
      } else {
        const hlLabel = highlightQueryMatch(
          paddedLabel,
          matchNeedle,
          `${c.bold}${c.assistant}`,
          `${c.reset}${c.primary}`,
        );
        buf += `\n   ${c.primary}${hlLabel}${c.reset} ${c.muted}${desc}${c.reset}`;
      }
      renderedMenuLines++;
    }
  } else if (state.renderedStatusVisible) {
    if (state.tokens.length > 0) {
      if (state.previewOpen) {
        for (const pLine of formatTokenPreviewLines(state.tokens, termCols)) {
          buf += `\n${pLine}`;
          renderedMenuLines++;
        }
      } else {
        const hasText = state.tokens.some((t) => t.kind === "text");
        const hasImage = state.tokens.some((t) => t.kind === "image");
        const hints = [
          "点击标记或 Ctrl+O 预览",
          ...(hasText ? ["再点或 Ctrl+X 编辑文字"] : []),
          ...(hasImage ? ["点图或 Ctrl+P 看原图"] : []),
          "Backspace 整块删除",
        ].join(" · ");
        buf += `\n${c.muted}  📎 已挂载 ${state.tokens.length} 个附件（${hints}）${c.reset}`;
        renderedMenuLines++;
      }
    }
    if (state.statusLine && !isBottomDockActive()) {
      const footer = state.statusLine(termCols);
      if (footer) {
        buf += `\n${footer}`;
        renderedMenuLines++;
      }
    }
  }

  const bottomVisualRow = totalInputVisualRows - 1 + renderedMenuLines;
  const moveUp = bottomVisualRow - cursorVisualRow;
  if (moveUp > 0) {
    buf += `\x1b[${moveUp}A`;
  }
  buf += "\r";
  if (cursorVisualCol > 0) {
    buf += `\x1b[${cursorVisualCol}C`;
  }

  buf += getBottomDockRepaintSequence();
  output.write(buf);
  return { cursorVisualRow, totalInputVisualRows };
}
