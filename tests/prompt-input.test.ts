import { describe, expect, test } from "bun:test";
import {
  applyCompletionToLine,
  moveMenuSelection,
  terminalWidth,
} from "../src/cli/prompt-input.ts";

describe("交互式补全菜单辅助函数 (↑/↓ + Enter)", () => {
  test("moveMenuSelection 支持上下循环移动", () => {
    expect(moveMenuSelection(0, -1, 5)).toBe(4);
    expect(moveMenuSelection(4, 1, 5)).toBe(0);
    expect(moveMenuSelection(1, 1, 5)).toBe(2);
  });

  test("applyCompletionToLine 正确替换一级命令或二级参数前缀", () => {
    expect(
      applyCompletionToLine("/s", "/s", {
        value: "/skills ",
        label: "/skills",
        desc: "列出 Skills",
      }),
    ).toBe("/skills ");

    expect(
      applyCompletionToLine("/prompt re", "re", {
        value: "review",
        label: "review",
        desc: "审查模式",
      }),
    ).toBe("/prompt review");
  });

  test("terminalWidth 准确计算中英文混合宽度并忽略 ANSI 颜色码", () => {
    expect(terminalWidth("you> ")).toBe(5);
    expect(terminalWidth("\x1b[32myou>\x1b[0m 你好")).toBe(9);
  });
});
