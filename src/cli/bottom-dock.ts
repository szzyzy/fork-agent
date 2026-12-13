import { stdout as defaultOutput } from "node:process";

/** 启用固定底部状态栏所需的最小终端行数，避免极窄分屏下挤压内容区 */
export const MIN_DOCK_ROWS = 8;

/**
 * 抽象的终端输出流接口（便于单测注入 Mock 流验证 ANSI 序列）
 */
export interface DockOutputStream {
  isTTY?: boolean;
  rows?: number;
  columns?: number;
  write(chunk: string): boolean | void;
  on?(event: "resize", listener: () => void): unknown;
  off?(event: "resize", listener: () => void): unknown;
}

export interface BottomDockOptions {
  /** 渲染最底 1 行状态栏的回调（接收当前终端列宽） */
  renderLine: (cols: number) => string;
  /** 可选自定义输出流（默认 process.stdout） */
  stream?: DockOutputStream;
  /** 可选：是否注册 process.on("exit") 兜底恢复滚动区（单测可关闭） */
  registerExitHook?: boolean;
}

/**
 * 纯函数：生成「预留底部 1 行并开启 DECSTBM 滚动区（1 .. rows-1）」的原子 ANSI 序列。
 * 先输出一个换行再上移 1 行，确保即使光标原本处于最后一行也不会被滚动区截断，随后保存光标 -> 设置滚动区 -> 恢复光标。
 */
export function buildAttachScrollRegionSeq(rows: number): string {
  const scrollBottom = Math.max(1, rows - 1);
  return `\n\x1b[1A\x1b7\x1b[1;${scrollBottom}r\x1b8`;
}

/**
 * 纯函数：生成 Resize 后重新设置 DECSTBM 滚动区（1 .. rows-1）的原子序列（保持光标位置）
 */
export function buildResizeScrollRegionSeq(rows: number): string {
  const scrollBottom = Math.max(1, rows - 1);
  return `\x1b7\x1b[1;${scrollBottom}r\x1b8`;
}

/**
 * 纯函数：生成「原子保存光标 -> 跳转最底行 -> 擦除整行 -> 绘制状态栏 -> 恢复光标」的单次写入序列
 */
export function buildPaintDockSeq(rows: number, line: string): string {
  return `\x1b7\x1b[${rows};1H\x1b[2K${line}\x1b8`;
}

/**
 * 纯函数：生成「清除最底行并重置 DECSTBM 为全屏滚动区」的清理序列
 */
export function buildDetachScrollRegionSeq(rows: number): string {
  return `\x1b7\x1b[${rows};1H\x1b[2K\x1b[r\x1b8`;
}

let activeDock: BottomDock | null = null;

/** 查询当前进程是否存在已激活的固定底部状态栏 Dock */
export function isBottomDockActive(): boolean {
  return Boolean(activeDock?.isActive());
}

/**
 * 获取用于跟在 `\x1b[J`（CLEAR_TO_END）之后的原子重绘序列。
 * 因为 VT100 的 `\x1b[J` 会顺带清空滚动区下方的物理最底行，将其拼在同一 `output.write(buf)` 末尾可实现零闪烁重绘。
 */
export function getBottomDockRepaintSequence(): string {
  return activeDock?.getRepaintSequence() ?? "";
}

/** 若存在激活的固定底部 Dock，立即触发一次状态栏重绘 */
export function refreshActiveBottomDock(): void {
  activeDock?.refresh();
}

/**
 * 零依赖 DECSTBM 固定贴底 1 行状态栏管理器：
 * - 将终端滚动区锁定为 `1 .. rows-1`，最底行 `rows` 始终固定展示融合状态栏（空闲态 + AI 执行态）
 * - 支持终端 Resize 自适应、极小窗口（<8 行）自动退化、以及退出/异常时的确定性滚动区恢复
 */
export class BottomDock {
  private readonly stream: DockOutputStream;
  private readonly renderLine: (cols: number) => string;
  private readonly registerExitHook: boolean;

  private attached = false;
  private active = false;
  private lastRows = 0;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;

  private readonly onResize = () => {
    this.handleResize();
  };

