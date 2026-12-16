import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  colorToAnsiFg,
  listThemes,
  loadTheme,
  NO_THEME,
  NO_THEME_NAME,
} from "../src/cli/theme.ts";
import {
  loadUserPreferences,
  saveUserPreferences,
} from "../src/config/preferences.ts";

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

  test("自动发现 6 套内置主题（含浅色 github-light 与护眼 nord），且支持项目自定义 themes/*.yml 扩展与覆盖", async () => {
    const builtinNames = listThemes(workDir, { includeGlobal: false }).map(
      (t) => t.name,
    );
    expect(builtinNames).toEqual([
      "catppuccin",
      "dracula",
      "github-light",
      "minimal",
      "nord",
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

  test("saveUserPreferences / loadUserPreferences 全局持久化记住用户所选主题", () => {
    const prefPath = join(workDir, ".forkagent", "preferences.yml");
    expect(loadUserPreferences(prefPath)).toEqual({});

    saveUserPreferences({ theme: "catppuccin" }, prefPath);
    expect(loadUserPreferences(prefPath)).toEqual({ theme: "catppuccin" });

    saveUserPreferences({ theme: "dracula" }, prefPath);
    expect(loadUserPreferences(prefPath)).toEqual({ theme: "dracula" });
  });

  test("loadTheme 支持 none/notheme 无皮肤纯文本安全模式（零 ANSI 转义码）", () => {
    const t1 = loadTheme(workDir, NO_THEME_NAME);
    const t2 = loadTheme(workDir, "notheme");
    expect(t1).toEqual(NO_THEME);
    expect(t2).toEqual(NO_THEME);
    expect(Object.values(t1.colors).every((v) => v === "")).toBe(true);
    expect(t1.icons.user).toBe(">");
    expect(t1.icons.selected).toBe(">");
  });
});
