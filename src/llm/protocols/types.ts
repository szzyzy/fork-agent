import type { LLMClient } from "../types.ts";

export type BuiltinProtocolName = "openai" | "anthropic" | "gemini";

export interface ProviderConfig {
  /** 提供商名称（如 "deepseek" / "anthropic" / "gemini" / "ollama" / "magpie"） */
  name: string;
  /** 协议类型（默认 "openai"；内置支持按需懒加载 "anthropic" / "gemini"，也支持 ~/.forkagent/protocols/<api>.ts 扩展） */
  api: string;
  baseUrl: string;
  apiKey: string;
  clientName?: string;
  headers?: Record<string, string>;
  /** 可选：该提供商的默认模型 */
  defaultModel?: string;
  /** 可选：该提供商的默认小脑模型 */
  fastModel?: string;
}

/**
 * 可插拔 LLM 协议适配器接口：
 * 内置协议与外部按需安装协议（~/.forkagent/protocols/*.ts）统一实现此接口。
 */
export interface LLMProtocolAdapter {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly source?: "builtin" | "lazy-builtin" | "custom";
  createClient(provider: ProviderConfig): LLMClient;
}
