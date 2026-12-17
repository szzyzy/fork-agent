import { stdout as output } from "node:process";
import type { CompletionCandidate } from "../commands.ts";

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
