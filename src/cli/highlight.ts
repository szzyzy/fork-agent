import { getActiveTheme } from "./theme.ts";

export interface HighlightState {
  inBlockComment: boolean;
}

const JS_TS_KEYWORDS = new Set([
  "import", "export", "from", "default", "as", "const", "let", "var",
  "function", "async", "await", "return", "if", "else", "for", "while", "do",
  "switch", "case", "break", "continue", "try", "catch", "finally", "throw",
  "new", "class", "extends", "implements", "interface", "type", "enum",
  "public", "private", "protected", "readonly", "static", "typeof", "keyof",
  "in", "of", "void", "null", "undefined", "true", "false", "this", "super",
]);

const PY_KEYWORDS = new Set([
  "def", "class", "import", "from", "as", "return", "yield", "async", "await",
  "if", "elif", "else", "for", "while", "break", "continue", "pass", "try",
  "except", "finally", "raise", "with", "lambda", "and", "or", "not", "in",
  "is", "None", "True", "False", "global", "nonlocal",
]);

const GO_RUST_KEYWORDS = new Set([
  "func", "fn", "package", "import", "use", "mod", "pub", "struct", "enum",
  "trait", "impl", "interface", "type", "const", "var", "let", "mut", "return",
  "if", "else", "for", "while", "loop", "match", "switch", "case", "break",
  "continue", "defer", "go", "chan", "select", "async", "await", "where",
  "true", "false", "nil", "self", "Self", "Some", "None", "Ok", "Err",
]);

const SHELL_KEYWORDS = new Set([
  "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while",
  "case", "esac", "function", "export", "local", "return", "exit", "true",
  "false", "echo", "cd", "git", "bun", "npm", "npx", "curl", "rg", "grep",
]);

const SQL_KEYWORDS = new Set([
  "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET",
  "DELETE", "CREATE", "TABLE", "INDEX", "ALTER", "DROP", "JOIN", "LEFT",
  "RIGHT", "INNER", "ON", "AND", "OR", "NOT", "NULL", "ORDER", "BY", "GROUP",
  "LIMIT", "OFFSET", "AS", "PRIMARY", "KEY", "TEXT", "INTEGER",
]);

function normalizeLang(lang: string): string {
  const l = lang.trim().toLowerCase();
  if (l === "ts" || l === "tsx" || l === "typescript") return "ts";
  if (l === "js" || l === "jsx" || l === "javascript" || l === "mjs") return "js";
  if (l === "py" || l === "python") return "py";
  if (l === "sh" || l === "bash" || l === "zsh" || l === "shell") return "sh";
  if (l === "yml" || l === "yaml") return "yaml";
  if (l === "json" || l === "jsonc") return "json";
  if (l === "go" || l === "golang" || l === "rs" || l === "rust") return "go_rust";
  if (l === "sql" || l === "sqlite") return "sql";
  if (l === "diff" || l === "patch") return "diff";
  return l || "text";
}

function getKeywordsForLang(lang: string): Set<string> | null {
  switch (lang) {
    case "ts":
    case "js":
      return JS_TS_KEYWORDS;
    case "py":
      return PY_KEYWORDS;
    case "go_rust":
      return GO_RUST_KEYWORDS;
    case "sh":
      return SHELL_KEYWORDS;
    case "sql":
      return SQL_KEYWORDS;
    default:
      return null;
  }
}

/**
 * 零依赖、单遍词法扫描语法高亮器（自动跟随当前 Theme 24-bit TrueColor 配色）：
 * - 绝不嵌套 ANSI 转义码，剥离 ANSI 后与原始代码 100% 字节一致
 * - 支持跨行块注释 state 传递，适合 StreamingMarkdownRenderer 逐行流式渲染
 */
