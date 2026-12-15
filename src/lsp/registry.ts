/**
 * 多语言 LSP 注册表与按需懒启动管理器（LspManager）
 *
 * 设计原则：
 * - 零启动成本：初始化时绝不拉起任何语言服务器子进程，仅在真正查询某语言文件时按需懒启动
 * - 有则增强、无则回退：通过 which 探测本地是否安装了对应 LSP 二进制，未安装或启动失败时清晰返回回退原因
 * - 配置驱动：内置 TS/JS、Python、Go、Rust、Java 预设，支持通过 forkagent.yml 的 plugins.lsp-bridge.servers 覆盖或扩展
 */

import { existsSync } from "node:fs";
import { extname } from "node:path";
import type { YamlValue } from "../config/yaml.ts";
import { StdioLspClient } from "./client.ts";
import type { LspServerConfig, LspServerStatus } from "./types.ts";

export const DEFAULT_LSP_PRESETS: ReadonlyArray<LspServerConfig> = [
  {
    language: "typescript",
    command: "typescript-language-server",
    args: ["--stdio"],
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
    languageId: "typescript",
    installHint: "npm i -g typescript-language-server typescript",
  },
  {
    language: "python",
    command: "pyright-langserver",
    args: ["--stdio"],
    extensions: [".py"],
    languageId: "python",
    installHint: "npm i -g pyright 或 pip install pyright",
  },
  {
    language: "go",
    command: "gopls",
    args: [],
    extensions: [".go"],
    languageId: "go",
    installHint: "go install golang.org/x/tools/gopls@latest",
  },
  {
    language: "rust",
    command: "rust-analyzer",
    args: [],
    extensions: [".rs"],
    languageId: "rust",
    installHint: "rustup component add rust-analyzer",
  },
  {
    language: "java",
    command: "jdtls",
    args: [],
    extensions: [".java"],
    languageId: "java",
    installHint: "brew install jdtls",
  },
];

function defaultCheckBinary(command: string): boolean {
  if (!command.trim()) return false;
  if (command.includes("/") || command.includes("\\")) {
    return existsSync(command);
  }
  return Boolean(Bun.which(command));
}

