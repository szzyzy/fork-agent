import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import type { ImageAttachment } from "../llm/types.ts";
import {
  computeSlashCompletions,
  type CompletionCandidate,
  type CompletionContext,
} from "./commands.ts";
import {
  formatTokenPreviewLines,
  openImageExternally,
} from "./preview.ts";
import {
  getBottomDockRepaintSequence,
  isBottomDockActive,
} from "./bottom-dock.ts";
import { getActiveTheme } from "./theme.ts";

const CLEAR_TO_END = "\x1b[J";
const ENABLE_BRACKETED_PASTE = "\x1b[?2004h";
const DISABLE_BRACKETED_PASTE = "\x1b[?2004l";
const ENABLE_KITTY_KEYBOARD = "\x1b[>1u";
const DISABLE_KITTY_KEYBOARD = "\x1b[<u";
const ENABLE_SGR_MOUSE = "\x1b[?1000h\x1b[?1006h";
const DISABLE_SGR_MOUSE = "\x1b[?1006l\x1b[?1000l";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

const MAX_VISIBLE_MENU_ITEMS = 8;

/** 粘贴文本超过该行数或字符数时，自动折叠为紧凑原子标记，支持一键 Backspace/Delete 删除 */
export const LONG_PASTE_MAX_LINES = 6;
export const LONG_PASTE_MAX_CHARS = 400;

export interface PasteToken {
  id: number;
  kind: "image" | "text";
  /** 在输入框中展示的原子标记文本，如 "[🖼 #1 paste-xxxx.png]" 或 "[📋 #1 18行/1.2k字]" */
  token: string;
  /** 当 kind === "text" 时保存完整原始长文本 */
  text?: string;
  /** 当 kind === "image" 时保存多模态图片附件 */
  image?: ImageAttachment;
}

export interface ClipboardPastePayload {
  kind: "image" | "text";
  text?: string;
  image?: ImageAttachment;
}

export interface ResolvedInteractiveInput {
  /** 展开所有仍保留的折叠长文本令牌后的完整文本 */
  text: string;
  /** 仅包含输入框中仍保留（未被用户删除）的图片附件 */
  images: ImageAttachment[];
}

/**
 * 纯函数：判断本次输入字符后是否应自动弹出交互式补全菜单（免按 Tab）：
 * - 行首输入 `/` -> 立即弹出「最近使用 + 常用命令」
 * - 词边界输入 `$` 或 `@` -> 立即弹出技能 / 子代理候选
 */
export function shouldAutoOpenMenuOnInsert(
  lineBeforeCursor: string,
  inserted: string,
): boolean {
  if (inserted === "/" && lineBeforeCursor === "/") return true;
  if (inserted === " " && lineBeforeCursor.startsWith("/")) return true;
  if (inserted === "$" && /(?:^|\s)\$$/.test(lineBeforeCursor)) return true;
  if (inserted === "@" && /(?:^|\s)@$/.test(lineBeforeCursor)) return true;
  if (inserted === "/" && /(?:^|\s)@[^\s]*\/$/.test(lineBeforeCursor)) return true;
  return false;
}

/**
 * 纯函数：按终端显示列宽精确截断字符串（兼容中英文宽字符，避免自动换行破坏光标定位）
 */
