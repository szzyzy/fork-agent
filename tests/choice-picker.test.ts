import { describe, expect, test } from "bun:test";
import {
  parseCursorPositionReport,
  resolveChoiceIndexFromClick,
} from "../src/cli/choice-picker.ts";
import { createAskUserTool } from "../src/tools/ask-user.ts";

describe("交互式选择题卡片 (choice-picker + ask_user)", () => {
  test("parseCursorPositionReport 准确解析终端 DSR 光标行列报告", () => {
    expect(parseCursorPositionReport("\x1b[24;1R")).toEqual({ row: 24, col: 1 });
    expect(parseCursorPositionReport("prefix\x1b[12;80R")).toEqual({
      row: 12,
      col: 80,
    });
    expect(parseCursorPositionReport("plain text")).toBeNull();
  });

  test("resolveChoiceIndexFromClick 按屏幕行号精准命中选项并过滤越界点击", () => {
    // 假设 4 个选项（含自定义项）渲染在第 10, 11, 12, 13 行
    expect(resolveChoiceIndexFromClick(9, 10, 4)).toBeNull();
    expect(resolveChoiceIndexFromClick(10, 10, 4)).toBe(0);
    expect(resolveChoiceIndexFromClick(12, 10, 4)).toBe(2);
    expect(resolveChoiceIndexFromClick(13, 10, 4)).toBe(3);
    expect(resolveChoiceIndexFromClick(14, 10, 4)).toBeNull();
  });

  test("createAskUserTool 标记为 readOnly，支持交互回调、取消与非 TTY 降级", async () => {
    const tool = createAskUserTool(async (req) => {
      expect(req.question).toBe("选哪个方向？");
      expect(req.options.map((o) => o.label)).toEqual(["A (推荐)", "B"]);
      return { cancelled: false, answer: "A. A (推荐)" };
    });

    expect(tool.readOnly).toBe(true);
    const res = await tool.execute(
      { question: "选哪个方向？", options: ["A (推荐)", "B"] },
      { cwd: process.cwd() },
    );
    expect(res.isError).toBe(false);
    expect(res.output).toContain("A. A (推荐)");

    // 非交互降级
    const fallbackTool = createAskUserTool(undefined);
    const fbRes = await fallbackTool.execute(
      { question: "选哪个？", options: ["A"] },
      { cwd: process.cwd() },
    );
    expect(fbRes.isError).toBe(false);
    expect(fbRes.output).toContain("非交互终端");
  });
});
