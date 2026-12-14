import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { parseYaml, type YamlValue } from "../config/yaml.ts";
import { getBuiltinAssetsRoot } from "../embedded-assets.ts";

export interface ThemePalette {
  reset: string;
  bold: string;
  dim: string;
  italic: string;
  underline: string;
  primary: string;
  secondary: string;
  user: string;
  assistant: string;
  tool: string;
  success: string;
  warning: string;
  error: string;
  muted: string;
  code: string;
  heading: string;
  subheading: string;
  link: string;
  codeBg: string;
  highlightBg: string;
  statusBg: string;
  statusFg: string;
  statusAccent: string;
}

export interface ThemeIcons {
  user: string;
  assistant: string;
  tool: string;
  code: string;
  table: string;
  bullet: string;
  h1: string;
  h2: string;
  selected: string;
  model: string;
  context: string;
}

export interface Theme {
  name: string;
  description: string;
  filePath?: string;
  source: "builtin" | "global" | "project" | "fallback";
  colors: ThemePalette;
  icons: ThemeIcons;
}

export interface ThemeInfo {
  name: string;
  description: string;
  filePath: string;
  source: "builtin" | "global" | "project";
  swatches: string;
}

export const DEFAULT_THEME_NAME = "tokyo-night";
export const NO_THEME_NAME = "none";

function getBuiltinThemesDir(): string {
  return join(getBuiltinAssetsRoot(), "themes");
}

