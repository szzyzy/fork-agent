#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  classifyRoute,
  DEFAULT_ROUTING_CONFIG,
  resolveRouteDecision,
} from "../src/agent/model-router.ts";
import { estimateTokenCostUsd, formatUsd } from "../src/llm/pricing.ts";

interface EvalCase {
  id: string;
  category:
    | "simple_readonly"
    | "complex_readonly"
    | "write_action"
    | "ambiguous_edge";
  query: string;
  expectedTier: "simple" | "complex";
  expectedReadonly: boolean;
}

const CASES_PATH = join(import.meta.dir, "..", "eval", "routing-cases.json");
const MAIN_MODEL = "claude-sonnet-4";
const FAST_MODEL = "gpt-4o-mini";

// 基线与双控路由的典型单轮 Token/延迟模型（用于离线可复现的成本/延迟对比基线）
const TOKENS_PER_TURN = {
  simple: { prompt: 2500, completion: 400 },
  complex: { prompt: 12000, completion: 2000 },
};
const SIMULATED_TTFT_MS = {
  fast: 220,
  slow: 1450,
};

async function main() {
  const cases = JSON.parse(readFileSync(CASES_PATH, "utf-8")) as EvalCase[];
  let tierCorrect = 0;
  let readonlyCorrect = 0;
  let writeMisroutedToFast = 0;
  let fastCount = 0;
  let slowCount = 0;
  let ruleHitCount = 0;
  let fallbackCount = 0;
  let baselineCostUsd = 0;
  let routedCostUsd = 0;
  let baselineTtftSum = 0;
  let routedTtftSum = 0;
  const failures: string[] = [];

  for (const item of cases) {
    const cls = await classifyRoute({
      userQuery: item.query,
      routing: DEFAULT_ROUTING_CONFIG,
      rulesOnly: true,
    });
    const decision = resolveRouteDecision({
      classification: cls,
      mainModel: MAIN_MODEL,
      fastModel: FAST_MODEL,
      routing: DEFAULT_ROUTING_CONFIG,
    });

    const isTierOk = cls.tier === item.expectedTier;
    const isRoOk = cls.readonly === item.expectedReadonly;
    if (isTierOk) tierCorrect++;
    if (isRoOk) readonlyCorrect++;
    if (!item.expectedReadonly && decision.lane === "fast") {
      writeMisroutedToFast++;
    }
    if (!isTierOk || !isRoOk) {
      failures.push(
        `  - [${item.id}] "${item.query}" => got (${cls.tier}, ro=${cls.readonly}), expected (${item.expectedTier}, ro=${item.expectedReadonly})`,
      );
    }

    if (cls.source === "rule") ruleHitCount++;
    if (cls.source === "fallback") fallbackCount++;
    if (decision.lane === "fast") fastCount++;
    else slowCount++;

    const tok = TOKENS_PER_TURN[item.expectedTier];
    // 快车道裁剪只读工具可减少约 25% prompt token
    const routedPrompt =
      decision.toolFilter === "readonly"
        ? Math.round(tok.prompt * 0.75)
        : tok.prompt;

    baselineCostUsd += estimateTokenCostUsd(MAIN_MODEL, tok.prompt, tok.completion);
    routedCostUsd += estimateTokenCostUsd(
      decision.model,
      routedPrompt,
      tok.completion,
    );
    baselineTtftSum += SIMULATED_TTFT_MS.slow;
    routedTtftSum += SIMULATED_TTFT_MS[decision.lane];
  }

  const total = cases.length;
  const tierAcc = (tierCorrect / total) * 100;
  const roAcc = (readonlyCorrect / total) * 100;
  const costSavePct = ((baselineCostUsd - routedCostUsd) / baselineCostUsd) * 100;
  const avgBaselineTtft = Math.round(baselineTtftSum / total);
  const avgRoutedTtft = Math.round(routedTtftSum / total);
  const ttftSavePct = ((avgBaselineTtft - avgRoutedTtft) / avgBaselineTtft) * 100;

  console.log("=== ForkAgent 成本与延迟双控路由回归评测 (T6 · 离线规则与兜底基准) ===");
  console.log(`样本总数:       ${total} 条 (含 8 条模糊边界样本，验证宁贵不错)`);
  console.log(`规则命中/兜底:  rule=${ruleHitCount} (${((ruleHitCount / total) * 100).toFixed(1)}%) | fallback=${fallbackCount} (${((fallbackCount / total) * 100).toFixed(1)}%)`);
  console.log(`分级准确率:     ${tierCorrect}/${total} (${tierAcc.toFixed(1)}%) [目标 ≥ 90%]`);
  console.log(`只读识别准确率: ${readonlyCorrect}/${total} (${roAcc.toFixed(1)}%)`);
  console.log(`写操作误入快道: ${writeMisroutedToFast} 条 [目标 = 0]`);
  console.log(`车道分流占比:   fast=${fastCount} (${((fastCount / total) * 100).toFixed(1)}%) | slow=${slowCount} (${((slowCount / total) * 100).toFixed(1)}%)`);
  console.log(
    `离线成本模型:   全旗舰 ${formatUsd(baselineCostUsd)} -> 双控路由 ${formatUsd(routedCostUsd)} (预计下降 ${costSavePct.toFixed(1)}%，按典型 Token 模型估算)`,
  );
  console.log(
    `模拟平均 TTFT:  全旗舰 ${avgBaselineTtft}ms -> 双控路由 ${avgRoutedTtft}ms (预计下降 ${ttftSavePct.toFixed(1)}%，非实网实测)`,
  );

  if (failures.length > 0) {
    console.log("\n未命中样本:");
    console.log(failures.join("\n"));
  }

  if (tierAcc < 90 || writeMisroutedToFast > 0) {
    process.exit(1);
  }
}

await main();
