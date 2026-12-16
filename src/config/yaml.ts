/**
 * 从零手写轻量 YAML 子集解析器（零第三方依赖）
 *
 * 支持特性：
 * 1. 缩进嵌套对象（key: value / key:\n  child: ...）
 * 2. 块级列表（- item）与行内数组（[a, b, c]）
 * 3. 多行文本块：`|`（保留换行）与 `>`（折叠为空格），非常适合写 system_prompt
 * 4. 标量自动类型识别：string（含单双引号转义）、number、boolean、null
 * 5. 行首注释与行尾注释（仅当 # 前有空白时视为注释，避免误伤 URL 或引号内 #）
 */

export type YamlValue =
  | string
  | number
  | boolean
  | null
  | YamlValue[]
  | { [key: string]: YamlValue };

interface RawLine {
  lineNo: number;
  indent: number;
  raw: string;
  trimmed: string;
}

function isBlockScalarHeader(val: string): val is "|" | "|-" | "|+" | ">" | ">-" | ">+" {
  return val === "|" || val === "|-" || val === "|+" || val === ">" || val === ">-" || val === ">+";
}

function unquoteYamlKey(rawKey: string): string {
  const k = rawKey.trim();
  if (k.length >= 2 && ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'")))) {
    return k.slice(1, -1);
  }
  return k;
}

export function parseYaml(source: string): Record<string, YamlValue> {
  const rawLines = source.split(/\r?\n/);
  const lines: RawLine[] = rawLines.map((raw, idx) => {
    const leadingSpaces = raw.match(/^ */)?.[0].length ?? 0;
    if (raw.slice(leadingSpaces).startsWith("\t")) {
      throw new Error(`YAML 语法错误 (第 ${idx + 1} 行): 缩进请使用空格，不支持 Tab`);
    }
    return {
      lineNo: idx + 1,
      indent: leadingSpaces,
      raw,
      trimmed: raw.trim(),
    };
  });

  let cursor = 0;

  function skipIgnorable(): void {
    while (cursor < lines.length) {
      const t = lines[cursor]!.trimmed;
      if (t === "" || t.startsWith("#")) {
        cursor++;
      } else {
        break;
      }
    }
  }

  function parseBlock(minIndent: number): YamlValue {
    skipIgnorable();
    if (cursor >= lines.length) return {};

    const first = lines[cursor]!;
    if (first.indent < minIndent) return {};

    if (first.trimmed === "-" || first.trimmed.startsWith("- ")) {
      return parseArray(first.indent);
    }
    return parseMapping(first.indent);
  }

  function parseArray(expectedIndent: number): YamlValue[] {
    const result: YamlValue[] = [];

    while (cursor < lines.length) {
      skipIgnorable();
      if (cursor >= lines.length) break;

      const line = lines[cursor]!;
      if (line.indent < expectedIndent) break;
      if (line.indent > expectedIndent) {
        throw new Error(
          `YAML 语法错误 (第 ${line.lineNo} 行): 列表项缩进不一致（期望 ${expectedIndent}，实际 ${line.indent}）`,
        );
      }
      if (!(line.trimmed === "-" || line.trimmed.startsWith("- "))) {
        break;
      }

      const rest = line.trimmed.slice(1).trim();
      cursor++;

      if (!rest) {
        result.push(parseBlock(expectedIndent + 1));
      } else if (isBlockScalarHeader(rest)) {
        result.push(parseBlockScalar(expectedIndent, rest));
      } else if (rest.startsWith("{") || rest.startsWith("[")) {
        result.push(parseScalar(stripInlineComment(rest).trim()));
      } else {
        const inlineColon = findKeyValueColon(rest);
        if (inlineColon !== -1) {
          // 支持标准 YAML 对象列表项：`- id: step1\n    type: shell`
          const itemIndent = expectedIndent + 2;
          const key = unquoteYamlKey(rest.slice(0, inlineColon));
          const rawValue = stripInlineComment(rest.slice(inlineColon + 1)).trim();
          const itemObj: Record<string, YamlValue> = {};
          if (isBlockScalarHeader(rawValue)) {
            itemObj[key] = parseBlockScalar(itemIndent, rawValue);
          } else if (rawValue === "") {
            skipIgnorable();
            if (cursor < lines.length && lines[cursor]!.indent > itemIndent) {
              itemObj[key] = parseBlock(lines[cursor]!.indent);
            } else {
              itemObj[key] = null;
            }
          } else {
            itemObj[key] = parseScalar(rawValue);
          }
          skipIgnorable();
          if (cursor < lines.length && lines[cursor]!.indent > expectedIndent) {
            Object.assign(itemObj, parseMapping(lines[cursor]!.indent));
          }
          result.push(itemObj);
        } else {
          result.push(parseScalar(stripInlineComment(rest).trim()));
        }
      }
    }

    return result;
  }

  function parseMapping(expectedIndent: number): Record<string, YamlValue> {
    const obj: Record<string, YamlValue> = {};

    while (cursor < lines.length) {
      skipIgnorable();
      if (cursor >= lines.length) break;

      const line = lines[cursor]!;
      if (line.indent < expectedIndent) break;
      if (line.indent > expectedIndent) {
        throw new Error(
          `YAML 语法错误 (第 ${line.lineNo} 行): 缩进意外增加（期望 ${expectedIndent}，实际 ${line.indent}）`,
        );
      }

      const colonIdx = findKeyValueColon(line.trimmed);
      if (colonIdx === -1) {
        throw new Error(
          `YAML 语法错误 (第 ${line.lineNo} 行): 期望 "key: value"，实际为 "${line.trimmed}"`,
        );
      }

      const key = unquoteYamlKey(line.trimmed.slice(0, colonIdx));
      const rawValue = stripInlineComment(line.trimmed.slice(colonIdx + 1)).trim();
      cursor++;

      if (isBlockScalarHeader(rawValue)) {
        obj[key] = parseBlockScalar(expectedIndent, rawValue);
      } else if (rawValue === "") {
        skipIgnorable();
        if (cursor < lines.length && lines[cursor]!.indent > expectedIndent) {
          obj[key] = parseBlock(lines[cursor]!.indent);
        } else {
          obj[key] = null;
        }
      } else {
        obj[key] = parseScalar(rawValue);
      }
    }

    return obj;
  }

  /**
   * 解析多行文本块：
   * - `|` 保留每行换行（适合 System Prompt）
   * - `>` 将相邻非空行折叠为空格
   */
  function parseBlockScalar(
    parentIndent: number,
    style: "|" | "|-" | "|+" | ">" | ">-" | ">+",
  ): string {
    const isLiteral = style.startsWith("|");
    const keepTrailing = style.endsWith("+");
    const collected: string[] = [];
    let contentIndent: number | null = null;

    while (cursor < lines.length) {
      const line = lines[cursor]!;
      if (line.trimmed === "") {
        collected.push("");
        cursor++;
        continue;
      }

      if (line.indent <= parentIndent) {
        break;
      }

      if (contentIndent === null) {
        contentIndent = line.indent;
      }

      collected.push(line.raw.slice(Math.min(contentIndent, line.indent)));
      cursor++;
    }

    if (!keepTrailing) {
      // 去掉块末尾多余的空行
      while (collected.length > 0 && collected[collected.length - 1] === "") {
        collected.pop();
      }
    }

    if (isLiteral) {
      return collected.join("\n");
    }

    // `>` 折叠模式：空行保留为换行，连续非空行用空格拼接
    const paragraphs: string[] = [];
    let current: string[] = [];
    for (const l of collected) {
      if (l === "") {
        if (current.length > 0) {
          paragraphs.push(current.join(" "));
          current = [];
        }
      } else {
        current.push(l);
      }
    }
    if (current.length > 0) {
      paragraphs.push(current.join(" "));
    }
    return paragraphs.join("\n");
  }

  const root = parseBlock(0);
  if (typeof root !== "object" || root === null || Array.isArray(root)) {
    throw new Error("YAML 根节点必须是键值对对象");
  }
  return root;
}

