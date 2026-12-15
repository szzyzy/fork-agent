/**
 * 零依赖 LSP (Language Server Protocol) 核心协议与配置类型定义
 * 覆盖主流语义查询能力：Definition / References / Hover / Symbols / CallHierarchy / Diagnostics
 */

export interface LspPosition {
  /** 0-based 行号 */
  line: number;
  /** 0-based UTF-16 列偏移 */
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
}

export interface LspLocationLink {
  originSelectionRange?: LspRange;
  targetUri: string;
  targetRange: LspRange;
  targetSelectionRange: LspRange;
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string;
  kind: number;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[];
}

export interface LspSymbolInformation {
  name: string;
  kind: number;
  location: LspLocation;
  containerName?: string;
}

export interface LspMarkupContent {
  kind: "plaintext" | "markdown" | string;
  value: string;
}

export type LspMarkedString = string | { language: string; value: string };

export interface LspHover {
  contents: LspMarkupContent | LspMarkedString | LspMarkedString[];
  range?: LspRange;
}

export interface LspDiagnostic {
  range: LspRange;
  severity?: number;
  code?: number | string;
  source?: string;
  message: string;
}

export interface LspCallHierarchyItem {
  name: string;
  kind: number;
  detail?: string;
  uri: string;
  range: LspRange;
  selectionRange: LspRange;
  data?: unknown;
}

export interface LspCallHierarchyIncomingCall {
  from: LspCallHierarchyItem;
  fromRanges: LspRange[];
}

export interface LspCallHierarchyOutgoingCall {
  to: LspCallHierarchyItem;
  fromRanges: LspRange[];
}

export interface LspServerConfig {
  /** 语言标识（如 typescript / python / go / rust / java） */
  language: string;
  /** LSP 服务端可执行命令（如 typescript-language-server / pyright-langserver / gopls） */
  command: string;
  /** 传给服务端的命令行参数（通常包含 --stdio） */
  args?: string[];
  /** 覆盖匹配的文件扩展名列表（小写含点，如 [".ts", ".tsx"]） */
  extensions: string[];
  /** LSP textDocument.languageId（如 typescript / python / go） */
  languageId?: string;
  /** 可选安装提示命令，便于本地未安装时给出指引 */
  installHint?: string;
  /** 可选额外环境变量 */
  env?: Record<string, string>;
  /** 请求超时毫秒数（默认 12000） */
  timeoutMs?: number;
  /** 是否启用（默认 true） */
  enabled?: boolean;
}

export interface LspServerStatus {
  language: string;
  command: string;
  args: string[];
  extensions: string[];
  enabled: boolean;
  /** 本地 PATH 中是否探测到该语言服务器二进制 */
  available: boolean;
  /** 当前子进程是否已按需启动并完成 initialize 握手 */
  running: boolean;
  /** 已同步打开的文档数 */
  openDocuments: number;
  /** 安装提示 */
  installHint?: string;
  /** 最近一次启动或运行异常信息 */
  lastError?: string;
}

/** LSP SymbolKind 数值到人类可读标签映射表（LSP 3.17 规范） */
export const LSP_SYMBOL_KIND_LABELS: Record<number, string> = {
  1: "file",
  2: "module",
  3: "namespace",
  4: "package",
  5: "class",
  6: "method",
  7: "property",
  8: "field",
  9: "constructor",
  10: "enum",
  11: "interface",
  12: "function",
  13: "variable",
  14: "constant",
  15: "string",
  16: "number",
  17: "boolean",
  18: "array",
  19: "object",
  20: "key",
  21: "null",
  22: "enumMember",
  23: "struct",
  24: "event",
  25: "operator",
  26: "typeParameter",
};

/** LSP DiagnosticSeverity 映射表 */
export const LSP_DIAGNOSTIC_SEVERITY_LABELS: Record<number, string> = {
  1: "ERROR",
  2: "WARN",
  3: "INFO",
  4: "HINT",
};
