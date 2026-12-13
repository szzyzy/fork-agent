import { readFileSync } from "node:fs";
import type { ImageAttachment } from "../llm/types.ts";
import { formatBytesCompact } from "./clipboard.ts";
import type { PasteToken } from "./prompt-input.ts";
import { getActiveTheme } from "./theme.ts";

export type InlineImageProtocol = "kitty" | "iterm2" | "none";

/**
 * 自动探测当前终端支持的原生内联图片协议（零第三方依赖）：
 * - Ghostty / Kitty -> Kitty Graphics Protocol
 * - iTerm2 / WezTerm / Warp / Tabby / VS Code -> iTerm2 Inline Images (OSC 1337)
 * - 其他终端（如 macOS 自带 Terminal.app）-> none（降级为信息卡片 + `/preview open` 系统预览）
 */
export function detectInlineImageProtocol(
  env: Record<string, string | undefined> = process.env,
): InlineImageProtocol {
  const term = (env.TERM ?? "").toLowerCase();
  const termProgram = (env.TERM_PROGRAM ?? "").toLowerCase();

  if (
    env.KITTY_WINDOW_ID ||
    env.GHOSTTY_RESOURCES_DIR ||
    term.includes("kitty") ||
    term.includes("ghostty")
  ) {
    return "kitty";
  }

  if (
    termProgram.includes("iterm") ||
    termProgram.includes("wezterm") ||
    termProgram.includes("warp") ||
    termProgram.includes("tabby") ||
    termProgram.includes("vscode") ||
    env.WEZTERM_EXECUTABLE
  ) {
    return "iterm2";
  }

  return "none";
}

/**
 * 零子进程极速读取 PNG 图片像素尺寸（直接解析 IHDR Chunk 第 16~24 字节，耗时 <0.05ms）
 */
export function readPngDimensions(
  data: Buffer | Uint8Array,
): { width: number; height: number } | null {
  if (data.length < 24) return null;
  // PNG 魔数: 89 50 4E 47 0D 0A 1A 0A
  if (
    data[0] !== 0x89 ||
    data[1] !== 0x50 ||
    data[2] !== 0x4e ||
    data[3] !== 0x47
  ) {
    return null;
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width <= 0 || height <= 0 || width > 65535 || height > 65535) return null;
  return { width, height };
}

export function getImageDimensions(
  attachment: ImageAttachment,
): { width: number; height: number } | null {
  try {
    if (attachment.mimeType === "image/png") {
      if (attachment.filePath) {
        const buf = readFileSync(attachment.filePath);
        return readPngDimensions(buf);
      }
      const buf = Buffer.from(attachment.dataBase64.slice(0, 64), "base64");
      return readPngDimensions(buf);
    }
  } catch {
    // 忽略
  }
  return null;
}

/**
 * 生成终端原生内联图片转义序列（Kitty Graphics Protocol 或 iTerm2 OSC 1337）
 */
export function renderInlineImage(
  attachment: ImageAttachment,
  options?: { protocol?: InlineImageProtocol; widthCols?: number; heightRows?: number },
): string | null {
  const protocol = options?.protocol ?? detectInlineImageProtocol();
  if (protocol === "none") return null;

  const widthCols = options?.widthCols ?? 32;
  const heightRows = options?.heightRows ?? 12;
  const b64 = attachment.dataBase64;
  if (!b64) return null;

  if (protocol === "iterm2") {
    const nameB64 = Buffer.from(attachment.label || "image.png").toString("base64");
    return `\x1b]1337;File=name=${nameB64};inline=1;width=${widthCols};preserveAspectRatio=1:${b64}\x07`;
  }

  // Kitty Graphics Protocol（仅 PNG 支持 f=100 直传；每片 <=4096 字节）
  if (attachment.mimeType !== "image/png") {
    return null;
  }
  const chunkSize = 4096;
  const parts: string[] = [];
  for (let offset = 0; offset < b64.length; offset += chunkSize) {
    const chunk = b64.slice(offset, offset + chunkSize);
    const isFirst = offset === 0;
    const isLast = offset + chunkSize >= b64.length;
    const m = isLast ? 0 : 1;
    if (isFirst) {
      parts.push(
        `\x1b_Ga=T,f=100,c=${widthCols},r=${heightRows},m=${m};${chunk}\x1b\\`,
      );
    } else {
      parts.push(`\x1b_Gm=${m};${chunk}\x1b\\`);
    }
  }
  return parts.join("");
}

/**
 * 生成输入框下方的紧凑「附件预览面板」行列表（由 Ctrl+O 开关展示，支持图片元信息与长文本前几行预览）
 */
export function formatTokenPreviewLines(
  tokens: PasteToken[],
  maxCols = 100,
): string[] {
  if (tokens.length === 0) return [];
  const c = getActiveTheme().colors;
  const budget = Math.max(36, maxCols - 6);
  const hasText = tokens.some((t) => t.kind === "text");
  const hasImage = tokens.some((t) => t.kind === "image");
  const actions = [
    "Ctrl+O 收起",
    ...(hasText ? ["Ctrl+X 展开编辑文字"] : []),
    ...(hasImage ? ["Ctrl+P 弹窗看原图"] : []),
    "Backspace 整块删除",
  ].join(" · ");
  const lines: string[] = [
    `${c.muted}  ── 附件预览 (${tokens.length} 项 · ${actions}) ──${c.reset}`,
  ];

  const maxLinesPerText = tokens.filter((t) => t.kind === "text").length === 1 ? 10 : 5;

  for (const tk of tokens) {
    if (tk.kind === "image" && tk.image) {
      const dims = getImageDimensions(tk.image);
      const dimStr = dims ? `${dims.width}×${dims.height} · ` : "";
      const sizeStr = formatBytesCompact(tk.image.sizeBytes ?? 0);
      const pathHint = tk.image.filePath ? ` · ${tk.image.filePath}` : "";
      const full = `  ${tk.token} (${dimStr}${sizeStr})${pathHint}`;
      const clipped =
        full.length > budget ? `${full.slice(0, budget - 1)}…` : full;
      lines.push(`${c.assistant}${clipped}${c.reset}`);
    } else if (tk.kind === "text" && tk.text !== undefined) {
      lines.push(`${c.primary}  ${tk.token}${c.reset}`);
      const rawLines = tk.text.split("\n");
      const previewCount = Math.min(maxLinesPerText, rawLines.length);
      for (let i = 0; i < previewCount; i++) {
        const content = rawLines[i]!.replace(/\t/g, "  ");
        const clipped =
          content.length > budget - 6
            ? `${content.slice(0, budget - 7)}…`
            : content;
        lines.push(`${c.muted}    ${i + 1}│ ${clipped}${c.reset}`);
      }
      if (rawLines.length > previewCount) {
        lines.push(
          `${c.muted}    … 还有 ${rawLines.length - previewCount} 行（按 Ctrl+X 展开完整内容并修改）${c.reset}`,
        );
      }
    }
  }

  return lines;
}

/**
 * 调用系统看图应用（macOS `open`）弹窗预览原图
 */
export async function openImageExternally(filePath: string): Promise<boolean> {
  const cmd =
    process.platform === "darwin"
      ? ["open", filePath]
      : process.platform === "linux"
        ? ["xdg-open", filePath]
        : null;
  if (!cmd) return false;
  try {
    const proc = Bun.spawn(cmd, {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const code = await proc.exited;
    return code === 0;
  } catch {
    return false;
  }
}