export function clipByTerminalWidth(text: string, maxCols: number): string {
  if (maxCols <= 1) return "";
  if (terminalWidth(text) <= maxCols) return text;
  let out = "";
  let used = 0;
  for (const ch of text) {
    const w = terminalWidth(ch);
    if (used + w > maxCols - 1) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

/**
 * 纯函数：统一解析主流终端方向键序列（兼容普通 CSI \x1b[A、SS3 应用模式 \x1bOA、
 * Kitty Keyboard Protocol \x1b[1;1A / \x1b[1;1:2A，并自动忽略 key release :3 事件）
 */
export function parseArrowKey(
  seq: string,
): "up" | "down" | "left" | "right" | null {
  const m = seq.match(/^\x1b(?:\[(?:1;\d+(?::(\d+))?)?|O)([ABCD])$/);
  if (!m) return null;
  if (m[1] === "3") return null; // 忽略 Kitty key-release
  switch (m[2]) {
    case "A":
      return "up";
    case "B":
      return "down";
    case "C":
      return "right";
    case "D":
      return "left";
  }
  return null;
}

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
 * 纯函数：判断粘贴文本是否应折叠为紧凑令牌（>6 行或 >400 字）
 */
export function shouldCollapsePastedText(text: string): boolean {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized.length > LONG_PASTE_MAX_CHARS) return true;
  const lineCount = normalized.split("\n").length;
  return lineCount > LONG_PASTE_MAX_LINES;
}

/**
 * 纯函数：格式化折叠长文本的原子标记（如 "[📋 #1 18行/1.2k字]"）
 */
export function formatCollapsedTextToken(id: number, text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n").length;
  const chars = [...normalized].length;
  const charStr =
    chars >= 1000 ? `${(chars / 1000).toFixed(1)}k字` : `${chars}字`;
  return `[📋 #${id} ${lines}行/${charStr}]`;
}

/**
 * 纯函数：格式化粘贴图片的原子标记（如 "[🖼 #1 paste-xxxx.png]"）
 */
export function formatImageToken(id: number, label?: string): string {
  return `[🖼 #${id} ${label || "image.png"}]`;
}

/**
 * 纯函数：检测 Backspace / Delete 时光标是否落在某个原子令牌边界或内部；
 * 若命中则返回该令牌在 chars 数组中的 [start, end) 索引范围以便整块原子删除。
 */
export function findAtomicTokenSpan(
  chars: string[],
  cursor: number,
  tokens: PasteToken[],
  direction: "backspace" | "delete",
): { start: number; end: number; token: PasteToken } | null {
  if (tokens.length === 0) return null;

  for (const tk of tokens) {
    const tkChars = [...tk.token];
    const len = tkChars.length;
    if (len === 0) continue;

    // 扫描 chars 中该令牌出现的位置
    for (let i = 0; i <= chars.length - len; i++) {
      let match = true;
      for (let j = 0; j < len; j++) {
        if (chars[i + j] !== tkChars[j]) {
          match = false;
          break;
        }
      }
      if (!match) continue;

      const start = i;
      const end = i + len;
      if (direction === "backspace") {
        // 光标在令牌末尾 (cursor === end) 或令牌内部 (start < cursor <= end)
        if (cursor > start && cursor <= end) {
          return { start, end, token: tk };
        }
      } else {
        // Delete: 光标在令牌开头 (cursor === start) 或令牌内部 (start <= cursor < end)
        if (cursor >= start && cursor < end) {
          return { start, end, token: tk };
        }
      }
    }
  }
  return null;
}

/**
 * 纯函数：将输入框中折叠的长文本令牌原地展开为可自由修改的多行原文（支持指定单个 targetId 或展开全部）
 */
export function unfoldTextTokensInBuffer(
  rawText: string,
  tokens: PasteToken[],
  targetId?: number,
): { text: string; remainingTokens: PasteToken[]; unfoldedCount: number } {
  let text = rawText;
  const remainingTokens: PasteToken[] = [];
  let unfoldedCount = 0;

  for (const tk of tokens) {
    const matchTarget = targetId === undefined || tk.id === targetId;
    if (
      matchTarget &&
      tk.kind === "text" &&
      tk.text !== undefined &&
      text.includes(tk.token)
    ) {
      text = text.replace(tk.token, () => tk.text!);
      unfoldedCount++;
    } else {
      remainingTokens.push(tk);
    }
  }
  return { text, remainingTokens, unfoldedCount };
}

export interface SgrMouseEvent {
  button: number;
  col: number;
  row: number;
  pressed: boolean;
}

/**
 * 纯函数：解析 SGR 鼠标事件序列（\x1b[<button;col;rowM 或 m）
 */
export function parseSgrMouseEvent(seq: string): SgrMouseEvent | null {
  const m = seq.match(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/);
  if (!m) return null;
  return {
    button: Number(m[1]),
    col: Number(m[2]),
    row: Number(m[3]),
    pressed: m[4] === "M",
  };
}

/**
 * 纯函数：根据鼠标左键点击的 1-based 终端列号，定位命中的附件令牌
 */
export function findClickedTokenByColumn(
  lines: string[],
  promptCols: number,
  contCols: number,
  tokens: PasteToken[],
  clickCol1Based: number,
): PasteToken | null {
  if (tokens.length === 0) return null;
  const col0 = Math.max(0, clickCol1Based - 1);

  for (let rowIdx = 0; rowIdx < lines.length; rowIdx++) {
    const line = lines[rowIdx]!;
    const prefixCols = rowIdx === 0 ? promptCols : contCols;
    for (const tk of tokens) {
      const pos = line.indexOf(tk.token);
      if (pos < 0) continue;
      const startCol = prefixCols + terminalWidth(line.slice(0, pos));
      const endCol = startCol + terminalWidth(tk.token);
      if (col0 >= startCol && col0 < endCol) {
        return tk;
      }
    }
  }

  // 若点击在下方预览提示条区域且只有一个令牌，默认命中该唯一令牌
  if (tokens.length === 1) {
    return tokens[0]!;
  }
  return null;
}

/**
 * 纯函数：提交输入时展开仍保留的折叠长文本令牌，并仅保留未被删除的图片附件
 */
export function expandTokensForSubmit(
  rawText: string,
  tokens: PasteToken[],
): ResolvedInteractiveInput {
  let text = rawText;
  const images: ImageAttachment[] = [];

  for (const tk of tokens) {
    if (!text.includes(tk.token)) {
      // 该令牌已被用户手动删除，不参与提交
      continue;
    }
    if (tk.kind === "text" && tk.text !== undefined) {
      text = text.replace(tk.token, () => tk.text!);
    } else if (tk.kind === "image" && tk.image) {
      images.push(tk.image);
    }
  }

  return { text, images };
}

export interface ParsedTerminalKey {
  codepoint: number;
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
  super: boolean;
  isRelease: boolean;
}

/**
 * 借鉴 pi-tui 的完整终端扩展按键解析器：
 * - Kitty Keyboard Protocol (CSI-u): \x1b[<codepoint>[:<shifted>[:<base>]];<modifiers>[:<event>]u
 * - xterm modifyOtherKeys:           \x1b[27;<modifiers>;<codepoint>~
 * 自动剥离 CapsLock(64) / NumLock(128) 干扰位，并识别 key release (:3) 事件以便安全忽略。
 */
export function parseTerminalKey(seq: string): ParsedTerminalKey | null {
  const csiU = seq.match(
    /^\x1b\[(\d+)(?::\d*)?(?::(\d+))?(?:;(\d+)(?::(\d+))?)?u$/,
  );
  if (csiU) {
    const codepoint = Number(csiU[2] || csiU[1]);
    const rawMod = Number(csiU[3] || 1);
    const eventType = Number(csiU[4] || 1);
    const modMask = Math.max(0, rawMod - 1) & ~(64 | 128);
    return {
      codepoint,
      shift: Boolean(modMask & 1),
      alt: Boolean(modMask & 2),
      ctrl: Boolean(modMask & 4),
      super: Boolean(modMask & 8),
      isRelease: eventType === 3,
    };
  }

  const modOther = seq.match(/^\x1b\[27;(\d+);(\d+)~$/);
  if (modOther) {
    const rawMod = Number(modOther[1]);
    const codepoint = Number(modOther[2]);
    const modMask = Math.max(0, rawMod - 1) & ~(64 | 128);
    return {
      codepoint,
      shift: Boolean(modMask & 1),
      alt: Boolean(modMask & 2),
      ctrl: Boolean(modMask & 4),
      super: Boolean(modMask & 8),
      isRelease: false,
    };
  }

  return null;
}

/**
 * 纯函数：识别主流终端的「换行不发送」按键序列（Shift+Enter / Alt+Enter / Ctrl+J）
 */
export function isNewlineKeySequence(seq: string): boolean {
  if (seq === "\x1b\r" || seq === "\x1b\n" || seq === "\n") return true;
  const parsed = parseTerminalKey(seq);
  if (!parsed || parsed.isRelease) return false;
  if (parsed.codepoint === 13 && (parsed.shift || parsed.alt)) return true;
  if (
    (parsed.codepoint === 106 || parsed.codepoint === 74) &&
    parsed.ctrl &&
    !parsed.alt &&
    !parsed.super
  ) {
    return true;
  }
  return false;
}

/**
 * 纯函数：识别纯 Enter 提交键（含 Kitty CSI-u 无修饰 Enter，自动屏蔽 CapsLock/NumLock）
 */
export function isSubmitKeySequence(seq: string): boolean {
  if (seq === "\r") return true;
  const parsed = parseTerminalKey(seq);
  if (!parsed || parsed.isRelease) return false;
  return (
    parsed.codepoint === 13 &&
    !parsed.shift &&
    !parsed.alt &&
    !parsed.ctrl &&
    !parsed.super
  );
}

/**
 * 纯函数：识别 Ctrl+V / Cmd+V 粘贴快捷键（兼容传统终端、Kitty CSI-u 位掩码与 xterm modifyOtherKeys）
 */
export function isPasteShortcutSequence(seq: string): boolean {
  if (seq === "\x16") return true;
  const parsed = parseTerminalKey(seq);
  if (!parsed || parsed.isRelease) return false;
  const isV = parsed.codepoint === 118 || parsed.codepoint === 86;
  return isV && (parsed.ctrl || parsed.super);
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

/** 按终端视觉列宽右侧补齐空格（兼容中文双宽字符与 ANSI 序列，修复 .padEnd() 错位） */
export function padByTerminalWidth(text: string, targetCols: number): string {
  const width = terminalWidth(text);
  if (width >= targetCols) return text;
  return text + " ".repeat(targetCols - width);
}

/** 在纯文本中对查询词做不区分大小写的高亮标记 */
export function highlightQueryMatch(
  text: string,
  query: string,
  highlightStyle: string,
  resetStyle: string,
): string {
  const q = query.trim();
  if (!q || !highlightStyle) return text;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return text;
  const before = text.slice(0, idx);
  const hit = text.slice(idx, idx + q.length);
  const after = text.slice(idx + q.length);
  return `${before}${highlightStyle}${hit}${resetStyle}${after}`;
}

/** 从最新到最旧按关键字过滤输入历史（去重，用于 Ctrl+R 增量反向搜索） */
export function searchInputHistory(history: string[], query: string): string[] {
  const q = query.trim().toLowerCase();
  const seen = new Set<string>();
  const matches: string[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i]!;
    if (seen.has(entry)) continue;
    if (!q || entry.toLowerCase().includes(q)) {
      seen.add(entry);
      matches.push(entry);
    }
  }
  return matches;
}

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

let pipedReadline: readline.Interface | null = null;
let pipedLineIterator: AsyncIterator<string> | null = null;

/** 关闭非 TTY 管道模式复用中的 readline（REPL 退出时释放 stdin） */
export function closeInteractiveInput(): void {
  if (pipedReadline) {
    pipedReadline.close();
    pipedReadline = null;
    pipedLineIterator = null;
  }
}

async function readNonTtyLine(promptText: string): Promise<string | null> {
  if (!pipedLineIterator) {
    pipedReadline = readline.createInterface({
      input,
      crlfDelay: Infinity,
      terminal: false,
    });
    pipedLineIterator = pipedReadline[Symbol.asyncIterator]();
  }
  output.write(promptText);
  try {
    const next = await pipedLineIterator!.next();
    if (next.done) {
      closeInteractiveInput();
      return null;
    }
    return next.value;
  } catch {
    closeInteractiveInput();
    return null;
  }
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
      const theme = getActiveTheme();
      const c = theme.colors;
      const termCols = Math.max(20, output.columns || 100);
      const info = getMultilineCursorInfo(chars, cursor);

      const promptCols = terminalWidth(opts.prompt);
      const isMultiline = info.lines.length > 1;
      const lineNoWidth = Math.max(2, String(info.lines.length).length);
      const makeContPrompt = (rowIdx: number) =>
        isMultiline
          ? `${c.muted}${String(rowIdx + 1).padStart(lineNoWidth)} │ ${c.reset}`
          : `${c.muted}  │ ${c.reset}`;
      const contCols = terminalWidth(makeContPrompt(1));

      let buf = "";
      if (lastCursorVisualRow > 0) {
        buf += `\x1b[${lastCursorVisualRow}A`;
      }
      buf += `\r${CLEAR_TO_END}`;

      let totalInputVisualRows = 0;
      let cursorVisualRow = 0;
      let cursorVisualCol = 0;

      for (let i = 0; i < info.lines.length; i++) {
        const lineText = info.lines[i]!;
        const prefix = i === 0 ? opts.prompt : makeContPrompt(i);
        const prefixCols = i === 0 ? promptCols : contCols;

        if (i > 0) buf += "\n";
        // 空输入时在光标右侧渲染柔和幽灵占位提示（不改变光标列位置）
        if (
          i === 0 &&
          chars.length === 0 &&
          opts.placeholder &&
          !menuOpen &&
          !historySearchOpen &&
          renderedStatusVisible
        ) {
          const placeholderBudget = Math.max(0, termCols - promptCols - 1);
          const ghost =
            placeholderBudget >= 8
              ? `${c.muted}${clipByTerminalWidth(opts.placeholder, placeholderBudget)}${c.reset}`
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
      if (historySearchOpen) {
        const maxCols = Math.max(40, termCols - 2);
        const total = historySearchMatches.length;
        const countTag =
          total > 0 ? `${historySearchIdx + 1}/${total}` : "无匹配";
        const queryView = historySearchQuery
          ? `${c.primary}${c.bold}${historySearchQuery}${c.reset}`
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
          Math.min(historySearchIdx - 2, Math.max(0, total - visibleHits)),
        );
        for (let i = 0; i < visibleHits; i++) {
          const absIdx = start + i;
          const rawEntry = historySearchMatches[absIdx]!;
          const singleLine = rawEntry.replace(/\r?\n/g, " ↵ ");
          const clipped = clipByTerminalWidth(singleLine, Math.max(16, maxCols - 6));
          const isSel = absIdx === historySearchIdx;
          if (isSel) {
            const hl = highlightQueryMatch(
              clipped,
              historySearchQuery,
              `${c.underline}`,
              `${c.reset}${c.highlightBg}${c.primary}${c.bold}`,
            );
            buf += `\n${c.highlightBg}${c.primary}${c.bold} ${theme.icons.selected} ${hl}${c.reset}`;
          } else {
            const hl = highlightQueryMatch(
              clipped,
              historySearchQuery,
              `${c.primary}${c.bold}`,
              `${c.reset}${c.muted}`,
            );
            buf += `\n   ${c.muted}${hl}${c.reset}`;
          }
          renderedMenuLines++;
        }
      } else if (menuOpen && menuCandidates.length > 0) {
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
        const currentItem = menuCandidates.find((it) => it.isCurrent);
        const currentHint = currentItem ? ` · 当前: ${currentItem.label}` : "";
        let headerLine = `  ↑/↓ 选择 · Enter 确认 · Tab 补全 · Esc 关闭 (${menuIndex + 1}/${total})${currentHint}`;
        if (terminalWidth(headerLine) > maxCols) {
          const compact = `  ↑/↓ 选择 · Enter 确认 (${menuIndex + 1}/${total})${currentHint}`;
          headerLine =
            terminalWidth(compact) <= maxCols
              ? compact
              : clipByTerminalWidth(`  (${menuIndex + 1}/${total})${currentHint}`, maxCols);
        }
        buf += `\n${c.muted}${headerLine}${c.reset}`;
        renderedMenuLines++;

        const labelColWidth = Math.min(
          28,
          Math.max(18, ...slice.map((it) => Math.min(28, terminalWidth(it.label) + 2))),
        );
        const descBudget = Math.max(12, maxCols - labelColWidth - 6);
        const matchNeedle = menuSubstring.replace(/^[/$\-@]+/, "");

        for (let i = 0; i < slice.length; i++) {
          const item = slice[i]!;
          const absIdx = start + i;
          const isSelected = absIdx === menuIndex;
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
      } else if (renderedStatusVisible) {
        if (tokens.length > 0) {
          if (previewOpen) {
            for (const pLine of formatTokenPreviewLines(tokens, termCols)) {
              buf += `\n${pLine}`;
              renderedMenuLines++;
            }
          } else {
            const hasText = tokens.some((t) => t.kind === "text");
            const hasImage = tokens.some((t) => t.kind === "image");
            const hints = [
              "点击标记或 Ctrl+O 预览",
              ...(hasText ? ["再点或 Ctrl+X 编辑文字"] : []),
              ...(hasImage ? ["点图或 Ctrl+P 看原图"] : []),
              "Backspace 整块删除",
            ].join(" · ");
            buf += `\n${c.muted}  📎 已挂载 ${tokens.length} 个附件（${hints}）${c.reset}`;
            renderedMenuLines++;
          }
        }
        if (opts.statusLine && !isBottomDockActive()) {
          const footer = opts.statusLine(termCols);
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

      lastCursorVisualRow = cursorVisualRow;
      lastInputVisualRows = totalInputVisualRows;
      buf += getBottomDockRepaintSequence();
      output.write(buf);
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
