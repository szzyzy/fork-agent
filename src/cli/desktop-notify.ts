import { stdout as output } from "node:process";

export interface DesktopNotificationOptions {
  title: string;
  body: string;
  /** 覆盖平台检测（主要用于单元测试） */
  platform?: NodeJS.Platform;
  /** 强制允许（忽略 TTY/CI 检查，主要用于单测） */
  force?: boolean;
}

/** 单轮耗时超过该阈值（毫秒）时自动触发桌面完成通知 */
export const LONG_TURN_NOTIFY_THRESHOLD_MS = 15_000;

function escapeAppleScript(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ");
}

/**
 * 构造跨平台系统桌面通知命令（表驱动，零第三方依赖）：
 * - darwin: osascript display notification
 * - linux: notify-send
 */
export function buildNotificationCommand(
  title: string,
  body: string,
  platform: NodeJS.Platform = process.platform,
): string[] | null {
  const safeTitle = title.trim().slice(0, 80) || "ForkAgent";
  const safeBody = body.trim().slice(0, 200) || "任务已完成";

  const builders: Partial<Record<NodeJS.Platform, () => string[]>> = {
    darwin: () => [
      "osascript",
      "-e",
      `display notification "${escapeAppleScript(safeBody)}" with title "${escapeAppleScript(safeTitle)}"`,
    ],
    linux: () => ["notify-send", safeTitle, safeBody],
  };

  const build = builders[platform];
  return build ? build() : null;
}

function shouldSuppressNotification(): boolean {
  if (process.env.FORKAGENT_NOTIFY === "0" || process.env.FORKAGENT_NOTIFY === "false") {
    return true;
  }
  if (process.env.CI || process.env.NODE_ENV === "test" || process.env.BUN_ENV === "test") {
    return true;
  }
  if (!output.isTTY) return true;
  return false;
}

/**
 * 异步非阻塞发送桌面通知（任何异常静默吞掉，绝不干扰主进程与退出）
 */
export function sendDesktopNotification(opts: DesktopNotificationOptions): boolean {
  if (!opts.force && shouldSuppressNotification()) return false;
  const cmd = buildNotificationCommand(opts.title, opts.body, opts.platform);
  if (!cmd) {
    // 兜底发送终端响铃 BEL
    try {
      output.write("\x07");
    } catch {
      // 忽略
    }
    return false;
  }
  try {
    const proc = Bun.spawn(cmd, {
      stdout: "ignore",
      stderr: "ignore",
      stdin: "ignore",
    });
    proc.unref?.();
    return true;
  } catch {
    return false;
  }
}
