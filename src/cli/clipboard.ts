import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import type { ImageAttachment } from "../llm/types.ts";
import { getProjectDataDir } from "../paths.ts";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export type ClipboardReadResult =
  | { kind: "image"; attachment: ImageAttachment }
  | { kind: "text"; text: string }
  | { kind: "empty" };

export function isSupportedImagePath(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return ext in IMAGE_MIME_BY_EXT;
}

export function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 读取本地图片文件为多模态 ImageAttachment（带大小上限保护）
 */
export function loadImageFileAsAttachment(
  filePath: string,
  cwd: string = process.cwd(),
): ImageAttachment | null {
  let normalized = filePath.trim();
  if (
    (normalized.startsWith('"') && normalized.endsWith('"')) ||
    (normalized.startsWith("'") && normalized.endsWith("'"))
  ) {
    normalized = normalized.slice(1, -1);
  }
  // 还原 macOS 终端拖拽文件时的反斜杠空格转义
  normalized = normalized.replace(/\\ /g, " ");
  if (normalized.startsWith("~/")) {
    normalized = join(homedir(), normalized.slice(2));
  }

  const absPath = resolve(cwd, normalized);
  if (!existsSync(absPath) || !isSupportedImagePath(absPath)) {
    return null;
  }

  try {
    const st = statSync(absPath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_IMAGE_BYTES) {
      return null;
    }
    const buf = readFileSync(absPath);
    const mimeType =
      IMAGE_MIME_BY_EXT[extname(absPath).toLowerCase()] ?? "image/png";
    return {
      mimeType,
      dataBase64: buf.toString("base64"),
      filePath: absPath,
      label: basename(absPath),
      sizeBytes: buf.byteLength,
    };
  } catch {
    return null;
  }
}

/**
 * 识别用户输入或拖拽进终端的本地图片路径（支持绝对路径、~/ 路径、相对路径、引号包裹与 \ 空格转义）
 */
export function extractImageAttachmentsFromText(
  text: string,
  cwd: string,
): ImageAttachment[] {
  const attachments: ImageAttachment[] = [];
  const seen = new Set<string>();

  // 匹配：带引号路径 OR 连续路径（含 `\ ` 转义空格，兼容 POSIX 与 Windows 盘符路径）以常见图片后缀结尾
  const pattern =
    /(?:"([^"\n]+\.(?:png|jpe?g|webp|gif))"|'([^'\n]+\.(?:png|jpe?g|webp|gif))'|((?:~[\\/]|(?:\.\.?|[a-zA-Z0-9_.-]+)[\\/]|[\\/]|[A-Za-z]:[\\/])(?:\\ |[^\s"'<>|])+\.(?:png|jpe?g|webp|gif)))/gi;

  let m: RegExpExecArray | null;
  while ((m = pattern.exec(text)) !== null) {
    const raw = m[1] ?? m[2] ?? m[3];
    if (!raw) continue;
    const att = loadImageFileAsAttachment(raw, cwd);
    if (att && att.filePath && !seen.has(att.filePath)) {
      seen.add(att.filePath);
      attachments.push(att);
    }
  }
  return attachments;
}

async function runSimpleCmd(
  argv: string[],
  timeoutMs = 3000,
): Promise<{ exitCode: number; stdout: string }> {
  const proc = Bun.spawn(argv, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const timer = setTimeout(() => {
    try {
      proc.kill();
    } catch {
      // 忽略
    }
  }, timeoutMs);
  try {
    const [stdout, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    return { exitCode, stdout };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 零依赖读取系统剪贴板：
 * - macOS 优先探测剪贴板图片（pngpaste 或原生 osascript PNGf/TIFF -> .forkagent/attachments/paste-*.png）
 * - 无图片时回退读取剪贴板纯文本（pbpaste / wl-paste / xclip）
 */
export async function readSystemClipboard(
  cwd: string,
): Promise<ClipboardReadResult> {
  const attachDir = getProjectDataDir(cwd, "attachments");

  // 1. 尝试读取剪贴板图片（macOS）
  if (process.platform === "darwin") {
    mkdirSync(attachDir, { recursive: true });
    const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const outPng = join(attachDir, `paste-${stamp}.png`);

    if (Bun.which("pngpaste")) {
      const res = await runSimpleCmd(["pngpaste", outPng], 2500);
      if (res.exitCode === 0 && existsSync(outPng)) {
        const att = loadImageFileAsAttachment(outPng, cwd);
        if (att) return { kind: "image", attachment: att };
      }
    } else {
      // 使用 macOS 内置 osascript 原生导出 PNGf；若剪贴板只有 TIFF 则自动通过 sips 转 PNG（零第三方依赖）
      const outTiff = join(attachDir, `paste-${stamp}.tiff`);
      const script = [
        `set outPng to POSIX file ${JSON.stringify(outPng)}`,
        `set outTiff to POSIX file ${JSON.stringify(outTiff)}`,
        `try`,
        `  set pngData to the clipboard as «class PNGf»`,
        `  set fRef to open for access outPng with write permission`,
        `  set eof of fRef to 0`,
        `  write pngData to fRef`,
        `  close access fRef`,
        `  return "PNG"`,
        `on error`,
        `  try`,
        `    close access outPng`,
        `  end try`,
        `  try`,
        `    set tiffData to the clipboard as TIFF picture`,
        `    set fRef2 to open for access outTiff with write permission`,
        `    set eof of fRef2 to 0`,
        `    write tiffData to fRef2`,
        `    close access fRef2`,
        `    return "TIFF"`,
        `  on error`,
        `    try`,
        `      close access outTiff`,
        `    end try`,
        `    return "NO_IMAGE"`,
        `  end try`,
        `end try`,
      ].join("\n");
      const res = await runSimpleCmd(["osascript", "-e", script], 3000);
      const tag = res.stdout.trim();
      if (tag === "PNG" && existsSync(outPng)) {
        const att = loadImageFileAsAttachment(outPng, cwd);
        if (att) return { kind: "image", attachment: att };
      } else if (tag === "TIFF" && existsSync(outTiff)) {
        const conv = await runSimpleCmd(
          ["sips", "-s", "format", "png", outTiff, "--out", outPng],
          3000,
        );
        try {
          unlinkSync(outTiff);
        } catch {
          // 忽略
        }
        if (conv.exitCode === 0 && existsSync(outPng)) {
          const att = loadImageFileAsAttachment(outPng, cwd);
          if (att) return { kind: "image", attachment: att };
        }
      }
      if (existsSync(outTiff)) {
        try {
          unlinkSync(outTiff);
        } catch {
          // 忽略
        }
      }
    }

    // 未产出有效图片时清理空文件
    if (existsSync(outPng)) {
      try {
        unlinkSync(outPng);
      } catch {
        // 忽略
      }
    }

    // 2. 回退读取 macOS 文本剪贴板
    const textRes = await runSimpleCmd(["pbpaste"], 2000);
    if (textRes.exitCode === 0 && textRes.stdout.length > 0) {
      return { kind: "text", text: textRes.stdout };
    }
    return { kind: "empty" };
  }

  // Linux 兜底（Wayland / X11）
  for (const cmd of [
    ["wl-paste", "--no-newline"],
    ["xclip", "-o", "-selection", "clipboard"],
  ]) {
    if (Bun.which(cmd[0]!)) {
      const res = await runSimpleCmd(cmd, 2000);
      if (res.exitCode === 0 && res.stdout.length > 0) {
        return { kind: "text", text: res.stdout };
      }
    }
  }
  return { kind: "empty" };
}
