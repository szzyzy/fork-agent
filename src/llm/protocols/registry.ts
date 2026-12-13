import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getForkAgentHome } from "../../embedded-assets.ts";
import { OpenAICompatClient } from "../openai-client.ts";
import type { LLMClient } from "../types.ts";
import type { LLMProtocolAdapter, ProviderConfig } from "./types.ts";

const openaiProtocolAdapter: LLMProtocolAdapter = {
  name: "openai",
  label: "OpenAI Compatible",
  description:
    "内置核心 OpenAI 兼容 /v1/chat/completions 协议（支持 DeepSeek / OpenRouter / Magpie / Ollama / vLLM 等）",
  source: "builtin",
  createClient(provider: ProviderConfig): LLMClient {
    return new OpenAICompatClient({
      apiKey: provider.apiKey,
      baseUrl: provider.baseUrl,
      clientName: provider.clientName,
    });
  },
};

export interface ProtocolStatus {
  name: string;
  label: string;
  description: string;
  state: "loaded" | "lazy" | "custom-disk";
  source: "builtin" | "lazy-builtin" | "custom";
  filePath?: string;
}

/**
 * 按需加载的 LLM 协议注册表：
 * - `openai` 核心常驻
 * - `anthropic` / `gemini` 等异构协议仅在首次用到对应 provider 时才动态懒加载（零启动开销）
 * - 支持在 `~/.forkagent/protocols/<name>.ts` 按需安装/更新自定义协议适配器，无需重编主程序
 */
export class ProtocolRegistry {
  private readonly loaded = new Map<string, LLMProtocolAdapter>([
    ["openai", openaiProtocolAdapter],
  ]);

  private readonly lazyLoaders = new Map<
    string,
    {
      label: string;
      description: string;
      load: () => Promise<LLMProtocolAdapter>;
    }
  >([
    [
      "anthropic",
      {
        label: "Anthropic Messages",
        description: "Anthropic 原生 /v1/messages SSE 协议（按需懒加载）",
        load: async () => (await import("./anthropic.ts")).anthropicProtocolAdapter,
      },
    ],
    [
      "gemini",
      {
        label: "Google Gemini",
        description: "Google Gemini 原生 streamGenerateContent 协议（按需懒加载）",
        load: async () => (await import("./gemini.ts")).geminiProtocolAdapter,
      },
    ],
  ]);

  register(adapter: LLMProtocolAdapter): void {
    const key = adapter.name.trim().toLowerCase();
    if (!key) throw new Error("Protocol adapter name 不能为空");
    this.loaded.set(key, adapter);
  }

  unregister(name: string): boolean {
    const key = name.trim().toLowerCase();
    if (key === "openai") return false;
    return this.loaded.delete(key);
  }

  isLoaded(name: string): boolean {
    return this.loaded.has(name.trim().toLowerCase());
  }

  /**
   * 按需解析协议适配器（已加载直返 → 内置懒加载 → 检查 ~/.forkagent/protocols/<name>.ts 动态挂载）
   */
  async resolve(apiName: string, cwd?: string): Promise<LLMProtocolAdapter> {
    const key = (apiName || "openai").trim().toLowerCase();
    const existing = this.loaded.get(key);
    if (existing) return existing;

    // 1. 优先检查用户按需安装/覆盖的本地协议文件（允许不改主程序直接更新/替换某协议）
    const customDirs = [
      ...(cwd ? [join(cwd, "protocols")] : []),
      join(getForkAgentHome(), "protocols"),
    ];
    for (const dir of customDirs) {
      for (const ext of [".ts", ".mjs", ".js"]) {
        const candidate = join(dir, `${key}${ext}`);
        if (existsSync(candidate)) {
          const mod = (await import(`${pathToFileURL(candidate).href}?t=${Date.now()}`)) as {
            default?: LLMProtocolAdapter;
            protocol?: LLMProtocolAdapter;
          };
          const adapter = mod.default ?? mod.protocol;
          if (!adapter || typeof adapter.createClient !== "function") {
            throw new Error(
              `自定义协议文件 ${candidate} 必须默认导出含 createClient() 的 LLMProtocolAdapter`,
            );
          }
          const normalized: LLMProtocolAdapter = {
            ...adapter,
            name: key,
            source: "custom",
          };
          this.loaded.set(key, normalized);
          return normalized;
        }
      }
    }

    // 2. 内置异构协议按需懒加载（只有配置里真正用到 anthropic / gemini 时才 import）
    const lazy = this.lazyLoaders.get(key);
    if (lazy) {
      const adapter = await lazy.load();
      this.loaded.set(key, adapter);
      return adapter;
    }

    throw new Error(
      `未安装协议适配器 "${key}"。内置支持: openai / anthropic / gemini；` +
        `如需扩展自定义协议，请将其放置于 ${join(getForkAgentHome(), "protocols", `${key}.ts`)}`,
    );
  }

  listStatuses(cwd?: string): ProtocolStatus[] {
    const byName = new Map<string, ProtocolStatus>();

    for (const [name, adapter] of this.loaded.entries()) {
      byName.set(name, {
        name,
        label: adapter.label,
        description: adapter.description,
        state: "loaded",
        source: adapter.source ?? "builtin",
      });
    }

    for (const [name, info] of this.lazyLoaders.entries()) {
      if (!byName.has(name)) {
        byName.set(name, {
          name,
          label: info.label,
          description: info.description,
          state: "lazy",
          source: "lazy-builtin",
        });
      }
    }

    const customDirs = [
      join(getForkAgentHome(), "protocols"),
      ...(cwd ? [join(cwd, "protocols")] : []),
    ];
    for (const dir of customDirs) {
      if (!existsSync(dir)) continue;
      try {
        for (const file of readdirSync(dir)) {
          if (!/\.(ts|mjs|js)$/.test(file)) continue;
          const name = file.replace(/\.(ts|mjs|js)$/, "").toLowerCase();
          if (!byName.has(name)) {
            byName.set(name, {
              name,
              label: name,
              description: "用户按需安装的外部协议适配器",
              state: "custom-disk",
              source: "custom",
              filePath: join(dir, file),
            });
          }
        }
      } catch {
        // 忽略
      }
    }

    return Array.from(byName.values());
  }
}

export const defaultProtocolRegistry = new ProtocolRegistry();