  private readonly onProcessExit = () => {
    if (this.active) {
      const rows = this.getRows() || this.lastRows;
      if (rows > 0) {
        this.stream.write(buildDetachScrollRegionSeq(rows));
      } else {
        this.stream.write("\x1b[r");
      }
      this.active = false;
    }
  };

  constructor(opts: BottomDockOptions) {
    this.stream = opts.stream ?? defaultOutput;
    this.renderLine = opts.renderLine;
    this.registerExitHook = opts.registerExitHook ?? true;
  }

  private getRows(): number {
    return this.stream.rows ?? 0;
  }

  private getCols(): number {
    return Math.max(20, this.stream.columns ?? 100);
  }

  private canActivate(): boolean {
    return Boolean(this.stream.isTTY) && this.getRows() >= MIN_DOCK_ROWS;
  }

  isActive(): boolean {
    return this.active;
  }

  /** 启动固定贴底 Dock（非 TTY 或终端过矮时自动保持静默退化） */
  attach(): void {
    if (this.attached) return;
    this.attached = true;
    activeDock = this;

    this.stream.on?.("resize", this.onResize);
    if (this.registerExitHook) {
      process.on("exit", this.onProcessExit);
    }

    if (this.canActivate()) {
      const rows = this.getRows();
      const cols = this.getCols();
      this.lastRows = rows;
      this.active = true;
      const line = this.renderLine(cols);
      this.stream.write(
        `${buildAttachScrollRegionSeq(rows)}${buildPaintDockSeq(rows, line)}`,
      );
    }
  }

  /** 立即按当前状态重绘底部 1 行状态栏 */
  refresh(): void {
    if (!this.active) return;
    const seq = this.getRepaintSequence();
    if (seq) {
      this.stream.write(seq);
    }
  }

  /** 返回当前状态栏的原子重绘序列（不直接写入，供调用方拼入同一输出帧） */
  getRepaintSequence(): string {
    if (!this.active) return "";
    const rows = this.getRows() || this.lastRows;
    if (rows < MIN_DOCK_ROWS) return "";
    this.lastRows = rows;
    const line = this.renderLine(this.getCols());
    return buildPaintDockSeq(rows, line);
  }

  /** 开启定时自动刷新（用于 AI 执行过程中驱动 Spinner 与耗时秒数实时跳动） */
  startAutoRefresh(intervalMs = 100): void {
    this.stopAutoRefresh(false);
    if (!this.active) return;
    this.refresh();
    this.refreshTimer = setInterval(() => {
      this.refresh();
    }, intervalMs);
    this.refreshTimer.unref?.();
  }

  /** 停止定时自动刷新（默认立刻做一次最终重绘以回到最新状态） */
  stopAutoRefresh(paintFinal = true): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (paintFinal && this.active) {
      this.refresh();
    }
  }

  /** 卸载 Dock：停止定时器、清除底行并恢复终端全屏滚动区 */
  detach(): void {
    this.stopAutoRefresh(false);
    if (!this.attached) return;
    this.attached = false;

    this.stream.off?.("resize", this.onResize);
    if (this.registerExitHook) {
      process.off("exit", this.onProcessExit);
    }

    if (this.active) {
      const rows = this.getRows() || this.lastRows;
      this.active = false;
      if (rows > 0) {
        this.stream.write(buildDetachScrollRegionSeq(rows));
      } else {
        this.stream.write("\x1b[r");
      }
    }

    if (activeDock === this) {
      activeDock = null;
    }
  }

  private handleResize(): void {
    if (!this.attached) return;
    const rows = this.getRows();
    if (rows < MIN_DOCK_ROWS) {
      if (this.active) {
        this.active = false;
        this.stream.write("\x1b[r");
      }
      return;
    }

    const cols = this.getCols();
    const prevRows = this.lastRows;
    this.lastRows = rows;
    const wasActive = this.active;
    this.active = true;

    let seq = "";
    // 若窗口拉高，先顺手清掉旧底行残影（若旧行仍在当前可视区内）
    if (wasActive && prevRows > 0 && prevRows < rows) {
      seq += `\x1b7\x1b[${prevRows};1H\x1b[2K\x1b8`;
    }
    seq += buildResizeScrollRegionSeq(rows);
    seq += buildPaintDockSeq(rows, this.renderLine(cols));
    this.stream.write(seq);
  }
}
