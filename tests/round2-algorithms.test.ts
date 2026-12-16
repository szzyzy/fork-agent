import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInitialGraphState } from "../src/agent/graph/engine.ts";
import { evaluateGraphCondition } from "../src/agent/graph/expr.ts";
import { summarizeDailyTraces, TraceRecorder } from "../src/agent/trace.ts";
import { SessionTree } from "../src/session/tree.ts";
import { grepTool } from "../src/tools/builtin.ts";
import { findNearestEditHint, matchAndApplyEdit } from "../src/tools/diagnostics.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("第二轮算法与 IO 优化回归测试", () => {
  test("summarizeDailyTraces: mtime 预过滤历史旧文件、LRU 缓存与增量写入自动失效", () => {
    const dir = makeTempDir("forkagent-trace-r2-");
    const today = new Date().toISOString().slice(0, 10);

    // 写入一个 mtime 设为 2020 年的历史旧文件（即使含脏数据也不应被读盘）
    const oldFile = join(dir, "old-session.jsonl");
    writeFileSync(oldFile, "not-valid-json\n", "utf-8");
    const oldDate = new Date("2020-01-01T00:00:00.000Z");
    utimesSync(oldFile, oldDate, oldDate);

    // 写入今日活跃 trace
    const rec = new TraceRecorder("today-s1", dir);
    rec.startTurn({ model: "deepseek-chat", pattern: "react", lane: "fast" });
    rec.recordEvent({
      type: "usage",
      usage: { promptTokens: 1000, completionTokens: 200, totalTokens: 1200 },
    });
    rec.recordEvent({
      type: "done",
      steps: 1,
      finishReason: "stop",
      hitMaxSteps: false,
      stopReason: "completed",
    });

    const first = summarizeDailyTraces(dir, today);
    expect(first.turns).toBe(1);
    expect(first.fastTurns).toBe(1);
    expect(first.totalPromptTokens).toBe(1000);

    // 第二次查询命中缓存且结果一致
    const cached = summarizeDailyTraces(dir, today);
    expect(cached.turns).toBe(1);

    // 追加新 turn 后 size/mtime 变化，缓存自动刷新
    rec.startTurn({ model: "deepseek-chat", pattern: "react", lane: "slow" });
    rec.recordEvent({
      type: "usage",
      usage: { promptTokens: 500, completionTokens: 100, totalTokens: 600 },
    });
    rec.recordEvent({
      type: "done",
      steps: 1,
      finishReason: "stop",
      hitMaxSteps: false,
      stopReason: "completed",
    });
    const updated = summarizeDailyTraces(dir, today);
    expect(updated.turns).toBe(2);
    expect(updated.slowTurns).toBe(1);
    expect(updated.totalPromptTokens).toBe(1500);
  });

  test("SessionTree: listSessions 轻量缓存与 searchSessions 单遍预筛检索", () => {
    const dir = makeTempDir("forkagent-sess-r2-");
    const s1 = SessionTree.create(dir, dir, "PostgreSQL 索引调优");
    s1.appendMessage({ role: "user", content: "排查慢查询 EXPLAIN ANALYZE" });
    s1.appendMessage({ role: "assistant", content: "建议建立复合索引 idx_orders_created" });

    const s2 = SessionTree.create(dir, dir, "前端样式微调");
    s2.appendMessage({ role: "user", content: "修改按钮圆角半径" });

    const listed1 = SessionTree.listSessions(dir);
    expect(listed1).toHaveLength(2);
    expect(listed1.find((s) => s.sessionId === s1.sessionId)?.nodeCount).toBe(2);

    // 再次调用命中缓存
    const listed2 = SessionTree.listSessions(dir);
    expect(listed2).toHaveLength(2);

    const hits = SessionTree.searchSessions(dir, "idx_orders_created");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.summary.sessionId).toBe(s1.sessionId);
    expect(hits[0]?.snippet).toContain("idx_orders_created");
  });

  test("grepTool: 整文件预筛、前 8KB 二进制跳过与有界并发多文件搜索", async () => {
    const dir = makeTempDir("forkagent-grep-r2-");
    for (let i = 0; i < 12; i++) {
      writeFileSync(
        join(dir, `f${i}.ts`),
        i % 4 === 0
          ? `export const val${i} = "TARGET_TOKEN_${i}";\n`
          : `export const other${i} = "plain";\n`,
        "utf-8",
      );
    }
    // 含 NUL 字节的二进制文件应被跳过
    writeFileSync(join(dir, "bin.dat"), Buffer.from([0x00, 0x01, ...Buffer.from("TARGET_TOKEN_BIN")]));

    const res = await grepTool.execute(
      { pattern: "TARGET_TOKEN_", maxResults: 20 },
      { cwd: dir },
    );
    expect(res.isError).toBeUndefined();
    expect(res.output).toContain("TARGET_TOKEN_0");
    expect(res.output).toContain("TARGET_TOKEN_4");
    expect(res.output).toContain("TARGET_TOKEN_8");
    expect(res.output).not.toContain("TARGET_TOKEN_BIN");
  });

  test("diagnostics: findNearestEditHint 跳过样板首行精准定位，tryLineBlockMatch 剪枝精确匹配", () => {
    const content = [
      "function first() {",
      "  return {",
      "    alpha: 1,",
      "  };",
      "}",
      "",
      "function targetPaymentFlow() {",
      "  return {",
      "    merchantSettlementCurrency: 'USD',",
      "    retryPolicy: 'exponential',",
      "  };",
      "}",
    ].join("\n");

    // oldText 首行是高频样板 `return {`，旧实现会误指到第 2 行 first()；新实现应精准指向 targetPaymentFlow
    const hint = findNearestEditHint(
      content,
      "  return {\n    merchantSettlementCurrency: 'CNY',\n    retryPolicy: 'exponential',\n  };",
    );
    expect(hint).toContain("merchantSettlementCurrency");
    expect(hint).not.toContain("alpha: 1");

    // 整体缩进偏移 + 零 slice 预计算剪枝精确替换
    const res = matchAndApplyEdit(
      content,
      "return {\n  merchantSettlementCurrency: 'USD',\n  retryPolicy: 'exponential',\n};",
      "return {\n  merchantSettlementCurrency: 'EUR',\n  retryPolicy: 'exponential',\n};",
      false,
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.tier).toBe("indent_shifted");
      expect(res.nextContent).toContain("    merchantSettlementCurrency: 'EUR',");
    }
  });

  test("Graph 条件求值器: 引号内逻辑符不被劈断，且动态输出含运算符不引发注入误判", () => {
    const state = createInitialGraphState({ input: "demo", cwd: process.cwd() });
    state.steps.cmd = {
      id: "cmd",
      ok: true,
      output: "result: a || b && c == d > 0",
    };

    // 1. 引号内包含 `||` 与 `&&` 不应被切分破坏
    expect(
      evaluateGraphCondition('{{steps.cmd.output}} contains "a || b && c"', state),
    ).toBe(true);
    expect(
      evaluateGraphCondition('{{steps.cmd.output}} contains "x || y"', state),
    ).toBe(false);

    // 2. 变量值中含 `==` / `>`，作为真值或 != 比较时绝不被误解析成运算符
    expect(
      evaluateGraphCondition('{{steps.cmd.output}} != "other"', state),
    ).toBe(true);
    expect(evaluateGraphCondition("{{steps.cmd.output}}", state)).toBe(true);
  });
});
