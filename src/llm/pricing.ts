/**
 * 零依赖模型单价表与 Token 成本估算器（USD / 1M tokens）：
 * - 纯表驱动前缀匹配，支持 `<provider>/<model>` 自动剥离厂商前缀；
 * - 支持通过 forkagent.yml 的 `pricing:` 覆盖或追加任意私有/网关模型单价；
 * - 供 TraceRecorder（T0）、BudgetGuard（T5）与 Eval 基准（T6）统一复用。
 */

export interface ModelPricing {
  /** 每百万输入 Token 价格（USD） */
  inputPer1M: number;
  /** 每百万输出 Token 价格（USD） */
  outputPer1M: number;
}

export interface ModelPricingRule {
  /** 小写子串或前缀匹配规则（按顺序优先命中更具体的模型名） */
  match: string;
  pricing: ModelPricing;
}

/** 内置主流模型参考单价表（USD / 1M tokens，按具体度从高到低排列） */
const BUILTIN_PRICING_RULES: ModelPricingRule[] = [
  // Local Ollama / free（最高优先级，避免命中内部基础模型名如 ollama/qwen3）
  { match: "ollama/", pricing: { inputPer1M: 0, outputPer1M: 0 } },
  // DeepSeek
  { match: "deepseek-reasoner", pricing: { inputPer1M: 0.55, outputPer1M: 2.19 } },
  { match: "deepseek-r1", pricing: { inputPer1M: 0.55, outputPer1M: 2.19 } },
  { match: "deepseek-v4", pricing: { inputPer1M: 0.28, outputPer1M: 0.42 } },
  { match: "deepseek-chat", pricing: { inputPer1M: 0.27, outputPer1M: 1.1 } },
  { match: "deepseek", pricing: { inputPer1M: 0.27, outputPer1M: 1.1 } },
  // OpenAI
  { match: "gpt-4o-mini", pricing: { inputPer1M: 0.15, outputPer1M: 0.6 } },
  { match: "gpt-4o", pricing: { inputPer1M: 2.5, outputPer1M: 10.0 } },
  { match: "gpt-4.1-nano", pricing: { inputPer1M: 0.1, outputPer1M: 0.4 } },
  { match: "gpt-4.1-mini", pricing: { inputPer1M: 0.4, outputPer1M: 1.6 } },
  { match: "gpt-4.1", pricing: { inputPer1M: 2.0, outputPer1M: 8.0 } },
  { match: "o3-mini", pricing: { inputPer1M: 1.1, outputPer1M: 4.4 } },
  { match: "o4-mini", pricing: { inputPer1M: 1.1, outputPer1M: 4.4 } },
  // Anthropic
  { match: "claude-3-5-haiku", pricing: { inputPer1M: 0.8, outputPer1M: 4.0 } },
  { match: "claude-haiku", pricing: { inputPer1M: 0.8, outputPer1M: 4.0 } },
  { match: "claude-sonnet", pricing: { inputPer1M: 3.0, outputPer1M: 15.0 } },
  { match: "claude-opus", pricing: { inputPer1M: 15.0, outputPer1M: 75.0 } },
  // Gemini
  { match: "gemini-2.5-flash-lite", pricing: { inputPer1M: 0.075, outputPer1M: 0.3 } },
  { match: "gemini-2.5-flash", pricing: { inputPer1M: 0.15, outputPer1M: 0.6 } },
  { match: "gemini-2.5-pro", pricing: { inputPer1M: 1.25, outputPer1M: 10.0 } },
  { match: "gemini-2.0-flash", pricing: { inputPer1M: 0.1, outputPer1M: 0.4 } },
  { match: "gemini-flash", pricing: { inputPer1M: 0.15, outputPer1M: 0.6 } },
  { match: "gemini-pro", pricing: { inputPer1M: 1.25, outputPer1M: 10.0 } },
  // Qwen / GLM / Kimi / MiniMax
  { match: "qwen-turbo", pricing: { inputPer1M: 0.05, outputPer1M: 0.2 } },
  { match: "qwen-plus", pricing: { inputPer1M: 0.4, outputPer1M: 1.2 } },
  { match: "qwen-max", pricing: { inputPer1M: 1.6, outputPer1M: 6.4 } },
  { match: "qwen", pricing: { inputPer1M: 0.3, outputPer1M: 0.9 } },
  { match: "glm-4-flash", pricing: { inputPer1M: 0.05, outputPer1M: 0.05 } },
  { match: "glm-4", pricing: { inputPer1M: 0.5, outputPer1M: 1.5 } },
  { match: "kimi", pricing: { inputPer1M: 0.6, outputPer1M: 2.5 } },
];

/** 未命中内置表时的保守默认单价（便于跨模型趋势对比） */
export const DEFAULT_FALLBACK_PRICING: ModelPricing = {
  inputPer1M: 1.0,
  outputPer1M: 3.0,
};

function normalizeModelKey(model: string): string {
  const lower = model.trim().toLowerCase();
  if (lower.startsWith("ollama/")) return lower;
  const slashIdx = lower.indexOf("/");
  return slashIdx > 0 ? lower.slice(slashIdx + 1) : lower;
}

/**
 * 解析指定模型的单价（优先自定义覆盖，再查内置表，最后回退默认单价）
 */
export function resolveModelPricing(
  model: string,
  overrides?: Record<string, ModelPricing>,
): ModelPricing {
  const rawLower = model.trim().toLowerCase();
  const normalized = normalizeModelKey(model);

  if (overrides) {
    for (const [key, pricing] of Object.entries(overrides)) {
      const k = key.trim().toLowerCase();
      if (!k) continue;
      if (rawLower === k || normalized === k || rawLower.includes(k) || normalized.includes(k)) {
        return pricing;
      }
    }
  }

  for (const rule of BUILTIN_PRICING_RULES) {
    if (rawLower.includes(rule.match) || normalized.includes(rule.match)) {
      return rule.pricing;
    }
  }

  return DEFAULT_FALLBACK_PRICING;
}

/**
 * 计算单次或累计调用的估算费用（USD，保留 6 位小数）
 */
export function estimateTokenCostUsd(
  model: string,
  promptTokens: number,
  completionTokens: number,
  overrides?: Record<string, ModelPricing>,
): number {
  if (promptTokens <= 0 && completionTokens <= 0) return 0;
  const pricing = resolveModelPricing(model, overrides);
  const raw =
    (Math.max(0, promptTokens) / 1_000_000) * pricing.inputPer1M +
    (Math.max(0, completionTokens) / 1_000_000) * pricing.outputPer1M;
  return Math.round(raw * 1_000_000) / 1_000_000;
}

/** 格式化美元金额供 CLI / Eval 展示 */
export function formatUsd(amount: number): string {
  if (amount <= 0) return "$0.0000";
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(3)}`;
}