const NAMED_FG: Record<string, string> = {
  black: "\x1b[30m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  white: "\x1b[37m",
  gray: "\x1b[90m",
  dim: "\x1b[2m",
};

/**
 * 将 `#RRGGBB` 或标准色名转换为 ANSI 24-bit TrueColor 前景色转义码
 */
export function colorToAnsiFg(spec: string | undefined, fallback: string): string {
  if (!spec) return fallback;
  const trimmed = spec.trim().toLowerCase();
  if (!trimmed) return "";
  if (NAMED_FG[trimmed]) return NAMED_FG[trimmed]!;

  const hex = trimmed.match(/^#?([0-9a-f]{6})$/);
  if (hex) {
    const n = parseInt(hex[1]!, 16);
    const r = (n >> 16) & 0xff;
    const g = (n >> 8) & 0xff;
    const b = n & 0xff;
    return `\x1b[38;2;${r};${g};${b}m`;
  }
  return fallback;
}

/**
 * 将 `#RRGGBB` 转换为 ANSI 24-bit TrueColor 背景色转义码
 */
export function colorToAnsiBg(spec: string | undefined, fallback: string): string {
  if (spec === undefined) return fallback;
  const trimmed = spec.trim().toLowerCase();
  if (trimmed === "") return "";

  const hex = trimmed.match(/^#?([0-9a-f]{6})$/);
  if (hex) {
    const n = parseInt(hex[1]!, 16);
    const r = (n >> 16) & 0xff;
    const g = (n >> 8) & 0xff;
    const b = n & 0xff;
    return `\x1b[48;2;${r};${g};${b}m`;
  }
  return fallback;
}

const FALLBACK_THEME: Theme = {
  name: "tokyo-night",
  description: "内置默认暗夜主题",
  source: "fallback",
  colors: {
    reset: "\x1b[0m",
    bold: "\x1b[1m",
    dim: "\x1b[2m",
    italic: "\x1b[3m",
    underline: "\x1b[4m",
    primary: colorToAnsiFg("#7aa2f7", "\x1b[36m"),
    secondary: colorToAnsiFg("#bb9af7", "\x1b[35m"),
    user: colorToAnsiFg("#9ece6a", "\x1b[32m"),
    assistant: colorToAnsiFg("#7dcfff", "\x1b[36m"),
    tool: colorToAnsiFg("#bb9af7", "\x1b[35m"),
    success: colorToAnsiFg("#9ece6a", "\x1b[32m"),
    warning: colorToAnsiFg("#e0af68", "\x1b[33m"),
    error: colorToAnsiFg("#f7768e", "\x1b[31m"),
    muted: colorToAnsiFg("#6c7693", "\x1b[2m"),
    code: colorToAnsiFg("#73daca", "\x1b[32m"),
    heading: colorToAnsiFg("#7aa2f7", "\x1b[36m"),
    subheading: colorToAnsiFg("#e0af68", "\x1b[33m"),
    link: colorToAnsiFg("#7dcfff", "\x1b[34m"),
    codeBg: colorToAnsiBg("#24283b", ""),
    highlightBg: colorToAnsiBg("#292e42", "\x1b[48;5;237m"),
    statusBg: colorToAnsiBg("#1f2335", ""),
    statusFg: colorToAnsiFg("#a9b1d6", "\x1b[37m"),
    statusAccent: colorToAnsiFg("#7aa2f7", "\x1b[36m"),
  },
  icons: {
    user: "❯",
    assistant: "✦",
    tool: "⚙",
    code: "📋",
    table: "📊",
    bullet: "•",
    h1: "◆",
    h2: "▸",
    selected: "❯",
    model: "◈",
    context: "◔",
  },
};

export const NO_THEME: Theme = {
  name: NO_THEME_NAME,
  description: "无皮肤纯文本安全模式（禁用 ANSI 颜色与特殊图标）",
  source: "fallback",
  colors: {
    reset: "",
    bold: "",
    dim: "",
    italic: "",
    underline: "",
    primary: "",
    secondary: "",
    user: "",
    assistant: "",
    tool: "",
    success: "",
    warning: "",
    error: "",
    muted: "",
    code: "",
    heading: "",
    subheading: "",
    link: "",
    codeBg: "",
    highlightBg: "",
    statusBg: "",
    statusFg: "",
    statusAccent: "",
  },
  icons: {
    user: ">",
    assistant: "*",
    tool: "#",
    code: "[code]",
    table: "[table]",
    bullet: "-",
    h1: "#",
    h2: "##",
    selected: ">",
    model: "@",
    context: "%",
  },
};

let activeTheme: Theme = FALLBACK_THEME;

export function getActiveTheme(): Theme {
  return activeTheme;
}

export function setActiveTheme(theme: Theme): void {
  activeTheme = theme;
}

function asObj(val: YamlValue | undefined): Record<string, YamlValue> {
  return typeof val === "object" && val !== null && !Array.isArray(val)
    ? val
    : {};
}

function asStr(val: YamlValue | undefined): string | undefined {
  return typeof val === "string" ? val : undefined;
}

function parseThemeFile(
  filePath: string,
  source: "builtin" | "global" | "project",
): Theme {
  const raw = readFileSync(filePath, "utf-8");
  const parsed = parseYaml(raw);
  const cObj = asObj(parsed.colors);
  const iObj = asObj(parsed.icons);
  const fbC = FALLBACK_THEME.colors;
  const fbI = FALLBACK_THEME.icons;

  const name =
    asStr(parsed.name)?.trim() || basename(filePath, extname(filePath));
  const description = asStr(parsed.description)?.trim() || "(无描述)";

  return {
    name,
    description,
    filePath: resolve(filePath),
    source,
    colors: {
      reset: fbC.reset,
      bold: fbC.bold,
      dim: fbC.dim,
      italic: fbC.italic,
      underline: fbC.underline,
      primary: colorToAnsiFg(asStr(cObj.primary), fbC.primary),
      secondary: colorToAnsiFg(asStr(cObj.secondary), fbC.secondary),
      user: colorToAnsiFg(asStr(cObj.user), fbC.user),
      assistant: colorToAnsiFg(asStr(cObj.assistant), fbC.assistant),
      tool: colorToAnsiFg(asStr(cObj.tool), fbC.tool),
      success: colorToAnsiFg(asStr(cObj.success), fbC.success),
      warning: colorToAnsiFg(asStr(cObj.warning), fbC.warning),
      error: colorToAnsiFg(asStr(cObj.error), fbC.error),
      muted: colorToAnsiFg(asStr(cObj.muted), fbC.muted),
      code: colorToAnsiFg(asStr(cObj.code), fbC.code),
      heading: colorToAnsiFg(asStr(cObj.heading), fbC.heading),
      subheading: colorToAnsiFg(asStr(cObj.subheading), fbC.subheading),
      link: colorToAnsiFg(asStr(cObj.link), fbC.link),
      codeBg: colorToAnsiBg(asStr(cObj.code_bg), fbC.codeBg),
      highlightBg: colorToAnsiBg(asStr(cObj.highlight_bg), fbC.highlightBg),
      statusBg: colorToAnsiBg(asStr(cObj.status_bg), ""),
      statusFg: colorToAnsiFg(
        asStr(cObj.status_fg),
        colorToAnsiFg(asStr(cObj.muted), fbC.statusFg),
      ),
      statusAccent: colorToAnsiFg(
        asStr(cObj.status_accent),
        colorToAnsiFg(asStr(cObj.primary), fbC.statusAccent),
      ),
    },
    icons: {
      user: asStr(iObj.user) ?? fbI.user,
      assistant: asStr(iObj.assistant) ?? fbI.assistant,
      tool: asStr(iObj.tool) ?? fbI.tool,
      code: asStr(iObj.code) ?? fbI.code,
      table: asStr(iObj.table) ?? fbI.table,
      bullet: asStr(iObj.bullet) ?? fbI.bullet,
      h1: asStr(iObj.h1) ?? fbI.h1,
      h2: asStr(iObj.h2) ?? fbI.h2,
      selected: asStr(iObj.selected) ?? fbI.selected,
      model: asStr(iObj.model) ?? fbI.model,
      context: asStr(iObj.context) ?? fbI.context,
    },
  };
}

function makeSwatches(theme: Theme): string {
  const c = theme.colors;
  return `${c.primary}■${c.secondary}■${c.user}■${c.assistant}■${c.warning}■${c.reset}`;
}

/**
 * 三层自动发现全部可用主题（同名时后者覆盖前者）：
 * 1. 内置 themes/*.yml
 * 2. 全局个人 ~/.forkagent/themes/*.yml
 * 3. 项目级 <cwd>/themes/*.yml
 */
export function listThemes(
  cwd: string,
  options?: { includeGlobal?: boolean },
): ThemeInfo[] {
  const map = new Map<string, ThemeInfo>();

  const scanDir = (dir: string, source: ThemeInfo["source"]) => {
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".yml") && !file.endsWith(".yaml")) continue;
      const full = join(dir, file);
      try {
        const theme = parseThemeFile(full, source);
        map.set(theme.name, {
          name: theme.name,
          description: theme.description,
          filePath: theme.filePath!,
          source,
          swatches: makeSwatches(theme),
        });
      } catch {
        // 忽略损坏的主题文件
      }
    }
  };

  const builtinDir = getBuiltinThemesDir();
  scanDir(builtinDir, "builtin");
  if (options?.includeGlobal !== false) {
    scanDir(join(homedir(), ".forkagent", "themes"), "global");
  }
  const projectThemesDir = resolve(cwd, "themes");
  if (projectThemesDir !== resolve(builtinDir)) {
    scanDir(projectThemesDir, "project");
  }

  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 解析并加载指定主题（支持预设名如 "catppuccin" 或自定义 .yml 路径）
 */
export function loadTheme(cwd: string, spec?: string): Theme {
  const target = (spec || DEFAULT_THEME_NAME).trim();
  const lower = target.toLowerCase();
  if (lower === NO_THEME_NAME || lower === "off" || lower === "notheme") {
    return NO_THEME;
  }
  const isPath =
    target.includes("/") || target.endsWith(".yml") || target.endsWith(".yaml");

  if (isPath) {
    const abs = resolve(cwd, target);
    if (existsSync(abs)) {
      return parseThemeFile(abs, "project");
    }
    throw new Error(`未找到主题文件: ${abs}`);
  }

  const all = listThemes(cwd);
  const hit = all.find((t) => t.name.toLowerCase() === target.toLowerCase());
  if (hit) {
    return parseThemeFile(hit.filePath, hit.source);
  }

  if (target === DEFAULT_THEME_NAME) {
    return FALLBACK_THEME;
  }

  throw new Error(
    `未找到主题 "${target}"，可用主题: ${all.map((t) => t.name).join(", ") || DEFAULT_THEME_NAME}`,
  );
}