function parseEnvRecord(val: YamlValue | undefined): Record<string, string> | undefined {
  if (typeof val !== "object" || val === null || Array.isArray(val)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * 从 forkagent.yml 的 plugins.lsp-bridge 配置节点解析自定义 LSP 服务器配置
 */
export function parseLspPluginConfigs(
  pluginConfig: Record<string, YamlValue>,
): LspServerConfig[] {
  const serversNode = pluginConfig.servers;
  if (typeof serversNode !== "object" || serversNode === null || Array.isArray(serversNode)) {
    return [];
  }

  const overrides: LspServerConfig[] = [];
  for (const [lang, raw] of Object.entries(serversNode)) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const command = typeof raw.command === "string" ? raw.command.trim() : "";
    const extensions = Array.isArray(raw.extensions)
      ? raw.extensions
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          .map((e) => (e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`))
      : [];

    const preset = DEFAULT_LSP_PRESETS.find((p) => p.language === lang);
    const resolvedCmd = command || preset?.command || "";
    const resolvedExts = extensions.length > 0 ? extensions : (preset?.extensions ?? []);
    if (!resolvedCmd || resolvedExts.length === 0) continue;

    const args = Array.isArray(raw.args)
      ? raw.args.filter((x): x is string => typeof x === "string")
      : (preset?.args ?? []);

    overrides.push({
      language: lang,
      command: resolvedCmd,
      args,
      extensions: resolvedExts,
      languageId: typeof raw.language_id === "string" ? raw.language_id : preset?.languageId,
      installHint: typeof raw.install_hint === "string" ? raw.install_hint : preset?.installHint,
      env: parseEnvRecord(raw.env),
      timeoutMs: typeof raw.timeout_ms === "number" ? raw.timeout_ms : preset?.timeoutMs,
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
    });
  }
  return overrides;
}

export interface LspAcquireResult {
  client: StdioLspClient | null;
  language?: string;
  fallbackReason?: string;
  installHint?: string;
}

interface ManagedServerEntry {
  config: LspServerConfig;
  client: StdioLspClient | null;
  lastError?: string;
}

export class LspManager {
  private readonly entries = new Map<string, ManagedServerEntry>();
  private readonly extToLanguage = new Map<string, string>();
  private readonly checkBinary: (cmd: string) => boolean;

  constructor(
    private readonly rootCwd: string,
    options?: {
      servers?: LspServerConfig[];
      includeDefaults?: boolean;
      checkBinary?: (cmd: string) => boolean;
    },
  ) {
    this.checkBinary = options?.checkBinary ?? defaultCheckBinary;

    const merged = new Map<string, LspServerConfig>();
    if (options?.includeDefaults !== false) {
      for (const preset of DEFAULT_LSP_PRESETS) {
        merged.set(preset.language, { ...preset, extensions: [...preset.extensions], args: [...(preset.args ?? [])] });
      }
    }
    for (const custom of options?.servers ?? []) {
      merged.set(custom.language, {
        ...custom,
        extensions: [...custom.extensions],
        args: [...(custom.args ?? [])],
      });
    }

    for (const cfg of merged.values()) {
      this.entries.set(cfg.language, { config: cfg, client: null });
      if (cfg.enabled !== false) {
        for (const ext of cfg.extensions) {
          this.extToLanguage.set(ext.toLowerCase(), cfg.language);
        }
      }
    }
  }

  getLanguageForFile(filePath: string): string | undefined {
    const ext = extname(filePath).toLowerCase();
    return this.extToLanguage.get(ext);
  }

  listStatuses(): LspServerStatus[] {
    return [...this.entries.values()].map((e) => ({
      language: e.config.language,
      command: e.config.command,
      args: [...(e.config.args ?? [])],
      extensions: [...e.config.extensions],
      enabled: e.config.enabled !== false,
      available: this.checkBinary(e.config.command),
      running: Boolean(e.client?.isRunning()),
      openDocuments: e.client?.getOpenDocumentCount() ?? 0,
      installHint: e.config.installHint,
      lastError: e.lastError,
    }));
  }

  /**
   * 按文件路径获取已连接的 LSP 客户端；未安装或启动失败时返回 null + 明确回退原因
   */
  async acquireForFile(filePath: string): Promise<LspAcquireResult> {
    const lang = this.getLanguageForFile(filePath);
    if (!lang) {
      return {
        client: null,
        fallbackReason: `当前文件类型 (${extname(filePath) || "无扩展名"}) 未配置对应的本地 LSP 服务器`,
      };
    }
    return this.acquireByLanguage(lang);
  }

  /**
   * 按语言名称懒启动并获取 LSP 客户端
   */
  async acquireByLanguage(language: string): Promise<LspAcquireResult> {
    const entry = this.entries.get(language);
    if (!entry) {
      return {
        client: null,
        language,
        fallbackReason: `未配置语言 "${language}" 的 LSP 服务器`,
      };
    }
    if (entry.config.enabled === false) {
      return {
        client: null,
        language,
        fallbackReason: `LSP [${language}] 已在配置中禁用`,
      };
    }
    if (!this.checkBinary(entry.config.command)) {
      return {
        client: null,
        language,
        installHint: entry.config.installHint,
        fallbackReason: `未在 PATH 中检测到 ${entry.config.command}`,
      };
    }

    if (!entry.client) {
      entry.client = new StdioLspClient(entry.config, this.rootCwd);
    }

    try {
      await entry.client.connect();
      entry.lastError = undefined;
      return { client: entry.client, language };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      entry.lastError = msg;
      await entry.client.close().catch(() => {});
      entry.client = null;
      return {
        client: null,
        language,
        installHint: entry.config.installHint,
        fallbackReason: `LSP [${language}] 启动失败: ${msg}`,
      };
    }
  }

  /**
   * 仅获取该文件对应语言“已在运行中”的 LSP 客户端（绝不触发冷启动，供 afterTool 实时诊断使用）
   */
  getRunningClientForFile(
    filePath: string,
  ): { language: string; client: StdioLspClient } | null {
    const lang = this.getLanguageForFile(filePath);
    if (!lang) return null;
    const entry = this.entries.get(lang);
    if (!entry?.client?.isRunning()) return null;
    return { language: lang, client: entry.client };
  }

  /**
   * 获取所有已运行（或指定语言）的客户端，用于 workspace/symbol 等全局查询
   */
  getRunningClients(): Array<{ language: string; client: StdioLspClient }> {
    const list: Array<{ language: string; client: StdioLspClient }> = [];
    for (const [language, entry] of this.entries.entries()) {
      if (entry.client?.isRunning()) {
        list.push({ language, client: entry.client });
      }
    }
    return list;
  }

  async stopLanguage(language: string): Promise<boolean> {
    const entry = this.entries.get(language);
    if (!entry?.client) return false;
    await entry.client.close();
    entry.client = null;
    entry.lastError = undefined;
    return true;
  }

  async stopAll(): Promise<string[]> {
    const stopped: string[] = [];
    for (const [lang, entry] of this.entries.entries()) {
      if (!entry.client) continue;
      await entry.client.close().catch(() => {});
      entry.client = null;
      entry.lastError = undefined;
      stopped.push(lang);
    }
    return stopped;
  }
}
