import { stdin as input, stdout as output } from "node:process";
import {
  createHeadlessInteractionPort,
  type InteractionPort,
} from "../agent/interaction.ts";
import { promptInteractiveChoice } from "./choice-picker.ts";
import { ANSI } from "./turn-runner.ts";

/**
 * 终端 TTY 交互适配器（实现 InteractionPort）：
 * 在 TTY 环境下通过方向键卡片（promptInteractiveChoice）交互，非 TTY 自动平滑降级为 Headless 策略。
 */
export function createCliInteractionPort(): InteractionPort {
  const fallback = createHeadlessInteractionPort();
  return {
    mode: "cli",
    async choose(req) {
      if (!input.isTTY || !output.isTTY) {
        return fallback.choose(req);
      }
      const res = await promptInteractiveChoice({
        question: req.question,
        options: req.options,
        allowCustom: req.allowCustom,
        initialIndex: req.defaultIndex,
      });
      return {
        cancelled: res.cancelled,
        selected: !res.cancelled && res.answer ? [res.answer] : [],
        isCustom: res.isCustom,
      };
    },
    async confirm(req) {
      if (!input.isTTY || !output.isTTY) {
        return fallback.confirm(req);
      }
      const res = await promptInteractiveChoice({
        question: req.detail ? `${req.title}（${req.detail}）` : req.title,
        options: [
          { label: "确认执行", description: "继续当前操作" },
          { label: "取消", description: "中止此操作" },
        ],
        allowCustom: false,
      });
      if (res.cancelled) return false;
      return res.answer === "确认执行";
    },
    notify(level, message) {
      const color =
        level === "error"
          ? ANSI.red
          : level === "warn"
            ? ANSI.yellow
            : ANSI.dim;
      console.log(`${color}${message}${ANSI.reset}`);
    },
  };
}
