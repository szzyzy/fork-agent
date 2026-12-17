import { stdin as input, stdout as output } from "node:process";
import {
  closeInteractiveInput,
  readNonTtyLine,
} from "./prompt-input/non-tty.ts";
import type { ImageAttachment } from "../llm/types.ts";
import {
  computeSlashCompletions,
  type CompletionCandidate,
  type CompletionContext,
} from "./commands.ts";
import {
  openImageExternally,
} from "./preview.ts";
import { renderPromptFrame } from "./prompt-input/render.ts";
import {
  applyCompletionToLine,
  clipByTerminalWidth,
  getMultilineCursorInfo,
  highlightQueryMatch,
  isNewlineKeySequence,
  isPasteShortcutSequence,
  isSubmitKeySequence,
  moveCursorVertical,
  moveMenuSelection,
  padByTerminalWidth,
  parseArrowKey,
  parseTerminalKey,
  searchInputHistory,
  shouldAutoOpenMenuOnInsert,
  terminalWidth,
  type MultilineCursorInfo,
  type ParsedTerminalKey,
} from "./prompt-input/keys.ts";
import {
  expandTokensForSubmit,
  findAtomicTokenSpan,
  findClickedTokenByColumn,
  formatCollapsedTextToken,
  formatImageToken,
  LONG_PASTE_MAX_CHARS,
  LONG_PASTE_MAX_LINES,
  parseSgrMouseEvent,
  shouldCollapsePastedText,
  unfoldTextTokensInBuffer,
  type ClipboardPastePayload,
  type PasteToken,
  type ResolvedInteractiveInput,
  type SgrMouseEvent,
} from "./prompt-input/tokens.ts";

export {
  applyCompletionToLine,
  clipByTerminalWidth,
  closeInteractiveInput,
  expandTokensForSubmit,
  findAtomicTokenSpan,
  findClickedTokenByColumn,
  formatCollapsedTextToken,
  formatImageToken,
  getMultilineCursorInfo,
  highlightQueryMatch,
  isNewlineKeySequence,
  isPasteShortcutSequence,
  isSubmitKeySequence,
  LONG_PASTE_MAX_CHARS,
  LONG_PASTE_MAX_LINES,
  moveCursorVertical,
  moveMenuSelection,
  padByTerminalWidth,
  parseArrowKey,
  parseSgrMouseEvent,
  parseTerminalKey,
  searchInputHistory,
  shouldAutoOpenMenuOnInsert,
  shouldCollapsePastedText,
  terminalWidth,
  unfoldTextTokensInBuffer,
  type ClipboardPastePayload,
  type MultilineCursorInfo,
  type ParsedTerminalKey,
  type PasteToken,
  type ResolvedInteractiveInput,
  type SgrMouseEvent,
};

const ENABLE_BRACKETED_PASTE = "\x1b[?2004h";
const DISABLE_BRACKETED_PASTE = "\x1b[?2004l";
const ENABLE_KITTY_KEYBOARD = "\x1b[>1u";
const DISABLE_KITTY_KEYBOARD = "\x1b[<u";
const ENABLE_SGR_MOUSE = "\x1b[?1000h\x1b[?1006h";
const DISABLE_SGR_MOUSE = "\x1b[?1006l\x1b[?1000l";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

export interface InteractivePromptOptions {
  prompt: string;
  history: string[];
  completionCtx: CompletionContext;
  /** 空输入时在光标右侧显示的柔和占位提示（键入任意字符即消失） */
  placeholder?: string;
  /** 可选底部常驻状态栏渲染器（输入时贴底显示，补全菜单展开或提交消息时自动隐藏/擦除） */
  statusLine?: (termCols: number) => string;
  /** 读取系统剪贴板（支持图片与文字；在 Ctrl+V / Cmd+V 空粘贴时触发） */
  readClipboard?: () => Promise<ClipboardPastePayload | null>;
  /** 可选解析拖拽进终端的图片路径为 ImageAttachment，转为原子图片标记 */
  resolveDroppedImage?: (rawText: string) => ImageAttachment | null;
}