/**
 * 找到键值分隔冒号 `:` 的位置（忽略引号内部，且要求冒号在行尾或后接空白，避免切到 http:// 中的冒号）
 */
function findKeyValueColon(text: string): number {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ":" && (i === text.length - 1 || text[i + 1] === " ")) {
      return i;
    }
  }
  return -1;
}

/**
 * 剥离行尾注释（仅当 `#` 位于引号外部且前面是空白时）
 */
function stripInlineComment(text: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || text[i - 1] === " " || text[i - 1] === "\t")) {
      return text.slice(0, i);
    }
  }
  return text;
}

/**
 * 解析标量与行内数组
 */
function parseScalar(raw: string): YamlValue {
  const text = stripInlineComment(raw).trim();

  if (text === "" || text === "null" || text === "~") return null;
  if (text === "true") return true;
  if (text === "false") return false;

  // 双引号字符串（支持常见转义）
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    return text
      .slice(1, -1)
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }

  // 单引号字符串（YAML 规范里单引号仅将 '' 转义为 '）
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replace(/''/g, "'");
  }

  // 行内数组 [a, b, c]
  if (text.startsWith("[") && text.endsWith("]")) {
    const inner = text.slice(1, -1).trim();
    if (!inner) return [];
    return splitInlineItems(inner).map((item) => parseScalar(item));
  }

  // 行内对象 { key: value, ... }
  if (text.startsWith("{") && text.endsWith("}")) {
    const inner = text.slice(1, -1).trim();
    if (!inner) return {};
    const obj: Record<string, YamlValue> = {};
    for (const pair of splitInlineItems(inner)) {
      const colonIdx = findKeyValueColon(pair);
      if (colonIdx === -1) continue;
      const k = unquoteYamlKey(pair.slice(0, colonIdx));
      const v = pair.slice(colonIdx + 1).trim();
      obj[k] = parseScalar(v);
    }
    return obj;
  }

  // 数字（整数或浮点数）
  if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(text)) {
    return Number(text);
  }

  return text;
}

function splitInlineItems(inner: string): string[] {
  const items: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let depth = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      current += ch;
      if (ch === "\\" && quote === '"') {
        i++;
        if (i < inner.length) current += inner[i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth++;
      current += ch;
      continue;
    }
    if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
      current += ch;
      continue;
    }
    if (ch === "," && depth === 0) {
      items.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) items.push(current.trim());
  return items;
}