export function highlightCodeLine(
  line: string,
  rawLang = "text",
  state?: HighlightState,
): string {
  const c = getActiveTheme().colors;
  const lang = normalizeLang(rawLang);

  if (!line) return "";

  // 1. Diff / Patch 专项整行高亮
  if (lang === "diff") {
    if (line.startsWith("+++") || line.startsWith("---")) {
      return `${c.bold}${c.primary}${line}${c.reset}`;
    }
    if (line.startsWith("@@")) {
      return `${c.secondary}${line}${c.reset}`;
    }
    if (line.startsWith("+")) {
      return `${c.success}${line}${c.reset}`;
    }
    if (line.startsWith("-")) {
      return `${c.error}${line}${c.reset}`;
    }
    return `${c.muted}${line}${c.reset}`;
  }

  // 2. YAML 专项快速高亮（key: value + # 注释）
  if (lang === "yaml") {
    const commentOnly = line.match(/^(\s*)(#.*)$/);
    if (commentOnly) {
      return `${commentOnly[1]}${c.muted}${c.italic}${commentOnly[2]}${c.reset}`;
    }
    const kv = line.match(/^(\s*(?:-\s+)?)([a-zA-Z0-9_.-]+)(\s*:\s*)(.*)$/);
    if (kv) {
      const [, indent, key, colon, val] = kv;
      const styledVal = highlightYamlValue(val!, c);
      return `${indent}${c.primary}${key}${c.reset}${c.muted}${colon}${c.reset}${styledVal}`;
    }
  }

  // 3. 通用单遍词法扫描（支持 TS/JS/Python/Go/Rust/JSON/Shell/SQL 等）
  const keywords = getKeywordsForLang(lang);
  const hashCommentLang = lang === "py" || lang === "sh" || lang === "yaml";
  const dashCommentLang = lang === "sql";
  const slashCommentLang =
    lang === "ts" || lang === "js" || lang === "go_rust" || lang === "json" || lang === "css";

  let out = "";
  let i = 0;
  const len = line.length;

  while (i < len) {
    // 跨行块注释续行
    if (state?.inBlockComment) {
      const endIdx = line.indexOf("*/", i);
      if (endIdx < 0) {
        out += `${c.muted}${c.italic}${line.slice(i)}${c.reset}`;
        return out;
      }
      out += `${c.muted}${c.italic}${line.slice(i, endIdx + 2)}${c.reset}`;
      state.inBlockComment = false;
      i = endIdx + 2;
      continue;
    }

    const ch = line[i]!;
    const next = line[i + 1] ?? "";

    // 块注释开始 /* ... */
    if (slashCommentLang && ch === "/" && next === "*") {
      const endIdx = line.indexOf("*/", i + 2);
      if (endIdx < 0) {
        if (state) state.inBlockComment = true;
        out += `${c.muted}${c.italic}${line.slice(i)}${c.reset}`;
        return out;
      }
      out += `${c.muted}${c.italic}${line.slice(i, endIdx + 2)}${c.reset}`;
      i = endIdx + 2;
      continue;
    }

    // 单行注释 (// 或 # 或 --)
    if (
      (slashCommentLang && ch === "/" && next === "/") ||
      (hashCommentLang && ch === "#") ||
      (dashCommentLang && ch === "-" && next === "-")
    ) {
      out += `${c.muted}${c.italic}${line.slice(i)}${c.reset}`;
      return out;
    }

    // 字符串字面量 ("..." / '...' / `...`)
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (line[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (line[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      const literal = line.slice(i, j);
      // JSON 对象键名（紧跟冒号）用 primary 色区分值字符串
      const afterSpaces = line.slice(j).trimStart();
      if (lang === "json" && quote === '"' && afterSpaces.startsWith(":")) {
        out += `${c.primary}${literal}${c.reset}`;
      } else {
        out += `${c.success}${literal}${c.reset}`;
      }
      i = j;
      continue;
    }

    // 数字字面量（0x1f / 3.14 / 100）
    if (
      (ch >= "0" && ch <= "9") &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]!))
    ) {
      let j = i + 1;
      while (j < len && /[0-9a-fA-FxXoObB._]/.test(line[j]!)) j++;
      out += `${c.subheading}${line.slice(i, j)}${c.reset}`;
      i = j;
      continue;
    }

    // 标识符：关键字 / 类型名 / 函数调用 / 普通代码
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(line[j]!)) j++;
      const word = line.slice(i, j);
      const isKeyword =
        keywords?.has(word) ||
        (lang === "sql" && SQL_KEYWORDS.has(word.toUpperCase())) ||
        (lang === "json" && (word === "true" || word === "false" || word === "null"));

      if (isKeyword) {
        out += `${c.secondary}${c.bold}${word}${c.reset}`;
      } else if (line[j] === "(") {
        // 函数调用名
        out += `${c.primary}${word}${c.reset}`;
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word)) {
        // 类型名 / 类名 / 常量
        out += `${c.warning}${word}${c.reset}`;
      } else {
        out += `${c.code}${word}${c.reset}`;
      }
      i = j;
      continue;
    }

    // 其他字符（空白、标点、运算符）
    out += ch;
    i++;
  }

  return out;
}

function highlightYamlValue(
  val: string,
  c: ReturnType<typeof getActiveTheme>["colors"],
): string {
  const trimmed = val.trim();
  if (!trimmed) return val;
  if (trimmed === "true" || trimmed === "false" || trimmed === "null") {
    return `${c.secondary}${c.bold}${val}${c.reset}`;
  }
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return `${c.subheading}${val}${c.reset}`;
  }
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return `${c.success}${val}${c.reset}`;
  }
  return `${c.code}${val}${c.reset}`;
}