/**
 * 零依赖交互式多行终端输入器（返回展开后的完整文本 + 保留的图片附件列表）
 */
export async function readInteractiveInput(
  opts: InteractivePromptOptions,
): Promise<ResolvedInteractiveInput | null> {
  if (!input.isTTY || !output.isTTY) {
    const line = await readNonTtyLine(opts.prompt);
    if (line === null) return null;
    return { text: line, images: [] };
  }

  return new Promise<ResolvedInteractiveInput | null>((resolve) => {
    let chars: string[] = [];
    let cursor = 0;
    let historyIdx = opts.history.length;
    let draftBeforeHistory = "";

    // 原子粘贴令牌管理（图片 & 折叠长文本，支持鼠标点击预览/再点编辑、一键删除与 Ctrl+O/X/P）
    let tokens: PasteToken[] = [];
    let nextTokenId = 1;
    let previewOpen = false;
    let lastPreviewedTokenId: number | null = null;
    let mouseTrackingEnabled = false;

    const syncMouseTracking = () => {
      const shouldEnable = tokens.length > 0;
      if (shouldEnable && !mouseTrackingEnabled) {
        mouseTrackingEnabled = true;
        output.write(ENABLE_SGR_MOUSE);
      } else if (!shouldEnable && mouseTrackingEnabled) {
        mouseTrackingEnabled = false;
        output.write(DISABLE_SGR_MOUSE);
      }
    };

    let menuOpen = false;
    let menuCandidates: CompletionCandidate[] = [];
    let menuSubstring = "";
    let menuIndex = 0;
    let lastCursorVisualRow = 0;
    let lastInputVisualRows = 1;
    let renderedStatusVisible = true;

    // Ctrl+R 增量历史反向搜索状态
    let historySearchOpen = false;
    let historySearchQuery = "";
    let historySearchMatches: string[] = [];
    let historySearchIdx = 0;
    let draftBeforeSearch = "";

    const refreshHistorySearch = (resetIndex = true) => {
      historySearchMatches = searchInputHistory(opts.history, historySearchQuery);
      if (resetIndex || historySearchIdx >= historySearchMatches.length) {
        historySearchIdx = 0;
      }
    };

    const closeHistorySearch = (applySelection: boolean) => {
      if (!historySearchOpen) return;
      const picked = applySelection ? historySearchMatches[historySearchIdx] : undefined;
      historySearchOpen = false;
      historySearchQuery = "";
      historySearchMatches = [];
      historySearchIdx = 0;
      if (picked !== undefined) {
        tokens = [];
        previewOpen = false;
        lastPreviewedTokenId = null;
        syncMouseTracking();
        setText(picked);
      } else if (!applySelection) {
        setText(draftBeforeSearch);
      }
      render();
    };

    // Bracketed Paste 状态缓冲
    let inPaste = false;
    let pasteBuffer = "";

    const getText = () => chars.join("");

    const setText = (text: string, cursorAtStart = false) => {
      chars = [...text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")];
      cursor = cursorAtStart ? 0 : chars.length;
    };

    const insertRawText = (raw: string) => {
      const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      const inserted = [...normalized];
      chars.splice(cursor, 0, ...inserted);
      cursor += inserted.length;
      const prefixText = chars.slice(0, cursor).join("");
      const currentLinePrefix = prefixText.includes("\n")
        ? prefixText.slice(prefixText.lastIndexOf("\n") + 1)
        : prefixText;
      if (menuOpen) {
        refreshMenu(false);
      } else if (shouldAutoOpenMenuOnInsert(currentLinePrefix, normalized)) {
        refreshMenu(true);
      }
      render();
    };

    const insertImageToken = (img: ImageAttachment) => {
      const id = nextTokenId++;
      const token = formatImageToken(id, img.label);
      tokens.push({ id, kind: "image", token, image: img });
      syncMouseTracking();
      menuOpen = false;
      insertRawText(`${token} `);
    };

    const insertPastedTextSmart = (raw: string) => {
      const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      // 1. 若粘贴内容本身就是单个本地图片路径（如拖拽图片进终端），直接转为原子图片标记
      if (opts.resolveDroppedImage) {
        const droppedImg = opts.resolveDroppedImage(normalized.trim());
        if (droppedImg) {
          insertImageToken(droppedImg);
          return;
        }
      }
      // 2. 长文本（>6 行或 >400 字）自动折叠为紧凑原子标记，支持一键删除、点击预览、再点编辑
      if (shouldCollapsePastedText(normalized)) {
        const id = nextTokenId++;
        const token = formatCollapsedTextToken(id, normalized);
        tokens.push({ id, kind: "text", token, text: normalized });
        syncMouseTracking();
        menuOpen = false;
        insertRawText(`${token} `);
        return;
      }
      insertRawText(normalized);
    };

    const triggerClipboardPaste = () => {
      if (!opts.readClipboard) return;
      void opts.readClipboard().then((payload) => {
        if (!payload) return;
        if (payload.kind === "image" && payload.image) {
          insertImageToken(payload.image);
        } else if (payload.kind === "text" && payload.text) {
          insertPastedTextSmart(payload.text);
        }
      });
    };

    const refreshMenu = (autoOpen = false) => {
      const text = getText();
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

    const render = () => {
      const res = renderPromptFrame({
        prompt: opts.prompt,
        placeholder: opts.placeholder,
        statusLine: opts.statusLine,
        chars,
        cursor,
        lastCursorVisualRow,
        historySearchOpen,
        historySearchQuery,
        historySearchMatches,
        historySearchIdx,
        menuOpen,
        menuCandidates,
        menuIndex,
        menuSubstring,
        renderedStatusVisible,
        tokens,
        previewOpen,
      });
      lastCursorVisualRow = res.cursorVisualRow;
      lastInputVisualRows = res.totalInputVisualRows;
    };

    const cleanupAndResolve = (result: ResolvedInteractiveInput | null) => {
      menuOpen = false;
      renderedStatusVisible = false;
      render();
      const moveDown = lastInputVisualRows - 1 - lastCursorVisualRow;
      let tail = "";
      if (moveDown > 0) {
        tail += `\x1b[${moveDown}B`;
      }
      tail += `\n${DISABLE_KITTY_KEYBOARD}${DISABLE_BRACKETED_PASTE}${mouseTrackingEnabled ? DISABLE_SGR_MOUSE : ""}`;
      mouseTrackingEnabled = false;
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
        const resolved = expandTokensForSubmit(getText().trim(), tokens);
        cleanupAndResolve(resolved);
        return;
      }

      refreshMenu(true);
      render();
    };

    const onData = (chunk: Buffer | string) => {
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf-8");

      // 1. 优先处理 Bracketed Paste（支持多行折叠、拖拽图片转原子标记、以及空粘贴触发 Cmd+V 贴图！）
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
          if (pasted.length === 0) {
            // macOS 终端按 Cmd+V 时若剪贴板是图片会发送空的 Bracketed Paste -> 自动读剪贴板图片！
            triggerClipboardPaste();
          } else {
            insertPastedTextSmart(pasted);
          }
        } else {
          pasteBuffer += work;
        }
        return;
      }

      // 1b. 处理 SGR 鼠标点击事件（仅在有附件令牌时按需开启：点图片弹窗看原图；点长文本首次预览、再点展开编辑！）
      const mouseEv = parseSgrMouseEvent(s);
      if (mouseEv) {
        if (mouseEv.pressed && mouseEv.button === 0 && tokens.length > 0) {
          const info = getMultilineCursorInfo(chars, cursor);
          const promptCols = terminalWidth(opts.prompt);
          const contCols = terminalWidth("  │ ");
          const hit = findClickedTokenByColumn(
            info.lines,
            promptCols,
            contCols,
            tokens,
            mouseEv.col,
          );
          if (hit) {
            if (hit.kind === "image") {
              previewOpen = true;
              lastPreviewedTokenId = hit.id;
              menuOpen = false;
              render();
              if (hit.image?.filePath) {
                void openImageExternally(hit.image.filePath);
              }
            } else if (hit.kind === "text") {
              if (previewOpen && lastPreviewedTokenId === hit.id) {
                // 第二次点击同一长文本标记 -> 原地展开为可自由修改的多行原文！
                const unfolded = unfoldTextTokensInBuffer(
                  getText(),
                  tokens,
                  hit.id,
                );
                if (unfolded.unfoldedCount > 0) {
                  tokens = unfolded.remainingTokens;
                  if (tokens.length === 0) {
                    previewOpen = false;
                    lastPreviewedTokenId = null;
                  }
                  syncMouseTracking();
                  setText(unfolded.text);
                  menuOpen = false;
                  render();
                }
              } else {
                // 第一次点击 -> 弹出实时预览面板
                previewOpen = true;
                lastPreviewedTokenId = hit.id;
                menuOpen = false;
                render();
              }
            }
          }
        }
        return;
      }

      const parsedKey = parseTerminalKey(s);
      if (parsedKey?.isRelease) {
        return;
      }

      const isCtrlLetter = (lowerCode: number) =>
        Boolean(
          parsedKey &&
            (parsedKey.codepoint === lowerCode ||
              parsedKey.codepoint === lowerCode - 32) &&
            parsedKey.ctrl &&
            !parsedKey.alt &&
            !parsedKey.super,
        );

      // Ctrl+R -> 增量历史反向搜索（Reverse-i-search）
      if (s === "\x12" || isCtrlLetter(114)) {
        if (!historySearchOpen) {
          historySearchOpen = true;
          menuOpen = false;
          draftBeforeSearch = getText();
          historySearchQuery = draftBeforeSearch.includes("\n")
            ? ""
            : draftBeforeSearch;
          refreshHistorySearch(true);
        } else if (historySearchMatches.length > 0) {
          historySearchIdx = moveMenuSelection(
            historySearchIdx,
            1,
            historySearchMatches.length,
          );
        }
        render();
        return;
      }

      // 历史搜索模式按键拦截
      if (historySearchOpen) {
        if (
          s === "\x1b" ||
          s === "\x07" ||
          (parsedKey && parsedKey.codepoint === 27) ||
          isCtrlLetter(103)
        ) {
          closeHistorySearch(false);
          return;
        }
        if (s === "\x03" || isCtrlLetter(99)) {
          closeHistorySearch(false);
          return;
        }
        if (isSubmitKeySequence(s) || s === "\t" || (parsedKey && parsedKey.codepoint === 9)) {
          closeHistorySearch(true);
          return;
        }
        const searchArrow = parseArrowKey(s);
        if (searchArrow === "up" || searchArrow === "down") {
          if (historySearchMatches.length > 0) {
            historySearchIdx = moveMenuSelection(
              historySearchIdx,
              searchArrow === "down" ? 1 : -1,
              historySearchMatches.length,
            );
            render();
          }
          return;
        }
        if (
          s === "\x7f" ||
          s === "\x08" ||
          (parsedKey && parsedKey.codepoint === 127)
        ) {
          const qChars = [...historySearchQuery];
          if (qChars.length > 0) {
            qChars.pop();
            historySearchQuery = qChars.join("");
            refreshHistorySearch(true);
            render();
          }
          return;
        }
        if (!s.startsWith("\x1b") && s.charCodeAt(0) >= 0x20) {
          historySearchQuery += s.replace(/[\r\n]+/g, " ");
          refreshHistorySearch(true);
          render();
        }
        return;
      }

      // Ctrl+C（兼容传统 \x03 与 Kitty CSI-u）
      if (s === "\x03" || isCtrlLetter(99)) {
        if (chars.length > 0 || menuOpen || tokens.length > 0) {
          setText("");
          tokens = [];
          previewOpen = false;
          lastPreviewedTokenId = null;
          syncMouseTracking();
          menuOpen = false;
          render();
        } else {
          cleanupAndResolve(null);
        }
        return;
      }

      // Ctrl+D
      if (s === "\x04" || isCtrlLetter(100)) {
        if (chars.length === 0) {
          cleanupAndResolve(null);
        }
        return;
      }

      // Esc -> 关闭菜单
      if (s === "\x1b" || (parsedKey && parsedKey.codepoint === 27)) {
        if (menuOpen) {
          menuOpen = false;
          render();
        }
        return;
      }

      // Tab -> 展开菜单 / 补全
      if (s === "\t" || (parsedKey && parsedKey.codepoint === 9)) {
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

      // Ctrl+O -> 开关当前附件（图片信息 / 折叠长文本原文）的实时预览面板
      if (s === "\x0f" || isCtrlLetter(111)) {
        if (tokens.length > 0) {
          previewOpen = !previewOpen;
          menuOpen = false;
          render();
        }
        return;
      }

      // Ctrl+X -> 将折叠的长文本标记原地展开为可自由修改的多行原文
      if (s === "\x18" || isCtrlLetter(120)) {
        const res = unfoldTextTokensInBuffer(getText(), tokens);
        if (res.unfoldedCount > 0) {
          tokens = res.remainingTokens;
          if (tokens.length === 0) {
            previewOpen = false;
            lastPreviewedTokenId = null;
          }
          syncMouseTracking();
          setText(res.text);
          menuOpen = false;
          render();
        }
        return;
      }

      // Ctrl+P -> 发送前直接用系统看图器弹窗预览当前已挂载的图片原图
      if (s === "\x10" || isCtrlLetter(112)) {
        const imageTokens = tokens.filter(
          (t) => t.kind === "image" && t.image?.filePath,
        );
        const latest = imageTokens[imageTokens.length - 1];
        if (latest?.image?.filePath) {
          void openImageExternally(latest.image.filePath);
        }
        return;
      }

      // Ctrl+V / Cmd+V（兼容传统与 Kitty CSI-u）-> 智能粘贴图片或折叠长文本
      if (isPasteShortcutSequence(s)) {
        triggerClipboardPaste();
        return;
      }

      // Shift+Enter / Alt+Enter / Ctrl+J -> 换行不发送
      if (isNewlineKeySequence(s)) {
        menuOpen = false;
        insertRawText("\n");
        return;
      }

      // 纯 Enter -> 菜单确认 或 展开令牌提交整段输入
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
        const resolved = expandTokensForSubmit(getText(), tokens);
        cleanupAndResolve(resolved);
        return;
      }

      // 方向键 ↑（兼容 CSI / SS3 / Kitty 协议）
      const arrowDir = parseArrowKey(s);
      if (arrowDir === "up") {
        if (menuOpen && menuCandidates.length > 0) {
          menuIndex = moveMenuSelection(menuIndex, -1, menuCandidates.length);
          render();
          return;
        }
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
          tokens = [];
          setText(opts.history[historyIdx]!);
          render();
        }
        return;
      }

      // 方向键 ↓（兼容 CSI / SS3 / Kitty 协议）
      if (arrowDir === "down") {
        if (menuOpen && menuCandidates.length > 0) {
          menuIndex = moveMenuSelection(menuIndex, 1, menuCandidates.length);
          render();
          return;
        }
        const moved = moveCursorVertical(chars, cursor, 1);
        if (moved !== null) {
          cursor = moved;
          render();
          return;
        }
        if (historyIdx < opts.history.length) {
          historyIdx++;
          tokens = [];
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
      if (s === "\x1b[H" || s === "\x01" || isCtrlLetter(97)) {
        const info = getMultilineCursorInfo(chars, cursor);
        cursor = info.lineStarts[info.row]!;
        render();
        return;
      }

      // End / Ctrl+E -> 当前逻辑行尾
      if (s === "\x1b[F" || s === "\x05" || isCtrlLetter(101)) {
        const info = getMultilineCursorInfo(chars, cursor);
        cursor =
          info.lineStarts[info.row]! + [...info.lines[info.row]!].length;
        render();
        return;
      }

      // Ctrl+U -> 清空当前整段输入及全部令牌
      if (s === "\x15" || isCtrlLetter(117)) {
        setText("");
        tokens = [];
        previewOpen = false;
        lastPreviewedTokenId = null;
        syncMouseTracking();
        menuOpen = false;
        render();
        return;
      }

      // Backspace（兼容 \x7f / \x08 / Kitty 127u）-> 支持原子整块删除令牌！
      if (
        s === "\x7f" ||
        s === "\x08" ||
        (parsedKey && parsedKey.codepoint === 127)
      ) {
        if (cursor > 0) {
          // 若紧挨着令牌后有一个自动补的空格，先看光标前是不是 "[...] "
          const span =
            findAtomicTokenSpan(chars, cursor, tokens, "backspace") ??
            (chars[cursor - 1] === " "
              ? findAtomicTokenSpan(chars, cursor - 1, tokens, "backspace")
              : null);
          if (span) {
            const deleteEnd =
              cursor > span.end && chars[span.end] === " " ? span.end + 1 : span.end;
            chars.splice(span.start, deleteEnd - span.start);
            cursor = span.start;
            tokens = tokens.filter((t) => t.id !== span.token.id);
            if (tokens.length === 0) {
              previewOpen = false;
              lastPreviewedTokenId = null;
            }
            syncMouseTracking();
          } else {
            chars.splice(cursor - 1, 1);
            cursor--;
          }
          if (menuOpen) refreshMenu(false);
          render();
        }
        return;
      }

      // Delete (\x1b[3~) -> 支持原子整块删除令牌！
      if (s === "\x1b[3~") {
        if (cursor < chars.length) {
          const span = findAtomicTokenSpan(chars, cursor, tokens, "delete");
          if (span) {
            const deleteEnd =
              chars[span.end] === " " ? span.end + 1 : span.end;
            chars.splice(span.start, deleteEnd - span.start);
            cursor = span.start;
            tokens = tokens.filter((t) => t.id !== span.token.id);
            if (tokens.length === 0) {
              previewOpen = false;
              lastPreviewedTokenId = null;
            }
            syncMouseTracking();
          } else {
            chars.splice(cursor, 1);
          }
          if (menuOpen) refreshMenu(false);
          render();
        }
        return;
      }

      // 忽略其他未处理的转义控制序列
      if (s.startsWith("\x1b") || s.charCodeAt(0) < 0x20) {
        return;
      }

      // 普通文本输入（兼容不支持 Bracketed Paste 的终端直接粘贴多行/长文本）
      if (s.length > 1 && (s.includes("\n") || s.includes("\r") || shouldCollapsePastedText(s))) {
        insertPastedTextSmart(s);
      } else {
        insertRawText(s);
      }
    };

    input.setRawMode(true);
    input.resume();
    output.write(`${ENABLE_BRACKETED_PASTE}${ENABLE_KITTY_KEYBOARD}`);
    input.on("data", onData);
    render();
  });
}

/** 向后兼容旧签名 */
export async function readInteractiveLine(
  opts: InteractivePromptOptions,
): Promise<string | null> {
  const res = await readInteractiveInput(opts);
  return res ? res.text : null;
}
