import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  colorToAnsiFg,
  listThemes,
  loadTheme,
} from "../src/cli/theme.ts";

describe("可插拔终端主题系统 (themes/*.yml)", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "forkagent-themes-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("colorToAnsiFg 将 #RRGGBB 转为 24-bit TrueColor ANSI 序列", () => {
    expect(colorToAnsiFg("#7aa2f7", "")).toBe("\x1b[38;2;122;162;247m");
    expect(colorToAnsiFg("cyan", "")).toBe("\x1b[36m");
  });

  test("自动发现 4 套内置主题，且支持项目自定义 themes/*.yml 扩展与覆盖", async () => {
    const builtinNames = listThemes(workDir, { includeGlobal: false }).map(
      (t) => t.name,
    );
    expect(builtinNames).toEqual([
      "catppuccin",
      "dracula",
      "minimal",
      "tokyo-night",
    ]);

    // 项目新增自定义主题
    await mkdir(join(workDir, "themes"), { recursive: true });
    await writeFile(
      join(workDir, "themes", "ocean.yml"),
      `name: ocean\ndescription: 海洋蓝主题\ncolors:\n  primary: "#00b4d8"\nicons:\n  assistant: "🌊"\n`,
    );

    const ocean = loadTheme(workDir, "ocean");
    expect(ocean.name).toBe("ocean");
    expect(ocean.colors.primary).toBe("\x1b[38;2;0;180;216m");
    expect(ocean.icons.assistant).toBe("🌊");
  });
});
