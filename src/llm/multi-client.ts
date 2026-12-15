import type { ChatRequest, LLMClient, ModelInfo, StreamEvent } from "./types.ts";
import {
  defaultProtocolRegistry,
  type ProtocolRegistry,
} from "./protocols/registry.ts";
import type { ProviderConfig } from "./protocols/types.ts";

export interface MultiProviderClientOptions {
  providers: Record<string, ProviderConfig>;
  defaultProvider: string;
  cwd?: string;
  protocols?: ProtocolRegistry;
}

/**
 * 多提供商透明路由客户端（实现统一 LLMClient 接口）：
 * - 模型格式支持 `<provider>/<model-id>`（仅当首段命中已注册 provider 名时路由至该厂商，
 *   因此 `auto/deepseek-v4.1-flash` 或 OpenRouter 的 `anthropic/claude-sonnet-4` 不会误拆）
 * - 每个提供商的协议客户端按需懒实例化（只用到 openai 时绝不加载 anthropic/gemini 适配器）
 * - 支持大脑与小脑跨不同提供商、不同协议混搭（如大脑 Anthropic + 小脑本地 Ollama）
 */
export class MultiProviderLLMClient implements LLMClient {
  private readonly providers: Map<string, ProviderConfig>;
  private readonly defaultProvider: string;
  private readonly cwd?: string;
  private readonly protocols: ProtocolRegistry;
  private readonly clientCache = new Map<string, LLMClient>();
  private readonly pendingClients = new Map<string, Promise<LLMClient>>();

  constructor(opts: MultiProviderClientOptions) {
    this.providers = new Map(
      Object.entries(opts.providers).map(([k, v]) => [k.toLowerCase(), v]),
    );
    this.defaultProvider =
      this.providers.has(opts.defaultProvider.toLowerCase())
        ? opts.defaultProvider.toLowerCase()
        : (this.providers.keys().next().value ?? "default");
    this.cwd = opts.cwd;
    this.protocols = opts.protocols ?? defaultProtocolRegistry;
  }

  /**
   * 纯函数：解析 `<provider>/<model>` 路由目标
   */
  resolveRoute(modelSpec: string): { providerName: string; modelId: string } {
    const trimmed = modelSpec.trim();
    const slashIdx = trimmed.indexOf("/");
    if (slashIdx > 0) {
      const prefix = trimmed.slice(0, slashIdx).toLowerCase();
      if (this.providers.has(prefix)) {
        return {
          providerName: prefix,
          modelId: trimmed.slice(slashIdx + 1),
        };
      }
    }
    return {
      providerName: this.defaultProvider,
      modelId: trimmed,
    };
  }

  private async getClientForProvider(providerName: string): Promise<LLMClient> {
    const key = providerName.toLowerCase();
    const cached = this.clientCache.get(key);
    if (cached) return cached;

    const inflight = this.pendingClients.get(key);
    if (inflight) return inflight;

    const cfg = this.providers.get(key);
    if (!cfg) {
      throw new Error(
        `未找到已配置的模型提供商 "${providerName}"（可用: ${[...this.providers.keys()].join(", ") || "无"}）`,
      );
    }

    const creating = (async () => {
      const adapter = await this.protocols.resolve(cfg.api || "openai", this.cwd);
      const client = adapter.createClient(cfg);
      this.clientCache.set(key, client);
      return client;
    })().finally(() => {
      this.pendingClients.delete(key);
    });
    this.pendingClients.set(key, creating);
    return creating;
  }

  async *streamChat(request: ChatRequest): AsyncGenerator<StreamEvent> {
    const { providerName, modelId } = this.resolveRoute(request.model);
    const client = await this.getClientForProvider(providerName);
    yield* client.streamChat({
      ...request,
      model: modelId,
    });
  }

  /**
   * 聚合拉取所有已配置提供商的可用模型：
   * - 单提供商时保留原始 model id（保持旧习惯）
   * - 多提供商时自动加 `<provider>/<model>` 前缀，便于 `/model` 跨厂商一键切换
   */
  async listModels(): Promise<ModelInfo[]> {
    const entries = [...this.providers.entries()];
    const multi = entries.length > 1;

    const settled = await Promise.allSettled(
      entries.map(async ([name, cfg]) => {
        const client = await this.getClientForProvider(name);
        if (!client.listModels) return [] as ModelInfo[];
        const list = await client.listModels();
        return list.map((m) => ({
          ...m,
          id: multi ? `${name}/${m.id}` : m.id,
          label: m.label
            ? multi
              ? `[${name}] ${m.label}`
              : m.label
            : multi
              ? `[${name} · ${cfg.api}] ${m.id}`
              : undefined,
        }));
      }),
    );

    const aggregated: ModelInfo[] = [];
    for (const r of settled) {
      if (r.status === "fulfilled") {
        aggregated.push(...r.value);
      }
    }
    return aggregated;
  }
}
