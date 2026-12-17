import type { ImageAttachment } from "../../llm/types.ts";
import { terminalWidth } from "./keys.ts";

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


/** 纯函数：判断是否应将长粘贴文本折叠为原子标记 */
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
