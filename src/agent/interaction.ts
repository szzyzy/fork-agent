/**
 * 人在回路多端交互抽象（InteractionPort）：
 * 将确认、单选/多选澄清卡片、文本输入与通知从终端 TTY 解耦，
 * 使 CLI REPL、Headless `-p`、Web UI / JSON-RPC 与插件共用同一套交互契约。
 */

export interface InteractionOption {
  label: string;
  description?: string;
}

export interface InteractionChoiceRequest {
  question: string;
  options: InteractionOption[];
  allowMultiple?: boolean;
  allowCustom?: boolean;
  defaultIndex?: number;
}

export interface InteractionChoiceResult {
  cancelled: boolean;
  selected: string[];
  isCustom?: boolean;
}

export interface InteractionConfirmRequest {
  title: string;
  detail?: string;
  defaultValue?: boolean;
}

export interface InteractionPort {
  readonly mode: "cli" | "rpc" | "headless";
  choose(req: InteractionChoiceRequest): Promise<InteractionChoiceResult>;
  confirm(req: InteractionConfirmRequest): Promise<boolean>;
  notify?(level: "info" | "warn" | "error", message: string): void;
}

/**
 * 无头/非交互环境默认实现（-p / CI / 未绑定前端交互通道的 RPC）：
 * 永不阻塞 stdin，按明确策略返回默认选项。
 */
export function createHeadlessInteractionPort(options?: {
  defaultConfirm?: boolean;
  onNotify?: (level: "info" | "warn" | "error", message: string) => void;
}): InteractionPort {
  const defaultConfirm = options?.defaultConfirm ?? false;
  return {
    mode: "headless",
    async choose(req) {
      const idx = req.defaultIndex ?? 0;
      const picked = req.options[idx]?.label;
      return picked
        ? { cancelled: false, selected: [picked] }
        : { cancelled: true, selected: [] };
    },
    async confirm(req) {
      return req.defaultValue ?? defaultConfirm;
    },
    notify(level, message) {
      options?.onNotify?.(level, message);
    },
  };
}
