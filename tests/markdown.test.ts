import { describe, expect, test } from "bun:test";
import { highlightCodeLine } from "../src/cli/highlight.ts";
import {
  CopyBuffer,
  renderMarkdownText,
  splitTableCells,
  StreamingMarkdownRenderer,
} from "../src/cli/markdown.ts";

describe("流式 Markdown 渲染与代码块/表格复制缓冲", () => {
  test("按 3 字符碎片流式推送时，正确渲染标题、列表、粗体与行内代码", () => {
    const sample = [
      "# 主标题",
      "这是 **粗体** 和 `bun test` 行内代码。",
      "- 第一项",
      "- 第二项",
    ].join("\n");

    let rendered = "";
    const renderer = new StreamingMarkdownRenderer((c) => {
      rendered += c;
    });

    for (let i = 0; i < sample.length; i += 3) {
      renderer.push(sample.slice(i, i + 3));
    }
    renderer.flush();

    expect(rendered).toContain("◆ 主标题");
    expect(rendered).toContain("•");
    expect(rendered).toContain("bun test");
  });

  test("代码块渲染 📋 icon + 语言标签 + 行号，并将原始代码存入 CopyBuffer", () => {
    const copyBuf = new CopyBuffer();
    const md = "```ts\nconst x = 1;\nconsole.log(x);\n```";
    const out = renderMarkdownText(md, copyBuf);

    expect(out).toContain("📋 [Code #1 · ts]");
    expect(out).toContain("/copy 1");
    expect(out.replace(/\x1b\[[0-9;]*m/g, "")).toContain("const x = 1;");

    const saved = copyBuf.get(1)!;
    expect(saved.kind).toBe("code");
    expect(saved.lang).toBe("ts");
    expect(saved.content).toBe("const x = 1;\nconsole.log(x);");
  });

  test("Markdown 表格渲染 📊 icon + Unicode 边框（含中文宽字符），并存入 CopyBuffer", () => {
    const copyBuf = new CopyBuffer();
    const md = [
      "| 工具 | 作用 |",
      "| :--- | :--- |",
      "| read | 读取文件 |",
      "| bash | 执行命令 |",
    ].join("\n");

    const out = renderMarkdownText(md, copyBuf);
    expect(out).toContain("📊 [Table #1]");
    expect(out).toContain("┌");
    expect(out).toContain("┼");
    expect(out).toContain("└");
    expect(out).toContain("读取文件");

    const saved = copyBuf.get()!;
    expect(saved.kind).toBe("table");
    expect(saved.content).toContain("| read | 读取文件 |");
  });

  test("Markdown 表格正确保留反引号与转义管道符（\\| / `cmd1 | cmd2`）不误拆列", () => {
    const cells1 = splitTableCells(
      "| CLI 冒烟 `printf '/gate\\n/exit\\n' \\| bun run src/index.ts` | exit 0 |",
    );
    expect(cells1).toEqual([
      "CLI 冒烟 `printf '/gate\\n/exit\\n' | bun run src/index.ts`",
      "exit 0",
    ]);

    const cells2 = splitTableCells(
      "| `/mcp [use <名>\\|off [名]]` | `a | b` 与 普通 x \\| y |",
    );
    expect(cells2).toEqual([
      "`/mcp [use <名>|off [名]]`",
      "`a | b` 与 普通 x | y",
    ]);

    const md = [
      "| 门禁 | 结果 |",
      "| :--- | :--- |",
      "| CLI 冒烟 `printf '/gate\\n/exit\\n' \\| bun run src/index.ts` | exit 0 |",
    ].join("\n");
    const rendered = renderMarkdownText(md).replace(/\x1b\[[0-9;]*m/g, "");
    // 每行数据只有 3 条竖线（2 列），不会被内部 | 拆成 3 列
    const dataLine = rendered.split("\n").find((l) => l.includes("CLI 冒烟"))!;
    expect(dataLine).toContain("printf '/gate\\n/exit\\n' | bun run src/index.ts");
    expect(dataLine.match(/│/g)?.length).toBe(3);
  });

  test("P1-2 普通正文零延迟逐 token 即时吐出（无需等待换行符），且行内粗体无缝衔接", () => {
    const chunks: string[] = [];
    const renderer = new StreamingMarkdownRenderer((c) => chunks.push(c));

    // 推入不带换行符的普通正文 -> 立刻实时输出
    renderer.push("你好，我是 ");
    expect(chunks.join("")).toBe("你好，我是 ");

    // 遇到 ** 暂缓刷出，直到行结束由 renderInlineMarkdown 渲染粗体
    renderer.push("**Fork");
    expect(chunks.join("")).toBe("你好，我是 ");

    renderer.push("Agent**！\n");
    const full = chunks.join("");
    expect(full).toContain("你好，我是 ");
    expect(full).toContain("ForkAgent");
    expect(full).not.toContain("**");
  });

  test("代码块零依赖语法高亮：支持 TS/JSON/Diff/跨行注释且剥离 ANSI 后与原文 100% 一致", () => {
    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

    const tsLine = 'export async function run(n: number = 42) { return "ok"; // note';
    const hlTs = highlightCodeLine(tsLine, "ts");
    expect(hlTs).toContain("\x1b[");
    expect(stripAnsi(hlTs)).toBe(tsLine);

    // 跨行块注释状态传递
    const state = { inBlockComment: false };
    const c1 = highlightCodeLine("/* start comment", "ts", state);
    expect(state.inBlockComment).toBe(true);
    const c2 = highlightCodeLine("still comment */ const x = 1;", "ts", state);
    expect(state.inBlockComment).toBe(false);
    expect(stripAnsi(c1)).toBe("/* start comment");
    expect(stripAnsi(c2)).toBe("still comment */ const x = 1;");

    // Diff 高亮
    const diffAdd = highlightCodeLine("+ const added = true;", "diff");
    const diffDel = highlightCodeLine("- const removed = false;", "diff");
    expect(diffAdd).not.toBe(diffDel);
    expect(stripAnsi(diffAdd)).toBe("+ const added = true;");
    expect(stripAnsi(diffDel)).toBe("- const removed = false;");

    // JSON 键名高亮
    const jsonLine = '  "model": "auto/deepseek-v4.1-flash",';
    expect(stripAnsi(highlightCodeLine(jsonLine, "json"))).toBe(jsonLine);
  });
});
